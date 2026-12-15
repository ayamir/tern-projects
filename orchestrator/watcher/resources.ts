// W07 residue inventory, W08 quota observation and the alert steps that W05, W07 and W08 share.
// Every function projects facts that are already on disk or passed in. None of them writes,
// removes or previews a cleanup, or contacts a provider unless the caller passes a sampler.
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { lstatSync, type BigIntStats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { inside, sameCreatedIdentity } from "../git-disposal.ts";
import { readJson, sha256 } from "../lib.ts";
import { candidateQuota, quotaPool, windowShape, type QuotaCandidate, type QuotaSnapshot, type QuotaSource, type QuotaSubscription } from "../quota.ts";
import { scratchPath, scratchRoot } from "../reclamation.ts";
import { canonicalDirectory } from "../reclamation/directory.ts";
import { isOpen, list, metadata } from "../thread-records.ts";
import type { GcReport } from "../gc.ts";
import type { Project } from "../project.ts";
import type { ThreadRecord, WorkingCopyRecord } from "../types.ts";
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

// A positive integer option, capped. Anything else falls back to the default.
export const bounded = (value: unknown, max: number, fallback: number): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? Math.min(value, max) : fallback;

// ---------------------------------------------------------------------------------------------
// Alert steps (spec 5.2 debounce / cooldown, 5.3 episodes and two-sample recovery)
// ---------------------------------------------------------------------------------------------

export interface RuleTiming {
  /** Consecutive qualifying samples at a level before an alert opens or escalates to it. */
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
  /** Consecutive counted samples at or above each level. */
  counts: Partial<Record<Severity, { n: number; at: number }>>;
  last_sample: string | null;
  clear: number;
  sent: Partial<Record<Severity, number>>;
}

export interface AlertSample {
  /** A qualifying level, null for a valid sample below the threshold, "hold" inside a hysteresis band. */
  level: Severity | null | "hold";
  /** Distinct sample identity: a repeated snapshot or measurement never counts twice. */
  sample: string;
  at: number;
  /** Recover at once, e.g. a new quota window confirmed available. */
  recover?: boolean;
}

export interface AlertTransition { transition: "open" | "escalate" | "recover"; severity: Severity; episode: number }

const severities: Severity[] = ["info", "warning", "critical"];
const rank: Record<Severity, number> = { info: 0, warning: 1, critical: 2 };
const initial = (): AlertState => ({ phase: "normal", episode: 0, severity: null, counts: {}, last_sample: null, clear: 0, sent: {} });

// Deterministic: (previous, sample) -> next. A missing sample (lost data) freezes the state.
// Each level counts its own consecutive samples, so a first severe sample neither opens nor
// escalates at that level by itself. An escalation may pass the cooldown once.
export function stepAlert(previous: AlertState | undefined, sample: AlertSample | null, timing: RuleTiming):
  { next: AlertState; transition?: AlertTransition } {
  const state: AlertState = previous ? structuredClone(previous) : initial();
  if (!sample || sample.sample === state.last_sample) return { next: state };
  state.last_sample = sample.sample;
  const active = state.phase === "open" || state.phase === "escalated";
  const { level, at } = sample;
  if (level === null || level === "hold") {
    state.counts = {};
    if (!active) {
      state.phase = "normal";
      return { next: state };
    }
    state.clear = level === null ? state.clear + 1 : 0;
    if (level === null && (state.clear >= 2 || sample.recover)) {
      const transition = { transition: "recover", severity: state.severity!, episode: state.episode } as const;
      Object.assign(state, { phase: "normal", severity: null, clear: 0 });
      return { next: state, transition };
    }
    return { next: state };
  }
  state.clear = 0;
  for (const severity of severities) {
    const count = state.counts[severity];
    if (rank[severity] > rank[level]) delete state.counts[severity];
    else if (!count) state.counts[severity] = { n: 1, at };
    else if (at - count.at >= timing.spacingMs) state.counts[severity] = { n: count.n + 1, at };
  }
  if (!active) state.phase = "candidate";
  const cooled = (severity: Severity) => state.sent[severity] === undefined || at - state.sent[severity]! >= timing.cooldownMs;
  const qualified = severities.filter(severity => (state.counts[severity]?.n ?? 0) >= timing.need).reverse();
  if (!active) {
    const [open] = qualified;
    if (!open || !cooled(open)) return { next: state };
    Object.assign(state, { phase: "open", episode: state.episode + 1, severity: open });
    state.sent[open] = at;
    return { next: state, transition: { transition: "open", severity: open, episode: state.episode } };
  }
  const higher = qualified.find(severity => rank[severity] > rank[state.severity!]);
  if (!higher) return { next: state };
  Object.assign(state, { phase: "escalated", severity: higher });
  state.sent[higher] = at;
  return { next: state, transition: { transition: "escalate", severity: higher, episode: state.episode } };
}

const channelsFor = (severity: Severity): Channel[] => severity === "info" ? ["local"] : severity === "warning" ? ["local", "inbox"] : ["local", "lark"];
const outcomes = { open: "open", escalate: "escalated", recover: "recovered" } as const;

// The one place alert keys are made: alert_key = sha256([project, rule, subject, scope]).
// Subject and scope are already digests or fixed labels.
export function alertKey(codec: Codec, project: string, rule: Rule, subject: string, scope: string): string {
  return sha256(codec.canonicalJson([project, rule, subject, scope]));
}

export function alertFact(codec: Codec, base: Fields, rule: Rule, subject: string, scope: string, change: AlertTransition,
  channels: Channel[] = channelsFor(change.severity)): TelemetryFact<"watcher.alert"> {
  return {
    ...base, backfilled: false, source: "watcher", event: "watcher.alert", outcome: outcomes[change.transition],
    payload: {
      alert_key: alertKey(codec, base.project, rule, subject, scope), rule, episode: change.episode,
      transition: change.transition, severity: change.severity, channels, subject_id: subject,
    },
  } as TelemetryFact<"watcher.alert">;
}

export interface Stepper {
  /** Step one alert and return its new state. */
  step(rule: Rule, subject: string, scope: string, sample: AlertSample | null, channels?: Channel[], timing?: RuleTiming): AlertState;
  /** The current state of one alert, if any. */
  get(rule: Rule, subject: string, scope: string): AlertState | undefined;
}

// Step one alert per (rule, subject, scope) and emit its transition as watcher.alert.
export function alertStepper(codec: Codec, base: Fields, alerts: Record<string, AlertState>, add: (fact: TelemetryFact) => boolean): Stepper {
  const keyOf = (rule: Rule, subject: string, scope: string) => alertKey(codec, base.project, rule, subject, scope);
  return {
    step(rule, subject, scope, sample, channels, timing = timings[rule]) {
      const key = keyOf(rule, subject, scope);
      const { next, transition } = stepAlert(alerts[key], sample, timing);
      // A state that never opened equals no state. Dropping it keeps past quota windows from piling up.
      if (next.phase === "normal" && !next.episode) delete alerts[key];
      else alerts[key] = next;
      if (transition) add(alertFact(codec, base, rule, subject, scope, transition, channels));
      return next;
    },
    get: (rule, subject, scope) => alerts[keyOf(rule, subject, scope)],
  };
}

// ---------------------------------------------------------------------------------------------
// cleanup.completed: one mapping for GC reports and persisted cleanup outcomes
// ---------------------------------------------------------------------------------------------

type Resource = TelemetryFact<"cleanup.completed">["payload"]["resource"];
type Reason = TelemetryFact<"cleanup.completed">["payload"]["reason"];
type Attempt = { gone?: boolean; blocked?: string; error?: string; bytes?: number };

// Classify TP's own messages by their fixed opening words into the closed enum. A path later
// in the message never decides the class, and the text itself is never stored.
const reasons: [RegExp, Reason][] = [
  [/^thread requested retention in cleanup\.json/, "keep"],
  [/^cleanup\.json is not a/, "invalid_keep"],
  [/^(?:the thread is open|the Agent may still be running|runner exit is unconfirmed|launch liveness cannot be verified)/, "active"],
  [/^legacy writers protocol/, "legacy_writer"],
  [/^(?:run is not bound to an archived|report and library archival is unconfirmed)/, "unarchived"],
  [/^run is within the 14-day retention/, "retention"],
  [/^(?:the runner or Agent still holds|the thread's release workspace cleanup is pending|view record cleanup is pending|Git registration is locked|SSH removal lease|could not lock)/, "locked"],
  [/^(?:a thread or the coordinator still references|a thread, coordinator or run record still references|dependency uses this |release workspace is shared by|nested release workspace)/, "referenced"],
  [/^(?:directory (?:identity changed|entry changed|was replaced|is missing or replaced)|thread directory changed|expected a canonical directory|unsafe directory path|worktree (?:identity|registration|record)|Git (?:worktree )?registration|Git worktree and source registrations|unsupported worktree registration|source repository does not match|backend repository identity)/, "identity"],
  [/^(?:(?:directory|worktree) (?:contains a (?:mount|non-UTF-8)|mount inspection)|E(?:ACCES|PERM|NOSPC|ROFS)\b)/, "filesystem"],
];
const classify = (text: string): Reason => reasons.find(([pattern]) => pattern.test(text))?.[1] ?? "unknown";

// GC sizes a worktree with du and a directory by its blocks. Gone without bytes means an earlier
// removal, except for a worktree in a GC report: GC lists one only after seeing it on disk. A
// persisted snapshot cannot tell the two apart, so it never claims the removal.
function outcomeOf(resource: Resource, attempt: Attempt, snapshot: boolean) {
  const known = Number.isSafeInteger(attempt.bytes) && attempt.bytes! >= 0 ? attempt.bytes! : null;
  const measurement = known === null ? "unavailable" : resource === "worktree" ? "du" : "blocks";
  if (attempt.blocked !== undefined || attempt.error !== undefined) {
    const reason = classify(attempt.blocked ?? attempt.error ?? "");
    const outcome = reason === "keep" || reason === "retention" ? "retained" : attempt.blocked !== undefined ? "blocked" : "error";
    return { outcome, released_bytes: null, residual_bytes: known, measurement, reason } as const;
  }
  if (!attempt.gone) return;
  const outcome = known !== null || (resource === "worktree" && !snapshot) ? "removed" : "already_gone";
  return { outcome, released_bytes: known, residual_bytes: 0, measurement, reason: "none" } as const;
}

interface CleanupContext { codec: Codec; slug: string; key: string | Buffer; base: Fields; add: (fact: TelemetryFact) => boolean }

function cleanupFact(context: CleanupContext, resource: Resource, path: string, thread: string | undefined, attempt: Attempt, snapshot: boolean) {
  const result = outcomeOf(resource, attempt, snapshot);
  if (!result || typeof path !== "string" || !path) return;
  const resource_id = privateId(context.key, ["cleanup", context.slug, resource, path]);
  // Nested thread cleanup and the GC pass yield the same attempt, so released bytes count once.
  const attempt_id = sha256(context.codec.canonicalJson([resource_id, attempt.gone ? "gone" : result.outcome, result.released_bytes, result.reason]));
  const thread_id = thread && context.codec.threadPattern.test(thread) ? thread : null;
  const { outcome, ...measured } = result;
  context.add({
    ...context.base, source: "gc", thread_id, outcome, quality: snapshot ? "partial" : "derived",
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
      }, false);
    }
  }
  return sink.events;
}

// Only the latest outcome survives in the thread record, so these projections are partial.
function persistedCleanup(context: CleanupContext, thread: ThreadRecord) {
  const { scratch, release_work: release, ...worktree } = thread.cleanup ?? {};
  if (thread.working_copy?.path && !worktree.retained) cleanupFact(context, "worktree", thread.working_copy.path, thread.id, worktree, true);
  if (scratch) cleanupFact(context, "scratch", scratch.path, thread.id, scratch, true);
  for (const entry of release?.directories ?? []) cleanupFact(context, "release_work", entry.path, thread.id, entry, true);
}

// ---------------------------------------------------------------------------------------------
// W07 residue inventory
// ---------------------------------------------------------------------------------------------

// Runs in a child with a hard deadline. Read-only: lstat and readdir only, no link following,
// one device, hard links counted once. Like reclamation/directory.ts it enters each directory
// by name and confirms the inode after every chdir and on every return, so a directory
// replaced during the walk stops it at once.
function measureTree(path: string, expected: string): void {
  const fs = process.getBuiltinModule("node:fs");
  const id = (stat: { dev: bigint; ino: bigint }) => stat.dev + ":" + stat.ino;
  const here = () => id(fs.lstatSync(".", { bigint: true }));
  const root = fs.lstatSync(path, { bigint: true });
  if (!root.isDirectory() || id(root) !== expected || fs.realpathSync.native(path) !== path) throw new Error("identity");
  if (fs.lstatSync(path + "/..", { bigint: true }).dev !== root.dev) throw new Error("device");
  process.chdir(path);
  if (here() !== expected) throw new Error("identity");
  const linked = new Set<string>();
  let blocks = 0n;
  const walk = (stat: typeof root) => {
    blocks += stat.blocks;
    for (const child of fs.readdirSync(".", { encoding: "buffer" })) {
      const name = child.toString();
      if (!Buffer.from(name).equals(child)) throw new Error("name");
      const entry = fs.lstatSync(name, { bigint: true });
      if (entry.dev !== root.dev) throw new Error("device");
      if (entry.isDirectory()) {
        process.chdir(name);
        if (here() !== id(entry)) throw new Error("identity");
        walk(entry);
        process.chdir("..");
        if (here() !== id(stat)) throw new Error("identity");
      } else if (entry.nlink === 1n) blocks += entry.blocks;
      else if (!linked.has(id(entry))) { linked.add(id(entry)); blocks += entry.blocks; }
    }
  };
  walk(root);
  process.stdout.write(String(blocks * 512n));
}

export interface EstimateOptions {
  /** Off unless explicitly authorized. */
  enabled: boolean;
  /** Objects per batch, a positive integer up to 5. */
  batch?: number;
  /** Per-object deadline in milliseconds, a positive integer up to 2000. */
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

const BATCH = 5, INTERVAL = 15 * MIN;

export interface ResidueState {
  /** The last estimate of each live object. A failed one keeps its time, so the rotation moves on. */
  estimates: Record<string, { identity: string; bytes: number | null; at: number }>;
  estimated_at: number | null;
  /** Keep-alert subjects followed until they recover, including after the directory is gone. */
  kept: string[];
  alerts: Record<string, AlertState>;
}

export interface ResidueItem {
  resource_id: string;
  resource: "worktree" | "scratch" | "release_work";
  thread_id: string;
  /** Current residual bytes. A released amount is never carried over to a directory recreated at that path. */
  bytes: number | null;
  /** When the size was established: the estimate's time, or this inventory for a size in the thread record. */
  measured_at: number | null;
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
  /** Threads whose records or resources could not be confirmed. They freeze the affected alerts. */
  gaps: number;
  level: Severity | null | "unknown";
}

type Candidate = ResidueItem & { path: string; identity: string; recorded: number | null };

// Whether the directory and its Git registration still carry the identities TP recorded. Adopted
// worktrees also record birth times and match exactly, as in working-copy.ts.
export function registeredWorktree(copy: WorkingCopyRecord): boolean {
  const saved = copy.identity!, directory = canonicalDirectory(copy.path), registration = canonicalDirectory(saved.git_dir);
  if (!directory || !registration) return false;
  const id = (stat: BigIntStats) => `${stat.dev}:${stat.ino}`;
  return (saved.directory === `${id(directory)}:${directory.birthtimeNs}` && saved.registration === `${id(registration)}:${registration.birthtimeNs}`)
    || sameCreatedIdentity(saved, { git_dir: saved.git_dir, directory: id(directory), registration: id(registration) });
}

// Each resolver returns the canonical path of a resource that belongs to this thread, undefined
// when it is gone, and throws when that cannot be confirmed. A failed resolution is a gap.
function ownedWorktree(thread: ThreadRecord): string | undefined {
  const copy = thread.working_copy!;
  if (copy.machine) throw new Error("a remote worktree cannot be sized here");
  if (!canonicalDirectory(copy.path)) return;
  if (copy.owner !== thread.id || copy.phase !== "ready" || !registeredWorktree(copy)) throw new Error("worktree registration cannot be confirmed");
  return copy.path;
}

function ownedScratch(project: Project, thread: ThreadRecord): string | undefined {
  const path = scratchPath(project, thread.id);
  return canonicalDirectory(scratchRoot(project)) && canonicalDirectory(path) && path;
}

// Only a direct child named for this thread, as release.ts indexes a release root. An entry for
// the project directory or a release root is a placeholder for a failure and is never measured.
function ownedRelease(project: Project, thread: ThreadRecord, path: string): string | undefined {
  const root = dirname(path);
  if (basename(path).split("-", 2).join("-") !== thread.id || inside(project.dir, root)) throw new Error("release entry is not a thread directory");
  return canonicalDirectory(root) && canonicalDirectory(path) && path;
}

function requestsKeep(thread: ThreadRecord): boolean | "invalid" {
  // Only the declaration's shape counts. keep[].why is never read.
  const hold = join(metadata(thread), "cleanup.json");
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
  const state: ResidueState = structuredClone(options.state ?? { estimates: {}, estimated_at: null, kept: [], alerts: {} });
  const sink = collector(codec, slug, previous);
  const context: CleanupContext = { codec, slug, key, base: baseFields(slug, observedAt, "gc"), add: sink.add };

  const byIdentity = new Map<string, Candidate>();
  const gapped = new Set<string>();
  const accept = (thread: ThreadRecord, resource: Candidate["resource"], resolve: () => string | undefined,
    stored: Attempt | undefined, keep: boolean | "invalid") => {
    try {
      const path = resolve();
      if (!path) return;
      const stat = lstatSync(path, { bigint: true });
      const identity = `${stat.dev}:${stat.ino}`;
      if (byIdentity.has(identity)) return;
      const resource_id = privateId(key, ["cleanup", slug, resource, path]);
      const blocked = stored?.blocked ?? stored?.error;
      // A stored size describes the residue only while the outcome is not gone.
      const recorded = !stored?.gone && Number.isSafeInteger(stored?.bytes) && stored!.bytes! >= 0 ? stored!.bytes! : null;
      const estimated = state.estimates[resource_id]?.identity === identity ? state.estimates[resource_id] : undefined;
      byIdentity.set(identity, {
        resource_id, resource, thread_id: thread.id, path, identity, recorded, bytes: estimated?.bytes ?? recorded,
        measured_at: estimated && estimated.bytes !== null ? estimated.at : recorded !== null ? at : null,
        keep: keep === true, status: blocked ? "blocked" : "residual",
        reason: keep === "invalid" ? "invalid_keep" : keep ? "keep" : blocked ? classify(blocked) : "none",
      });
    } catch { gapped.add(thread.id); }
  };

  for (const thread of list(project)) {
    if (isOpen(thread)) continue;
    try {
      persistedCleanup(context, thread);
      // Only resources closed for at least 60 minutes count as residue.
      const closed = Date.parse(thread.archived_at ?? "");
      if (!Number.isFinite(closed) || at - closed < 60 * MIN) continue;
      const keep = requestsKeep(thread);
      const { scratch, release_work: release, ...worktree } = thread.cleanup ?? {};
      if (thread.working_copy && !worktree.gone) accept(thread, "worktree", () => ownedWorktree(thread), worktree, keep);
      accept(thread, "scratch", () => ownedScratch(project, thread), scratch, keep);
      for (const entry of release?.directories ?? []) accept(thread, "release_work", () => ownedRelease(project, thread, entry.path), entry, keep);
    } catch { gapped.add(thread.id); }
  }

  const candidates = [...byIdentity.values()].sort((a, b) => a.resource_id.localeCompare(b.resource_id));
  const batch = bounded(authorized?.batch, BATCH, BATCH);
  // Explicitly authorized estimates run in batches, at most every 15 minutes. New objects go first,
  // then the oldest estimates, so every object is measured again in turn.
  if (authorized?.enabled === true && (state.estimated_at === null || at - state.estimated_at >= INTERVAL)) {
    const last = (item: Candidate) => {
      const estimated = state.estimates[item.resource_id];
      return estimated?.identity === item.identity ? estimated.at : -Infinity;
    };
    const due = candidates.filter(item => at - last(item) >= INTERVAL).sort((a, b) => last(a) < last(b) ? -1 : last(a) > last(b) ? 1 : 0);
    for (const item of due.slice(0, batch)) {
      const bytes = estimate(item.path, item.identity, bounded(authorized.timeoutMs, 2000, 2000));
      state.estimates[item.resource_id] = { identity: item.identity, bytes, at };
      // A failed estimate drops the older one. Only a size in the thread record can stand in for it.
      item.bytes = bytes ?? item.recorded;
      item.measured_at = item.bytes === null ? null : at;
    }
    if (due.length) state.estimated_at = at;
  }
  const live = new Set(candidates.map(item => item.resource_id));
  for (const id of Object.keys(state.estimates)) if (!live.has(id)) delete state.estimates[id];

  const gaps = gapped.size;
  const leaked = candidates.filter(item => !item.keep);
  const sized = leaked.filter(item => item.bytes !== null);
  const total = sized.reduce((sum, item) => sum + item.bytes!, 0), largest = Math.max(0, ...sized.map(item => item.bytes!));
  // A size stays current for one full rotation plus one interval.
  const rotation = (Math.ceil(candidates.length / batch) + 1) * INTERVAL;
  const current = (items: Candidate[]) => items.every(item => item.measured_at !== null && at - item.measured_at <= rotation);
  // Known bytes are a lower bound, so they can confirm a breach. An all-clear needs a complete
  // inventory of current sizes, and anything less freezes the alert.
  const level: ResidueResult["level"] = total > 20 * GiB ? "critical" : total > 10 * GiB || largest > 5 * GiB ? "warning"
    : !gaps && current(leaked) ? null : "unknown";

  const stepper = alertStepper(codec, baseFields(slug, observedAt, "inventory"), state.alerts, sink.add);
  // An inventory counts only when every size in it is newer than the last counted one, so an old
  // estimate never confirms anything twice.
  const confirm = (subject: string, scope: string, items: Candidate[], level: ResidueResult["level"], channels?: Channel[]) => {
    const counted = Date.parse(stepper.get("W07", subject, scope)?.last_sample ?? "");
    const renewed = !items.some(item => item.measured_at !== null && item.measured_at <= counted);
    return stepper.step("W07", subject, scope, level !== "unknown" && renewed ? { level, sample: observedAt, at } : null, channels);
  };
  confirm(sha256(codec.canonicalJson(["W07", slug, "residue"])), "residue", leaked, level);

  // Requested retention is listed separately and never escalates. Over 10 GiB it still warns locally.
  // A kept directory that is gone is an empty inventory, so its alert recovers. A gap in that
  // thread freezes it.
  const keepSubject = (thread: string) => privateId(key, ["W07-keep", slug, thread]);
  const kept = new Map<string, Candidate[]>(state.kept.map(subject => [subject, []]));
  for (const item of candidates.filter(item => item.keep)) {
    const subject = keepSubject(item.thread_id);
    kept.set(subject, [...kept.get(subject) ?? [], item]);
  }
  const frozen = new Set([...gapped].map(keepSubject));
  state.kept = [...kept].filter(([subject, items]) => {
    const bytes = items.reduce((sum, item) => sum + (item.bytes ?? 0), 0);
    const next = confirm(subject, "keep", items, frozen.has(subject) ? "unknown" : bytes > 10 * GiB ? "warning" : current(items) ? null : "unknown", ["local"]);
    return next.phase !== "normal";
  }).map(([subject]) => subject);
  return {
    events: sink.events, state, total_bytes: total, largest_bytes: largest, unknown: leaked.length - sized.length, level, gaps,
    items: candidates.map(({ path: _path, identity: _identity, recorded: _recorded, ...item }) => item),
  };
}

// ---------------------------------------------------------------------------------------------
// W08 quota observation
// ---------------------------------------------------------------------------------------------

type Sampled = TelemetryFact<"quota.sampled">["payload"];
type Client = Sampled["quota_provider"];
const clients = new Set<string>(["codex", "claude", "antigravity"]);
const QUOTA_TTL = 10 * MIN, DEADLINE = 15_000;

export type QuotaSampler = (options: { providers: string[]; signal: AbortSignal }) => Promise<QuotaSnapshot>;

/** One real quota window: the family is its provider, pool and name, and the slot is its reset time. */
interface Meter { family: string; subject: string; scope: string; slot: number | null }

export interface QuotaState {
  sampled_at: number | null;
  alerts: Record<string, AlertState>;
  /** Windows behind an open alert, by alert key, so that a later window can recover them. */
  windows: Record<string, Meter[]>;
}

export interface QuotaOptions {
  observedAt: string;
  /** The group's allowed candidates, as dispatch would rate them. At least one. */
  candidates: QuotaCandidate[];
  previous?: readonly TelemetryEvent[];
  state?: QuotaState;
  /** An already read snapshot. Valid for 10 minutes and only for windows that have not reset. */
  snapshot?: QuotaSnapshot | null;
  /** Extra sampling, off by default. Shared per provider across the root, 15 second deadline. */
  sample?: QuotaSampler;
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
  skipped?: "rate" | "no_snapshot" | "no_candidates";
}

type Failure = NonNullable<Sampled["failure"]>;

// Extra samples are shared per sampler and provider, so concurrent projects asking for the same
// provider wait on one request. At its deadline the request is aborted and forgotten, so a reader
// that ignores the signal cannot hold up the next sample.
const inflight = new WeakMap<QuotaSampler, Map<string, Promise<QuotaSnapshot>>>();

async function sharedSample(sample: QuotaSampler, providers: string[], deadlineMs: number): Promise<QuotaSnapshot> {
  const requests = inflight.get(sample) ?? new Map<string, Promise<QuotaSnapshot>>();
  inflight.set(sample, requests);
  const missing = providers.filter(provider => !requests.has(provider));
  if (missing.length) {
    const controller = new AbortController(), { signal } = controller;
    const request = new Promise<QuotaSnapshot>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
      Promise.resolve().then(() => sample({ providers: missing, signal })).then(resolve, reject);
    });
    const timer = setTimeout(() => controller.abort(new DOMException("quota sampling timed out", "TimeoutError")), deadlineMs);
    const done = () => {
      clearTimeout(timer);
      for (const provider of missing) if (requests.get(provider) === request) requests.delete(provider);
    };
    request.then(done, done);
    for (const provider of missing) requests.set(provider, request);
  }
  const snapshots = await Promise.all(new Set(providers.map(provider => requests.get(provider)!)));
  return { sources: snapshots.flatMap(({ sources }) => sources), updated: snapshots.map(({ updated }) => updated).sort()[0] };
}

async function readQuota(options: QuotaOptions, providers: string[], at: number):
  Promise<{ snapshot?: QuotaSnapshot; failure?: Failure; skipped?: "no_snapshot" }> {
  const { snapshot, sample } = options;
  const deadlineMs = bounded(options.deadlineMs, DEADLINE, DEADLINE);
  // The same freshness rule for both sources: read at most 10 minutes before this observation.
  // A sampled snapshot may finish after the observation started, within the deadline.
  const fresh = (candidate: QuotaSnapshot, slack: number) => {
    const age = at - Date.parse(candidate.updated);
    return age >= -slack && age <= QUOTA_TTL;
  };
  if (snapshot && fresh(snapshot, 0)) return { snapshot };
  if (!sample) return { skipped: "no_snapshot" };
  try {
    const result = await sharedSample(sample, providers, deadlineMs);
    return fresh(result, deadlineMs) ? { snapshot: result } : { failure: "unavailable" };
  } catch (error) { return { failure: (error as Error | undefined)?.name === "TimeoutError" ? "timeout" : "unavailable" }; }
}

type Level = AlertSample["level"];
// Raw remaining percentage of the selected window: <=3% critical, <=10% warning, >15% clear.
const quotaLevel = (remaining: number): Level => remaining <= 3 ? "critical" : remaining <= 10 ? "warning" : remaining > 15 ? null : "hold";

export async function observeQuota(slug: string, options: QuotaOptions): Promise<QuotaResult> {
  const { observedAt, candidates, previous = [] } = options;
  const codec = await loadCodec();
  if (!codec.isUtc(observedAt)) throw new TypeError("Invalid observation time");
  const at = Date.parse(observedAt);
  const state: QuotaState = structuredClone(options.state ?? { sampled_at: null, alerts: {}, windows: {} });
  // Dispatch refuses an empty candidate set, and so does this observation.
  if (!candidates.length) return { events: [], state, readings: [], group: null, skipped: "no_candidates" };
  if (state.sampled_at !== null && at - state.sampled_at < 5 * MIN) return { events: [], state, readings: [], group: null, skipped: "rate" };
  // Dispatch returns a single candidate without reading quota, and so does this observation.
  const single = candidates.length === 1;
  const providers = [...new Set(candidates.map(({ quota_provider }) => quota_provider))].sort();
  const read = single ? {} : await readQuota(options, providers, at);
  if (read.skipped) return { events: [], state, readings: [], group: null, skipped: read.skipped };
  state.sampled_at = at;

  const snapshot = read.snapshot;
  const sources = snapshot?.sources ?? [];
  // Drop windows that already reset: the cached remaining no longer describes them.
  const accounts: QuotaSubscription[] = sources.flatMap(({ subscriptions }) => subscriptions).map(account => ({
    ...account, windows: account.windows.filter(window => !(Date.parse(window.resetsAt ?? "") <= at)),
  }));
  // A snapshot is identified by its read time and the sources used, never by when it was consumed.
  const sampleId = snapshot ? sha256(JSON.stringify([snapshot.updated, providers.map(id => sources.find(source => source.id === id) ?? null)]))
    : `${read.failure ?? "single"}:${observedAt}`;

  const readings: QuotaReading[] = candidates.map(candidate => {
    const provider = candidate.quota_provider;
    const model = candidate.quota_model ?? candidate.model ?? "";
    const reading: QuotaReading = {
      profile: candidate.name, quota_provider: provider, availability: "unavailable", failure: null,
      pool: provider === "antigravity" ? quotaPool(model) ?? "unknown" : "unknown", window: null, remaining_pct: null, resets_at: null,
    };
    // Dispatch returns the only candidate without reading quota. Never report it as measured.
    if (single) return { ...reading, availability: "single_candidate" };
    if (read.failure) return { ...reading, failure: read.failure };
    const source = sources.find(entry => entry.id === provider);
    if (source?.error) return { ...reading, failure: source.error };
    const rated = candidateQuota(candidate, accounts, at);
    if (!rated) {
      const own = accounts.filter(account => account.provider === provider);
      return { ...reading, failure: !source ? "missing" : own.length && own.every(account => account.error) ? "unavailable" : null };
    }
    const pool = provider === "antigravity" ? reading.pool : windowShape(rated).scopeModel ? "model" : "shared";
    const resets_at = rated.resetsAt && codec.isUtc(rated.resetsAt) ? rated.resetsAt : null;
    if (rated.unlimited) return { ...reading, pool, window: rated.name, availability: "unlimited", resets_at };
    return {
      ...reading, pool, window: rated.name, resets_at, remaining_pct: rated.remaining ?? null,
      availability: rated.score > 0 ? "available" : "exhausted",
    };
  });

  const sink = collector(codec, slug, previous);
  const updated = snapshot && codec.isUtc(snapshot.updated) && snapshot.updated <= observedAt ? snapshot.updated : null;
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
  if (single) return { events: sink.events, state, readings, group: "single_candidate" };

  const stepper = alertStepper(codec, baseFields(slug, observedAt, "watcher"), state.alerts, sink.add);
  // One alert object per real window: provider, pool, window name and reset. Providers report the
  // same reset a moment earlier or later on each read, so resets within five minutes are one.
  const meter = (provider: string, pool: string, scope: string, resets_at: string | null | undefined): Meter => {
    const family = sha256(codec.canonicalJson(["W08", slug, provider, pool, scope]));
    const time = Date.parse(resets_at ?? ""), slot = Number.isNaN(time) ? null : Math.round(time / (5 * MIN));
    return { family, subject: sha256(codec.canonicalJson([family, slot])), scope, slot };
  };
  // Every window in the snapshot, selected or not: after a reset another window is often the
  // tightest one, and the renewed window must still end the alert on its predecessor.
  const metered = accounts.filter(account => !account.error).flatMap(({ provider, windows }) => windows.filter(window => windowShape(window).duration).map(window => ({
    ...meter(provider, provider === "antigravity" ? window.pool ?? "unknown" : windowShape(window).scopeModel ? "model" : "shared", window.name, window.resetsAt),
    remaining: window.unlimited ? Infinity : window.remaining,
  })));
  const renewed = (old: Meter) => metered.some(({ family, slot, remaining }) => family === old.family && remaining > 10
    && (remaining === Infinity || (slot !== null && (old.slot === null || slot > old.slot))));
  // Readings of one window merge to the lowest remaining, so candidate order does not matter.
  const windows = new Map<string, Meter & { remaining: number }>();
  for (const reading of readings) {
    if (!reading.window || !clients.has(reading.quota_provider)) continue;
    const entry = meter(reading.quota_provider, reading.pool, reading.window, reading.resets_at);
    const remaining = reading.availability === "unlimited" ? Infinity : reading.remaining_pct ?? 0;
    windows.set(entry.subject, { ...entry, remaining: Math.min(remaining, windows.get(entry.subject)?.remaining ?? Infinity) });
  }
  // Step one alert and remember the windows behind it while it is open.
  const follow = (subject: string, scope: string, sample: AlertSample | null, behind: Meter[]) => {
    const key = alertKey(codec, slug, "W08", subject, scope);
    const { phase } = stepper.step("W08", subject, scope, sample);
    if (phase === "open" || phase === "escalated") state.windows[key] = behind;
    else delete state.windows[key];
  };
  const tracked = new Map(Object.values(state.windows).flat().map(window => [window.subject, window]));
  for (const [subject, { remaining, ...window }] of [...windows].sort(([a], [b]) => a.localeCompare(b))) {
    follow(subject, window.scope, { level: quotaLevel(remaining), sample: sampleId, at }, [window]);
  }
  for (const old of tracked.values()) {
    // Not selected and not replaced by a usable later window: no evidence, so the alert freezes.
    if (!windows.has(old.subject)) follow(old.subject, old.scope, renewed(old) ? { level: null, sample: sampleId, at, recover: true } : null, [old]);
  }
  // Three unreadable samples in a row only raise a local notice per provider.
  for (const provider of [...new Set(readings.map(reading => reading.quota_provider))].sort()) {
    if (!clients.has(provider)) continue;
    const own = readings.filter(reading => reading.quota_provider === provider);
    const unreadable = own.every(reading => reading.availability === "unavailable" && reading.failure !== null);
    const notice = sha256(codec.canonicalJson(["W08", slug, provider, "unreadable"]));
    stepper.step("W08", notice, "unreadable", { level: unreadable ? "info" : null, sample: sampleId, at }, ["local"], { ...timings.W08, need: 3 });
  }
  // Exhausted only when every allowed candidate is determinable and at zero. Recovery follows the
  // same rule as a window: two samples above 15%, or a later window confirmed usable.
  const usable = readings.filter(({ availability }) => availability === "available" || availability === "unlimited");
  const exhausted = readings.every(({ availability }) => availability === "exhausted");
  const group = exhausted ? "exhausted" : usable.length ? "available" : "undetermined";
  const groupSubject = sha256(codec.canonicalJson(["W08", slug, "group", candidates.map(({ name }) => name).sort()]));
  const blocking = state.windows[alertKey(codec, slug, "W08", groupSubject, "group")] ?? [];
  const best = Math.max(...usable.map(({ remaining_pct }) => remaining_pct ?? Infinity));
  const recover = best > 10 && blocking.some(renewed);
  const sample: AlertSample | null = exhausted ? { level: "critical", sample: sampleId, at }
    : usable.length ? { level: recover || best > 15 ? null : "hold", sample: sampleId, at, recover } : null;
  follow(groupSubject, "group", sample, exhausted ? [...windows.values()].map(({ remaining: _remaining, ...window }) => window) : blocking);
  return { events: sink.events, state, readings, group };
}
