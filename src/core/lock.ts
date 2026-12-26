import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";

interface HeldLock { path: string; fd: number | undefined; parent: HeldLock | undefined }

const scope = new AsyncLocalStorage<HeldLock>();
const flock = `use Fcntl qw(:flock);
open(my $lock, '<&=3') or die "open lock: $!";
if (!flock($lock, LOCK_EX | LOCK_NB)) {
  exit 42 if $!{EWOULDBLOCK} || $!{EAGAIN};
  die "flock: $!";
}`;

export class LifecycleBusy extends Error {
  constructor() { super("working-copy lifecycle is busy; retry shortly"); }
}

// Locks held in this async context, innermost first.
function* holding(): Generator<HeldLock & { fd: number }> {
  for (let held = scope.getStore(); held; held = held.parent) if (held.fd !== undefined) yield held as HeldLock & { fd: number };
}

// Whether this async context already holds the lock file `file` under `root`.
export const holds = (root: string, file: string): boolean => [...holding()].some(({ path }) => path === join(realpathSync(root), file));

// The kernel releases these locks only after TP and any in-flight backend child close them.
// `innermost` passes on only the most recently taken lock.
export function lifecycleStdio({ innermost = false }: { innermost?: boolean } = {}): ("pipe" | number)[] | undefined {
  const fds = [...holding()].map(({ fd }) => fd).slice(0, innermost ? 1 : undefined);
  return fds.length ? ["pipe", "pipe", "pipe", ...fds] : undefined;
}

// Ordered locks: the data-root lock comes before a project's lock, and one project's lock
// never nests another's. Acquiring out of order is refused, so two TP processes cannot deadlock.
const RANKS: Record<string, number> = { ".working-copy.lock": 0, ".project.lock": 1 };

// `wait` (ms) retries a busy lock, for short commits that a concurrent caller releases soon.
export function withLifecycleLock<T>(project: { root: string }, fn: () => T, file = ".working-copy.lock", { wait = 0, readOnly = false }: { wait?: number; readOnly?: boolean } = {}): T {
  const path = join(realpathSync(project.root), file);
  if ([...holding()].some((held) => held.path === path)) return fn();
  const rank = RANKS[file];
  if (rank !== undefined && [...holding()].some((held) => RANKS[basename(held.path)] >= rank)) {
    throw new Error(`lock order violation: ${path} must be taken before any project lock`);
  }
  const { O_CREAT, O_RDONLY, O_RDWR, O_NOFOLLOW, O_NONBLOCK } = constants;
  let fd: number;
  try { fd = openSync(path, (readOnly ? O_RDONLY : O_CREAT | O_RDWR) | O_NOFOLLOW | O_NONBLOCK, 0o600); }
  catch (error) {
    // A preview can inspect an older project without creating its lock files.
    if (readOnly && (error as NodeJS.ErrnoException).code === "ENOENT") return fn();
    throw error;
  }
  const held: HeldLock = { path, fd, parent: scope.getStore() };
  const close = () => { held.fd = undefined; closeSync(fd); };
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) throw new Error("working-copy lifecycle lock is not a regular, single-link file");
    const deadline = Date.now() + wait;
    let r;
    while ((r = spawnSync("/usr/bin/perl", ["-e", flock], { stdio: ["ignore", "ignore", "pipe", fd], encoding: "utf8", timeout: 5000 })).status === 42
      && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 + Math.random() * 50);
    if (r.status === 42) throw new LifecycleBusy();
    if (r.status !== 0) throw new Error(`could not lock working-copy lifecycle: ${r.error?.message ?? r.stderr}`);
    const result = scope.run(held, fn);
    if (result instanceof Promise) return result.finally(close) as T;
    close();
    return result;
  } catch (e) {
    if (held.fd !== undefined) close();
    throw e;
  }
}

// Liveness evidence: a launch's runner and agent hold `.agent.lock` for their whole lives,
// so a free lock proves they exited. No lock file means no agent ever held it; do not create one.
export function released(location: string, file = ".agent.lock"): boolean {
  if (!lstatSync(join(location, file), { throwIfNoEntry: false })) return true;
  try { return withLifecycleLock({ root: location }, () => true, file, { readOnly: true }); }
  catch (error) { if (error instanceof LifecycleBusy) return false; throw error; }
}
