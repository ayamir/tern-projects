import { lstatSync, realpathSync } from "node:fs";
import { createServer, Socket, type Server } from "node:net";
import { dirname, isAbsolute, resolve } from "node:path";

const limit = 128, batch = 32, bytes = 2048, timeout = 20;

const oneOf = <const T extends string>(...values: T[]) => (v: unknown): v is T =>
  typeof v === "string" && values.includes(v as T);
const id = (pattern: RegExp) => (v: unknown): v is string => typeof v === "string" && v.length <= 96 && pattern.test(v);
const uuid = id(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
const profile = id(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/);
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

// Hints select facts for the observer to check. They cannot supply a payload or direct an action.
const fields = {
  project: id(/^[a-z0-9][a-z0-9-]{0,39}$/),
  event: oneOf("ticker.tick", "launch.observed", "thread.recorded", "thread.started", "thread.restarted",
    "thread.prompted", "thread.resolved", "coordinator.turn", "pr.observed", "pr.opened", "pr.updated", "pr.merged",
    "inbox.changed", "report.captured", "cleanup.completed", "agent.error", "sandbox.denied", "quota.sampled"),
  thread_id: id(/^t-[0-9]{4,12}$/), launch_id: uuid, previous_launch: uuid, turn_id: uuid,
  from_profile: profile, to_profile: profile,
  stage: oneOf("intent", "confirmed", "opened", "exited", "gone", "unconfirmed", "begin", "end", "startup",
    "working", "blocked", "idle", "created", "seen", "done", "acked"),
  reason: oneOf("manual", "profile", "grant", "recover", "recheck", "resume_failed", "unknown"),
  outcome: oneOf("ok", "failed", "uncertain", "cancelled", "denied", "error", "blocked", "unknown"),
  phase: oneOf("prepare", "service"), origin: oneOf("preflight", "service"),
  capability: oneOf("workspace", "release", "docker", "test_runtime", "host_test", "browser", "ssh", "unknown"),
  status: (v: unknown): v is 400 | 403 => v === 400 || v === 403,
  failure: oneOf("capability_denied", "environment_init"), code: oneOf("EPERM", "EACCES"),
  fresh: (v: unknown): v is boolean => typeof v === "boolean",
  at_ms: count, duration_ms: count, sequence: count, progress_seq: count,
};

type Scalar<F> = F extends (v: unknown) => v is infer S ? S : never;
type Values = { [K in keyof typeof fields]: Scalar<typeof fields[K]> };
export type Hint = Pick<Values, "project" | "event"> & Partial<Values>;

function checked(input: unknown): Hint | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const copy = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || !Object.hasOwn(fields, key)) return;
    const prop = Object.getOwnPropertyDescriptor(input, key);
    if (!prop || !("value" in prop) || !fields[key as keyof Values](prop.value)) return;
    copy[key] = prop.value;
  }
  if (copy.project && copy.event) return { ...copy };
}

function privatePath(path: string): boolean {
  // Never let the kernel truncate a long Unix address to a different instance.
  if (!isAbsolute(path) || path.includes("\0") || resolve(path) !== path || Buffer.byteLength(path) > 103) return false;
  const dir = dirname(path), st = lstatSync(dir);
  return st.isDirectory() && (st.mode & 0o777) === 0o700 && st.uid === process.getuid?.() && realpathSync(dir) === dir;
}

function instance(path: string) {
  if (!privatePath(path)) return;
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st?.isSocket() && st.uid === process.getuid?.() && st.nlink === 1) return [st.dev, st.ino].join(":");
}

type Batch = { path: string; packets: Buffer[]; expires: number };
let pending: Batch | undefined, queued = 0;

// 仅宿主在移除子进程环境变量之前捕获端点。入队后仍须复核私有目录与套接字身份。
export function hostEmitter() {
  const path = process.env.TP_WATCHER_SOCKET;
  return path ? (hint: Hint) => enqueue(path, hint) : undefined;
}

export function emitHint(hint: Hint): void {
  enqueue(process.env.TP_WATCHER_SOCKET, hint);
}

function enqueue(path: string | undefined, hint: Hint): void {
  if (!path || queued >= limit) return;
  try {
    const copy = checked(hint);
    if (!copy) return;
    const data = Buffer.from(JSON.stringify(copy) + "\n");
    if (data.length > bytes) return;
    if (pending?.path !== path || pending.packets.length === batch) {
      pending = { path, packets: [], expires: performance.now() + timeout };
      // An unref'ed immediate can sleep past the deadline when the host is waiting on a long timer.
      setTimeout(send, 0, pending).unref();
    }
    pending.packets.push(data);
    queued++;
  } catch { /* Observing a transition cannot fail it. */ }
}

function send(group: Batch) {
  if (group === pending) pending = undefined;
  const { path, packets, expires } = group;
  let socket: Socket | undefined;
  try {
    if (performance.now() >= expires) return;
    const target = instance(path);
    if (!target) return;
    const client = socket = new Socket();
    const deadline = setTimeout(() => client.destroy(), expires - performance.now()).unref();
    client.once("close", () => {
      clearTimeout(deadline);
      queued -= packets.length;
    });
    client.on("error", () => client.destroy());
    client.connect(path, () => {
      try {
        if (instance(path) !== target) return void client.destroy();
        for (const packet of packets) {
          if (performance.now() >= expires || !client.write(packet)) break;
        }
        client.end();
      } catch { client.destroy(); }
    }).unref();
  } catch { socket?.destroy(); }
  finally { if (!socket) queued -= packets.length; }
}

export function startHintServer(socketPath: string, onHint: (hint: Hint) => void): Server | undefined {
  if (!socketPath || socketPath !== process.env.TP_WATCHER_SOCKET) return;
  try {
    if (!privatePath(socketPath) || lstatSync(socketPath, { throwIfNoEntry: false })) return;
    let bound: string | undefined;
    const server = createServer(socket => {
      socket.on("error", () => socket.destroy());
      const deadline = setTimeout(() => socket.destroy(), timeout).unref();
      socket.once("close", () => clearTimeout(deadline));
      let tail = Buffer.alloc(0), lines = 0;
      socket.on("data", (chunk: Buffer) => {
        try {
          if (!bound || instance(socketPath) !== bound) return void socket.destroy();
          const block = Buffer.concat([tail, chunk]);
          let start = 0, lf;
          while ((lf = block.indexOf(10, start)) >= 0) {
            if (++lines > batch || lf + 1 - start > bytes) return void socket.destroy();
            const hint = checked(JSON.parse(block.toString("utf8", start, lf)));
            start = lf + 1;
            if (hint) {
              try { Promise.resolve(onHint(hint)).catch(() => {}); } catch { /* Drop this observation. */ }
            }
          }
          if (block.length - start >= bytes) return void socket.destroy();
          tail = block.subarray(start);
        } catch { socket.destroy(); }
      });
    });
    server.on("error", () => {});
    return server.listen(socketPath, () => {
      try { bound = instance(socketPath); } catch { /* Ignore an unavailable endpoint. */ }
    });
  } catch { return; }
}
