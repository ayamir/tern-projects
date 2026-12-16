import { AsyncLocalStorage } from "node:async_hooks";
import fs, { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { validateSlug } from "../lib.ts";
import { withLifecycleLock } from "../lifecycle-lock.ts";
import { Project, rootOf } from "../project.ts";
import { assertDirectory, pathExists } from "../thread-records.ts";
import { serializeEventLine, type TelemetryEvent } from "./codec.ts";
import { identity, privateDirectory, regular, Segments, type CapacityCheck, type RecordLine } from "./segments.ts";

const GiB = 1024 ** 3;
const batchSize = 128, queueBytes = 8 * 1024 * 1024, queueSize = 4096;
const backoff = [1000, 5000, 30000, 60000];
const faults = new Set(["ENOSPC", "EACCES", "EROFS", "ETIMEDOUT", "short_write", "low_space", "root_budget", "state_budget"]);

function registered(root: string, slug: string) {
  validateSlug(slug);
  const dir = join(root, slug);
  assertDirectory(dir);
  assertDirectory(join(dir, ".state"));
  regular(lstatSync(join(dir, ".state", "project.json")), false);
  const project = Project.open(root, slug);
  project.assertWritable();
  if (project.state().status !== "active") throw new Error("Inactive project");
  return project;
}

// Charge logical bytes, including sparse files. Do not traverse links or unrelated TP archives.
function usage(dir: string): number {
  if (!pathExists(dir)?.isDirectory()) return 0;
  let bytes = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) bytes += usage(path);
    else if (entry.isFile()) bytes += lstatSync(path).size;
  }
  return bytes;
}

function checkRootBudget(root: string, additional: number) {
  let bytes = usage(join(root, ".watcher"));
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && /^[a-z0-9][a-z0-9-]{0,39}$/.test(entry.name)) bytes += usage(join(root, entry.name, "telemetry"));
  }
  if (bytes + additional > 4 * GiB) throw Object.assign(new Error("监护容量不足"), { code: "root_budget" });
}

// 同一根的事件写者、健康文件和通知队列共用上限。原子替换期间新旧文件都会占空间。
export function checkStateBudget(root: string, slug: string, additional: number, rootBytes = additional) {
  checkRootBudget(root, rootBytes);
  const dir = join(root, slug, "telemetry");
  const index = pathExists(dir)?.isDirectory() ? pathExists(join(dir, "segments.json"))?.size ?? 0 : 0;
  if (usage(join(root, ".watcher", slug)) + index + additional > 32 * 1024 ** 2) {
    throw Object.assign(new Error("项目监护容量不足"), { code: "state_budget" });
  }
}

export class Capacity {
  private low = false;

  check(project: Project, additional: number, manifestSize?: number) {
    const { root, slug } = project;
    const free = fs.statfsSync(root);
    this.low = free.bavail * free.bsize < (this.low ? 2 : 1) * GiB;
    if (this.low) throw Object.assign(new Error(), { code: "low_space" });
    checkStateBudget(root, slug, manifestSize ?? 0, additional);
  }
}

class Writer {
  private readonly project: Project;
  private readonly check: CapacityCheck;
  private readonly queue: RecordLine[] = [];
  private readonly pending = new Set<string>();
  private bytes = 0;
  private closed = false;
  private timer?: NodeJS.Timeout;
  private segments?: Segments;
  private failures = 0;
  private state = {
    dropped_known: 0, bad_lines: 0, gaps: 0, duplicates: 0, last_ok: null as string | null,
    fault: null as string | null, retry_at: 0,
  };

  constructor(project: Project, check: CapacityCheck) {
    this.project = project;
    this.check = check;
    this.flush();
  }

  get health() { return { ...this.state, queued: this.queue.length, queued_bytes: this.bytes }; }

  enqueue(event: TelemetryEvent): boolean {
    let data: Buffer;
    try {
      data = Buffer.from(serializeEventLine(event));
      if (event.project !== this.project.slug || event.backfilled) throw new Error();
    } catch {
      this.state.dropped_known++;
      return false;
    }
    const id = event.event_id;
    if (this.pending.has(id) || (!this.state.fault && this.segments?.has(id))) {
      this.state.duplicates++;
      return false;
    }
    if (this.closed || this.queue.length >= queueSize || this.bytes + data.length > queueBytes) {
      this.state.dropped_known++;
      return false;
    }
    this.queue.push({ id, data });
    this.pending.add(id);
    this.bytes += data.length;
    if (!this.timer || this.queue.length === batchSize) this.schedule();
    return true;
  }

  private schedule() {
    clearTimeout(this.timer);
    const wait = this.state.retry_at ? this.state.retry_at - Date.now() : this.queue.length >= batchSize ? 0 : 1000;
    this.timer = setTimeout(() => {
      if (Date.now() < this.state.retry_at) this.schedule();
      else this.drain(false);
    }, Math.max(0, wait)).unref();
  }

  flush(): boolean { return this.drain(true); }

  private drain(all: boolean) {
    if (this.closed || Date.now() < this.state.retry_at) return false;
    clearTimeout(this.timer);
    this.timer = undefined;
    try {
      do {
        this.check(0);
        if (!this.segments || this.state.fault) {
          this.segments ??= new Segments(this.project, this.check);
          this.state.gaps += this.segments.recover();
        }
        // An idle flush also enforces month and age boundaries.
        const batch = this.queue.slice(0, batchSize);
        this.segments.write(batch);
        for (const line of this.queue.splice(0, batch.length)) {
          this.pending.delete(line.id);
          this.bytes -= line.data.length;
        }
        this.state.bad_lines = this.segments.badLines;
        this.state.last_ok = new Date(Date.now()).toISOString();
        this.state.fault = null;
        this.state.retry_at = this.failures = 0;
      } while (all && this.queue.length);
    } catch (error) {
      // Keep the batch until the watermark is durable. Reopen before retrying even if the
      // failed syscall was a sync or rename. Recovery folds any already-written IDs.
      this.state.gaps++;
      const code = (error as NodeJS.ErrnoException)?.code;
      this.state.fault = code && faults.has(code) ? code : "invalid";
      this.state.retry_at = Date.now() + backoff[Math.min(this.failures++, backoff.length - 1)];
    }
    if (this.queue.length || this.state.fault) this.schedule();
    return !this.state.fault;
  }

  close() {
    this.flush();
    clearTimeout(this.timer);
    this.closed = true;
    this.state.dropped_known += this.queue.length;
    this.queue.length = this.bytes = 0;
    this.pending.clear();
  }
}

export type TelemetryWriter = Pick<Writer, "enqueue" | "flush" | "health">;

// One service per canonical root. Do not propagate the daemon descriptor through sh().
export async function withTelemetryStore<T>(root: string, run: (store: (slug: string) => TelemetryWriter) => T | Promise<T>, capacity = new Capacity()): Promise<T> {
  root = rootOf(root);
  assertDirectory(root);
  const dir = join(root, ".watcher"), id = privateDirectory(dir, true);
  const outside = AsyncLocalStorage.snapshot();
  return withLifecycleLock({ root: dir }, () => outside(async () => {
    const lock = join(dir, "daemon.lock"), lockId = regular(lstatSync(lock));
    const writers = new Map<string, Writer>();
    let closed = false;
    try {
      return await run(slug => {
        if (closed) throw new Error("Telemetry store closed");
        const current = writers.get(slug);
        if (current) return current;
        const project = registered(root, slug), projectId = identity(lstatSync(project.dir));
        const writer = new Writer(project, (bytes, manifestSize) => {
          if (privateDirectory(dir) !== id || regular(lstatSync(lock)) !== lockId
            || identity(lstatSync(project.dir)) !== projectId) throw new Error("Replaced telemetry directory");
          capacity.check(project, bytes, manifestSize);
        });
        writers.set(slug, writer);
        return writer;
      });
    } finally {
      closed = true;
      for (const writer of writers.values()) writer.close();
    }
  }), "daemon.lock", { wait: 0 });
}
