// Historical inputs only. Never call a TP query that can reconcile state, probe a
// frontend or acquire a business lock. Keep raw bytes local to the file being read.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { sha256 } from "../lib.ts";
import { Project, SCHEMA_VERSION } from "../project.ts";
import { bootstrapFile, type PromptRecord } from "../prompt-queue.ts";
import { runIdPattern } from "../runs.ts";
import { assertDirectory, idPattern, pathExists } from "../thread-records.ts";
import { canonicalJson, isUtc, threadPattern, type TelemetryEvent } from "../telemetry/codec.ts";
import { identity, readRegular } from "../telemetry/segments.ts";
import type { CoordinatorRecord, LaunchConfig, LaunchRecord, RuntimeRecord, ThreadRecord } from "../types.ts";
import { scanLaunches } from "./launch.ts";
import { observation } from "./health.ts";
import { authorView, familyOf, finish, identity as who, prEvents, prTarget, reviewerView, route } from "./pr.ts";
import { launchBinder, reviewEvents, type LaunchModel, type ModelBinder } from "./review.ts";

export interface Window { through: string; asOf: string }
export type Counts = Record<string, number>;
export function count(counts: Counts, key: string) { counts[key] = (counts[key] ?? 0) + 1; }
export const ordinal = (id: string) => Number(id.slice(2));
export const digestPattern = /^[a-f0-9]{64}$/;

const stamp = (st: fs.Stats) => [identity(st), st.size, st.mtimeMs, st.ctimeMs].join(":");
class Changed extends Error {}
type Changes = Map<string, "retry" | "unstable">;

// A second pass over the same byte range also detects in-place edits when size
// and timestamps are unchanged. The pathname must still name the opened inode.
function stable<T>(path: string, project: (fd: number, size: number) => { data: T; digest: string }) {
  return readRegular(path, (fd, st) => {
    const { data, digest } = project(fd, st.size);
    const check = createHash("sha256");
    const block = Buffer.allocUnsafe(Math.min(st.size, 64 * 1024));
    for (let offset = 0; offset < st.size;) {
      const n = fs.readSync(fd, block, 0, Math.min(block.length, st.size - offset), offset);
      if (!n) throw new Changed();
      check.update(block.subarray(0, n));
      offset += n;
    }
    const after = pathExists(path);
    if (!after?.isFile() || after.nlink !== 1 || stamp(after) !== stamp(st) || stamp(fs.fstatSync(fd)) !== stamp(st)
      || check.digest("hex") !== digest) throw new Changed();
    return { data, digest, stamp: stamp(st) };
  });
}

function contents(fd: number, size: number) {
  const data = fs.readFileSync(fd);
  if (data.length !== size) throw new Changed();
  return { data, digest: sha256(data) };
}

function supported(record: unknown): boolean {
  if (!record || typeof record !== "object" || Array.isArray(record)) return false;
  return !("schemaVersion" in record) || record.schemaVersion === 1 || record.schemaVersion === SCHEMA_VERSION;
}

class Inputs {
  readonly project: Project;
  readonly sources: Counts = {};
  readonly bad: Counts = {};
  readonly excluded: Counts = {};
  readonly eligible = { threads: 0, reports: 0, launches: 0 };
  readonly entries: [string, string, string][] = [];
  readonly stamps = new Map<string, string | undefined>();
  readonly changes: Changes;
  readonly registry?: ReturnType<Project["read"]>;

  constructor(project: Project, changes: Changes) {
    this.project = project;
    this.changes = changes;
    // E03's registry is for redaction only. Include just the mapping that
    // affects the projection, never the instructions or other root settings.
    try {
      for (const path of [project.path("PROJECT.md"), join(project.root, "config.json")]) {
        if (changes.get(path) === "unstable") throw new Changed();
        this.stamps.set(path, readRegular(path, (_, st) => stamp(st)) ?? undefined);
      }
      const { settings, profiles } = project.read();
      const allowed = [settings.thread_profiles, settings.coordinator_profiles,
        [...profiles.values()].map(p => [p.name, p.agent, p.model ?? null]).sort()];
      this.entries.push(["registry", "profiles", sha256(canonicalJson(allowed))]);
      this.registry = { settings, profiles, instructions: "" };
    } catch (error) { count(this.bad, error instanceof Changed ? "unstable" : "registry"); }
  }

  // Reads and the E03 join share one retry per path across all scans.
  retry(path: string) {
    const first = !this.changes.has(path);
    this.changes.set(path, first ? "retry" : "unstable");
    return first;
  }

  changed() {
    const changed = new Set<string>();
    for (const [path, before] of this.stamps) {
      try {
        const st = pathExists(path);
        if ((st && stamp(st)) !== before) changed.add(path);
      } catch { changed.add(path); }
    }
    return changed;
  }

  names(dir: string) {
    const path = this.project.path(dir);
    try {
      if (!pathExists(path)) return [];
      assertDirectory(path);
      return fs.readdirSync(path).sort();
    } catch {
      count(this.bad, "unsafe");
      this.entries.push(["directory", dir, sha256("unsafe")]);
      return [];
    }
  }

  projectFile<T>(source: string, file: string, project: (fd: number, size: number) => { data: T; digest: string }, required = false) {
    const path = this.project.path(file);
    for (;;) {
      let before: fs.Stats | undefined;
      try {
        if (this.changes.get(path) === "unstable") throw new Changed();
        before = pathExists(path);
        const fileData = stable(path, project);
        if (!fileData) {
          if (this.changes.has(path) || before) throw new Changed();
          this.stamps.set(path, undefined);
          if (required) count(this.bad, "missing");
          return;
        }
        if (!before || stamp(before) !== fileData.stamp) throw new Changed();
        // A stable projection may establish that the file is outside the window.
        if (fileData.data === undefined) return;
        count(this.sources, source);
        this.entries.push([source, file, fileData.digest]);
        this.stamps.set(path, fileData.stamp);
        return fileData.data;
      } catch (error) {
        let drift = error instanceof Changed;
        if (!drift && before?.isFile()) {
          try { drift = stamp(before) !== stamp(fs.lstatSync(path)); }
          catch { drift = true; }
        }
        if (drift && this.retry(path)) continue;
        const kind = drift ? "unstable" : "unsafe";
        count(this.bad, kind);
        this.entries.push([source, file, sha256(kind)]);
        return;
      }
    }
  }

  json<T extends object>(source: string, file: string, required = false, exclude?: (record: T) => boolean): T | undefined {
    const result = this.projectFile<T | "invalid_json" | "schema" | undefined>(source, file, (fd, size) => {
      const { data, digest } = contents(fd, size);
      let record: T;
      try { record = JSON.parse(data.toString("utf8")); }
      catch { return { data: "invalid_json", digest }; }
      if (!supported(record)) return { data: "schema", digest };
      return { data: exclude?.(record) ? undefined : record, digest };
    }, required);
    if (typeof result === "string") { count(this.bad, result); return; }
    return result;
  }
}

function threadsOf(input: Inputs, { through, asOf }: Window) {
  const threads = new Map<string, ThreadRecord>();
  for (const name of input.names("threads")) {
    const id = name.slice(0, -5);
    if (!name.endsWith(".json") || !idPattern.test(id) || !threadPattern.test(id) || !ordinal(id) || ordinal(id) > ordinal(through)) continue;
    input.eligible.threads++;
    const thread = input.json<ThreadRecord>("threads", "threads/" + name, true);
    if (!thread) continue;
    if (thread.id !== id) { count(input.bad, "identity"); continue; }
    if (!isUtc(thread.created)) count(input.bad, "invalid_time");
    else if (thread.created > asOf) { input.eligible.threads--; count(input.excluded, "after_cutoff"); continue; }
    // Retain only joining fields. Never accumulate briefs, activity, working
    // copies, paths, error details or PR follow-up messages in the index.
    const { role, kind, status, created, updated, archived_at, resolved_reason, profile, fingerprint, request_id,
      pr, pr_summary, pr_unknown, pr_sequence, merged_at, reviewed_pr, reviews, launch } = thread;
    const { provider } = route(thread.agent_settings?.agent, null);
    threads.set(id, { id, role, kind, status, created, updated, archived_at, resolved_reason,
      agent_settings: !launch && provider ? { agent: provider } : undefined,
      profile: typeof profile === "string" ? profile : undefined, fingerprint, request_id,
      pr, pr_summary: pr_summary && { state: pr_summary.state, head_oid: pr_summary.head_oid }, pr_unknown, pr_sequence, merged_at,
      reviewed_pr, reviews, launch: launch && { id: launch.id, ui: launch.ui, at: launch.at, confirmed: launch.confirmed } } as ThreadRecord);
  }
  return threads;
}

function resolved(record: TelemetryEvent<"thread.recorded">, thread: ThreadRecord, input: Inputs) {
  if (thread.status !== "resolved") return;
  const ts = thread.archived_at, reason = thread.resolved_reason;
  if (!isUtc(ts) || !reason) { count(input.excluded, "incomplete_resolution"); return; }
  if (ts > record.observed_at) { count(input.excluded, "after_cutoff"); return; }
  if (record.ts && ts < record.ts) { count(input.bad, "invalid_time"); return; }
  return finish({ ...record, ts, time_quality: "source", event: "thread.resolved", outcome: "resolved",
    missing: record.missing.filter(field => field !== "ts"),
    payload: { reason: reason === "manual" || reason === "merged" || reason === "reviewed PR merged" || reason === "auto" ? reason : "unknown",
      approval_id: null } });
}

// Parse one ACP frame at a time. Only transport boundaries and the first
// provable start survive. No line, RPC ID, message or session enters the index.
function transcript(fd: number, size: number) {
  const hash = createHash("sha256"), block = Buffer.allocUnsafe(64 * 1024);
  const data = { start: null as string | null, prefix: false, tail: false, invalid: 0 };
  let pending = "", previous = 0;
  const decoder = new TextDecoder();
  for (let offset = 0; offset < size;) {
    const n = fs.readSync(fd, block, 0, Math.min(size - offset, block.length), offset);
    if (!n) throw new Changed();
    offset += n;
    const chunk = block.subarray(0, n);
    hash.update(chunk);
    const lines = (pending + decoder.decode(chunk, { stream: offset < size })).split("\n");
    pending = lines.pop()!;
    for (const line of lines) {
      try {
        const frame = JSON.parse(line);
        if (!supported(frame) || !Number.isSafeInteger(frame.seq) || frame.seq <= previous
          || !isUtc(frame.at) || !["in", "out"].includes(frame.direction)) throw new Error();
        if (frame.seq !== previous + 1) data.prefix = true;
        if (frame.seq === 1 && !data.invalid) data.start = frame.at;
        previous = frame.seq;
      } catch { data.invalid++; }
    }
  }
  data.tail = !!pending;
  return { data, digest: hash.digest("hex") };
}

type Threads = Map<string, ThreadRecord>;
type Config = LaunchConfig & { binding?: { thread?: string; coordinator?: string; project?: string; fingerprint?: string; request_id?: string } };
type Owner = { thread: string | null; launch: LaunchRecord };
type Receipt = {
  owner: string; delivery: string; at: number; accepted: string | null; launch: string | null;
  steer: boolean | null; duration: number | null;
};

function receipts(input: Inputs, dir: string, owner: string, current: LaunchRecord | undefined, asOf: string,
  accepted: Map<string, Receipt | null>) {
  for (const file of input.names(dir + "/sent")) {
    if (file === bootstrapFile || !/^[a-f0-9]{64}\.json$/.test(file)) continue;
    const receipt = input.json<PromptRecord>("sent", join(dir, "sent", file), true);
    if (!receipt) continue;
    const { at, accepted_at: time, state, key, steer } = receipt;
    const delivery = file.slice(0, -5);
    if (!Number.isSafeInteger(at) || at < 0 || (state !== undefined && state !== "accepted")
      || (steer !== undefined && typeof steer !== "boolean")
      || (key !== undefined && (typeof key !== "string" || sha256(key) !== delivery))) {
      count(input.bad, "invalid_receipt");
      continue;
    }
    if (time !== undefined && !isUtc(time)) { count(input.bad, "invalid_time"); continue; }
    if (at > Date.parse(asOf) || (time && time > asOf)) { count(input.excluded, "after_cutoff"); continue; }
    // A legacy sent file proves delivery but not which launch accepted a carried copy.
    const launch = time && current && isUtc(current.at) && time >= current.at ? current.id : null;
    const end = receipt.completed?.at;
    const duration = time && isUtc(end) && end <= asOf && end >= time ? Date.parse(end) - Date.parse(time) : null;
    const id = canonicalJson([owner, delivery, at]);
    const prior = accepted.get(id);
    if (prior === null) continue;
    if (!prior) {
      accepted.set(id, { owner, delivery, at, accepted: time ?? null, launch, steer: steer ?? (state ? false : null), duration });
    } else if ((time && prior.accepted && time !== prior.accepted) || (steer !== undefined && prior.steer !== null && steer !== prior.steer)
      || (duration !== null && prior.duration !== null && duration !== prior.duration)) {
      count(input.excluded, "conflicting_receipt");
      accepted.set(id, null);
    } else {
      if (prior.launch !== launch) prior.launch = null;
      prior.accepted ??= time ?? null;
      prior.duration ??= duration;
      prior.steer ??= steer ?? null;
      count(input.excluded, "duplicate_receipt");
    }
  }
}

function inventory(input: Inputs, threads: Threads, { through, asOf }: Window) {
  const owners = new Map<string, Owner>();
  const models = new Map<string, LaunchModel[]>();
  const accepted = new Map<string, Receipt | null>();
  const bound = new Set<string>(), late = new Set<string>(), excludedRuntime = new Set<string>();
  const coordinator = input.json<CoordinatorRecord>("coordinator", ".state/coordinator.json");
  function assign(thread: string | null, launch?: LaunchRecord | null) {
    if (!launch) return;
    if (typeof launch.id !== "string" || !runIdPattern.test(launch.id)) { count(input.bad, "identity"); return; }
    if (owners.has(launch.id)) { count(input.bad, "ambiguous_owner"); late.add(launch.id); return; }
    owners.set(launch.id, { thread, launch });
    if (isUtc(launch.at) && launch.at > asOf) { count(input.excluded, "after_cutoff"); late.add(launch.id); }
    else if (launch.at && !isUtc(launch.at)) count(input.bad, "invalid_time");
  }
  for (const thread of threads.values()) assign(thread.id, thread.launch);
  assign(null, coordinator?.launch);

  for (const folder of ["runs", "panes"]) {
    for (const id of input.names(".state/" + folder)) {
      if (!runIdPattern.test(id) || late.has(id)) continue;
      const dir = join(".state", folder, id), current = owners.get(id), run = folder === "runs";
      if (current && (current.launch.ui === "run") !== run) continue;
      const matches = (config: Config) => config.id === id && (config.executor === "run") === run
        && (!config.project || config.project === input.project.slug)
        && (!config.binding?.project || config.binding.project === input.project.slug);
      const config = input.json<Config>(folder, dir + "/launch.json", true, record => {
        const owner = record.binding?.thread;
        return !current && matches(record) && !record.binding?.coordinator
          && typeof owner === "string" && threadPattern.test(owner) && ordinal(owner) > ordinal(through);
      });
      if (!config) continue;
      const binding = config.binding;
      const owner = current ? current.thread : binding?.thread;
      const thread = owner && threads.get(owner);
      const legacy = !run && current && !binding;
      if (!matches(config)
        || (!legacy && !(thread ? binding?.thread === owner && !binding?.coordinator
          && (!binding?.request_id || binding.request_id === thread.request_id)
          && (!binding?.fingerprint || binding.fingerprint === thread.fingerprint)
          : current && owner === null && !binding?.thread && binding?.coordinator === input.project.slug))) {
        count(input.excluded, "unbound");
        continue;
      }
      bound.add(id);
      const runtime = input.json<RuntimeRecord>("runtime", dir + "/runtime.json");
      if (runtime?.at && !isUtc(runtime.at)) count(input.bad, "invalid_time");
      const runtimePath = input.project.path(dir, "runtime.json");
      if ((!runtime && (!input.stamps.has(runtimePath) || input.stamps.get(runtimePath))) || (isUtc(runtime?.at) && runtime.at > asOf)) {
        excludedRuntime.add(id);
      }
      if (current) for (const name of ["started", "shutdown.json", "shutdown-accepted.json"]) {
        input.projectFile("markers", dir + "/" + name, contents);
      }
      const stream = input.projectFile("transcripts", dir + "/events.jsonl", transcript);
      if (stream?.prefix) count(input.excluded, "truncated_prefix");
      if (stream?.tail) count(input.bad, "truncated_tail");
      if (stream?.invalid) input.bad.invalid_line = (input.bad.invalid_line ?? 0) + stream.invalid;
      if (stream?.start && stream.start > asOf) { late.add(id); count(input.excluded, "after_cutoff"); continue; }
      if (!thread) continue;
      const actual = !excludedRuntime.has(id) && runtime?.session_config?.model;
      const { provider, model } = route(config.profile, actual || config.model);
      const family = familyOf(provider, model);
      const own = models.get(thread.id) ?? [];
      own.push({ provider, model: family ? model : null, family, verified: !!actual && !!family, start: stream?.start ?? null });
      models.set(thread.id, own);
      receipts(input, dir, thread.id, current?.launch, asOf, accepted);
    }
  }
  for (const id of owners.keys()) {
    if (late.has(id)) continue;
    input.eligible.launches++;
    if (!bound.has(id)) count(input.excluded, "censored_launch");
  }
  return { owners, models, accepted, bound, late, excludedRuntime };
}

async function launches(input: Inputs, threads: Threads, asOf: string, events: TelemetryEvent[], runs: ReturnType<typeof inventory>) {
  const project = input.project;
  const { owners, models, accepted, bound, late, excludedRuntime } = runs;
  // E03 enumerates all thread names. Only allow it to load owners in this window.
  const scoped = new class extends Project {
    override read() {
      if (!input.registry) throw new Error();
      return input.registry;
    }
    override path(...parts: string[]) {
      if (parts[0] === "threads" && parts[1] && !threads.has(parts[1].slice(0, -5))) throw new Error();
      if (parts[0] === ".state" && parts[2] && late.has(parts[2])) throw new Error();
      return super.path(...parts);
    }
  }(project.root, project.slug);
  const observed = await scanLaunches(scoped, { backfilled: true, observedAt: asOf }).catch(() => {
    count(input.excluded, "inaccessible_launch_scope");
    return [];
  });
  const recorded = new Set<string>();
  const prompted = new Map<string, TelemetryEvent<"thread.prompted">>();
  for (const event of observed) {
    if (event.event === "thread.recorded") {
      recorded.add(event.thread_id);
      events.push(event);
      const end = resolved(event, threads.get(event.thread_id)!, input);
      if (end) events.push(end);
      continue;
    }
    if (event.event === "thread.prompted") {
      prompted.set(canonicalJson([event.thread_id, event.payload.delivery_id, event.payload.at_ms]), event);
      continue;
    }
    const id = event.launch_id;
    if (!id || late.has(id) || owners.get(id)?.thread !== event.thread_id) continue;
    if (!bound.has(id) && !(event.event === "launch.observed" && event.payload.stage === "unconfirmed")) continue;
    if (event.event === "coordinator.turn" && !event.ts) { count(input.excluded, "undated_turn"); continue; }
    if (excludedRuntime.has(id)) {
      if (event.event === "coordinator.turn" || (event.event === "launch.observed" && ["opened", "exited"].includes(event.payload.stage))) continue;
      event.model = null;
      if (!event.missing.includes("model")) event.missing = [...event.missing, "model"];
    }
    // A retained predecessor makes the current cold observation ambiguous.
    if (event.event === "thread.started" && models.get(event.thread_id)?.length !== 1) {
      count(input.excluded, "unknown_initial_launch");
      continue;
    }
    events.push(event);
  }
  // A missing profile registry or an unsafe runs/ must not hide independently
  // committed thread records and archives. No launch evidence in this fallback.
  for (const thread of threads.values()) {
    if (recorded.has(thread.id)) continue;
    const { role, role_source, provider } = who(thread);
    const kind = ["worktree", "checkout", "tab"].includes(thread.kind) ? thread.kind : "unknown";
    const ts = isUtc(thread.created) ? thread.created : null;
    const event = finish({ ...observation(project.slug, asOf, "watcher"), event: "thread.recorded", thread_id: thread.id,
      ts, time_quality: ts ? "source" : "unknown", source: "thread", role, role_source, provider, backfilled: true, outcome: "ok",
      quality: "partial", missing: ["policy_version", "family", "profile", ...(provider ? [] : ["provider" as const]), "model", ...(ts ? [] : ["ts" as const])],
      payload: { kind } });
    events.push(event);
    if (event.event === "thread.recorded") {
      const end = resolved(event, thread, input);
      if (end) events.push(end);
    }
  }
  // A damaged runtime must not swallow an independent sent record. E03 can
  // supply a verified current launch, but old or carried copies may lack it.
  for (const [id, receipt] of accepted) {
    if (!receipt) continue;
    const { owner, delivery, at, accepted: ts, launch, steer, duration } = receipt;
    const known = prompted.get(id);
    if (known && launch && known.launch_id === launch && known.ts === ts && !excludedRuntime.has(launch)) {
      events.push({ ...known, duration_ms: duration, payload: { ...known.payload, steer } });
      continue;
    }
    const { role, role_source } = who(threads.get(owner)!);
    events.push(finish({ ...observation(project.slug, asOf, "watcher"), event: "thread.prompted", thread_id: owner,
      role, role_source, ts, time_quality: ts ? "source" : "unknown", backfilled: true, outcome: "accepted",
      source: "queue", duration_ms: duration, quality: "partial",
      missing: ["launch_id", "policy_version", "family", "profile", "provider", "model", ...(ts ? [] : ["ts" as const])],
      payload: { at_ms: at, delivery_id: delivery, steer, purpose: "unknown", review_id: null } }));
  }
}

// Queue entries and notes can corroborate links only. Never join two lists
// of mentions, or carry a line number, date-as-instant or free text onward.
class Links {
  readonly bound = new Set<string>();
  readonly unbound = new Set<string>();
  readonly ambiguous = new Set<string>();

  add(text: string, threads: Threads, note?: string) {
    for (const clause of text.split(/[\n；;。]/)) {
      const ids = new Set(clause.replace(/https?:\/\/\S+/g, "").match(/\bt-\d{4,12}\b/g) ?? []);
      if (note) ids.add(note);
      const targets = new Set<string>();
      for (const [url] of clause.matchAll(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+\b/g)) {
        const target = prTarget(url);
        if (target) targets.add(canonicalJson([target.repo, target.pr]));
      }
      const [id] = ids;
      for (const target of targets) {
        if (ids.size > 1 || targets.size > 1) this.ambiguous.add(target);
        else if (id && threads.has(id)) this.bound.add(id + "/" + target);
        else this.unbound.add(target);
      }
    }
  }
}

function binder(models: Map<string, LaunchModel[]>): ModelBinder {
  const bind = launchBinder(models);
  const unknown = { provider: null, model: null, family: null, source: null };
  return (thread, at, side) => {
    const own = models.get(thread.id);
    // launchBinder's all-agree fallback cannot prove that a later run
    // produced an earlier report. A truncated prefix cannot prove it either.
    if (!at || !own?.some(item => item.start && item.start <= at)) return unknown;
    const result = bind(thread, at, side);
    return result.source === "runtime" ? result : { ...result, family: null };
  };
}

function activity(input: Inputs, thread: ThreadRecord, threads: Threads, links: Links, models: ModelBinder,
  asOf: string, events: TelemetryEvent[]) {
  const file = "activity/" + thread.id;
  const index = input.json<{ entries: unknown[] }>("activity", file + ".json");
  if (!index) return;
  if (!Array.isArray(index.entries)) { count(input.bad, "schema"); return; }
  const versions = new Map<string, string | null>();
  for (const entry of index.entries) {
    if (!supported(entry)) { count(input.bad, "schema"); continue; }
    const { kind, at, id, text } = entry as Record<string, unknown>;
    if (isUtc(at) && at > asOf) { count(input.excluded, "after_cutoff"); continue; }
    if (kind === "note" && typeof text === "string") links.add(text, threads, thread.id);
    if (kind !== "report") continue;
    if (typeof id !== "string" || !digestPattern.test(id)) { count(input.bad, "invalid_hash"); continue; }
    const prior = versions.get(id);
    if (prior !== undefined) count(input.excluded, "duplicate_report");
    if (!isUtc(at)) {
      count(input.bad, "invalid_time");
      if (prior === undefined) versions.set(id, null);
    } else if (!prior || at < prior) versions.set(id, at);
  }
  const context = { project: input.project.slug, observedAt: asOf, threads: [...threads.values()], backfilled: true, models };
  input.eligible.reports += versions.size;
  for (const [hash, at] of versions) {
    const bytes = input.projectFile("reports", file + "/" + hash + ".md", contents, true);
    if (!bytes) continue;
    if (sha256(bytes) !== hash) { count(input.bad, "hash_mismatch"); continue; }
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      for (const event of reviewEvents(thread, { thread: thread.id, hash, at, text }, context)) {
        if (!at && event.event === "review.submitted") { count(input.excluded, "undated_review"); continue; }
        if (!at) event.quality = "partial";
        events.push(event);
      }
    } catch { count(input.bad, "invalid_report"); }
  }
}

function pullRequests(input: Inputs, thread: ThreadRecord, asOf: string, events: TelemetryEvent[]) {
  for (const view of [authorView(thread), reviewerView(thread)]) {
    if (!view) continue;
    const merged = view.evidence === "author" ? thread.merged_at : thread.reviewed_pr?.merged_at;
    const observed = view.state === "MERGED" && isUtc(merged) ? merged : null;
    if ((observed && observed > asOf) || (!observed && isUtc(thread.updated) && thread.updated > asOf)) {
      count(input.excluded, "after_cutoff");
      continue;
    }
    for (const event of prEvents(input.project.slug, null, view, asOf, true)) {
      // Ticker merged_at is a discovery time. A snapshot has no source clock.
      event.ts = observed;
      event.time_quality = observed ? "observed" : "unknown";
      if (!observed) { event.missing = [...event.missing, "ts"]; event.quality = "partial"; }
      events.push(event);
    }
  }
}

function readInputs(project: Project, window: Window, changes: Changes = new Map()) {
  assertDirectory(project.dir);
  assertDirectory(project.path(".state"));
  assertDirectory(project.path("threads"));
  const input = new Inputs(project, changes);
  const threads = threadsOf(input, window);
  const events: TelemetryEvent[] = [];
  const runs = inventory(input, threads, window);
  const models = binder(runs.models);
  const links = new Links();
  const queue = input.projectFile("queue", "agent/records/queue.md", contents);
  if (queue) links.add(queue.toString("utf8"), threads);
  for (const thread of threads.values()) {
    try { pullRequests(input, thread, window.asOf, events); }
    catch { count(input.bad, "invalid_pr"); }
    activity(input, thread, threads, links, models, window.asOf, events);
  }
  for (const event of events) {
    if (!event.profile) continue;
    const allowed = input.registry?.settings.thread_profiles;
    if (!input.registry?.profiles.has(event.profile) || (allowed?.length && !allowed.includes(event.profile))) {
      event.profile = null;
      event.missing = [...event.missing, "profile"];
    }
  }
  return { input, threads, events, runs, links, input_digest: sha256(canonicalJson(input.entries.sort())) };
}

export function inputDigest(project: Project, window: Window) {
  const { input, input_digest } = readInputs(project, window);
  return input.changed().size ? null : input_digest;
}

export async function scanSources(project: Project, window: Window) {
  // E03 re-opens owner and launch files. Check their identities across the
  // join, retry a drift once and quarantine only the moving inputs.
  const changes: Changes = new Map();
  let scan = readInputs(project, window, changes);
  for (;;) {
    await launches(scan.input, scan.threads, window.asOf, scan.events, scan.runs);
    const changed = scan.input.changed();
    if (!changed.size) break;
    for (const path of changed) scan.input.retry(path);
    scan = readInputs(project, window, changes);
  }
  const { input, events, links, input_digest } = scan;
  return { events, input_digest, sources: input.sources,
    links: { bound: links.bound.size, unbound: links.unbound.size, ambiguous: links.ambiguous.size },
    bad_records: input.bad, excluded: input.excluded, eligible: input.eligible };
}
