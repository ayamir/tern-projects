// W07 residue inventory, W08 quota observation and the alert steps that W05, W07 and W08 share.
// Every function projects facts that are already on disk or passed in. None of them writes,
// removes or previews a cleanup, or contacts a provider unless the caller passes a sampler.
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { lstatSync, type BigIntStats } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sameCreatedIdentity } from "../git-disposal.ts";
import { readJson, sha256 } from "../lib.ts";
import { candidateQuota, quotaPool, windowShape, type QuotaCandidate, type QuotaSnapshot, type QuotaSource, type QuotaSubscription, type QuotaWindow } from "../quota.ts";
import { reclamation, scratchPath, scratchRoot } from "../reclamation.ts";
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
  since?: number;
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
  /**
   * A qualifying level, null for a valid sample below the threshold, "hold" inside a hysteresis band,
   * "low" for a reading past the threshold that limits nothing: it only interrupts a recovery, or
   * "unproven" when data is missing: it does not even do that.
   */
  level: Severity | null | "hold" | "low" | "unproven";
  /** For "low" and "unproven": the worst level still possible, none if absent. Runs at worse ones end. */
  worst?: AlertSample["level"];
  /** Distinct sample identity: a repeated snapshot or measurement never counts twice. */
  sample: string;
  at: number;
  /** Recover at once, e.g. a new quota window confirmed available. */
  recover?: boolean;
  /** Continuity broke before this sample, so consecutive counts start again. The cooldown stays. */
  restart?: boolean;
}

export interface AlertTransition { transition: "open" | "escalate" | "recover"; severity: Severity; episode: number }

const severities: Severity[] = ["info", "warning", "critical"];
const rank: Record<Severity, number> = { info: 0, warning: 1, critical: 2 };
const isActive = (state?: AlertState): boolean => state?.phase === "open" || state?.phase === "escalated";
const initial = (): AlertState => ({ phase: "normal", episode: 0, severity: null, counts: {}, last_sample: null, clear: 0, sent: {} });

// Deterministic: (previous, sample) -> next. A missing sample (lost data) freezes the state.
// Each level counts its own consecutive samples, so a first severe sample neither opens nor
// escalates at that level by itself. An escalation may pass the cooldown once.
export function stepAlert(previous: AlertState | undefined, sample: AlertSample | null, timing: RuleTiming):
  { next: AlertState; transition?: AlertTransition } {
  const state: AlertState = previous ? structuredClone(previous) : initial();
  if (!sample || sample.sample === state.last_sample) return { next: state };
  const active = isActive(state);
  const { level, at } = sample;
  if (level !== "unproven") state.last_sample = sample.sample;
  if (sample.restart) Object.assign(state, { counts: {}, clear: 0 });
  if (level === "low" || level === "unproven") {
    for (const severity of severities.slice(severities.indexOf(sample.worst as Severity) + 1)) delete state.counts[severity];
    if (level === "low") state.clear = 0;
    if (!active && !Object.keys(state.counts).length) state.phase = "normal";
    return { next: state };
  }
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
  if (!active && !state.counts.info) state.since = at;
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
      // A state that never opened equals no state, unless it took over a cooldown that still runs.
      // Dropping it keeps past quota windows from piling up.
      const cooling = Object.values(next.sent).some(sent => Date.parse(base.observed_at) - sent < timing.cooldownMs);
      if (next.phase === "normal" && !next.episode && !cooling) delete alerts[key];
      else alerts[key] = next;
      if (transition) add({ ...alertFact(codec, base, rule, subject, scope, transition, channels),
        duration_ms: next.since === undefined ? null : Math.max(0, Date.parse(base.observed_at) - next.since) });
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
  const unchanged = (name: string, known: string) => {
    if (id(fs.lstatSync(name, { bigint: true })) !== known) throw new Error("identity");
  };
  const walk = (stat: typeof root) => {
    blocks += stat.blocks;
    const measured: [string, string][] = [];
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
        // Its name must still mean the directory just measured, now and once its siblings are done.
        unchanged(name, id(entry));
        measured.push([name, id(entry)]);
      } else if (entry.nlink === 1n) blocks += entry.blocks;
      else if (!linked.has(id(entry))) { linked.add(id(entry)); blocks += entry.blocks; }
    }
    for (const [name, known] of measured) unchanged(name, known);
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

// Exit status of a measurement that found the tree changing under it.
const CHANGED = 3;

function estimate(path: string, identity: string, timeoutMs: number): number | null | "changed" {
  const script = `try { (${measureTree})(process.argv[1], process.argv[2]); }
    catch (error) { process.exit(error.message === "identity" || ["ENOENT", "ENOTDIR"].includes(error.code) ? ${CHANGED} : 1); }`;
  const result = spawnSync(process.execPath, ["-e", script, path, identity], {
    encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64,
  });
  if (result.status === CHANGED) return "changed";
  // A timeout or any other failure is unknown, never zero.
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
  /** Whether the thread asked to keep it. Null while its declaration cannot be read. */
  keep: boolean | null;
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

// The identity of the canonical directory now at a path, or undefined when there is none.
function identityAt(path: string): string | undefined {
  try {
    const stat = canonicalDirectory(path);
    return stat && `${stat.dev}:${stat.ino}`;
  } catch { return undefined; }
}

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

// The declared retention, or null when the declaration is damaged: neither kept nor leaked.
// Only its shape counts. keep[].why is never read.
function requestsKeep(thread: ThreadRecord): boolean | null {
  const hold = join(metadata(thread), "cleanup.json");
  const stat = lstatSync(hold, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile()) return null;
  let declaration: { keep?: unknown } | null;
  try { declaration = readJson<{ keep?: unknown }>(hold); } catch { return null; }
  if (!declaration || typeof declaration !== "object" || Array.isArray(declaration)) return null;
  if (declaration.keep === undefined) return false;
  return Array.isArray(declaration.keep) ? declaration.keep.length > 0 : null;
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
  // GC's own ownership rule. It reads the other projects' records only when there is a release entry.
  const { confirmOwner } = reclamation(project).release;
  const ownedRelease = (thread: ThreadRecord, path: string): string | undefined => {
    if (!canonicalDirectory(dirname(path)) || !canonicalDirectory(path)) return;
    confirmOwner(thread, path);
    return path;
  };
  const accept = (thread: ThreadRecord, resource: Candidate["resource"], resolve: () => string | undefined,
    stored: Attempt | undefined, keep: boolean | null) => {
    try {
      const path = resolve(), identity = path && identityAt(path);
      if (!path || !identity || byIdentity.has(identity)) return;
      const resource_id = privateId(key, ["cleanup", slug, resource, path]);
      const blocked = stored?.blocked ?? stored?.error;
      // A stored size describes the residue only while the outcome is not gone.
      const recorded = !stored?.gone && Number.isSafeInteger(stored?.bytes) && stored!.bytes! >= 0 ? stored!.bytes! : null;
      const estimated = state.estimates[resource_id]?.identity === identity ? state.estimates[resource_id] : undefined;
      byIdentity.set(identity, {
        resource_id, resource, thread_id: thread.id, path, identity, recorded, bytes: estimated?.bytes ?? recorded,
        measured_at: estimated && estimated.bytes !== null ? estimated.at : recorded !== null ? at : null,
        keep, status: blocked ? "blocked" : "residual",
        reason: keep === null ? "invalid_keep" : keep ? "keep" : blocked ? classify(blocked) : "none",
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
      if (keep === null) gapped.add(thread.id);
      const { scratch, release_work: release, ...worktree } = thread.cleanup ?? {};
      if (thread.working_copy && !worktree.gone) accept(thread, "worktree", () => ownedWorktree(thread), worktree, keep);
      accept(thread, "scratch", () => ownedScratch(project, thread), scratch, keep);
      for (const entry of release?.directories ?? []) accept(thread, "release_work", () => ownedRelease(thread, entry.path), entry, keep);
    } catch { gapped.add(thread.id); }
  }

  const candidates = [...byIdentity.values()].sort((a, b) => a.resource_id.localeCompare(b.resource_id));
  const batch = bounded(authorized?.batch, BATCH, BATCH);
  // Explicitly authorized estimates run in batches, at most every 15 minutes. New objects go first,
  // then the oldest estimates, so every object is measured again in turn.
  const changed = new Set<Candidate>();
  if (authorized?.enabled === true && (state.estimated_at === null || at - state.estimated_at >= INTERVAL)) {
    const last = (item: Candidate) => {
      const estimated = state.estimates[item.resource_id];
      return estimated?.identity === item.identity ? estimated.at : -Infinity;
    };
    const due = candidates.filter(item => at - last(item) >= INTERVAL).sort((a, b) => last(a) < last(b) ? -1 : last(a) > last(b) ? 1 : 0);
    for (const item of due.slice(0, batch)) {
      const estimated = estimate(item.path, item.identity, bounded(authorized.timeoutMs, 2000, 2000));
      if (estimated === "changed") changed.add(item);
      const bytes = estimated === "changed" ? null : estimated;
      state.estimates[item.resource_id] = { identity: item.identity, bytes, at };
      // A failed estimate drops the older one. Only a size in the thread record can stand in for it.
      item.bytes = bytes ?? item.recorded;
      item.measured_at = item.bytes === null ? null : at;
    }
    if (due.length) state.estimated_at = at;
  }
  // Measuring takes time. Neither an estimate nor a recorded size describes a directory that was
  // replaced since it was resolved, or whose contents were replaced while it was measured.
  for (const item of candidates) {
    const replaced = identityAt(item.path) !== item.identity;
    if (!replaced && !changed.has(item)) continue;
    Object.assign(item, { bytes: null, measured_at: null });
    if (replaced) delete state.estimates[item.resource_id];
    gapped.add(item.thread_id);
  }
  const live = new Set(candidates.map(item => item.resource_id));
  for (const id of Object.keys(state.estimates)) if (!live.has(id)) delete state.estimates[id];

  const gaps = gapped.size;
  const leaked = candidates.filter(item => item.keep === false);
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
  for (const item of candidates.filter(item => item.keep === true)) {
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
// Providers report one reset a moment earlier or later on each read.
const JITTER = MIN;

export type QuotaSampler = (options: { providers: string[]; signal: AbortSignal }) => Promise<QuotaSnapshot>;

/** Rows of one provider group: in this window, in all windows of its kind, and in those due earlier (null: unknown). */
interface Tally {
  own: number; total: number; early: number | null;
  /** This window is no longer reported, and all rows of the group were since seen in others. */
  gone?: true;
}

/**
 * One real quota window of one account, anchored at the reset time it was first seen with. The rows a
 * provider lists for one pool, window and reset are one window, and the lowest of them is its reading.
 */
interface Meter {
  subject: string;
  /** Provider, pool and window name. */
  kind: string;
  /**
   * The account by name, then by position among the accounts sharing that name, and how many did
   * when the window was first seen.
   * shortcut: accounts without distinct names that swap places look replaced, until readers report stable ids.
   */
  owner: string;
  position: number;
  peers: number;
  scope: string;
  reset: number | null;
  /** The rows last confirmed in this window by provider group, healthy or not. */
  rows: Record<string, Tally>;
  /**
   * What the current alert has to see again before good news counts: the groups with a row that was
   * not clear at the last low reading. Rows of one group have no identity of their own, so losing
   * any of them leaves the low one unaccounted for.
   */
  awaits: Record<string, Tally>;
  /** The candidates this window decided last. In a group alert, those it kept at zero. */
  limits: string[];
  /** Other alerts opened before they proved to be about this window. They close with this one. */
  merged?: Record<string, AlertState>;
}

// Judged by distance, never by a fixed time grid. An unknown reset time equals no known one.
const sameReset = (a: number | null, b: number | null): boolean => a === null || b === null ? a === b : Math.abs(a - b) <= JITTER;

export interface QuotaState {
  sampled_at: number | null;
  alerts: Record<string, AlertState>;
  /** The windows behind each alert, by alert key: they anchor later readings and tie recovery to their account. */
  windows: Record<string, Meter[]>;
  /** The latest read counted from each provider. An earlier one that comes back is a replay. */
  reads: Record<string, { updated: number; version: string }>;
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

function sharedSample(sample: QuotaSampler, providers: string[], deadlineMs: number): Map<string, Promise<QuotaSnapshot>> {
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
  return new Map(providers.map(provider => [provider, requests.get(provider)!]));
}

/** What was read for one provider. A read without a source or failure did not include that provider. */
interface Read { source?: QuotaSource; updated?: string; failure?: Failure }

// Drop windows that already reset: the cached remaining no longer describes them. The rest get one
// order, so equally tight windows rate the same however the provider lists them.
const unexpired = (source: QuotaSource | undefined, at: number): QuotaSubscription[] => (source?.subscriptions ?? []).map(account => {
  const key = ({ name, pool, group, resetsAt }: QuotaWindow) => JSON.stringify([name, pool, group, resetsAt]);
  const windows = account.windows.filter(window => !(Date.parse(window.resetsAt ?? "") <= at));
  return { ...account, windows: windows.sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0) };
});

async function readQuota(options: QuotaOptions, providers: string[], at: number): Promise<Map<string, Read> | undefined> {
  const { snapshot, sample, candidates } = options;
  const deadlineMs = bounded(options.deadlineMs, DEADLINE, DEADLINE);
  // The same freshness rule for both sources: read at most 10 minutes before this observation.
  // A sampled snapshot may finish after the observation started, within the deadline.
  const fresh = (candidate: QuotaSnapshot, slack: number) => {
    const age = at - Date.parse(candidate.updated);
    return age >= -slack && age <= QUOTA_TTL;
  };
  const pick = ({ sources, updated }: QuotaSnapshot, provider: string): Read => ({ source: sources.find(({ id }) => id === provider), updated });
  const cached = snapshot && fresh(snapshot, 0) ? snapshot : undefined;
  if (!cached && !sample) return;
  const reads = new Map<string, Read>();
  for (const provider of cached ? providers : []) {
    const read = pick(cached!, provider);
    // The cache has no such provider, or every window that rates a candidate has reset since the
    // read. Only a new sample of that provider can tell.
    const outdated = candidates.some(candidate => candidate.quota_provider === provider
      && candidateQuota(candidate, read.source?.subscriptions ?? [], at) && !candidateQuota(candidate, unexpired(read.source, at), at));
    if (!sample || (read.source && !outdated)) reads.set(provider, read);
  }
  const missing = providers.filter(provider => !reads.has(provider));
  if (sample && missing.length) {
    await Promise.all([...sharedSample(sample, missing, deadlineMs)].map(async ([provider, request]) => {
      try {
        const result = await request;
        reads.set(provider, fresh(result, deadlineMs) ? pick(result, provider) : { failure: "unavailable" });
      } catch (error) {
        reads.set(provider, { failure: (error as Error | undefined)?.name === "TimeoutError" ? "timeout" : "unavailable" });
      }
    }));
  }
  return reads;
}

// A read is identified by its time and the normalized fields this observation uses. Other providers,
// object key order and the order of accounts or windows never make it a new sample.
function readVersion({ source, updated, failure }: Read, observedAt: string): string {
  if (failure) return `${failure}:${observedAt}`;
  const ordered = (rows: unknown[][]) => rows.map(row => JSON.stringify(row)).sort();
  return sha256(JSON.stringify([updated, source && [source.id, source.error ?? null, ordered(source.subscriptions.map(account => [
    account.provider, account.name ?? null, account.error ?? null, ordered(account.windows.map(window => [
      window.name, window.remaining, window.resetsAt ?? null, !!window.unlimited, window.pool ?? null, window.group ?? null,
    ])),
  ]))]]));
}

type Level = AlertSample["level"];
// Raw remaining percentage of the selected window: <=3% critical, <=10% warning, >15% clear.
const quotaLevel = (remaining: number): Level => remaining <= 3 ? "critical" : remaining <= 10 ? "warning" : remaining > 15 ? null : "hold";
const isLow = (remaining: number): boolean => !["hold", null].includes(quotaLevel(remaining));

export async function observeQuota(slug: string, options: QuotaOptions): Promise<QuotaResult> {
  const { observedAt, candidates, previous = [] } = options;
  const codec = await loadCodec();
  if (!codec.isUtc(observedAt)) throw new TypeError("Invalid observation time");
  const at = Date.parse(observedAt);
  const state: QuotaState = structuredClone(options.state ?? { sampled_at: null, alerts: {}, windows: {}, reads: {} });
  // Dispatch refuses an empty candidate set, and so does this observation.
  if (!candidates.length) return { events: [], state, readings: [], group: null, skipped: "no_candidates" };
  if (state.sampled_at !== null && at - state.sampled_at < 5 * MIN) return { events: [], state, readings: [], group: null, skipped: "rate" };
  // Dispatch returns a single candidate without reading quota, and so does this observation.
  const single = candidates.length === 1;
  const providers = [...new Set(candidates.map(({ quota_provider }) => quota_provider))].sort();
  const reads = single ? new Map<string, Read>() : await readQuota(options, providers, at);
  if (!reads) return { events: [], state, readings: [], group: null, skipped: "no_snapshot" };
  state.sampled_at = at;

  const accounts = [...reads.values()].flatMap(({ source }) => unexpired(source, at));
  const versions = new Map(providers.map(provider => [provider, single ? `single:${observedAt}` : readVersion(reads.get(provider)!, observedAt)]));
  // Events and alerts share this: a read no later than the last counted one, unless it is that one,
  // is a replay and proves nothing new.
  const replayed = new Set<string>();
  for (const [provider, { updated, failure }] of reads) {
    if (failure) continue;
    const next = { updated: Date.parse(updated!), version: versions.get(provider)! }, last = state.reads[provider];
    if (last && next.updated <= last.updated && next.version !== last.version) replayed.add(provider);
    else state.reads[provider] = next;
  }

  const readings: QuotaReading[] = candidates.map(candidate => {
    const provider = candidate.quota_provider;
    const model = candidate.quota_model ?? candidate.model ?? "";
    const reading: QuotaReading = {
      profile: candidate.name, quota_provider: provider, availability: "unavailable", failure: null,
      pool: provider === "antigravity" ? quotaPool(model) ?? "unknown" : "unknown", window: null, remaining_pct: null, resets_at: null,
    };
    // Dispatch returns the only candidate without reading quota. Never report it as measured.
    if (single) return { ...reading, availability: "single_candidate" };
    const { source, failure = source?.error } = reads.get(provider)!;
    if (failure) return { ...reading, failure };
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
  for (const reading of readings) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(reading.profile) || !clients.has(reading.quota_provider) || replayed.has(reading.quota_provider)) continue;
    const window_min = reading.window ? Math.round((windowShape({ name: reading.window }).duration ?? 0) / MIN) || null : null;
    const payload: Sampled = {
      sample_id: "", quota_provider: reading.quota_provider as Client, pool: reading.pool, window_min,
      remaining_pct: reading.remaining_pct, resets_at: reading.resets_at, availability: reading.availability, failure: reading.failure,
    };
    // The same snapshot read again yields the same sample. Percentages may be fractional.
    payload.sample_id = sha256(codec.canonicalJson([versions.get(reading.quota_provider)!, reading.profile, reading.quota_provider, reading.pool, reading.window,
      reading.resets_at, reading.availability, reading.failure, String(reading.remaining_pct)]));
    const updated = reads.get(reading.quota_provider)?.updated;
    const base = baseFields(slug, observedAt, "quota");
    if (updated && codec.isUtc(updated) && updated <= observedAt) Object.assign(base, { ts: updated, time_quality: "source" });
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
  const keyOf = (meter: Meter) => alertKey(codec, slug, "W08", meter.subject, meter.scope);
  // The anchors of this project, each once. A window's own entry outranks its copy in a group alert.
  const tracked = new Map<string, Meter>();
  for (const [key, meters] of Object.entries(state.windows)) {
    for (const meter of meters) if (key === keyOf(meter) || !tracked.has(meter.subject)) tracked.set(meter.subject, meter);
  }
  // Two alerts prove to be about one window. The more severe open one goes on, with the counts and
  // the cooldown of both.
  const merge = (from: Meter, into: Meter): Meter => {
    const weight = (meter: Meter, alert = state.alerts[keyOf(meter)]) => !alert ? -1 : isActive(alert) ? 1 + rank[alert.severity!] : 0;
    const [kept, gone] = weight(from) > weight(into) ? [from, into] : [into, from];
    const alert = state.alerts[keyOf(kept)], other = state.alerts[keyOf(gone)];
    if (other) {
      for (const severity of severities) {
        const [x, y] = [alert.counts[severity], other.counts[severity]];
        if (y && (!x || y.n > x.n)) alert.counts[severity] = y;
        if (other.sent[severity] !== undefined) alert.sent[severity] = Math.max(alert.sent[severity] ?? 0, other.sent[severity]!);
      }
      alert.clear = Math.min(alert.clear, other.clear);
    }
    delete state.alerts[keyOf(gone)];
    delete state.windows[keyOf(gone)];
    const sum = (x: Record<string, Tally>, y: Record<string, Tally>) => Object.fromEntries([...new Set([...Object.keys(x), ...Object.keys(y)])].map(group =>
      [group, x[group] && y[group] ? { own: x[group].own + y[group].own, total: Math.max(x[group].total, y[group].total), early: null } : x[group] ?? y[group]]));
    const join = (x: Meter, y: Meter): Meter => ({
      ...into, subject: kept.subject, rows: sum(x.rows, y.rows), awaits: sum(x.awaits, y.awaits), limits: [...new Set([...x.limits, ...y.limits])],
      merged: { ...x.merged, ...y.merged, ...(isActive(other) && { [gone.subject]: other }) },
    });
    for (const [key, meters] of Object.entries(state.windows)) {
      const same = meters.filter(({ subject }) => subject === from.subject || subject === into.subject);
      if (same.length) state.windows[key] = [...meters.filter(meter => !same.includes(meter)), same.length > 1 ? join(same[0], same[1]) : { ...same[0], subject: kept.subject }];
    }
    return join(from, into);
  };
  const left = (window: QuotaWindow) => window.unlimited ? Infinity : window.remaining;
  const resetOf = (window: QuotaWindow) => Number.isNaN(Date.parse(window.resetsAt ?? "")) ? null : Date.parse(window.resetsAt!);
  const groupOf = (window: QuotaWindow) => sha256(JSON.stringify([window.group ?? null]));
  const count = (entries: { windows: QuotaWindow[] }[], group: string) => entries.flatMap(({ windows }) => windows).filter(window => groupOf(window) === group).length;
  // Every window of every account, merged once. Opening, own recovery and renewal all read this.
  const counted = accounts.filter(({ provider }) => clients.has(provider) && !replayed.has(provider));
  const metered = counted.filter(account => !account.error).flatMap(account => {
    const peers = counted.filter(({ provider, name }) => provider === account.provider && name === account.name);
    const owner = sha256(JSON.stringify([account.provider, account.name ?? null])), position = peers.indexOf(account);
    let anchors = [...tracked.values()].filter(meter => meter.owner === owner && meter.position === position);
    const rows = account.windows.filter(window => windowShape(window).duration).map(window => {
      const pool = account.provider === "antigravity" ? window.pool ?? "unknown" : windowShape(window).scopeModel ? "model" : "shared";
      return { window, kind: sha256(JSON.stringify(["W08", slug, account.provider, pool, window.name])), reset: resetOf(window) };
    }).sort((a, b) => left(a.window) - left(b.window) || 0);
    const found: { kind: string; reset: number | null; anchor?: Meter; windows: QuotaWindow[] }[] = [];
    const owned = (anchor: Meter | undefined, group: string) => anchor?.rows[group]?.gone ? 0 : anchor?.rows[group]?.own ?? 0;
    const undated = (kind: string, group: string) => rows.filter(row => row.kind === kind && row.reset === null && groupOf(row.window) === group).length;
    const place = ({ window, kind, reset }: typeof rows[number], anchor?: Meter) => {
      const entry = found.find(entry => entry.kind === kind && (anchor ? entry.anchor === anchor : sameReset(entry.reset, reset)));
      if (entry) entry.windows.push(window);
      else found.push({ kind, reset: anchor?.reset ?? reset, anchor, windows: [window] });
    };
    // Reset times tell windows apart first.
    for (const row of rows) if (row.reset !== null) place(row, anchors.find(({ kind, reset }) => kind === row.kind && sameReset(reset, row.reset)));
    // A window first seen without a reset time takes the one now reported for a low row of it, the
    // lowest if there are several. If that window is known already and has gained the row, both are one.
    for (const anchor of anchors.filter(({ reset }) => reset === null)) {
      const waits = Object.keys(anchor.awaits).length ? anchor.awaits : anchor.rows;
      const dated = Object.keys(waits).filter(group => undated(anchor.kind, group) < waits[group].own);
      const next = found.find(entry => entry.kind === anchor.kind && dated.some(group => count([entry], group) > owned(entry.anchor, group)));
      if (!next) continue;
      const one = next.anchor ? merge(anchor, next.anchor) : { ...anchor, reset: next.reset };
      anchors = [one, ...anchors.filter(other => other !== anchor && other !== next.anchor)];
      next.anchor = one;
    }
    // A row without a reset time belongs to a running window that still misses a row of its group. All
    // others are one window, never part of one with a reset time.
    for (const row of rows) if (row.reset === null) {
      const group = groupOf(row.window), same = anchors.filter(({ kind }) => kind === row.kind);
      place(row, same.find(anchor => anchor.reset !== null && anchor.reset > at
        && count(found.filter(entry => entry.anchor === anchor), group) < owned(anchor, group)) ?? same.find(({ reset }) => reset === null));
    }
    for (const anchor of anchors) if (!found.some(entry => entry.anchor === anchor)) {
      for (const [group, row] of Object.entries(anchor.rows)) {
        if (!undated(anchor.kind, group) && count(found.filter(({ kind }) => kind === anchor.kind), group) >= row.total) row.gone = true;
      }
    }
    return found.map(({ kind, reset, anchor, windows }) => {
      const remaining = Math.min(...windows.map(left)), groups = new Set(windows.map(groupOf));
      const rows = { ...anchor?.rows }, awaits = { ...anchor?.awaits };
      for (const group of new Set([...Object.keys(rows), ...groups])) {
        const all = found.filter(entry => entry.kind === kind);
        const now: Tally = {
          own: count([{ windows }], group), total: count(all, group),
          // Rows without a reset time do not tell what is due earlier, so the last known count stays.
          early: undated(kind, group) ? rows[group]?.early ?? null : count(all.filter(entry => entry.reset! < reset!), group),
        };
        // While a row of the group is missing, it may still belong here.
        if (now.total >= (rows[group]?.total ?? 0)) rows[group] = now;
        if (awaits[group]?.early === null && now.total >= awaits[group].total) awaits[group] = { ...awaits[group], early: now.early };
        if (!isLow(remaining) || !groups.has(group) || awaits[group]?.total > now.total) continue;
        if (windows.some(window => groupOf(window) === group && quotaLevel(left(window)) !== null)) awaits[group] = now;
        else delete awaits[group];
      }
      // Without a reset time the window is named by its first observation, so the next one differs.
      const meter: Meter = {
        subject: anchor?.subject ?? sha256(JSON.stringify([kind, owner, position, reset ?? observedAt])),
        kind, owner, position, peers: anchor?.peers ?? peers.length, scope: sha256(windows[0].name), reset, rows, awaits,
        limits: anchor?.limits ?? [], ...(anchor?.merged && { merged: anchor.merged }),
      };
      return { meter, account, windows, groups, peers: peers.length, remaining };
    });
  });
  type Metered = typeof metered[number];
  const own = new Map(metered.map(entry => [entry.meter.subject, entry]));
  for (const [key, meters] of Object.entries(state.windows)) {
    state.windows[key] = meters.map(old => {
      const now = own.get(old.subject)?.meter ?? tracked.get(old.subject);
      return now ? { ...old, reset: now.reset, rows: now.rows } : old;
    });
  }
  // The window that limits a candidate within one account, found by the exact row dispatch rates.
  const limiting = (candidate: QuotaCandidate, account: QuotaSubscription) => {
    const rated = candidateQuota(candidate, [account], at);
    const entry = rated && metered.find(({ account: holder, windows }) => holder === account && windows.some(window => window.name === rated.name
      && (rated.unlimited ? window.unlimited : !window.unlimited && window.remaining === rated.remaining && window.resetsAt === rated.resetsAt)
      && (account.provider !== "antigravity" || window.pool === quotaPool(candidate.quota_model ?? candidate.model ?? ""))));
    return entry && { ...entry, rated, candidate };
  };
  const alike = (old: Meter) => metered.filter(({ meter }) => meter.kind === old.kind && meter.owner === old.owner && meter.position === old.position);
  // The rows an alert waits for, wherever they are reported now: whether all are there, whether that
  // proves anything about its window, and the windows that hold them, its own included. Rows still
  // in their window, as told by reset time, speak for themselves. One that is now due earlier than
  // its window was has not been renewed, so it proves nothing. Nor does one in an unknown window
  // before the old one is due.
  const evidence = (old: Meter) => {
    const here = own.get(old.subject), all = alike(old);
    const moved = Object.keys(old.awaits).filter(group => count([{ windows: here?.windows.filter(window => resetOf(window) !== null) ?? [] }], group) < old.awaits[group].own);
    const early = all.filter(({ meter }) => old.reset !== null && meter.subject !== old.subject && (meter.reset === null ? old.reset > at : meter.reset < old.reset));
    const present = moved.every(group => count(all, group) >= old.awaits[group].total);
    const holders = all.filter(entry => entry === here || moved.some(group => entry.groups.has(group)));
    return {
      present, holders, lowest: Math.min(...holders.map(({ remaining }) => remaining)),
      proven: present && moved.every(group => count(early, group) <= (old.awaits[group].early ?? Infinity)),
    };
  };
  // A window is over only when its own account no longer reports it and reports usable later ones
  // for its groups. Accounts sharing a name cannot be told apart for certain, so any of them may
  // still hold it, as may one without a reset time before the old one is due. Another account, or
  // one that is missing, proves nothing.
  const renewal = (old: Meter): Metered | undefined => {
    if (metered.some(({ meter }) => meter.kind === old.kind && meter.owner === old.owner
      && (sameReset(old.reset, meter.reset) || meter.reset === null && old.reset! > at))) return;
    const next = alike(old).filter(({ meter, groups }) => (meter.reset === null || meter.reset > old.reset!) && Object.keys(old.rows).some(group => old.rows[group].own && groups.has(group)));
    const { proven, lowest } = evidence(old);
    return next.length && proven && !isLow(lowest) && next.every(({ peers, remaining }) => peers === old.peers && !isLow(remaining)) ? next[0] : undefined;
  };
  // The worst level an alert's window can still be at. Dispatch reading more for every candidate the
  // window decided last rules out worse ones, and so do its own rows once all of them are reported.
  // What was not read may be at zero.
  const worst = (old: Meter): Level => {
    const { present, holders, lowest } = evidence(old);
    const rated = old.limits.map(name => {
      const reading = readings.find(({ profile }) => profile === name);
      return !reading || replayed.has(reading.quota_provider) ? 0 : reading.availability === "unlimited" ? Infinity : reading.remaining_pct ?? 0;
    });
    return quotaLevel(Math.max(Math.min(...rated), present && holders.every(({ peers }) => peers === old.peers) ? lowest : 0));
  };
  // A window's reading as a sample. Only the row dispatch rates opens or escalates. Any other low row
  // of the window, or one that moved on from it, just rules out recovery.
  const sampleOf = ({ meter, account, peers }: Metered, rated = Infinity): AlertSample => {
    const sample = versions.get(account.provider)!, { proven, lowest } = evidence(meter);
    if (isLow(rated)) return { level: quotaLevel(rated), sample, at };
    if (isLow(lowest)) return { level: "low", worst: worst(meter), sample, at };
    return proven && peers === meter.peers ? { level: quotaLevel(lowest), sample, at } : { level: "unproven", worst: worst(meter), sample, at };
  };
  const track = (meter: Meter, sample: AlertSample) => {
    const key = keyOf(meter), { phase } = stepper.step("W08", meter.subject, meter.scope, sample);
    // The anchor lives as long as its alert, and without an open alert no longer than its window.
    if (phase !== "open" && phase !== "escalated" && meter.reset !== null && meter.reset + JITTER < at) delete state.alerts[key];
    const { merged = {}, ...rest } = meter;
    if (phase === "normal") for (const [subject, alert] of Object.entries(merged)) {
      const twin = keyOf({ ...meter, subject });
      state.alerts[twin] = alert;
      stepper.step("W08", subject, meter.scope, { ...sample, recover: true });
      delete state.alerts[twin];
    }
    // A window that proved usable no longer holds the group alert back either.
    if (phase === "normal" && sample.level === null) for (const old of Object.values(state.windows).flat()) if (old.subject === meter.subject) old.awaits = {};
    // A closed alert keeps its anchor for the cooldown, and the next one collects its own low rows.
    if (state.alerts[key]) state.windows[key] = [phase === "normal" ? { ...rest, awaits: {} } : meter];
    else delete state.windows[key];
  };
  // Candidates limited by one window share one alert, so candidate order does not matter.
  const decided = candidates.flatMap(candidate => {
    const rated = candidateQuota(candidate, accounts, at);
    return rated && accounts.map(account => limiting(candidate, account)).find(entry => isDeepStrictEqual(entry?.rated, rated)) || [];
  });
  const selected = new Map(decided.map(row => [row.meter.subject, row]));
  for (const [subject, { meter }] of selected) meter.limits = decided.filter(row => row.meter.subject === subject).map(({ candidate }) => candidate.name);
  for (const [, row] of [...selected].sort(([a], [b]) => a.localeCompare(b))) track(row.meter, sampleOf(row, row.rated.remaining ?? undefined));
  // A tracked window that limits nobody now still recovers by its own readings. One that is neither
  // read nor renewed has no evidence, so its alert freezes.
  for (const old of tracked.values()) {
    if (selected.has(old.subject) || !state.alerts[keyOf(old)]) continue;
    const reading = own.get(old.subject), next = reading ? undefined : renewal(old);
    if (reading) track(reading.meter, sampleOf(reading));
    else if (next) track(old, { level: null, sample: versions.get(next.account.provider)!, at, recover: true });
    else track(old, { level: "unproven", worst: worst(old), sample: observedAt, at });
  }
  // Three unreadable samples in a row only raise a local notice per provider.
  for (const provider of [...new Set(readings.map(reading => reading.quota_provider))].sort()) {
    if (!clients.has(provider)) continue;
    const own = readings.filter(reading => reading.quota_provider === provider);
    const unreadable = own.every(reading => reading.availability === "unavailable" && reading.failure !== null);
    const notice = sha256(codec.canonicalJson(["W08", slug, provider, "unreadable"]));
    stepper.step("W08", notice, "unreadable", replayed.has(provider) ? null : { level: unreadable ? "info" : null, sample: versions.get(provider)!, at }, ["local"], { ...timings.W08, need: 3 });
  }
  // Exhausted only when every allowed candidate is determinable and at zero. Recovery takes two
  // samples above 15%, or a blocking window renewed in an account that can now serve a candidate.
  const usable = readings.filter(({ availability }) => availability === "available" || availability === "unlimited");
  const exhausted = readings.every(({ availability }) => availability === "exhausted");
  const group = exhausted ? "exhausted" : usable.length ? "available" : "undetermined";
  const groupSubject = sha256(codec.canonicalJson(["W08", slug, "group", candidates.map(({ name }) => name).sort()]));
  const groupKey = alertKey(codec, slug, "W08", groupSubject, "group");
  // A group sample is new only when every provider was read again.
  const last = state.alerts[groupKey]?.last_sample?.split(" ") ?? [];
  const repeated = replayed.size > 0 || [...versions.values()].some(version => last.includes(version));
  const limits = accounts.flatMap(account => candidates.flatMap(candidate => limiting(candidate, account) ?? []));
  // Every window at zero blocks, not only the one dispatch rates. So does an earlier one while its
  // rows are missing, or any window that holds them until it reads usable.
  let blocking = state.windows[groupKey] ?? [];
  if (exhausted && !replayed.size) {
    const all = [...blocking.flatMap(old => {
      const { present, holders } = evidence(old);
      return present ? holders.filter(({ remaining }) => isLow(remaining)).map(({ meter }) => ({ ...meter, limits: old.limits })) : [old];
    }), ...candidates.flatMap(candidate => metered
      .filter(({ account, windows }) => candidateQuota(candidate, [{ ...account, windows }], at)?.score === 0).map(({ meter }) => ({ ...meter, limits: [candidate.name] })))];
    blocking = [...new Map(all.map(old => [old.subject, {
      ...old, limits: [...new Set(all.filter(({ subject }) => subject === old.subject).flatMap(({ limits }) => limits))],
    }])).values()];
  }
  // An account serves a candidate again only if what blocked it there is accounted for. Another
  // account or candidate is not affected.
  const serves = (candidate: QuotaCandidate, account: QuotaSubscription) => {
    const held = metered.find(entry => entry.account === account)?.meter;
    return !blocking.some(old => old.limits.includes(candidate.name) && old.owner === held?.owner && old.position === held.position && !evidence(old).present);
  };
  const recover = blocking.some(old => {
    const next = renewal(old);
    return next && limits.some(({ candidate, account, remaining }) => account === next.account && !isLow(remaining) && serves(candidate, account));
  });
  const best = Math.max(...candidates.map((candidate, i) => {
    const rated = usable.includes(readings[i]) ? candidateQuota(candidate, accounts.filter(account => serves(candidate, account)), at) : undefined;
    return !rated?.score ? -Infinity : rated.unlimited ? Infinity : rated.remaining!;
  }));
  const sample: AlertSample | null = exhausted || usable.length
    ? { level: exhausted ? "critical" : best === -Infinity ? "unproven" : recover || quotaLevel(best) === null ? null : "hold", sample: [...versions.values()].join(" "), at, recover } : null;
  const { phase } = stepper.step("W08", groupSubject, "group", recover || !repeated ? sample : null);
  if (phase === "normal") delete state.windows[groupKey];
  else state.windows[groupKey] = blocking;
  return { events: sink.events, state, readings, group };
}
