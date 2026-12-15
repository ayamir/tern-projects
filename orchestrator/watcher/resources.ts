// W07 residue inventory, W08 quota observation and the alert steps that W05, W07 and W08 share.
// Every function projects facts that are already on disk or passed in. None of them writes,
// removes or previews a cleanup, or contacts a provider unless the caller passes a sampler.
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { readJson, sha256 } from "../lib.ts";
import { candidateQuota, quotaPool, windowShape, type QuotaCandidate, type QuotaSnapshot, type QuotaSubscription } from "../quota.ts";
import { scratchPath } from "../reclamation.ts";
import { isOpen, list } from "../thread-records.ts";
import type { GcReport } from "../gc.ts";
import type { Project } from "../project.ts";
import type { DirectoryCleanup, ThreadRecord } from "../types.ts";
import type { CommonFields, TelemetryEvent, TelemetryFact } from "../telemetry/codec.ts";

const MIN = 60_000, HOUR = 60 * MIN, GiB = 1024 ** 3;
export type Codec = typeof import("../telemetry/codec.ts");
export type Fields = Omit<CommonFields, "event" | "event_id">;
export type Severity = "info" | "warning" | "critical";
type Channel = "local" | "inbox" | "lark";
type Rule = "W05" | "W07" | "W08";

// The codec compiles the schema on load. Keep it off the TP command path.
export const loadCodec = (): Promise<Codec> => import("../telemetry/codec.ts");

// ---------------------------------------------------------------------------------------------
// Shared projection helpers
// ---------------------------------------------------------------------------------------------

export function baseFields(slug: string, observedAt: string, source: CommonFields["source"]): Fields {
  return {
    schema_version: 1, project: slug, observed_at: observedAt, ts: observedAt, time_quality: "observed", backfilled: false, source,
    thread_id: null, launch_id: null, role: null, role_source: "unknown", profile: null, provider: null, model: null, family: null,
    policy_version: null, task_type: null, repo: null, pr: null, head_oid: null, issue: null, round: null, duration_ms: null,
    outcome: "unknown", quality: "derived", missing: [],
  };
}

// Validate every new fact with the v1 codec and fold duplicates by event_id, including committed ones.
export function collector(codec: Codec, slug: string, previous: readonly TelemetryEvent[] = []) {
  const seen = new Set(previous.filter(event => event.project === slug).map(event => event.event_id));
  const events: TelemetryEvent[] = [];
  return {
    events,
    add(fact: TelemetryFact): boolean {
      const event_id = codec.computeEventId(slug, fact.event, codec.factKey(fact));
      if (seen.has(event_id)) return false;
      const event = { ...fact, event_id } as TelemetryEvent;
      codec.validateEvent(event);
      seen.add(event_id);
      events.push(event);
      return true;
    },
  };
}

// A private-domain, per-project keyed digest. Raw paths never leave this module.
export function privateId(key: string | Buffer, parts: readonly (string | number | null)[]): string {
  if (!key || (typeof key === "string" ? key.length : key.byteLength) < 16) throw new TypeError("A private observation key of at least 16 bytes is required");
  return createHmac("sha256", key).update(JSON.stringify(parts)).digest("hex");
}

// ---------------------------------------------------------------------------------------------
// Alert steps (spec 5.2 debounce / cooldown, 5.3 episodes and two-sample recovery)
// ---------------------------------------------------------------------------------------------

export interface RuleTiming {
  /** Consecutive qualifying samples before an alert opens. */
  need: number;
  /** Minimum spacing between two counted samples. */
  spacingMs: number;
  /** Minimum interval before the same object resends at the same level. */
  cooldownMs: number;
}

export const timings: Record<Rule, RuleTiming> = {
  W05: { need: 3, spacingMs: 0, cooldownMs: 60 * MIN },
  W07: { need: 2, spacingMs: 15 * MIN, cooldownMs: 6 * HOUR },
  W08: { need: 2, spacingMs: 0, cooldownMs: 60 * MIN },
};

export interface AlertState {
  phase: "normal" | "candidate" | "open" | "escalated";
  episode: number;
  severity: Severity | null;
  hits: number;
  last_hit_at: number | null;
  last_sample: string | null;
  clear: number;
  sent: Partial<Record<Severity, number>>;
  window?: string | null;
}

export interface AlertSample {
  /** A qualifying level, null for a valid sample below the threshold, "hold" inside a hysteresis band. */
  level: Severity | null | "hold";
  /** Distinct sample identity: a repeated snapshot or inventory never counts twice. */
  sample: string;
  at: number;
  /** Recover at once, e.g. a new quota window confirmed available. */
  recover?: boolean;
}

export interface AlertTransition { transition: "open" | "escalate" | "recover"; severity: Severity; episode: number }

const rank: Record<Severity, number> = { info: 0, warning: 1, critical: 2 };
const initial = (): AlertState => ({ phase: "normal", episode: 0, severity: null, hits: 0, last_hit_at: null, last_sample: null, clear: 0, sent: {} });

// Deterministic: (previous, sample) -> next. A missing sample (lost data) freezes the state.
export function stepAlert(previous: AlertState | undefined, sample: AlertSample | null, timing: RuleTiming):
  { next: AlertState; transition?: AlertTransition } {
  const state: AlertState = previous ? { ...previous, sent: { ...previous.sent } } : initial();
  if (!sample || sample.sample === state.last_sample) return { next: state };
  state.last_sample = sample.sample;
  const active = state.phase === "open" || state.phase === "escalated";
  const { level, at } = sample;
  if (level === null || level === "hold") {
    state.hits = 0;
    state.last_hit_at = null;
    if (!active) {
      state.phase = "normal";
      return { next: state };
    }
    state.clear = level === null ? state.clear + 1 : 0;
    if ((level === null && state.clear >= 2) || (sample.recover && level === null)) {
      const transition = { transition: "recover", severity: state.severity!, episode: state.episode } as const;
      Object.assign(state, { phase: "normal", severity: null, clear: 0, window: null });
      return { next: state, transition };
    }
    return { next: state };
  }
  state.clear = 0;
  if (state.last_hit_at === null || at - state.last_hit_at >= timing.spacingMs) {
    state.hits++;
    state.last_hit_at = at;
  }
  if (!active) state.phase = "candidate";
  if (state.hits < timing.need) return { next: state };
  const cooled = (severity: Severity) => state.sent[severity] === undefined || at - state.sent[severity]! >= timing.cooldownMs;
  if (!active) {
    if (!cooled(level)) return { next: state };
    Object.assign(state, { phase: "open", episode: state.episode + 1, severity: level });
    state.sent[level] = at;
    return { next: state, transition: { transition: "open", severity: level, episode: state.episode } };
  }
  // An escalation can pass the cooldown once. A lower level waits for recovery.
  if (rank[level] > rank[state.severity!]) {
    Object.assign(state, { phase: "escalated", severity: level });
    state.sent[level] = at;
    return { next: state, transition: { transition: "escalate", severity: level, episode: state.episode } };
  }
  return { next: state };
}

const channelsFor = (severity: Severity): Channel[] => severity === "info" ? ["local"] : severity === "warning" ? ["local", "inbox"] : ["local", "lark"];
const outcomes = { open: "open", escalate: "escalated", recover: "recovered" } as const;

// alert_key = sha256([project, rule, subject, scope]). Subject and scope are already digests.
export function alertFact(codec: Codec, base: Fields, rule: Rule, subject: string, scope: string, change: AlertTransition,
  channels: Channel[] = channelsFor(change.severity)): TelemetryFact<"watcher.alert"> {
  const alert_key = sha256(codec.canonicalJson([base.project, rule, subject, scope]));
  return {
    ...base, backfilled: false, source: "watcher", event: "watcher.alert", outcome: outcomes[change.transition],
    payload: { alert_key, rule, episode: change.episode, transition: change.transition, severity: change.severity, channels, subject_id: subject },
  } as TelemetryFact<"watcher.alert">;
}

export interface Stepper {
  step(rule: Rule, subject: string, scope: string, sample: AlertSample | null, channels?: Channel[], timing?: RuleTiming): void;
}

// Step one alert per (rule, subject, scope) and emit its transition as watcher.alert.
export function alertStepper(codec: Codec, base: Fields, alerts: Record<string, AlertState>, add: (fact: TelemetryFact) => boolean): Stepper {
  return {
    step(rule, subject, scope, sample, channels, timing = timings[rule]) {
      const key = sha256(codec.canonicalJson([base.project, rule, subject, scope]));
      const { next, transition } = stepAlert(alerts[key], sample, timing);
      alerts[key] = next;
      if (transition) add(alertFact(codec, base, rule, subject, scope, transition, channels));
    },
  };
}

// ---------------------------------------------------------------------------------------------
// cleanup.completed: one mapping for GC reports and persisted cleanup outcomes
// ---------------------------------------------------------------------------------------------

type Resource = TelemetryFact<"cleanup.completed">["payload"]["resource"];
type Reason = TelemetryFact<"cleanup.completed">["payload"]["reason"];
type Attempt = { gone?: boolean; blocked?: string; error?: string; bytes?: number };

// Classify TP's own messages into the closed enum. The text itself is never stored.
const reasons: [RegExp, Reason][] = [
  [/requested retention/, "keep"],
  [/cleanup\.json/, "invalid_keep"],
  [/resolve the thread before cleanup|still active|is open/, "active"],
  [/legacy writers/, "legacy_writer"],
  [/not bound to an archived|unarchived|not archived/, "unarchived"],
  [/14-day retention/, "retention"],
  [/still holds|lock|pending/, "locked"],
  [/references|dependency uses/, "referenced"],
  [/identity|changed|replaced|symbolic link|unsafe directory|canonical/, "identity"],
  [/mount|EACCES|EPERM|ENOSPC|EROFS|permission|non-UTF-8|filesystem/i, "filesystem"],
];
const classify = (text: string): Reason => reasons.find(([pattern]) => pattern.test(text))?.[1] ?? "unknown";

// A directory reclaimed earlier reports gone without bytes. A worktree removal outside GC
// does not estimate its size, so its released bytes stay unknown rather than zero.
function outcomeOf(resource: Resource, attempt: Attempt) {
  const known = Number.isSafeInteger(attempt.bytes) && attempt.bytes! >= 0 ? attempt.bytes! : null;
  const measurement = known === null ? "unavailable" : "blocks";
  if (attempt.blocked !== undefined || attempt.error !== undefined) {
    const reason = classify(attempt.blocked ?? attempt.error ?? "");
    const outcome = reason === "keep" || reason === "retention" ? "retained" : attempt.blocked !== undefined ? "blocked" : "error";
    return { outcome, released_bytes: null, residual_bytes: known, measurement, reason } as const;
  }
  if (!attempt.gone) return;
  if (known === null && resource !== "worktree") return { outcome: "already_gone", released_bytes: null, residual_bytes: 0, measurement, reason: "none" } as const;
  return { outcome: "removed", released_bytes: known, residual_bytes: 0, measurement, reason: "none" } as const;
}

interface CleanupContext { codec: Codec; slug: string; key: string | Buffer; base: Fields; add: (fact: TelemetryFact) => boolean }

function cleanupFact(context: CleanupContext, resource: Resource, path: string, thread: string | undefined, attempt: Attempt) {
  const result = outcomeOf(resource, attempt);
  if (!result || typeof path !== "string" || !path) return;
  const resource_id = privateId(context.key, ["cleanup", context.slug, resource, path]);
  // Nested thread cleanup and the GC pass yield the same attempt, so released bytes count once.
  const attempt_id = sha256(context.codec.canonicalJson([resource_id, result.outcome, result.released_bytes, result.reason]));
  const thread_id = thread && context.codec.threadPattern.test(thread) ? thread : null;
  const { outcome, ...measured } = result;
  context.add({
    ...context.base, source: "gc", thread_id, outcome,
    event: "cleanup.completed", payload: { resource, resource_id, attempt_id, ...measured },
  } as TelemetryFact<"cleanup.completed">);
}

export interface CleanupOptions { key: string | Buffer; observedAt: string; previous?: readonly TelemetryEvent[] }

// Project one GC report. A dry run never released anything, so it projects nothing.
export async function projectGc(report: GcReport, { key, observedAt, previous = [] }: CleanupOptions): Promise<TelemetryEvent[]> {
  if (report.dryRun) return [];
  const codec = await loadCodec();
  if (!codec.isUtc(observedAt)) throw new TypeError("Invalid observation time");
  const sink = collector(codec, report.project, previous);
  const context = { codec, slug: report.project, key, base: baseFields(report.project, observedAt, "gc"), add: sink.add };
  for (const [resource, summary] of Object.entries(report.categories) as [Resource, GcReport["categories"][Resource]][]) {
    for (const item of summary.items) {
      if (item.status === "would-remove") continue;
      cleanupFact(context, resource, item.path, item.thread, {
        gone: item.status === "removed", bytes: item.bytes,
        ...(item.status === "blocked" && { blocked: item.reason ?? "" }), ...(item.status === "error" && { error: item.reason ?? "" }),
      });
    }
  }
  return sink.events;
}

function persistedCleanup(context: CleanupContext, thread: ThreadRecord) {
  const { scratch, release_work: release, ...worktree } = thread.cleanup ?? {};
  if (thread.working_copy?.path && !worktree.retained) cleanupFact(context, "worktree", thread.working_copy.path, thread.id, worktree);
  if (scratch) cleanupFact(context, "scratch", scratch.path, thread.id, scratch);
  for (const entry of release?.directories ?? []) cleanupFact(context, "release_work", entry.path, thread.id, entry);
}

// ---------------------------------------------------------------------------------------------
// W07 residue inventory
// ---------------------------------------------------------------------------------------------

// Runs in a child with a hard deadline. Read-only: lstat and readdir only, no link following,
// one device, hard links counted once. A replaced directory stops the walk at once.
function measureTree(path: string, expected: string): void {
  const fs = process.getBuiltinModule("node:fs");
  const id = (stat: { dev: bigint; ino: bigint }) => stat.dev + ":" + stat.ino;
  const root = fs.lstatSync(path, { bigint: true });
  if (!root.isDirectory() || id(root) !== expected || fs.realpathSync.native(path) !== path) throw new Error("identity");
  const linked = new Set<string>();
  let blocks = 0n;
  const walk = (dir: string, stat: typeof root) => {
    blocks += stat.blocks;
    for (const name of fs.readdirSync(dir)) {
      const entry = fs.lstatSync(dir + "/" + name, { bigint: true });
      if (entry.dev !== root.dev) throw new Error("device");
      if (entry.isDirectory()) walk(dir + "/" + name, entry);
      else if (entry.nlink === 1n) blocks += entry.blocks;
      else if (!linked.has(id(entry))) { linked.add(id(entry)); blocks += entry.blocks; }
    }
    if (id(fs.lstatSync(dir, { bigint: true })) !== id(stat)) throw new Error("identity");
  };
  walk(path, root);
  process.stdout.write(String(blocks * 512n));
}

export interface EstimateOptions {
  /** Off unless explicitly authorized. */
  enabled: boolean;
  batch?: number;
  timeoutMs?: number;
}

function estimate(path: string, identity: string, timeoutMs: number): number | null {
  const result = spawnSync(process.execPath, ["-e", `(${measureTree})(process.argv[1], process.argv[2])`, path, identity], {
    encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64,
  });
  // A timeout, an identity change or any other failure is unknown, never zero.
  if (result.status !== 0 || result.error || !/^\d+$/.test(result.stdout)) return null;
  const bytes = Number(result.stdout);
  return Number.isSafeInteger(bytes) ? bytes : null;
}

export interface ResidueState {
  estimates: Record<string, { identity: string; bytes: number | null; at: number }>;
  cursor: string | null;
  estimated_at: number | null;
  alerts: Record<string, AlertState>;
}

export interface ResidueItem {
  resource_id: string;
  resource: "worktree" | "scratch" | "release_work";
  thread_id: string;
  bytes: number | null;
  keep: boolean;
  status: "residual" | "blocked";
  reason: Reason;
}

export interface ResidueOptions {
  key: string | Buffer;
  observedAt: string;
  previous?: readonly TelemetryEvent[];
  state?: ResidueState;
  estimate?: EstimateOptions;
}

export interface ResidueResult {
  events: TelemetryEvent[];
  state: ResidueState;
  items: ResidueItem[];
  total_bytes: number;
  largest_bytes: number;
  unknown: number;
  gaps: number;
  level: Severity | null | "unknown";
}

type Candidate = ResidueItem & { path: string; identity: string };

function canonical(path: string): boolean {
  try { return isAbsolute(path) && resolve(path) === path && realpathSync.native(path) === path; } catch { return false; }
}

function requestsKeep(thread: ThreadRecord): boolean | "invalid" {
  // Only the declaration's shape counts. keep[].why is never read.
  const hold = join(thread.thread_dir, "cleanup.json");
  const stat = lstatSync(hold, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile()) return "invalid";
  let declaration: { keep?: unknown } | null;
  try { declaration = readJson<{ keep?: unknown }>(hold); } catch { return "invalid"; }
  if (!declaration || typeof declaration !== "object" || Array.isArray(declaration)) return "invalid";
  if (declaration.keep === undefined) return false;
  return Array.isArray(declaration.keep) ? declaration.keep.length > 0 : "invalid";
}

export async function inventoryResidue(project: Project, options: ResidueOptions): Promise<ResidueResult> {
  const { key, observedAt, previous = [], estimate: authorized } = options;
  const codec = await loadCodec();
  if (!codec.isUtc(observedAt)) throw new TypeError("Invalid observation time");
  const at = Date.parse(observedAt), slug = project.slug;
  const state: ResidueState = structuredClone(options.state ?? { estimates: {}, cursor: null, estimated_at: null, alerts: {} });
  const sink = collector(codec, slug, previous);
  const base = baseFields(slug, observedAt, "inventory");
  const context: CleanupContext = { codec, slug, key, base: baseFields(slug, observedAt, "gc"), add: sink.add };

  const byIdentity = new Map<string, Candidate>();
  // An unreadable record or outcome is a coverage gap, not zero.
  let gaps = 0;
  const consider = (resource: Candidate["resource"], path: string | undefined, thread: ThreadRecord, stored: Attempt | undefined, keep: boolean | "invalid") => {
    if (!path) return;
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat) return;
    const identity = `${stat.dev}:${stat.ino}`;
    if (byIdentity.has(identity)) return;
    // A path replaced by a link or a file still exists, but its size is unknown and never followed.
    const replaced = !stat.isDirectory();
    const blocked = stored?.blocked ?? stored?.error;
    const known = !replaced && Number.isSafeInteger(stored?.bytes) ? stored!.bytes! : null;
    byIdentity.set(identity, {
      resource_id: privateId(key, ["cleanup", slug, resource, path]), resource, thread_id: thread.id, path, identity,
      bytes: known, keep: keep === true, status: blocked ? "blocked" : "residual",
      reason: replaced ? "identity" : keep === "invalid" ? "invalid_keep" : keep ? "keep" : blocked ? classify(blocked) : "none",
    });
  };

  for (const thread of list(project)) {
    if (isOpen(thread)) continue;
    try { persistedCleanup(context, thread); } catch { gaps++; }
    try {
      // Only resources closed for at least 60 minutes count as residue.
      const closed = Date.parse(thread.archived_at ?? "");
      if (!Number.isFinite(closed) || at - closed < 60 * MIN) continue;
      const keep = requestsKeep(thread);
      const { scratch, release_work: release, ...worktree } = thread.cleanup ?? {};
      if (!worktree.gone) consider("worktree", thread.working_copy?.path, thread, worktree, keep);
      consider("scratch", scratchPath(project, thread.id), thread, scratch, keep);
      for (const entry of release?.directories ?? []) if (!entry.gone) consider("release_work", entry.path, thread, entry as DirectoryCleanup, keep);
    } catch { gaps++; }
  }

  const candidates = [...byIdentity.values()].sort((a, b) => a.resource_id.localeCompare(b.resource_id));
  for (const item of candidates) {
    const cached = state.estimates[item.resource_id];
    if (item.bytes === null && cached?.identity === item.identity) item.bytes = cached.bytes;
  }
  // Explicitly authorized estimates run in batches, at most every 15 minutes.
  if (authorized?.enabled === true && (state.estimated_at === null || at - state.estimated_at >= 15 * MIN)) {
    // Only canonical directories qualify. A replaced path stays unknown without a measurement.
    const pending = candidates.filter(item => item.bytes === null && item.reason !== "identity" && canonical(item.path));
    const start = Math.max(0, pending.findIndex(item => state.cursor === null || item.resource_id > state.cursor));
    const batch = [...pending.slice(start), ...pending.slice(0, start)].slice(0, Math.min(5, authorized.batch ?? 5));
    for (const item of batch) {
      item.bytes = estimate(item.path, item.identity, Math.min(2000, authorized.timeoutMs ?? 2000));
      state.estimates[item.resource_id] = { identity: item.identity, bytes: item.bytes, at };
      state.cursor = item.resource_id;
    }
    if (batch.length) state.estimated_at = at;
  }
  const live = new Set(candidates.map(item => item.resource_id));
  for (const id of Object.keys(state.estimates)) if (!live.has(id)) delete state.estimates[id];

  const leaked = candidates.filter(item => !item.keep);
  const sized = leaked.flatMap(item => item.bytes === null ? [] : [item.bytes]);
  const total = sized.reduce((sum, bytes) => sum + bytes, 0), largest = Math.max(0, ...sized);
  const unknown = leaked.length - sized.length;
  // Known bytes are a lower bound. Unknown sizes can confirm a breach, never an all-clear.
  const level: ResidueResult["level"] = total > 20 * GiB ? "critical" : total > 10 * GiB || largest > 5 * GiB ? "warning" : unknown ? "unknown" : null;
  const stepper = alertStepper(codec, base, state.alerts, sink.add);
  const project_subject = sha256(codec.canonicalJson(["W07", slug, "residue"]));
  stepper.step("W07", project_subject, "residue", level === "unknown" ? null : { level, sample: observedAt, at });
  // Requested retention is listed separately and never escalates. Over 10 GiB it still warns locally.
  const kept = new Map<string, { bytes: number; unknown: boolean }>();
  for (const item of candidates.filter(item => item.keep)) {
    const entry = kept.get(item.thread_id) ?? { bytes: 0, unknown: false };
    if (item.bytes === null) entry.unknown = true; else entry.bytes += item.bytes;
    kept.set(item.thread_id, entry);
  }
  for (const [thread, { bytes, unknown: partial }] of kept) {
    const subject = privateId(key, ["W07-keep", slug, thread]);
    const keepLevel = bytes > 10 * GiB ? "warning" : partial ? undefined : null;
    stepper.step("W07", subject, "keep", keepLevel === undefined ? null : { level: keepLevel, sample: observedAt, at }, ["local"]);
  }
  return {
    events: sink.events, state, total_bytes: total, largest_bytes: largest, unknown, level, gaps,
    items: candidates.map(({ path: _path, identity: _identity, ...item }) => item),
  };
}

// ---------------------------------------------------------------------------------------------
// W08 quota observation
// ---------------------------------------------------------------------------------------------

type Sampled = TelemetryFact<"quota.sampled">["payload"];
type Client = Sampled["quota_provider"];
const clients = new Set<string>(["codex", "claude", "antigravity"]);

export interface QuotaState {
  sampled_at: number | null;
  alerts: Record<string, AlertState>;
}

export interface QuotaOptions {
  observedAt: string;
  /** The group's allowed candidates, as dispatch would rate them. */
  candidates: QuotaCandidate[];
  previous?: readonly TelemetryEvent[];
  state?: QuotaState;
  /** An already read snapshot. Valid for 10 minutes and only for windows that have not reset. */
  snapshot?: QuotaSnapshot | null;
  /** Extra sampling, off by default. One merged request per provider, with a 15 second deadline. */
  sample?: (options: { providers: string[] }) => Promise<QuotaSnapshot>;
  deadlineMs?: number;
}

export interface QuotaReading {
  profile: string;
  quota_provider: string;
  availability: Sampled["availability"];
  failure: Sampled["failure"];
  pool: Sampled["pool"];
  window: string | null;
  remaining_pct: number | null;
  resets_at: string | null;
}

export interface QuotaResult {
  events: TelemetryEvent[];
  state: QuotaState;
  readings: QuotaReading[];
  group: "available" | "exhausted" | "undetermined" | "single_candidate" | null;
  skipped?: "rate" | "no_snapshot";
}

type Failure = NonNullable<Sampled["failure"]>;

async function readQuota(options: QuotaOptions, at: number): Promise<{ snapshot?: QuotaSnapshot; failure?: Failure; skipped?: "no_snapshot" }> {
  const { snapshot, sample, deadlineMs = 15_000 } = options;
  const age = snapshot ? at - Date.parse(snapshot.updated) : NaN;
  if (snapshot && age >= 0 && age <= 10 * MIN) return { snapshot };
  if (!sample) return { skipped: "no_snapshot" };
  const providers = [...new Set(options.candidates.map(({ quota_provider }) => quota_provider))];
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<"timeout">(done => { timer = setTimeout(done, Math.min(deadlineMs, 15_000), "timeout"); });
  try {
    const result = await Promise.race([sample({ providers }), deadline]);
    return result === "timeout" ? { failure: "timeout" } : { snapshot: result };
  } catch { return { failure: "unavailable" }; } finally { clearTimeout(timer); }
}

export async function observeQuota(slug: string, options: QuotaOptions): Promise<QuotaResult> {
  const { observedAt, candidates, previous = [] } = options;
  const codec = await loadCodec();
  if (!codec.isUtc(observedAt)) throw new TypeError("Invalid observation time");
  const at = Date.parse(observedAt);
  const state: QuotaState = structuredClone(options.state ?? { sampled_at: null, alerts: {} });
  if (state.sampled_at !== null && at - state.sampled_at < 5 * MIN) return { events: [], state, readings: [], group: null, skipped: "rate" };
  // Dispatch returns a single candidate without reading quota, and so does this observation.
  const read = candidates.length === 1 ? {} : await readQuota(options, at);
  if (read.skipped) return { events: [], state, readings: [], group: null, skipped: read.skipped };
  state.sampled_at = at;

  const snapshot = read.snapshot;
  const sources = snapshot?.sources ?? [];
  // Drop windows that already reset: the cached remaining no longer describes them.
  const accounts: QuotaSubscription[] = sources.flatMap(({ subscriptions }) => subscriptions).map(account => ({
    ...account, windows: account.windows.filter(window => !(Date.parse(window.resetsAt ?? "") <= at)),
  }));
  const updated = snapshot && codec.isUtc(snapshot.updated) && snapshot.updated <= observedAt ? snapshot.updated : null;
  const sampleId = updated ?? observedAt;

  const readings: QuotaReading[] = candidates.map(candidate => {
    const provider = candidate.quota_provider;
    const model = candidate.quota_model ?? candidate.model ?? "";
    const reading: QuotaReading = {
      profile: candidate.name, quota_provider: provider, availability: "unavailable", failure: null,
      pool: provider === "antigravity" ? quotaPool(model) ?? "unknown" : "unknown", window: null, remaining_pct: null, resets_at: null,
    };
    // Dispatch returns the only candidate without reading quota. Never report it as measured.
    if (candidates.length === 1) return { ...reading, availability: "single_candidate" };
    if (read.failure) return { ...reading, failure: read.failure };
    const source = sources.find(entry => (entry as { id?: string }).id === provider);
    if (source?.error) return { ...reading, failure: source.error };
    const rated = candidateQuota(candidate, accounts, at);
    if (!rated) return { ...reading, failure: source ? null : "missing" };
    const pool = provider === "antigravity" ? reading.pool : windowShape(rated).scopeModel ? "model" : "shared";
    const resets_at = rated.resetsAt && codec.isUtc(rated.resetsAt) ? rated.resetsAt : null;
    if (rated.unlimited) return { ...reading, pool, window: rated.name, availability: "unlimited", resets_at };
    return {
      ...reading, pool, window: rated.name, resets_at, remaining_pct: rated.remaining ?? null,
      availability: rated.score > 0 ? "available" : "exhausted",
    };
  });

  const sink = collector(codec, slug, previous);
  const base: Fields = updated ? { ...baseFields(slug, observedAt, "quota"), ts: updated, time_quality: "source" } : baseFields(slug, observedAt, "quota");
  for (const reading of readings) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(reading.profile) || !clients.has(reading.quota_provider)) continue;
    const window_min = reading.window ? Math.round((windowShape({ name: reading.window }).duration ?? 0) / MIN) || null : null;
    const payload: Sampled = {
      sample_id: "", quota_provider: reading.quota_provider as Client, pool: reading.pool, window_min,
      remaining_pct: reading.remaining_pct, resets_at: reading.resets_at, availability: reading.availability, failure: reading.failure,
    };
    // The same snapshot read again yields the same sample. Percentages may be fractional.
    payload.sample_id = sha256(codec.canonicalJson([sampleId, reading.profile, reading.quota_provider, reading.pool, reading.window,
      reading.resets_at, reading.availability, reading.failure, String(reading.remaining_pct)]));
    const candidate = candidates.find(entry => entry.name === reading.profile);
    const model = candidate?.model && /^[A-Za-z0-9][A-Za-z0-9._/\[\]-]{0,127}$/.test(candidate.model) ? candidate.model : null;
    sink.add({
      ...base, profile: reading.profile, model, outcome: reading.availability === "unavailable" ? "uncertain" : "ok",
      quality: reading.availability === "unavailable" || reading.availability === "single_candidate" ? "partial" : "exact",
      event: "quota.sampled", payload,
    } as TelemetryFact<"quota.sampled">);
  }

  const alertBase = baseFields(slug, observedAt, "watcher");
  const stepper = alertStepper(codec, alertBase, state.alerts, sink.add);
  const single = candidates.length === 1;
  // Each (provider, pool, window) is one alert object. The raw remaining percentage drives it,
  // never the time-weighted score. Recovery takes two samples above 15% or a confirmed new window.
  const subjects = new Set<string>();
  for (const reading of readings) {
    if (single || !reading.window || !clients.has(reading.quota_provider)) continue;
    const subject = sha256(codec.canonicalJson(["W08", slug, reading.quota_provider, reading.pool, reading.window]));
    if (subjects.has(subject)) continue;
    subjects.add(subject);
    const key = sha256(codec.canonicalJson([slug, "W08", subject, reading.window]));
    const remaining = reading.availability === "unlimited" ? Infinity : reading.remaining_pct;
    if (remaining === null) { stepper.step("W08", subject, reading.window, null); continue; }
    const level = remaining <= 3 ? "critical" : remaining <= 10 ? "warning" : remaining > 15 ? null : "hold";
    const opened = state.alerts[key]?.window;
    const renewed = opened !== undefined && opened !== null && reading.resets_at !== null && reading.resets_at > opened && remaining > 10;
    stepper.step("W08", subject, reading.window, { level: renewed ? null : level, sample: sampleId, at, recover: renewed });
    const next = state.alerts[key];
    if (next.phase === "open" || next.phase === "escalated") next.window ??= reading.resets_at;
  }
  // Three unreadable samples in a row only raise a local notice per provider.
  for (const provider of new Set(readings.map(reading => reading.quota_provider))) {
    if (single || !clients.has(provider)) continue;
    const own = readings.filter(reading => reading.quota_provider === provider);
    const unreadable = own.every(reading => reading.availability === "unavailable" && reading.failure !== null);
    const subject = sha256(codec.canonicalJson(["W08", slug, provider, "unreadable"]));
    stepper.step("W08", subject, "unreadable", { level: unreadable ? "info" : null, sample: sampleId, at }, ["local"], { ...timings.W08, need: 3 });
  }
  // Exhausted only when every allowed candidate is determinable and at zero.
  const determinable = readings.every(reading => ["available", "exhausted", "unlimited"].includes(reading.availability));
  const exhausted = determinable && readings.every(reading => reading.availability === "exhausted");
  const anyAvailable = readings.some(reading => reading.availability === "available" || reading.availability === "unlimited");
  const group = single ? "single_candidate" : exhausted ? "exhausted" : anyAvailable ? "available" : "undetermined";
  if (!single) {
    const subject = sha256(codec.canonicalJson(["W08", slug, "group", candidates.map(({ name }) => name).sort()]));
    stepper.step("W08", subject, "group", exhausted ? { level: "critical", sample: sampleId, at }
      : anyAvailable ? { level: null, sample: sampleId, at } : null);
  }
  return { events: sink.events, state, readings, group };
}
