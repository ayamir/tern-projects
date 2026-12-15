import { createHash } from "node:crypto";
import fs, { constants, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { writeAtomic } from "../lib.ts";
import type { Project } from "../project.ts";
import { assertDirectory, pathExists } from "../thread-records.ts";
import { isUtc, MAX_LINE_BYTES, parseEventLine, type TelemetryEvent } from "./codec.ts";

const MiB = 1024 * 1024;
// macOS O_NOFOLLOW_ANY also checks ancestor components and excludes O_NOFOLLOW.
const noFollow = constants.O_NONBLOCK | (process.platform === "darwin" ? 0x20000000 : constants.O_NOFOLLOW);
export const identity = (st: Stats) => st.dev + ":" + st.ino;

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid telemetry file or identity");
}

export function privateDirectory(path: string, create = false): string {
  if (create && !pathExists(path)) {
    try { fs.mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  assertDirectory(path);
  const st = fs.lstatSync(path);
  requireValid(st.uid === process.getuid?.() && (st.mode & 0o777) === 0o700);
  return identity(st);
}

export function regular(st: Stats, privateFile = true): string {
  requireValid(st.isFile() && st.nlink === 1);
  if (privateFile) requireValid(st.uid === process.getuid?.() && (st.mode & 0o777) === 0o600);
  return identity(st);
}

// The read-only CLI also accepts v1 data produced before the private writer existed.
export function readRegular<T>(path: string, read: (fd: number, st: Stats) => T, privateFile = false): T | null {
  const parent = dirname(path);
  const directory = pathExists(parent);
  if (!directory) return null;
  assertDirectory(parent);
  const prior = pathExists(path);
  requireValid(identity(fs.lstatSync(parent)) === identity(directory));
  if (!prior) return null;
  const expected = regular(prior, privateFile);
  const fd = fs.openSync(path, constants.O_RDONLY | noFollow);
  try {
    const st = fs.fstatSync(fd);
    requireValid(regular(st, privateFile) === expected);
    return read(fd, st);
  } finally { fs.closeSync(fd); }
}

interface Segment {
  number: number;
  identity: string;
  start: string;
  end: string;
  bytes: number;
  committed: number;
  sha256: string;
  bad_lines: number;
  tail_bytes: number;
  tail_sha256: string | null;
}

interface Manifest {
  version: 1;
  sealed: Segment[];
  active: Segment | null;
  evicted: Segment | null;
  retained_from: string | null;
}

const digest = (v: unknown) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;

function readManifest(dir: string) {
  return readRegular(join(dir, "segments.json"), (fd, st) => {
    requireValid(st.size <= 32 * MiB);
    const m: Manifest = JSON.parse(fs.readFileSync(fd, "utf8"));
    requireValid(m.version === 1 && Array.isArray(m.sealed) && Object.keys(m).length === 5
      && (m.retained_from === null || isUtc(m.retained_from)));
    let number = m.evicted?.number ?? 1;
    const segments = [...m.sealed];
    if (m.evicted !== null) segments.unshift(m.evicted);
    if (m.active !== null) segments.push(m.active);
    for (const s of segments) {
      requireValid(s.number === number && count(number) && number <= 999999 && number > 0
        && typeof s.identity === "string" && /^\d+:\d+$/.test(s.identity) && Object.keys(s).length === 10
        && isUtc(s.start) && isUtc(s.end) && count(s.bytes) && count(s.committed) && count(s.bad_lines)
        && count(s.tail_bytes) && s.committed + s.tail_bytes === s.bytes && digest(s.sha256)
        && (s.tail_bytes ? digest(s.tail_sha256) : s.tail_sha256 === null));
      number++;
    }
    return { manifest: m, id: identity(st) };
  }, true);
}

type Visit = (event: TelemetryEvent) => void;

// Scan a fixed byte range. Bound line storage even for a multi-block corrupt line.
// Only a terminating LF moves the committed offset. The raw tail is never decoded.
function scan(fd: number, bytes: number, project: string, visit: Visit) {
  const hash = createHash("sha256"), line = Buffer.allocUnsafe(MAX_LINE_BYTES), buffer = Buffer.allocUnsafe(64 * 1024);
  let tail = createHash("sha256"), length = 0, bad = 0;
  for (let offset = 0; offset < bytes;) {
    const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, bytes - offset), offset);
    requireValid(n > 0);
    offset += n;
    const block = buffer.subarray(0, n);
    hash.update(block);
    const last = block.lastIndexOf(10);
    if (last >= 0) tail = createHash("sha256");
    tail.update(block.subarray(last + 1));
    let start = 0;
    while (start < n) {
      const lf = block.indexOf(10, start), end = lf < 0 ? n : lf + 1;
      if (length + end - start <= line.length) block.copy(line, length, start, end);
      length += end - start;
      start = end;
      if (lf < 0) break;
      let event: TelemetryEvent | undefined;
      if (length > 1 && length <= line.length) {
        try { event = parseEventLine(line.toString("utf8", 0, length)); } catch { /* Isolate this line. */ }
      }
      if (event?.project === project) visit(event);
      else bad++;
      length = 0;
    }
  }
  return { hash, stats: {
    bytes, committed: bytes - length, sha256: hash.copy().digest("hex"), bad_lines: bad + Number(length > 0),
    tail_bytes: length, tail_sha256: length ? tail.digest("hex") : null,
  } };
}

function sealedPath(dir: string, segment: Segment, create = false) {
  const sealed = join(dir, "sealed"), month = join(sealed, segment.start.slice(0, 7));
  privateDirectory(sealed, create);
  privateDirectory(month, create);
  return join(month, String(segment.number).padStart(6, "0") + ".jsonl");
}

function published(path: string, slug: string, s: Segment, visit: Visit, active = false) {
  return readRegular(path, (fd, st) => {
    requireValid(identity(st) === s.identity && (active ? st.size >= s.bytes : st.size === s.bytes));
    const { stats } = scan(fd, s.bytes, slug, visit);
    requireValid(stats.sha256 === s.sha256 && stats.committed === s.committed && stats.tail_sha256 === s.tail_sha256);
    return stats.bad_lines;
  }, true);
}

// A reader never crosses a published boundary, even if more complete lines are already visible.
// The active file can already have its sealed name while the previous manifest is still live.
export function readOnline(project: Project, visit: Visit): number | null {
  const dir = project.path("telemetry"), file = join(dir, "events.jsonl");
  const saved = readManifest(dir);
  if (!saved) return readRegular(file, (fd, st) => scan(fd, st.size, project.slug, visit).stats.bad_lines);
  privateDirectory(dir);
  const { sealed, active } = saved.manifest;
  let bad = 0;
  for (const segment of sealed) {
    const n = published(sealedPath(dir, segment), project.slug, segment, visit);
    requireValid(n !== null);
    bad += n;
  }
  if (active) {
    const n = published(file, project.slug, active, visit, true)
      ?? published(sealedPath(dir, active), project.slug, active, visit);
    requireValid(n !== null);
    bad += n;
  }
  return bad;
}

function syncDirectory(path: string) {
  const fd = fs.openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | noFollow);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export type CapacityCheck = (additional: number, manifestSize?: number) => void;
export type RecordLine = { id: string; data: Buffer };

export class Segments {
  private readonly dir: string;
  private readonly file: string;
  private readonly project: Project;
  private readonly capacity: CapacityCheck;
  private readonly directoryId: string;
  private manifestId?: string;
  private manifest!: Manifest;
  private shortWrite?: string;
  private hash = createHash("sha256");
  private readonly seen = new Map<string, number>();

  constructor(project: Project, capacity: CapacityCheck) {
    this.capacity = capacity;
    this.project = project;
    this.dir = project.path("telemetry");
    this.file = join(this.dir, "events.jsonl");
    this.directoryId = privateDirectory(this.dir, true);
    const prior = pathExists(join(this.dir, "segments.json"));
    this.manifestId = prior && regular(prior);
  }

  get badLines() {
    return this.manifest.sealed.reduce((n, s) => n + s.bad_lines, this.manifest.active?.bad_lines ?? 0);
  }

  has(id: string) { return this.seen.has(id); }

  private check() {
    requireValid(privateDirectory(this.dir) === this.directoryId);
    const prior = pathExists(join(this.dir, "segments.json"));
    requireValid((prior && regular(prior)) === this.manifestId);
  }

  private publish() {
    const path = join(this.dir, "segments.json");
    this.manifest.retained_from = (this.manifest.sealed[0] ?? this.manifest.active)?.start ?? null;
    const data = JSON.stringify(this.manifest) + "\n", size = Buffer.byteLength(data);
    this.capacity(size, size);
    this.check();
    try { writeAtomic(path, data, true); }
    finally {
      // The rename may have succeeded even if the following directory sync failed.
      const current = pathExists(path);
      this.manifestId = current && regular(current);
    }
  }

  // Keep the original directory and manifest identities across retries, but discard
  // any in-memory changes from the interrupted batch.
  recover() {
    this.check();
    const saved = readManifest(this.dir);
    requireValid(saved?.id === this.manifestId);
    this.manifest = saved?.manifest ?? { version: 1, active: null, sealed: [], evicted: null, retained_from: null };
    this.seen.clear();
    const { active, sealed, evicted } = this.manifest;
    // A crash may leave the last retired file on disk after the durable tombstone.
    if (evicted) this.retire(evicted, true);
    for (const s of sealed) {
      const visit = (e: TelemetryEvent) => this.seen.set(e.event_id, s.number);
      requireValid(published(sealedPath(this.dir, s), this.project.slug, s, visit) !== null);
    }
    const now = new Date(Date.now()).toISOString();
    const number = active?.number ?? this.nextNumber();
    const visit = (e: TelemetryEvent) => this.seen.set(e.event_id, number);
    let gaps = 0;
    const found = readRegular(this.file, (fd, st) => {
      if (active) requireValid(identity(st) === active.identity);
      else requireValid(!this.manifestId || !st.size);
      // Rebuild the in-memory ID set and hash from complete lines. Neither a lagging
      // nor an ahead-of-file checkpoint is evidence that a record exists.
      const { hash, stats } = scan(fd, st.size, this.project.slug, visit);
      if (active && (active.committed > stats.committed || active.bytes === st.size && active.sha256 !== stats.sha256)) gaps++;
      this.hash = hash;
      const at = st.size ? st.mtime.toISOString() : now;
      const start = active?.start ?? at;
      const end = active && st.size <= active.bytes ? active.end : at;
      this.manifest.active = { number, identity: identity(st), start, end, ...stats };
      if (!active || active.bytes !== st.size || active.sha256 !== stats.sha256 || active.committed !== stats.committed) {
        fs.fsyncSync(fd);
        this.publish();
      }
      return true;
    }, true);
    if (!found && active) {
      const path = sealedPath(this.dir, active);
      requireValid(published(path, this.project.slug, active, visit) !== null);
      this.finishSeal(active);
    }
    const current = this.manifest.active;
    if (current && (current.tail_bytes || current.identity === this.shortWrite)) this.seal();
    this.shortWrite = undefined;
    if (!this.manifest.active) this.create(now);
    return gaps;
  }

  private retire(s: Segment, recovering = false) {
    this.check();
    const path = sealedPath(this.dir, s);
    if (recovering && !pathExists(path)) return;
    requireValid(published(path, this.project.slug, s, () => {}) !== null);
    if (!recovering) {
      this.manifest.sealed.shift();
      this.manifest.evicted = s;
      this.publish();
    }
    requireValid(regular(fs.lstatSync(path)) === s.identity);
    fs.unlinkSync(path);
    syncDirectory(dirname(path));
  }

  private prune(additional: number) {
    const { sealed, active } = this.manifest;
    const cutoff = Date.now() - 90 * 86400000;
    let bytes = sealed.reduce((total, s) => total + s.bytes, active!.bytes + additional);
    while (sealed.length && (Date.parse(sealed[0].end) <= cutoff || bytes > 512 * MiB)) {
      const oldest = sealed[0];
      this.retire(oldest);
      bytes -= oldest.bytes;
      for (const [id, number] of this.seen) if (number === oldest.number) this.seen.delete(id);
    }
  }

  private nextNumber() {
    return (this.manifest.sealed.at(-1)?.number ?? this.manifest.evicted?.number ?? 0) + 1;
  }

  private finishSeal(active: Segment) {
    this.manifest.sealed.push(active);
    this.manifest.active = null;
    this.publish();
  }

  private seal() {
    this.check();
    const active = this.manifest.active!;
    const path = sealedPath(this.dir, active, true);
    const st = fs.lstatSync(this.file);
    requireValid(regular(st) === active.identity && st.size === active.bytes && !pathExists(path));
    fs.renameSync(this.file, path);
    requireValid(regular(fs.lstatSync(path)) === active.identity);
    syncDirectory(dirname(path));
    syncDirectory(dirname(dirname(path)));
    this.finishSeal(active);
  }

  private create(at: string) {
    this.check();
    const number = this.nextNumber();
    requireValid(number <= 999999);
    const fd = fs.openSync(this.file, constants.O_CREAT | constants.O_EXCL | constants.O_APPEND | constants.O_WRONLY | noFollow, 0o600);
    try {
      this.hash = createHash("sha256");
      this.manifest.active = {
        number, identity: regular(fs.fstatSync(fd)), start: at, end: at, bytes: 0, committed: 0,
        bad_lines: 0, sha256: this.hash.copy().digest("hex"), tail_bytes: 0, tail_sha256: null,
      };
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    this.publish();
  }

  write(batch: RecordLine[]) {
    const at = new Date(Date.now()).toISOString();
    const current = this.manifest.active!;
    if (current.bytes && current.start.slice(0, 7) !== at.slice(0, 7)) {
      this.seal();
      this.create(at);
    }
    this.prune(0);
    const pending = batch.filter(line => !this.has(line.id));
    while (pending.length) {
      const active = this.manifest.active!;
      let size = active.bytes, end = 0;
      while (end < pending.length && size + pending[end].data.length <= 32 * MiB) size += pending[end++].data.length;
      if (!end) {
        this.seal();
        this.create(at);
        continue;
      }
      this.prune(size - active.bytes);
      // Reserve the data and its complete replacement manifest before appending.
      const next = { ...active, bytes: size, committed: size };
      const manifestSize = Buffer.byteLength(JSON.stringify({ ...this.manifest, active: next })) + 1;
      this.capacity(size - active.bytes + manifestSize, manifestSize);
      this.append(pending.splice(0, end), at);
    }
  }

  private append(batch: RecordLine[], at: string) {
    const active = this.manifest.active!;
    this.check();
    requireValid(!active.tail_bytes && regular(fs.lstatSync(this.file)) === active.identity);
    const fd = fs.openSync(this.file, constants.O_WRONLY | constants.O_APPEND | noFollow);
    try {
      const st = fs.fstatSync(fd);
      requireValid(regular(st) === active.identity && st.size === active.bytes);
      for (const { id, data } of batch) {
        if (fs.writeSync(fd, data) !== data.length) {
          this.shortWrite = active.identity;
          throw Object.assign(new Error(), { code: "short_write" });
        }
        this.seen.set(id, active.number);
        this.hash.update(data);
        active.bytes += data.length;
      }
      fs.fdatasyncSync(fd);
      requireValid(regular(fs.lstatSync(this.file)) === active.identity && fs.fstatSync(fd).size === active.bytes);
    } finally { fs.closeSync(fd); }
    if (!active.committed) active.start = at;
    active.end = at;
    active.committed = active.bytes;
    active.sha256 = this.hash.copy().digest("hex");
    this.publish();
  }
}
