// W05 same-repository hotspots and the change.observed projection. Files are only ever
// compared as private-domain digests per repository; paths, contents and diffs never leave here.
import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { sha256 } from "../lib.ts";
import { isDeferred, isOpen } from "../thread-records.ts";
import { threadRole } from "../thread-role.ts";
import { alertStepper, baseFields, collector, loadCodec, privateId, type AlertState } from "./resources.ts";
import type { ThreadRecord } from "../types.ts";
import type { TelemetryEvent, TelemetryFact } from "../telemetry/codec.ts";

const MIN = 60_000;
export const MAX_FILES = 256;
const CHUNK = 64, FRESH = 5 * MIN, SUSTAIN = 3 * MIN, GAP = 2 * MIN;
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
}

export interface ObservedChange {
  thread_id: string;
  launch_id: string;
  repo_id: string;
  file_ids: string[];
  method: ChangeSet["method"];
  origin: ChangeSet["origin"];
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
    file_ids: ids.slice(0, MAX_FILES), method: set.method, origin: set.origin,
    observed_at: at, expires_at: at + FRESH, coverage: ids.length > MAX_FILES ? MAX_FILES / ids.length : 1,
  };
}

export interface ListerOptions {
  /** Off unless explicitly authorized for this project. */
  authorized: boolean;
  at?: number;
  timeoutMs?: number;
}

const idOf = (stat: { dev: bigint; ino: bigint }) => `${stat.dev}:${stat.ino}`;
const sameId = (registered: string | undefined, stat: { dev: bigint; ino: bigint } | undefined) =>
  !!registered && !!stat && registered.split(":").slice(0, 2).join(":") === idOf(stat);

// Optional measured source: relative names of recently edited files in one managed worktree.
// The owner, directory and registration must all match the record. It runs no fetch, never
// refreshes or writes the index, does not recurse into submodules and reads no file contents.
export function listActiveChanges(thread: ThreadRecord, { authorized, at = Date.now(), timeoutMs = 2000 }: ListerOptions): ChangeSet | null {
  const copy = thread.working_copy, launch = thread.launch?.id;
  if (authorized !== true || !copy || !launch || !uuid.test(launch) || !isOpen(thread)) return null;
  if (copy.owner !== thread.id || copy.phase !== "ready" || !copy.identity || copy.machine) return null;
  try {
    const { path, identity } = copy;
    if (realpathSync.native(path) !== path) return null;
    const directory = lstatSync(path, { bigint: true });
    const link = lstatSync(join(path, ".git"), { bigint: true, throwIfNoEntry: false });
    const registration = lstatSync(identity.git_dir, { bigint: true, throwIfNoEntry: false });
    // A .git directory belongs to a main checkout, never to a managed worktree.
    if (!directory.isDirectory() || !sameId(identity.directory, directory) || !link?.isFile()
      || !registration?.isDirectory() || !sameId(identity.registration, registration)) return null;
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, HOME: process.env.HOME, GIT_DIR: identity.git_dir, GIT_WORK_TREE: path, GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_CEILING_DIRECTORIES: dirname(path), GIT_CONFIG_NOSYSTEM: "1",
    };
    const result = spawnSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
      "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: path, env, encoding: "buffer", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
    });
    if (result.status !== 0 || result.error) return null;
    const files: string[] = [];
    for (const name of new Set(result.stdout.toString("utf8").split("\0"))) {
      if (!relative(name) || !handWritten(name)) continue;
      // Metadata only: a regular file edited in the last five minutes.
      const stat = lstatSync(join(path, name), { throwIfNoEntry: false });
      if (stat?.isFile() && stat.mtimeMs >= at - FRESH && stat.mtimeMs <= at + MIN) files.push(name);
    }
    return { thread_id: thread.id, launch_id: launch, repo: copy.source ?? thread.repo, files, method: "measured", origin: "inventory" };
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
        ...baseFields(slug, observedAt, change.origin), thread_id: change.thread_id, launch_id: change.launch_id, role: "worker",
        role_source: "explicit", outcome: "ok", quality: change.coverage < 1 ? "partial" : "derived",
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
  pairs: Record<string, { since: number; last: number; threads: [string, string] }>;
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
  // Unexpired observations only. Other launches or views of one thread merge into that thread.
  const fresh = changes.filter(change => change.expires_at > at && change.observed_at <= at);
  const observed = new Set(fresh.filter(change => change.method === "measured").map(change => change.thread_id));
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
        const run = state.pairs[id];
        const since = run && at - run.last <= GAP ? run.since : at;
        state.pairs[id] = { since, last: at, threads: pair };
        const sustained = at - since;
        hotspots.push({ subject, file_id, threads: pair, kind, sustained_ms: sustained });
        // Only sustained measured activity warns. A scope overlap stays a local notice.
        const level = kind === "activity" ? (sustained >= SUSTAIN ? "warning" : null) : "info";
        stepper.step("W05", subject, kind, { level, sample: observedAt, at }, kind === "activity" ? ["local", "inbox"] : ["local"]);
      }
    }
  }
  // A pair no longer co-active clears only on valid data: a lost observation freezes it.
  for (const [id, run] of Object.entries(state.pairs)) {
    if (active.has(id)) continue;
    const [subject, kind] = id.split(" ");
    const valid = kind === "scope" || run.threads.every(thread => !eligible.has(thread) || observed.has(thread));
    stepper.step("W05", subject, kind, valid ? { level: null, sample: observedAt, at } : null);
    const alert = state.alerts[sha256(codec.canonicalJson([slug, "W05", subject, kind]))];
    if (at - run.last > 60 * MIN && alert?.phase === "normal") delete state.pairs[id];
  }
  return { events: sink.events, state, hotspots };
}
