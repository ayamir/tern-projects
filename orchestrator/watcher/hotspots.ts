// W05 same-repository hotspots and the change.observed projection. Files are only ever
// compared as private-domain digests per repository; paths, contents and diffs never leave here.
import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { sha256 } from "../lib.ts";
import { isDeferred, isOpen } from "../thread-records.ts";
import { threadRole } from "../thread-role.ts";
import { alertStepper, baseFields, bounded, collector, loadCodec, privateId, registeredWorktree, type AlertState } from "./resources.ts";
import type { ThreadRecord, ThreadRole } from "../types.ts";
import type { TelemetryEvent, TelemetryFact } from "../telemetry/codec.ts";

const MIN = 60_000;
export const MAX_FILES = 256;
const CHUNK = 64, FRESH = 5 * MIN, SUSTAIN = 3 * MIN, GAP = 90_000;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

// Generated output, dependency locks and vendored trees are not hand-written sources.
const lockfiles = new Set(["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock",
  "cargo.lock", "go.sum", "poetry.lock", "pipfile.lock", "uv.lock", "gemfile.lock", "composer.lock", "flake.lock", "mix.lock",
  "pubspec.lock", "podfile.lock", "packages.lock.json", "gradle.lockfile"]);
const generatedDirs = new Set(["node_modules", "dist", "build", "out", "coverage", "target", "vendor", ".next", ".nuxt", ".turbo",
  ".cache", "__generated__", "generated", "__snapshots__", ".git"]);
const generatedNames = [/\.min\.(?:js|css)$/, /\.map$/, /\.snap$/, /\.lock$/, /\.pb\.go$/, /_pb2(?:_grpc)?\.py$/, /\.g\.dart$/,
  /(?:^|[._-])generated\.[^/]+$/, /\.d\.ts$/, /\.tsbuildinfo$/];

export function handWritten(path: string): boolean {
  const parts = path.split("/");
  const name = parts.at(-1)!.toLowerCase();
  return !lockfiles.has(name) && !parts.slice(0, -1).some(part => generatedDirs.has(part.toLowerCase()))
    && !generatedNames.some(pattern => pattern.test(name));
}

// A repository-relative path in normal form. Anything else is ignored, never repaired.
const relative = (path: string) => typeof path === "string" && path.length > 0 && path.length <= 4096 && !path.includes("\0")
  && !path.startsWith("/") && posix.normalize(path) === path && !path.startsWith("../") && path !== "..";

export interface ChangeSet {
  thread_id: string;
  launch_id: string;
  /** The registered repository the files belong to. Hashed, never emitted. */
  repo: string;
  /** Repository-relative paths. */
  files: readonly string[];
  /** measured: active edits from the managed-worktree lister. planned: dispatch scope or a PR file list. */
  method: "planned" | "measured";
  origin: "assignment" | "ci" | "inventory";
  /** The thread's verified role and where it came from. Only workers can form a hotspot. */
  role: ThreadRole | null;
  role_source: "explicit" | "inferred" | "binding" | "unknown";
}

export interface ObservedChange {
  thread_id: string;
  launch_id: string;
  repo_id: string;
  file_ids: string[];
  method: ChangeSet["method"];
  origin: ChangeSet["origin"];
  role: ChangeSet["role"];
  role_source: ChangeSet["role_source"];
  observed_at: number;
  expires_at: number;
  /** Share of eligible files represented, below 1 when more than MAX_FILES changed. */
  coverage: number;
}

// HMAC per repository and path, so two threads on one repository get comparable IDs.
export function hashChanges(key: string | Buffer, set: ChangeSet, at: number): ObservedChange {
  const ids = [...new Set(set.files.filter(file => relative(file) && handWritten(file))
    .map(file => privateId(key, ["file", set.repo, file])))].sort();
  return {
    thread_id: set.thread_id, launch_id: set.launch_id, repo_id: privateId(key, ["repo", set.repo]),
    file_ids: ids.slice(0, MAX_FILES), method: set.method, origin: set.origin, role: set.role ?? null, role_source: set.role_source ?? "unknown",
    observed_at: at, expires_at: at + FRESH, coverage: ids.length > MAX_FILES ? MAX_FILES / ids.length : 1,
  };
}

export interface ListerOptions {
  /** Off unless explicitly authorized for this project. */
  authorized: boolean;
  at?: number;
  timeoutMs?: number;
}

// Index entries record each tracked file's mtime and size as of checkout or staging. Git only
// refreshes that stat for files whose content still matches, so an edit keeps a different stat.
function checkedOut(output: string): Map<string, { sec: bigint; nsec: bigint; size: bigint }> {
  const entries = new Map<string, { sec: bigint; nsec: bigint; size: bigint }>();
  const parts = output.split("\0");
  let name = parts[0];
  for (const part of parts.slice(1)) {
    const block = /^((?: {2}[a-z]+: [^\n]*\n)+)([\s\S]*)$/.exec(part);
    const mtime = / {2}mtime: (\d+):(\d+)\n/.exec(block?.[1] ?? ""), size = / {2}size: (\d+)\b/.exec(block?.[1] ?? "");
    // Without a baseline an edit and a fresh checkout look the same, so the listing is unusable.
    if (!block || !mtime || !size) throw new Error("unexpected index listing");
    entries.set(name, { sec: BigInt(mtime[1]), nsec: BigInt(mtime[2]), size: BigInt(size[1]) });
    name = block[2];
  }
  return entries;
}

// Optional measured source: relative names of files edited in one managed worktree within the last
// five minutes. A tracked file counts when its stat differs from the index baseline, or when it is
// staged or was just committed here, so a checkout, pull or rebase alone lists nothing. The owner,
// directory and registration must all match the record. It runs no fetch, never refreshes or writes
// the index, does not recurse into submodules and reads no file contents. Reviews, research and
// other non-worker threads are not listed.
export function listActiveChanges(thread: ThreadRecord, { authorized, at = Date.now(), timeoutMs = 2000 }: ListerOptions): ChangeSet | null {
  const copy = thread.working_copy, launch = thread.launch?.id;
  if (authorized !== true || !copy || !launch || !uuid.test(launch) || !isOpen(thread) || threadRole(thread) !== "worker") return null;
  if (copy.owner !== thread.id || copy.phase !== "ready" || !copy.identity || copy.machine) return null;
  try {
    const { path, identity } = copy;
    // A .git directory belongs to a main checkout, never to a managed worktree.
    if (!registeredWorktree(copy) || !lstatSync(join(path, ".git")).isFile()) return null;
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, HOME: process.env.HOME, GIT_DIR: identity.git_dir, GIT_WORK_TREE: path, GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_CEILING_DIRECTORIES: dirname(path), GIT_CONFIG_NOSYSTEM: "1",
    };
    const deadline = Date.now() + bounded(timeoutMs, 2000, 2000);
    const git = (...args: string[]): string => {
      const result = spawnSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "log.showSignature=false", ...args], {
        cwd: path, env, encoding: "utf8", timeout: Math.max(1, deadline - Date.now()), killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
      });
      if (result.status !== 0 || result.error) throw result.error ?? new Error("Git listing failed");
      return result.stdout;
    };
    const names = (output: string) => output.split("\0").filter(Boolean);
    const baseline = checkedOut(git("ls-files", "-z", "--cached", "--debug"));
    // Staging and committing refresh the index entry. Only names are compared: no renames, no blobs.
    const recorded = new Set([
      ...names(git("diff-index", "-z", "--cached", "--name-only", "--no-renames", "--ignore-submodules=all", "HEAD")),
      ...names(git("log", "-z", "--walk-reflogs", "--grep-reflog=^commit", `--since=${new Date(at - FRESH).toISOString()}`,
        "--name-only", "--no-renames", "--ignore-submodules=all", "--format=", "HEAD")),
    ]);
    const files = new Set<string>();
    const recent = (name: string) => {
      const stat = lstatSync(join(path, name), { bigint: true, throwIfNoEntry: false });
      return stat?.isFile() && Number(stat.mtimeMs) >= at - FRESH && Number(stat.mtimeMs) <= at + MIN ? stat : undefined;
    };
    for (const [name, entry] of baseline) {
      if (!relative(name) || !handWritten(name)) continue;
      const stat = recent(name);
      // Indexes store the size modulo 2^32, and nanoseconds may be zero when Git lacks them.
      if (stat && (recorded.has(name) || stat.size % 2n ** 32n !== entry.size || stat.mtimeNs / 1_000_000_000n !== entry.sec
        || (entry.nsec !== 0n && stat.mtimeNs % 1_000_000_000n !== entry.nsec))) files.add(name);
    }
    for (const name of names(git("ls-files", "-z", "--others", "--exclude-standard"))) {
      if (relative(name) && handWritten(name) && recent(name)) files.add(name);
    }
    return { thread_id: thread.id, launch_id: launch, repo: copy.source ?? thread.repo, files: [...files].sort(), method: "measured", origin: "inventory",
      role: "worker", role_source: thread.role ? "explicit" : "inferred" };
  } catch { return null; }
}

export interface ProjectOptions { observedAt: string; previous?: readonly TelemetryEvent[] }

type Change = TelemetryEvent<"change.observed">;

// One batch per thread, launch and method. Chunks carry at most 64 IDs. An unchanged set is
// re-sent only before it expires, and an empty batch reports that a known set was cleared.
export async function projectChanges(slug: string, changes: readonly ObservedChange[], { observedAt, previous = [] }: ProjectOptions): Promise<TelemetryEvent[]> {
  const codec = await loadCodec();
  if (!codec.isUtc(observedAt)) throw new TypeError("Invalid observation time");
  const at = Date.parse(observedAt);
  const sink = collector(codec, slug, previous);
  const last = new Map<string, { observed: string; expires: string; ids: Set<string> }>();
  const batches = new Map<string, { observed: string; expires: string; ids: Set<string> }>();
  for (const event of previous) {
    if (event.project !== slug || event.event !== "change.observed") continue;
    const { payload } = event as Change;
    const stream = [event.thread_id, event.launch_id, payload.method].join(" ");
    const entry = batches.get(stream + " " + payload.batch_id) ?? { observed: event.observed_at, expires: payload.expires_at, ids: new Set() };
    for (const id of payload.file_ids) entry.ids.add(id);
    batches.set(stream + " " + payload.batch_id, entry);
    const current = last.get(stream);
    if (!current || current.observed < entry.observed) last.set(stream, entry);
  }
  for (const change of changes) {
    if (!codec.threadPattern.test(change.thread_id) || !uuid.test(change.launch_id) || change.expires_at <= at) continue;
    const stream = [change.thread_id, change.launch_id, change.method].join(" ");
    const known = last.get(stream);
    const same = known && known.ids.size === change.file_ids.length && change.file_ids.every(id => known.ids.has(id));
    if ((same && Date.parse(known.expires) - at > MIN) || (!known && !change.file_ids.length)
      || (known && !known.ids.size && !change.file_ids.length)) continue;
    const expires_at = new Date(Math.min(change.expires_at, at + FRESH)).toISOString();
    const batch_id = sha256(codec.canonicalJson([change.thread_id, change.launch_id, change.method, change.repo_id, observedAt, change.file_ids]));
    const chunks = Math.max(1, Math.ceil(change.file_ids.length / CHUNK));
    for (let chunk = 0; chunk < chunks; chunk++) {
      const file_ids = change.file_ids.slice(chunk * CHUNK, (chunk + 1) * CHUNK);
      sink.add({
        ...baseFields(slug, observedAt, change.origin), thread_id: change.thread_id, launch_id: change.launch_id, role: change.role,
        role_source: change.role ? change.role_source : "unknown", outcome: "ok", quality: change.coverage < 1 ? "partial" : "derived",
        event: "change.observed", payload: {
          scope_digest: sha256(codec.canonicalJson([batch_id, change.repo_id, change.method, chunk])), batch_id, chunk, chunks,
          file_ids, method: change.method, expires_at,
        },
      } as TelemetryFact<"change.observed">);
    }
    last.set(stream, { observed: observedAt, expires: expires_at, ids: new Set(change.file_ids) });
  }
  return sink.events;
}

export interface HotspotState {
  /**
   * The continuous run of each pair, up to its last counted sample. since is null after a valid
   * sample without co-activity. sampled and launches hold one entry per side.
   */
  pairs: Record<string, {
    since: number | null; last: number; sampled: number[]; launches: (string | undefined)[];
    threads: [string, string]; repo_id: string; file_id: string;
  }>;
  alerts: Record<string, AlertState>;
}

export interface Hotspot {
  subject: string;
  file_id: string;
  threads: [string, string];
  kind: "activity" | "scope";
  sustained_ms: number;
}

export interface DetectOptions {
  observedAt: string;
  changes: readonly ObservedChange[];
  /** Current thread records, to confirm role, suspension and working state. */
  threads: readonly ThreadRecord[];
  state?: HotspotState;
  previous?: readonly TelemetryEvent[];
}

// A worker that is open, not deferred and currently working. Reviews, research and other views
// of the same thread never form a pair.
const working = (thread: ThreadRecord) => isOpen(thread) && !isDeferred(thread) && threadRole(thread) === "worker" && thread.last_group === "working";

export async function detectHotspots(slug: string, options: DetectOptions): Promise<{ events: TelemetryEvent[]; state: HotspotState; hotspots: Hotspot[] }> {
  const { observedAt, changes, threads, previous = [] } = options;
  const codec = await loadCodec();
  if (!codec.isUtc(observedAt)) throw new TypeError("Invalid observation time");
  const at = Date.parse(observedAt);
  const state: HotspotState = structuredClone(options.state ?? { pairs: {}, alerts: {} });
  const sink = collector(codec, slug, previous);
  const stepper = alertStepper(codec, baseFields(slug, observedAt, "watcher"), state.alerts, sink.add);
  const eligible = new Set(threads.filter(working).map(({ id }) => id));
  const launches = new Map(threads.map(thread => [thread.id, thread.launch?.id]));
  // Unexpired observations of each thread's current launch only. An interrupted or replaced launch
  // never carries its activity over. Views of one thread merge into that thread.
  // A source's latest list supersedes its earlier ones, so an emptied list ends the activity at once.
  const latest = new Map<string, ObservedChange[]>();
  const current = changes.filter(change => change.expires_at > at && change.observed_at <= at && launches.get(change.thread_id) === change.launch_id);
  for (const change of current) {
    const source = [change.thread_id, change.method, change.origin, change.repo_id].join(" ");
    const known = latest.get(source);
    if (!known || known[0].observed_at < change.observed_at) latest.set(source, [change]);
    else if (known[0].observed_at === change.observed_at) known.push(change);
  }
  const fresh = [...latest.values()].flat();
  const observed = new Map<string, number>();
  for (const { method, thread_id, observed_at } of fresh) {
    if (method === "measured") observed.set(thread_id, Math.max(observed_at, observed.get(thread_id) ?? 0));
  }
  const touched = { measured: new Map<string, Set<string>>(), planned: new Map<string, Set<string>>() };
  for (const change of fresh) {
    if (!eligible.has(change.thread_id)) continue;
    // An active edit also counts as scope, so it can overlap another worker's planned scope.
    for (const file of change.file_ids) {
      const key = change.repo_id + " " + file;
      for (const method of change.method === "measured" ? ["measured", "planned"] as const : ["planned"] as const) {
        const owners = touched[method].get(key) ?? new Set();
        owners.add(change.thread_id);
        touched[method].set(key, owners);
      }
    }
  }
  const pairsOf = (owners: Set<string>) => {
    const sorted = [...owners].sort();
    return sorted.flatMap((a, i) => sorted.slice(i + 1).map(b => [a, b] as [string, string]));
  };
  const launchesOf = (pair: [string, string]) => pair.map(thread => launches.get(thread));
  // When each side was last sampled. A plan, or a thread that stopped working, is current at every scan.
  const sampledAt = (pair: [string, string], kind: string) =>
    pair.map(thread => kind === "activity" && eligible.has(thread) ? observed.get(thread) ?? 0 : at);
  type Run = HotspotState["pairs"][string];
  // One side's earlier list read again is no new sample of the pair, so the pair freezes.
  const repeated = (run: Run, sampled: number[]) => at >= run.last && sampled.some((time, i) => time <= run.sampled[i]);
  // A new launch or a missed sample on either side, a sleep or a clock step back breaks continuity.
  const interrupted = (run: Run, sampled: number[]) => at < run.last || at - run.last > GAP
    || sampled.some((time, i) => time - run.sampled[i] > GAP) || launchesOf(run.threads).some((launch, i) => launch !== run.launches[i]);
  // One side is enough to end co-activity: it stopped working, or a complete list newer than its last
  // counted one, even one already superseded, leaves the file out. A truncated list proves nothing
  // about a file it does not name.
  const cleared = (run: Run) => run.threads.some((thread, i) => {
    if (!eligible.has(thread)) return true;
    const lists = current.filter(change => change.method === "measured" && change.thread_id === thread
      && change.repo_id === run.repo_id && change.observed_at > run.sampled[i]);
    return lists.some(({ observed_at }) => !lists.some(list => list.observed_at === observed_at
      && (list.coverage < 1 || list.file_ids.includes(run.file_id))));
  });
  // That restarts the run and the counts towards a warning. Recovering an open one still takes new
  // samples from both sides.
  const clear = (run: Run, subject: string) => {
    run.since = null;
    const phase = stepper.get("W05", subject, "activity")?.phase;
    if (phase !== "open" && phase !== "escalated") stepper.step("W05", subject, "activity", { level: null, sample: observedAt, at });
  };
  const hotspots: Hotspot[] = [];
  const active = new Set<string>();
  for (const [kind, map] of [["activity", touched.measured], ["scope", touched.planned]] as const) {
    for (const [key, owners] of map) {
      const [repo_id, file_id] = key.split(" ");
      for (const pair of pairsOf(owners)) {
        // Measured co-activity outranks an overlap of planned scope for the same pair.
        if (kind === "scope" && touched.measured.get(key)?.has(pair[0]) && touched.measured.get(key)?.has(pair[1])) continue;
        const subject = sha256(codec.canonicalJson(["W05", slug, repo_id, file_id, ...pair]));
        const id = subject + " " + kind;
        active.add(id);
        const run = state.pairs[id], sampled = sampledAt(pair, kind);
        const left = !!run && kind === "activity" && cleared(run);
        if (run && repeated(run, sampled)) {
          if (left) clear(run, subject);
          hotspots.push({ subject, file_id, threads: pair, kind, sustained_ms: run.last - (run.since ?? run.last) });
          continue;
        }
        const restart = !!run && (left || interrupted(run, sampled));
        const since = run && run.since !== null && !restart ? run.since : at;
        state.pairs[id] = { since, last: at, sampled, launches: launchesOf(pair), threads: pair, repo_id, file_id };
        const sustained = at - since;
        hotspots.push({ subject, file_id, threads: pair, kind, sustained_ms: sustained });
        // Only sustained measured activity warns. A scope overlap stays a local notice. Activity
        // that resumed but is not yet sustained is no all-clear either.
        const level = kind === "activity" ? (sustained >= SUSTAIN ? "warning" : "hold") : "info";
        stepper.step("W05", subject, kind, { level, sample: observedAt, at, restart }, kind === "activity" ? ["local", "inbox"] : ["local"]);
      }
    }
  }
  // A pair no longer co-active clears only on valid data, and that valid sample also ends the
  // continuous run. A lost observation freezes both the alert and the run.
  for (const [id, run] of Object.entries(state.pairs)) {
    if (active.has(id)) continue;
    const [subject, kind] = id.split(" ");
    const map = kind === "activity" ? touched.measured : touched.planned;
    const unlisted = (thread: string) => !map.get(run.repo_id + " " + run.file_id)?.has(thread) && fresh.some(change =>
      change.thread_id === thread && change.coverage < 1 && (kind === "scope" || change.method === "measured"));
    const valid = run.threads.every(thread => !eligible.has(thread) || (kind === "scope" || observed.has(thread)) && !unlisted(thread));
    const sampled = sampledAt(run.threads, kind);
    if (!valid || repeated(run, sampled)) {
      if (kind === "activity" && cleared(run)) clear(run, subject);
      continue;
    }
    const alert = stepper.step("W05", subject, kind as Hotspot["kind"], { level: null, sample: observedAt, at, restart: interrupted(run, sampled) });
    if (alert.phase === "normal") delete state.pairs[id];
    else Object.assign(run, { since: null, last: at, sampled, launches: launchesOf(run.threads) });
  }
  return { events: sink.events, state, hotspots };
}
