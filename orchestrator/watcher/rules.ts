// Deterministic governance rules W03 (merge & review), W04 (researcher resolution)
// and W06 (thread restart oscillation) on top of E04 PR projection and incidents.ts (spec 5.2, 5.3).
// Zero model calls, zero network requests, zero writes to TP or external notification channels.
import { sha256, validateSlug } from "../lib.ts";
import {
  MAX_LINE_BYTES,
  canonicalJson,
  isUtc,
  parseEventLine,
  serializeEventLine,
  threadPattern,
  validateEvent,
  type TelemetryEvent,
} from "../telemetry/codec.ts";
import { ROLES } from "../thread-role.ts";
import type { ThreadRecord, ThreadRole } from "../types.ts";
import {
  advanceIncidents,
  computeAlertKey,
  isActivePhase,
  parseStrictJson,
  validateIncidentState,
  type AlertChannel,
  type AlertSeverity,
  type IncidentCard,
  type IncidentSignal,
  type IncidentState,
} from "./incidents.ts";
import {
  OID,
  authorView,
  finish,
  identity,
  prEvents,
  prTarget,
  reviewerView,
  type PrView,
} from "./pr.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const W03_GRACE_MS = 5 * MINUTE;
export const W03_MIN_POLLS = 2;
export const W03_UNPOLLABLE_TIMEOUT_MS = 10 * MINUTE;
export const W03_COOLDOWN_MS = 24 * HOUR;

export const W04_GRACE_MS = 2 * MINUTE;
export const W04_COOLDOWN_MS = 24 * HOUR;

export const W06_WARN_WINDOW_MS = 15 * MINUTE;
export const W06_WARN_RESTARTS = 3;
export const W06_CRIT_WINDOW_MS = 30 * MINUTE;
export const W06_CRIT_RESTARTS = 5;
export const W06_COOLDOWN_MS = 30 * MINUTE;

const RESTART_RETENTION_MS = 2 * HOUR;
const PROGRESS_REPORT_RETENTION_MS = 2 * HOUR;
const INACTIVE_RETENTION_MS = 14 * DAY;
const GOVERNANCE_RETENTION_MS = 365 * DAY;
const MAX_RETAINED_EVENTS = 8_000;
const MAX_REVOKED_RECEIPTS = 20_000;
const MAX_TIED_BASELINE_REPORTS = 16;
export const STATE_BYTE_BUDGET = 32 * 1024 * 1024;
const MAX_STATE_BYTES = 24 * 1024 * 1024;

export type W03Reason =
  | "missing_pass"
  | "unknown_head"
  | "unknown_family"
  | "unknown_time"
  | "poll_timeout_evidence_missing"
  | "same_family"
  | "wrong_head"
  | "post_merge";

export interface W03Finding {
  repo: string;
  pr: number;
  head_oid: string | null;
  scope: string;
  alert_key: string;
  severity: "warning" | "critical";
  channels: AlertChannel[];
  grace: boolean;
  polls: number;
  reason: W03Reason;
}

export interface W03Exception {
  repo: string;
  pr: number;
  head_oid: string | null;
  receipt_id: string;
}

export type W04Reason =
  | "unauthorized_auto_resolve"
  | "manual_missing_approval"
  | "inferred_role_check";

export interface W04Finding {
  thread_id: string;
  scope: string;
  alert_key: string;
  role: "researcher";
  role_source: "explicit" | "inferred";
  profile: string | null;
  resolved_reason: TelemetryEvent<"thread.resolved">["payload"]["reason"];
  severity: AlertSeverity;
  channels: AlertChannel[];
  grace: boolean;
  classification: W04Reason;
}

export interface ProfileHop {
  launch_id: string;
  at: string;
  from_profile: string | null;
  to_profile: string | null;
  fresh: boolean | null;
  reason: TelemetryEvent<"thread.restarted">["payload"]["reason"];
}

export interface W06Finding {
  thread_id: string;
  scope: string;
  alert_key: string;
  severity: "warning" | "critical";
  channels: AlertChannel[];
  count_15m: number;
  count_30m: number;
  progressed: boolean;
  hops: ProfileHop[];
  switches: ProfileHop[];
  profile_chain: string[];
  reasons: Partial<Record<TelemetryEvent<"thread.restarted">["payload"]["reason"], number>>;
  unknown_reason_count: number;
  model_attributed: false;
  blamed_model: null;
}

export interface MergeWatch {
  repo: string;
  pr: number;
  first_observed_at: number;
  initial_poll_at: number | null;
  poll_stamps: number[];
  failed_polls: number[];
  baseline: boolean;
  head_oid: string | null;
  head_receipt: string | null;
  head_conflict: boolean;
  source_merge_ts: string | null;
  source_merge_from_event: boolean;
  source_merge_receipts: string[];
  author_threads: string[];
  exception_head: string | null;
  exception_receipt: string | null;
  cleared_head: string | null;
  cleared_receipts: string[];
}

export interface ResolutionWatch {
  thread_id: string;
  first_observed_at: number;
  baseline: boolean;
  explicit: boolean;
  profile: string | null;
  reason: TelemetryEvent<"thread.resolved">["payload"]["reason"];
  approval_receipt: string | null;
  approval_revoked_at: string | null;
}

export interface ThreadMeta {
  explicit_role: ThreadRole | null;
  profile: string | null;
  has_reviews: boolean;
  has_research: boolean;
  updated_at: number;
}

export interface ThreadProgress {
  reports: Record<string, number>;
  /** Keyed by `${repo}#${pr}:${head_oid}` -> earliest observed timestamp (ms). */
  heads: Record<string, number>;
}

export interface RulesState {
  project: string;
  at: number;
  incidents: IncidentState;
  events: TelemetryEvent[];
  fact_conflicts: Record<string, number>;
  revoked_receipts: string[];
  planned_handoffs: Record<string, number>;
  initial_launches: Record<string, string[]>;
  threads_observed: boolean;
  target_threads: Record<string, Record<string, string>>;
  pr_views: Record<string, PrView>;
  resolved_threads: Record<string, boolean>;
  thread_meta: Record<string, ThreadMeta>;
  thread_progress: Record<string, ThreadProgress>;
  merges: Record<string, MergeWatch>;
  resolutions: Record<string, ResolutionWatch>;
  baseline_restarts: string[];
}

export interface RulesCheckpoint {
  version: 1;
  project: string;
  digest: string;
  state: RulesState;
}

export interface RulesSnapshot {
  project: string;
  events?: readonly TelemetryEvent[];
  threads?: readonly ThreadRecord[];
  last_pr_poll_at?: number | string | null;
  pr_poll_failed?: boolean;
  planned_handoffs?: readonly string[];
  seed_baseline?: boolean;
  missing?: boolean;
  frozen_keys?: readonly string[];
  frozen_subjects?: readonly string[];
  suspended?: boolean;
  maintenance?: boolean;
  mute?: boolean;
  paused?: boolean;
  enabled_channels?: readonly AlertChannel[];
}

export interface RulesEvaluation {
  state: RulesState;
  alerts: TelemetryEvent<"watcher.alert">[];
  derived_events: TelemetryEvent[];
  cards: IncidentCard[];
  w03: {
    findings: W03Finding[];
    exceptions: W03Exception[];
    cleared: { repo: string; pr: number; head_oid: string }[];
  };
  w04: {
    findings: W04Finding[];
  };
  w06: {
    findings: W06Finding[];
  };
}

const REPO_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}$/;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const UUID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const HEAD_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}#[1-9][0-9]{0,8}:[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

const RESOLVED_REASONS = new Set<TelemetryEvent<"thread.resolved">["payload"]["reason"]>([
  "manual",
  "auto",
  "merged",
  "reviewed PR merged",
  "unknown",
]);

const ACCEPTED_EVENTS = new Set<TelemetryEvent["event"]>([
  "thread.recorded",
  "thread.started",
  "thread.restarted",
  "launch.observed",
  "report.captured",
  "review.submitted",
  "pr.observed",
  "pr.opened",
  "pr.updated",
  "pr.merged",
  "thread.resolved",
  "external.signal",
]);

const STORED_EVENTS = new Set<TelemetryEvent["event"]>([
  "thread.restarted",
  "launch.observed",
  "report.captured",
  "review.submitted",
  "pr.observed",
  "pr.opened",
  "pr.updated",
  "pr.merged",
  "thread.resolved",
  "external.signal",
]);

const RULES_STATE_KEYS = new Set([
  "project",
  "at",
  "incidents",
  "events",
  "fact_conflicts",
  "revoked_receipts",
  "planned_handoffs",
  "initial_launches",
  "threads_observed",
  "target_threads",
  "pr_views",
  "resolved_threads",
  "thread_meta",
  "thread_progress",
  "merges",
  "resolutions",
  "baseline_restarts",
]);
const MERGE_WATCH_KEYS = new Set([
  "repo",
  "pr",
  "first_observed_at",
  "initial_poll_at",
  "poll_stamps",
  "failed_polls",
  "baseline",
  "head_oid",
  "head_receipt",
  "head_conflict",
  "source_merge_ts",
  "source_merge_from_event",
  "source_merge_receipts",
  "author_threads",
  "exception_head",
  "exception_receipt",
  "cleared_head",
  "cleared_receipts",
]);
const RESOLUTION_WATCH_KEYS = new Set([
  "thread_id",
  "first_observed_at",
  "baseline",
  "explicit",
  "profile",
  "reason",
  "approval_receipt",
  "approval_revoked_at",
]);
const THREAD_META_KEYS = new Set(["explicit_role", "profile", "has_reviews", "has_research", "updated_at"]);
const THREAD_PROGRESS_KEYS = new Set(["reports", "heads"]);
const PR_VIEW_KEYS = new Set(["repo", "pr", "thread", "evidence", "state", "sequence", "head_oid", "metadata", "identity"]);
const PR_VIEW_IDENTITY_KEYS = new Set(["role", "role_source", "profile", "provider", "model", "family"]);

export function w03Scope(repo: string, pr: number, headOid: string | null): string {
  if (!REPO_PATTERN.test(repo) || !Number.isSafeInteger(pr) || pr < 1 || pr > 999_999_999) {
    throw new TypeError("无效的 W03 PR 标识");
  }
  const head = headOid && OID.test(headOid) ? headOid : "unknown";
  return `${repo}/${pr}/${head}`;
}

export function w03AlertKey(project: string, repo: string, pr: number, headOid: string | null): string {
  return computeAlertKey(project, "W03", "pr", w03Scope(repo, pr, headOid));
}

export function w04AlertKey(project: string, threadId: string): string {
  return computeAlertKey(project, "W04", "thread", threadId);
}

export function w06AlertKey(project: string, threadId: string): string {
  return computeAlertKey(project, "W06", "thread", threadId);
}

function parseStamp(value: number | string | null | undefined, maxMs: number): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 && value <= maxMs ? value : null;
  }
  if (typeof value === "string" && isUtc(value)) {
    const ms = Date.parse(value);
    return Number.isSafeInteger(ms) && ms >= 0 && ms <= maxMs ? ms : null;
  }
  return null;
}

function eventTimeMs(event: TelemetryEvent): number | null {
  const stamp = event.ts ?? event.observed_at;
  if (!isUtc(stamp)) return null;
  const ms = Date.parse(stamp);
  return Number.isFinite(ms) ? ms : null;
}

function emptyState(project: string, at: number): RulesState {
  return {
    project,
    at,
    incidents: { project, at, incidents: {} },
    events: [],
    fact_conflicts: {},
    revoked_receipts: [],
    planned_handoffs: {},
    initial_launches: {},
    threads_observed: false,
    target_threads: {},
    pr_views: {},
    resolved_threads: {},
    thread_meta: {},
    thread_progress: {},
    merges: {},
    resolutions: {},
    baseline_restarts: [],
  };
}

function recordReportProgress(map: Record<string, ThreadProgress>, threadId: string, hash: string, atMs: number) {
  const entry = (map[threadId] ??= { reports: {}, heads: {} });
  const prev = entry.reports[hash];
  if (prev === undefined || atMs < prev) entry.reports[hash] = atMs;
}

function recordHeadProgress(
  map: Record<string, ThreadProgress>,
  threadId: string,
  repo: string,
  pr: number,
  headOid: string,
  atMs: number,
) {
  const entry = (map[threadId] ??= { reports: {}, heads: {} });
  const key = `${repo}#${pr}:${headOid}`;
  const prev = entry.heads[key];
  if (prev === undefined || atMs < prev) entry.heads[key] = atMs;
}

function normalizeResolvedReason(raw: unknown): TelemetryEvent<"thread.resolved">["payload"]["reason"] {
  return typeof raw === "string" && RESOLVED_REASONS.has(raw as never)
    ? (raw as TelemetryEvent<"thread.resolved">["payload"]["reason"])
    : "unknown";
}

// ---- Evidence-tier folding & sticky conflict preservation (item 3) -----------------------------

const QUALITY_RANK = { exact: 0, derived: 1, partial: 2, conflict: 3 } as const;
const OPTIONAL_FIELDS = ["profile", "provider", "model", "family", "head_oid", "round"] as const;

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function evidenceTier(event: TelemetryEvent): number {
  if (event.event === "review.submitted") {
    const { evidence, receipt_id } = event.payload;
    if (
      event.source === "receipt"
      && (evidence === "verified" || evidence === "adjudicated")
      && receipt_id !== null
      && HASH_PATTERN.test(receipt_id)
    ) {
      return 0;
    }
    if (evidence === "structured") return 2;
    return 1;
  }
  if (event.event === "pr.merged") {
    if (event.source === "receipt" && event.payload.evidence === "receipt") return 0;
    if (event.payload.evidence === "author") return 1;
    return 2;
  }
  return 0;
}

function observationRank(event: TelemetryEvent): number {
  return evidenceTier(event) * 4 + QUALITY_RANK[event.quality];
}

function mergeConflicted<T extends TelemetryEvent>(base: T, variants: T[]): T {
  const differs = (pick: (ev: T) => unknown) => new Set(variants.map((ev) => stableJson(pick(ev)))).size > 1;
  const earliestObserved = variants.map((v) => v.observed_at).sort()[0] ?? base.observed_at;
  const event = structuredClone(base) as T & Record<string, unknown>;
  event.observed_at = earliestObserved;
  if (event.time_quality === "observed") event.ts = earliestObserved;
  const missing = new Set<string>(event.missing);
  for (const field of OPTIONAL_FIELDS) {
    if (differs((candidate) => candidate[field])) {
      event[field] = null;
      missing.add(field);
    }
  }
  event.missing = [...missing].filter((field) => event[field as keyof T] === null) as T["missing"];
  event.quality = "conflict";
  if (event.event === "review.submitted") {
    const payload = event.payload as TelemetryEvent<"review.submitted">["payload"];
    for (const field of ["author_thread", "author_family", "cross_family"] as const) {
      if (differs((candidate) => (candidate.payload as typeof payload)[field])) payload[field] = null;
    }
    if (event.family === null || payload.author_family === null) payload.cross_family = null;
  }
  if (event.event === "report.captured" && differs((candidate) => (candidate.payload as { parse: string }).parse)) {
    (event.payload as { parse: TelemetryEvent<"report.captured">["payload"]["parse"] }).parse = "conflict";
  }
  try {
    validateEvent(event);
    return event;
  } catch {
    return { ...base, observed_at: earliestObserved, quality: "conflict" };
  }
}

function foldEventsWithConflicts(
  priorEvents: readonly TelemetryEvent[],
  incomingEvents: readonly TelemetryEvent[],
  priorConflicts: Record<string, number>,
): { events: TelemetryEvent[]; conflicts: Record<string, number> } {
  const groups = new Map<string, TelemetryEvent[]>();
  for (const ev of [...priorEvents, ...incomingEvents]) {
    const list = groups.get(ev.event_id) ?? [];
    list.push(ev);
    groups.set(ev.event_id, list);
  }

  const conflicts: Record<string, number> = { ...priorConflicts };
  const folded: TelemetryEvent[] = [];

  for (const [id, group] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const nonConflict = group.filter((e) => e.quality !== "conflict");
    const existingConflict = group.filter((e) => e.quality === "conflict");
    const minNonConflictRank = nonConflict.length ? Math.min(...nonConflict.map(observationRank)) : Infinity;
    const stickyRank = conflicts[id];

    if (stickyRank !== undefined && minNonConflictRank >= stickyRank) {
      // Rank `stickyRank` already witnessed contradictory variants: replay of one variant must never erase it.
      const baseConflict = existingConflict.sort((a, b) => a.observed_at.localeCompare(b.observed_at))[0];
      const sameRank = nonConflict.filter((e) => observationRank(e) === stickyRank);
      if (baseConflict) {
        folded.push(sameRank.length ? mergeConflicted(baseConflict, [baseConflict, ...sameRank]) : baseConflict);
        continue;
      }
    }

    if (!nonConflict.length) {
      const base = existingConflict.sort((a, b) => a.observed_at.localeCompare(b.observed_at))[0];
      conflicts[id] = stickyRank ?? evidenceTier(base) * 4;
      folded.push(base);
      continue;
    }

    if (group[0]?.event === "pr.merged") {
      const distinctMergeHeads = new Set(
        nonConflict.map((e) => e.head_oid).filter((h): h is string => h !== null && OID.test(h)),
      );
      if (distinctMergeHeads.size > 1) {
        const orderedVariants = [...nonConflict].sort(
          (a, b) => observationRank(a) - observationRank(b) || a.observed_at.localeCompare(b.observed_at),
        );
        conflicts[id] = 0;
        folded.push(mergeConflicted(orderedVariants[0], orderedVariants));
        continue;
      }
    }

    const best = minNonConflictRank;
    const variants = new Map<string, TelemetryEvent>();
    for (const candidate of nonConflict.filter((e) => observationRank(e) === best)) {
      const key = stableJson({ ...candidate, observed_at: null });
      const known = variants.get(key);
      if (!known || candidate.observed_at < known.observed_at) variants.set(key, candidate);
    }
    const sortedKeys = [...variants.keys()].sort();
    const base = variants.get(sortedKeys[0])!;
    if (sortedKeys.length === 1) {
      if (stickyRank !== undefined && best < stickyRank) delete conflicts[id];
      folded.push(base);
    } else {
      conflicts[id] = best;
      folded.push(mergeConflicted(base, sortedKeys.map((k) => variants.get(k)!)));
    }
  }

  folded.sort((a, b) => (a.ts ?? a.observed_at).localeCompare(b.ts ?? b.observed_at) || a.event_id.localeCompare(b.event_id));
  return { events: folded, conflicts };
}

// ---- Thread record projection ------------------------------------------------------------------

function projectThreadTransitions(
  project: string,
  threads: readonly ThreadRecord[] | undefined,
  priorViews: Record<string, PrView>,
  priorResolved: Record<string, boolean>,
  targetThreads: Record<string, Record<string, string>>,
  metaMap: Record<string, ThreadMeta>,
  progressMap: Record<string, ThreadProgress>,
  existingEvents: readonly TelemetryEvent[],
  observedAt: string,
  nowMs: number,
  seedBaseline: boolean,
): {
  prViews: Record<string, PrView>;
  resolvedThreads: Record<string, boolean>;
  derived: TelemetryEvent[];
  unknownPrTargets: Set<string>;
} {
  const prViews: Record<string, PrView> = { ...priorViews };
  const resolvedThreads: Record<string, boolean> = { ...priorResolved };
  const derived: TelemetryEvent[] = [];
  const unknownPrTargets = new Set<string>();
  if (!threads) return { prViews, resolvedThreads, derived, unknownPrTargets };

  const alreadyResolvedEvent = new Set<string>();
  for (const ev of existingEvents) {
    if (ev.project === project && ev.event === "thread.resolved") alreadyResolvedEvent.add(ev.thread_id);
  }

  for (const thread of threads) {
    if (!thread || typeof thread.id !== "string" || !threadPattern.test(thread.id)) continue;
    const explicitRole = ROLES.includes(thread.role as never) ? (thread.role as ThreadMeta["explicit_role"]) : null;
    const profile = typeof thread.profile === "string" && NAME_PATTERN.test(thread.profile) ? thread.profile : null;
    const hasReviews = Boolean(thread.reviews || thread.reviewed_pr?.url);
    const hasResearch = Boolean(thread.research);
    const prevMeta = metaMap[thread.id];
    const seenThreadBefore = prevMeta !== undefined;
    metaMap[thread.id] = {
      explicit_role: explicitRole ?? prevMeta?.explicit_role ?? null,
      profile: profile ?? prevMeta?.profile ?? null,
      has_reviews: hasReviews || Boolean(prevMeta?.has_reviews),
      has_research: hasResearch || Boolean(prevMeta?.has_research),
      updated_at: nowMs,
    };

    if (typeof thread.report_hash === "string" && HASH_PATTERN.test(thread.report_hash)) {
      const explicitChange = parseStamp(thread.last_report_change, nowMs);
      const fallbackAt = seedBaseline || !seenThreadBefore ? (parseStamp(thread.created, nowMs) ?? 0) : nowMs;
      recordReportProgress(progressMap, thread.id, thread.report_hash, explicitChange ?? fallbackAt);
    }

    for (const map of Object.values(targetThreads)) {
      delete map[thread.id];
    }
    // Match thread-records.ts (isOpen && !isDeferred) and ticker.ts updateThread (sync_error returns early before PR query).
    const status = typeof thread.status === "string" ? thread.status : "open";
    const tickerEligible = status !== "resolved" && status !== "deferred";
    const pollState = !tickerEligible ? "inactive" : thread.sync_error ? "skipped" : "active";

    const boundTargets = new Set<string>();
    for (const candidate of [prTarget(thread.pr), prTarget(thread.reviews || thread.reviewed_pr?.url)]) {
      if (candidate) boundTargets.add(`${candidate.repo}#${candidate.pr}`);
    }
    for (const tKey of boundTargets) {
      const map = (targetThreads[tKey] ??= {});
      map[thread.id] = pollState;
      // Only threads actively participating in this cycle's PR query can report a live query failure (R5 P1-1).
      if (pollState === "active" && thread.pr_unknown) unknownPrTargets.add(tKey);
    }

    for (const [label, view] of [["author", authorView(thread)], ["reviewer", reviewerView(thread)]] as const) {
      const key = `${label}:${thread.id}`;
      const before = prViews[key] ?? null;
      if (view) {
        prViews[key] = view;
        if (label === "author" && view.head_oid) {
          recordHeadProgress(progressMap, thread.id, view.repo, view.pr, view.head_oid, seedBaseline ? 0 : nowMs);
        }
        const emitted = prEvents(project, before, view, observedAt, seedBaseline);
        derived.push(...emitted);
      }
    }

    if (thread.status !== "resolved") {
      delete resolvedThreads[thread.id];
      continue;
    }
    if (resolvedThreads[thread.id]) continue;
    if (!isUtc(thread.archived_at) || typeof thread.resolved_reason !== "string" || !thread.resolved_reason) continue;
    resolvedThreads[thread.id] = true;
    if (alreadyResolvedEvent.has(thread.id)) continue;

    const who = identity(thread);
    const timed = thread.archived_at <= observedAt;
    const missing = [
      ...(who.profile ? [] : ["profile" as const]),
      ...(who.provider ? [] : ["provider" as const]),
      ...(who.model ? [] : ["model" as const]),
      ...(who.family ? [] : ["family" as const]),
    ];
    derived.push(finish({
      schema_version: 1,
      project,
      event: "thread.resolved",
      ts: timed ? thread.archived_at : observedAt,
      observed_at: observedAt,
      time_quality: timed ? "source" : "observed",
      policy_version: null,
      thread_id: thread.id,
      launch_id: null,
      role: who.role,
      role_source: who.role_source,
      profile: who.profile,
      provider: who.provider,
      model: who.model,
      family: who.family,
      repo: null,
      issue: null,
      pr: null,
      head_oid: null,
      round: null,
      task_type: null,
      duration_ms: null,
      outcome: "resolved",
      source: "thread",
      backfilled: seedBaseline,
      quality: !timed || missing.length ? "partial" : who.role_source === "inferred" ? "derived" : "exact",
      missing,
      payload: {
        reason: normalizeResolvedReason(thread.resolved_reason),
        approval_id: null,
      },
    } as never));
  }

  return { prViews, resolvedThreads, derived, unknownPrTargets };
}

// ---- External signal indexing & deterministic tie-safe revocation (items 3, 4, 7, 11) ----------

interface SignalIndex {
  revokedReceipts: Set<string>;
  mergeSignals: Map<string, TelemetryEvent<"external.signal">[]>;
  exceptionSignals: TelemetryEvent<"external.signal">[];
  approvalSignals: TelemetryEvent<"external.signal">[];
  replayThreads: Set<string>;
  replayLaunches: Set<string>;
  replayTargetHashes: Set<string>;
}

/**
 * Resolve the effective signal for one target key without ever breaking same-timestamp ties by
 * `event_id` hash order: if any signal at the latest timestamp (or an untimed revocation) is not
 * `confirmed`, revocation/uncertainty wins (item 4).
 */
function resolveTargetDecision(
  group: readonly TelemetryEvent<"external.signal">[],
  revokedReceipts: ReadonlySet<string>,
): TelemetryEvent<"external.signal"> | null {
  const valid = group.filter(
    (s) => !(s.payload.decision === "confirmed" && revokedReceipts.has(s.payload.receipt_id)),
  );
  if (!valid.length) return null;
  if (valid.some((s) => (s.time_quality !== "source" || !isUtc(s.ts)) && s.payload.decision !== "confirmed")) {
    return null;
  }
  const timed = valid.filter((s) => s.time_quality === "source" && isUtc(s.ts));
  if (!timed.length) return null;
  const maxTs = timed.map((s) => s.ts!).sort().at(-1)!;
  const atLatest = timed.filter((s) => s.ts === maxTs);
  if (atLatest.some((s) => s.payload.decision !== "confirmed")) return null;
  return atLatest.sort((a, b) => a.event_id.localeCompare(b.event_id))[0];
}

function buildSignalIndex(
  project: string,
  events: readonly TelemetryEvent[],
  priorRevoked: readonly string[],
): SignalIndex {
  const signals = events
    .filter((e): e is TelemetryEvent<"external.signal"> => e.event === "external.signal" && e.source === "receipt" && e.quality !== "conflict")
    .sort((a, b) => (a.ts ?? a.observed_at).localeCompare(b.ts ?? b.observed_at) || a.event_id.localeCompare(b.event_id));

  const revokedReceipts = new Set<string>(priorRevoked);
  for (const sig of signals) {
    if (sig.payload.decision === "revoked" || sig.payload.decision === "rejected") {
      revokedReceipts.add(sig.payload.receipt_id);
      if (sig.payload.kind === "correction" || sig.payload.kind === "review") {
        revokedReceipts.add(sig.payload.target_id);
      }
    }
  }

  const mergeGroups = new Map<string, TelemetryEvent<"external.signal">[]>();
  const exceptionGroups = new Map<string, TelemetryEvent<"external.signal">[]>();
  const approvalGroups = new Map<string, TelemetryEvent<"external.signal">[]>();
  const replayThreads = new Set<string>();
  const replayLaunches = new Set<string>();
  const replayTargetHashes = new Set<string>();

  for (const sig of signals) {
    if (sig.payload.kind === "correction" || sig.payload.kind === "review") continue;

    if (sig.payload.kind === "replay" && sig.payload.decision === "confirmed" && !revokedReceipts.has(sig.payload.receipt_id)) {
      // Specific launch_id takes precedence: never wipe the whole thread when a single launch was replayed (item 7).
      if (sig.launch_id) {
        replayLaunches.add(sig.launch_id);
      } else if (
        sig.thread_id
        && (
          sig.payload.target_id === sha256(canonicalJson([project, sig.thread_id]))
          || sig.payload.target_id === sha256(canonicalJson([sig.thread_id]))
          || sig.payload.target_id === sha256(sig.thread_id)
        )
      ) {
        replayThreads.add(sig.thread_id);
      } else {
        replayTargetHashes.add(sig.payload.target_id);
      }
      continue;
    }

    if (sig.payload.kind === "merge" && sig.repo && sig.pr !== null) {
      const key = `${sig.repo}#${sig.pr}:${sig.payload.target_id}`;
      mergeGroups.set(key, [...(mergeGroups.get(key) ?? []), sig]);
      continue;
    }

    if (sig.payload.kind === "exception") {
      const key = sig.payload.target_id;
      exceptionGroups.set(key, [...(exceptionGroups.get(key) ?? []), sig]);
      continue;
    }

    if (sig.payload.kind === "resolve_approval") {
      const key = sig.payload.target_id;
      approvalGroups.set(key, [...(approvalGroups.get(key) ?? []), sig]);
    }
  }

  const mergeSignals = new Map<string, TelemetryEvent<"external.signal">[]>();
  for (const group of mergeGroups.values()) {
    const winner = resolveTargetDecision(group, revokedReceipts);
    if (winner && winner.repo && winner.pr !== null) {
      const prKey = `${winner.repo}#${winner.pr}`;
      mergeSignals.set(prKey, [...(mergeSignals.get(prKey) ?? []), winner]);
    }
  }

  const exceptionSignals: TelemetryEvent<"external.signal">[] = [];
  for (const group of exceptionGroups.values()) {
    const winner = resolveTargetDecision(group, revokedReceipts);
    if (winner) exceptionSignals.push(winner);
  }

  const approvalSignals: TelemetryEvent<"external.signal">[] = [];
  for (const group of approvalGroups.values()) {
    const winner = resolveTargetDecision(group, revokedReceipts);
    if (winner) approvalSignals.push(winner);
  }

  return {
    revokedReceipts,
    mergeSignals,
    exceptionSignals,
    approvalSignals,
    replayThreads,
    replayLaunches,
    replayTargetHashes,
  };
}

function matchesPrException(
  project: string,
  repo: string,
  pr: number,
  mergedHead: string | null,
  signal: TelemetryEvent<"external.signal">,
): boolean {
  if (signal.source !== "receipt" || signal.project !== project) return false;
  if (!mergedHead || !OID.test(mergedHead)) return false;
  if (signal.thread_id !== null || signal.launch_id !== null) return false;
  if ((signal.repo !== null) !== (signal.pr !== null)) return false;
  if (signal.repo !== null && (signal.repo !== repo || signal.pr !== pr)) return false;
  if (signal.head_oid !== null && signal.head_oid !== mergedHead) return false;
  const expectedTargetId = sha256(canonicalJson([project, repo, pr, mergedHead]));
  return signal.payload.target_id === expectedTargetId;
}

function matchesThreadApproval(
  project: string,
  threadId: string,
  signal: TelemetryEvent<"external.signal">,
): boolean {
  if (signal.source !== "receipt" || signal.project !== project) return false;
  if (signal.repo !== null || signal.pr !== null || signal.head_oid !== null) return false;
  if (signal.thread_id !== null && signal.thread_id !== threadId) return false;
  const expectedTargetId = sha256(canonicalJson([project, threadId]));
  return signal.payload.target_id === expectedTargetId;
}

// ---- W03 Trusted Receipt & Round Evaluation (items 1, 2, 3) ------------------------------------

function isTrustedReviewReceipt(review: TelemetryEvent<"review.submitted">): boolean {
  const { evidence, receipt_id, blocking_p01 } = review.payload;
  return review.source === "receipt"
    && (evidence === "verified" || evidence === "adjudicated")
    && receipt_id !== null
    && HASH_PATTERN.test(receipt_id)
    && review.quality === "exact"
    && review.head_oid !== null
    && OID.test(review.head_oid)
    && review.round !== null
    && review.round >= 1
    && review.time_quality === "source"
    && isUtc(review.ts)
    && blocking_p01 !== null;
}

type HeadEvalState = "pass" | "reject" | "conflict" | "pending";

interface HeadDecision {
  hasAnyStatement: boolean;
  status: HeadEvalState;
  trustedCurrentPass: boolean;
  crossFamilyPass: boolean;
  sameFamilyPass: boolean;
  postMergePass: boolean;
  hasUntimedOrUnknownMergePass: boolean;
  hasUnknownFamilyPass: boolean;
  clearingReceiptIds: string[];
}

function evaluateHeadReviews(
  headOid: string,
  allReviewsOnPr: readonly TelemetryEvent<"review.submitted">[],
  allCapturesOnPr: readonly TelemetryEvent<"report.captured">[],
  revokedReceipts: ReadonlySet<string>,
  authorThreads: ReadonlySet<string>,
  singleAuthor: string | null,
  sourceMergeTs: string | null,
  earliestObservedMergeTs: string | null,
): HeadDecision {
  interface ReviewerVersion {
    ts: string | null;
    hash: string;
    head: string | null;
    round: number | null;
    captureParse: TelemetryEvent<"report.captured">["payload"]["parse"] | null;
    review?: TelemetryEvent<"review.submitted">;
  }

  const byReviewer = new Map<string, Map<string, ReviewerVersion>>();
  const upsert = (reviewer: string, hash: string, next: ReviewerVersion) => {
    const map = byReviewer.get(reviewer) ?? new Map<string, ReviewerVersion>();
    const existing = map.get(hash);
    if (!existing) {
      map.set(hash, next);
    } else {
      const rev = next.review ?? existing.review;
      const ts = next.review
        ? (isUtc(next.review.ts) ? next.review.ts : null)
        : existing.review
          ? (isUtc(existing.review.ts) ? existing.review.ts : null)
          : (existing.ts ?? next.ts);
      const head = next.review ? next.review.head_oid : existing.review ? existing.review.head_oid : (existing.head ?? next.head);
      const round = next.review ? next.review.round : existing.review ? existing.review.round : (existing.round ?? next.round);
      const headMismatch =
        existing.head !== null
        && next.head !== null
        && existing.head !== next.head
        && !(rev && isTrustedReviewReceipt(rev));
      const captureParse =
        existing.captureParse === "conflict" || next.captureParse === "conflict" || headMismatch
          ? "conflict"
          : (existing.captureParse ?? next.captureParse);
      map.set(hash, {
        ts,
        hash,
        head,
        round,
        captureParse,
        review: rev,
      });
    }
    byReviewer.set(reviewer, map);
  };

  for (const cap of allCapturesOnPr) {
    if (!cap.thread_id) continue;
    upsert(cap.thread_id, cap.payload.report_hash, {
      ts: isUtc(cap.ts) ? cap.ts : null,
      hash: cap.payload.report_hash,
      head: cap.head_oid,
      round: cap.round,
      captureParse: cap.payload.parse,
    });
  }
  for (const rev of allReviewsOnPr) {
    upsert(rev.thread_id, rev.payload.report_hash, {
      ts: isUtc(rev.ts) ? rev.ts : null,
      hash: rev.payload.report_hash,
      head: rev.head_oid,
      round: rev.round,
      captureParse: null,
      review: rev,
    });
  }

  interface ReviewerRoundResult {
    round: number | null;
    preMergeState: HeadEvalState;
    anyTimeTrustedState: HeadEvalState;
    crossFamily: boolean;
    sameFamily: boolean;
    postMergeTrustedPass: boolean;
    unknownTimeCandidate: boolean;
    unknownFamilyCandidate: boolean;
    receiptId: string | null;
  }

  const results: ReviewerRoundResult[] = [];
  let hasAnyStatement = false;

  for (const reviewerId of [...byReviewer.keys()].sort()) {
    const map = byReviewer.get(reviewerId)!;
    const allVersions = [...map.values()].sort(
      (a, b) => (a.ts ?? "").localeCompare(b.ts ?? "") || a.hash.localeCompare(b.hash),
    );
    const bound = allVersions.filter((v) => v.head === headOid);
    if (!bound.length) continue;
    hasAnyStatement = true;

    const isRevoked = (v: ReviewerVersion) =>
      Boolean(v.review?.payload.receipt_id && revokedReceipts.has(v.review.payload.receipt_id))
      || Boolean(v.review && revokedReceipts.has(v.review.event_id));

    // 1. Group by explicit round first (R2 P1-1): never let missing timestamp or hash order fall back to an older round.
    const explicitRounds = [
      ...new Set(bound.map((v) => v.round).filter((r): r is number => r !== null && r >= 1)),
    ].sort((a, b) => a - b);
    const maxRound = explicitRounds.length > 0 ? explicitRounds[explicitRounds.length - 1] : null;

    let hasRoundTimeInversion = false;
    if (explicitRounds.length > 1) {
      for (const vLow of bound) {
        if (vLow.round === null || isRevoked(vLow) || vLow.ts === null) continue;
        for (const vHigh of bound) {
          if (vHigh.round === null || vHigh.round <= vLow.round || isRevoked(vHigh) || vHigh.ts === null) continue;
          if (
            vHigh.ts < vLow.ts
            || (
              vHigh.ts === vLow.ts
              && vLow.review
              && vHigh.review
              && (
                vLow.review.payload.verdict !== vHigh.review.payload.verdict
                || vLow.review.payload.cross_family !== vHigh.review.payload.cross_family
              )
            )
          ) {
            hasRoundTimeInversion = true;
          }
        }
      }
    }

    let inActiveRound: ReviewerVersion[];
    if (maxRound === null) {
      inActiveRound = bound;
    } else {
      const inMax = bound.filter((v) => v.round === maxRound);
      const minMaxTs = inMax.some((v) => v.ts === null)
        ? null
        : (inMax.map((v) => v.ts!).sort()[0] ?? null);
      const unroundedRelevant = bound.filter(
        (v) =>
          v.round === null
          && (
            (v.review && !isRevoked(v) && (
              v.review.payload.verdict === "reject"
              || (v.review.payload.blocking_p01 ?? 0) > 0
              || v.review.quality === "conflict"
            ))
            || v.captureParse === "conflict"
            || v.ts === null
            || minMaxTs === null
            || v.ts >= minMaxTs
          ),
      );
      inActiveRound = [...inMax, ...unroundedRelevant];
    }

    const hasRejectInRound = inActiveRound.some(
      (v) => v.review && !isRevoked(v) && (v.review.payload.verdict === "reject" || (v.review.payload.blocking_p01 ?? 0) > 0),
    );
    if (hasRejectInRound) {
      results.push({
        round: maxRound,
        preMergeState: "reject",
        anyTimeTrustedState: "reject",
        crossFamily: false,
        sameFamily: false,
        postMergeTrustedPass: false,
        unknownTimeCandidate: false,
        unknownFamilyCandidate: false,
        receiptId: null,
      });
      continue;
    }

    const activeVerdictsInRound = new Set(
      inActiveRound.filter((v) => v.review && !isRevoked(v)).map((v) => v.review!.payload.verdict),
    );
    const hasUnorderableMultiInRound = inActiveRound.length > 1 && inActiveRound.some((v) => v.ts === null);
    const hasConflictInRound =
      hasRoundTimeInversion
      || activeVerdictsInRound.size > 1
      || hasUnorderableMultiInRound
      || inActiveRound.some((v) => !isRevoked(v) && (v.review?.quality === "conflict" || (!v.review && v.captureParse === "conflict")));

    if (hasConflictInRound) {
      results.push({
        round: maxRound,
        preMergeState: "conflict",
        anyTimeTrustedState: "conflict",
        crossFamily: false,
        sameFamily: false,
        postMergeTrustedPass: false,
        unknownTimeCandidate: false,
        unknownFamilyCandidate: false,
        receiptId: null,
      });
      continue;
    }

    const atLatest = inActiveRound.length === 1
      ? inActiveRound
      : (() => {
          const maxTs = inActiveRound.map((v) => v.ts!).sort().at(-1)!;
          return inActiveRound.filter((v) => v.ts === maxTs);
        })();
    const candidateTs = atLatest[0]?.ts ?? null;

    // Unbound (head_oid === null) versions at the same/later timestamp, missing timestamp, or >= round invalidate pass independent of hash order.
    const hasSupersedingUnbound = allVersions.some(
      (u) =>
        u.head === null
        && !isRevoked(u)
        && (
          (u.round !== null && (maxRound === null || u.round >= maxRound))
          || (u.round === null && (u.ts === null || candidateTs === null || u.ts >= candidateTs))
        ),
    );

    const evaluateSingle = (v: ReviewerVersion): ReviewerRoundResult => {
      const rev = v.review;
      if (!rev || isRevoked(v) || hasSupersedingUnbound) {
        return {
          round: maxRound,
          preMergeState: "pending",
          anyTimeTrustedState: "pending",
          crossFamily: false,
          sameFamily: false,
          postMergeTrustedPass: false,
          unknownTimeCandidate: false,
          unknownFamilyCandidate: false,
          receiptId: null,
        };
      }

      const isSelf = rev.payload.author_thread === reviewerId || authorThreads.has(reviewerId);
      const wrongAuthor = singleAuthor !== null && rev.payload.author_thread !== null && rev.payload.author_thread !== singleAuthor;
      const validIndependentAuthor = rev.payload.author_thread !== null && !isSelf && !wrongAuthor;
      const trusted = isTrustedReviewReceipt(rev);
      const cleanPass = rev.payload.verdict === "pass" && rev.payload.blocking_p01 === 0;

      const strictlyBeforeMerge = sourceMergeTs !== null && rev.time_quality === "source" && rev.ts !== null && rev.ts < sourceMergeTs;
      const strictlyAfterMerge =
        rev.time_quality === "source"
        && rev.ts !== null
        && ((sourceMergeTs !== null && rev.ts > sourceMergeTs)
          || (sourceMergeTs === null && earliestObservedMergeTs !== null && rev.ts > earliestObservedMergeTs));
      const notAfterMerge =
        rev.time_quality === "source"
        && rev.ts !== null
        && (sourceMergeTs !== null ? rev.ts < sourceMergeTs : earliestObservedMergeTs === null || rev.ts <= earliestObservedMergeTs);

      const knownCross =
        rev.family !== null
        && rev.payload.author_family !== null
        && rev.payload.cross_family === true
        && rev.family !== rev.payload.author_family;
      const knownSame =
        isSelf
        || (rev.family !== null
          && rev.payload.author_family !== null
          && (rev.payload.cross_family === false || rev.family === rev.payload.author_family));

      const preMergeTrustedPass = trusted && cleanPass && validIndependentAuthor && strictlyBeforeMerge;
      const anyTimeTrustedPass = trusted && cleanPass && (validIndependentAuthor || isSelf);

      const unknownTimeCandidate =
        rev.payload.verdict === "pass"
        && (rev.payload.blocking_p01 ?? 0) === 0
        && (rev.time_quality !== "source" || rev.ts === null || (sourceMergeTs === null && !strictlyAfterMerge));
      const unknownFamilyCandidate =
        rev.payload.verdict === "pass" && (rev.payload.blocking_p01 ?? 0) === 0 && rev.payload.cross_family === null;

      return {
        round: maxRound,
        preMergeState: preMergeTrustedPass ? "pass" : "pending",
        anyTimeTrustedState: anyTimeTrustedPass ? "pass" : "pending",
        crossFamily: preMergeTrustedPass && knownCross,
        sameFamily: anyTimeTrustedPass && notAfterMerge && knownSame,
        postMergeTrustedPass: trusted && cleanPass && (validIndependentAuthor || isSelf) && strictlyAfterMerge,
        unknownTimeCandidate,
        unknownFamilyCandidate,
        receiptId: preMergeTrustedPass && knownCross ? rev.payload.receipt_id : null,
      };
    };

    const tiedEvaluations = atLatest.map(evaluateSingle);
    const signatures = new Set(
      tiedEvaluations.map(({ receiptId: _rid, ...rest }) => stableJson(rest)),
    );
    if (signatures.size > 1) {
      results.push({
        round: maxRound,
        preMergeState: "pending",
        anyTimeTrustedState: "pending",
        crossFamily: false,
        sameFamily: false,
        postMergeTrustedPass: false,
        unknownTimeCandidate: false,
        unknownFamilyCandidate: false,
        receiptId: null,
      });
    } else {
      results.push(tiedEvaluations[0]);
    }
  }

  if (!results.length) {
    return {
      hasAnyStatement,
      status: "pending",
      trustedCurrentPass: false,
      crossFamilyPass: false,
      sameFamilyPass: false,
      postMergePass: false,
      hasUntimedOrUnknownMergePass: false,
      hasUnknownFamilyPass: false,
      clearingReceiptIds: [],
    };
  }

  const currentRound = Math.max(...results.map((r) => r.round ?? 0));
  const set = results.filter((r) => r.round === null || r.round === currentRound);
  const anyReviewerReject = results.some((entry) => entry.preMergeState === "reject");
  const anyReviewerConflict = results.some((entry) => entry.preMergeState === "conflict");
  const preStatus: HeadEvalState = anyReviewerReject
    ? "reject"
    : anyReviewerConflict
      ? "conflict"
      : currentRound < 1
        ? "pending"
        : (["reject", "conflict", "pending"] as const).find((st) => set.some((entry) => entry.preMergeState === st)) ?? "pass";

  const anyTimeStatus: HeadEvalState = results.some((entry) => entry.anyTimeTrustedState === "reject")
    ? "reject"
    : results.some((entry) => entry.anyTimeTrustedState === "conflict")
      ? "conflict"
      : currentRound < 1
        ? "pending"
        : (["reject", "conflict", "pending"] as const).find((st) => set.some((entry) => entry.anyTimeTrustedState === st)) ?? "pass";

  const crossFamilyPass = preStatus === "pass" && set.some((entry) => entry.crossFamily);
  const clearingReceiptIds = crossFamilyPass
    ? [...new Set(set.map((entry) => entry.receiptId).filter((id): id is string => Boolean(id && HASH_PATTERN.test(id))))].sort()
    : [];

  return {
    hasAnyStatement,
    status: preStatus,
    trustedCurrentPass: anyTimeStatus === "pass",
    crossFamilyPass,
    sameFamilyPass: anyTimeStatus === "pass" && !set.some((entry) => entry.crossFamily) && set.some((entry) => entry.sameFamily),
    postMergePass: anyTimeStatus === "pass" && preStatus !== "pass" && set.some((entry) => entry.postMergeTrustedPass),
    hasUntimedOrUnknownMergePass: set.some((entry) => entry.unknownTimeCandidate),
    hasUnknownFamilyPass: set.some((entry) => entry.unknownFamilyCandidate),
    clearingReceiptIds,
  };
}

// ---- Main Rule Evaluation ----------------------------------------------------------------------

export function evaluateRules(
  previous: RulesState | undefined,
  snapshot: RulesSnapshot,
  now: number,
): RulesEvaluation {
  const { project } = snapshot;
  validateSlug(project);
  if (!Number.isSafeInteger(now) || now < 0) throw new TypeError("规则评估时间必须为非负毫秒整数");
  const observedAt = new Date(now).toISOString();
  if (!isUtc(observedAt)) throw new TypeError("规则评估时间无效");

  const prior = previous?.project === project ? previous : emptyState(project, now);
  const freezeDelta = previous?.project === project && (snapshot.missing || snapshot.suspended)
    ? Math.max(0, now - prior.at)
    : 0;

  if (snapshot.missing) {
    const shiftedMerges: Record<string, MergeWatch> = {};
    for (const k of Object.keys(prior.merges).sort()) {
      const m = prior.merges[k];
      shiftedMerges[k] = {
        ...m,
        first_observed_at: m.first_observed_at + freezeDelta,
        poll_stamps: [...m.poll_stamps],
        failed_polls: [...m.failed_polls],
        source_merge_receipts: [...m.source_merge_receipts],
        author_threads: [...m.author_threads],
        cleared_receipts: [...m.cleared_receipts],
      };
    }
    const shiftedResolutions: Record<string, ResolutionWatch> = {};
    for (const k of Object.keys(prior.resolutions).sort()) {
      const r = prior.resolutions[k];
      shiftedResolutions[k] = { ...r, first_observed_at: r.first_observed_at + freezeDelta };
    }
    const stepped = advanceIncidents(prior.incidents, {
      project,
      now,
      signals: [],
      missing: true,
      frozen_keys: snapshot.frozen_keys,
      frozen_subjects: snapshot.frozen_subjects,
      suspended: snapshot.suspended,
      maintenance: snapshot.maintenance,
      mute: snapshot.mute,
      paused: snapshot.paused,
      enabled_channels: snapshot.enabled_channels,
    });
    return {
      state: { ...prior, at: now, incidents: stepped.state, merges: shiftedMerges, resolutions: shiftedResolutions },
      alerts: stepped.alerts,
      derived_events: [],
      cards: stepped.cards,
      w03: { findings: [], exceptions: [], cleared: [] },
      w04: { findings: [] },
      w06: { findings: [] },
    };
  }

  const threadMeta: Record<string, ThreadMeta> = {};
  for (const [id, meta] of Object.entries(prior.thread_meta)) threadMeta[id] = { ...meta };
  const threadProgress: Record<string, ThreadProgress> = {};
  for (const [id, prog] of Object.entries(prior.thread_progress)) {
    threadProgress[id] = { reports: { ...prog.reports }, heads: { ...prog.heads } };
  }
  const targetThreads: Record<string, Record<string, string>> = {};
  for (const [tKey, map] of Object.entries(prior.target_threads)) {
    targetThreads[tKey] = { ...map };
  }
  const initialLaunches: Record<string, Set<string>> = {};
  for (const [tid, list] of Object.entries(prior.initial_launches)) {
    initialLaunches[tid] = new Set(list);
  }
  const plannedHandoffs: Record<string, number> = { ...prior.planned_handoffs };
  for (const lid of snapshot.planned_handoffs ?? []) {
    if (typeof lid === "string" && UUID_PATTERN.test(lid)) {
      plannedHandoffs[lid] ??= now;
    }
  }

  const priorEventIds = new Set(prior.events.map((e) => e.event_id));
  const incomingEvents = (snapshot.events ?? []).filter(
    (e) => e.project === project && ACCEPTED_EVENTS.has(e.event),
  );
  const projected = projectThreadTransitions(
    project,
    snapshot.threads,
    prior.pr_views,
    prior.resolved_threads,
    targetThreads,
    threadMeta,
    threadProgress,
    [...prior.events, ...incomingEvents],
    observedAt,
    now,
    Boolean(snapshot.seed_baseline),
  );

  // Fold retained + incoming + thread-derived events deterministically with evidence tiers & sticky conflicts.
  const folded = foldEventsWithConflicts(prior.events, [...incomingEvents, ...projected.derived], prior.fact_conflicts);
  const mergedEvents = folded.events;

  for (const ev of mergedEvents) {
    if (ev.event === "thread.started") {
      const set = (initialLaunches[ev.thread_id] ??= new Set<string>());
      set.add(ev.launch_id);
    }
    if (ev.thread_id && threadPattern.test(ev.thread_id)) {
      const prev = threadMeta[ev.thread_id];
      const explicitRole = ev.role_source === "explicit" && ROLES.includes(ev.role as never)
        ? (ev.role as ThreadMeta["explicit_role"])
        : null;
      const profile = typeof ev.profile === "string" && NAME_PATTERN.test(ev.profile) ? ev.profile : null;
      const atMs = eventTimeMs(ev);
      threadMeta[ev.thread_id] = {
        explicit_role: explicitRole ?? prev?.explicit_role ?? null,
        profile: profile ?? prev?.profile ?? null,
        has_reviews: Boolean(prev?.has_reviews) || (ev.role_source !== "explicit" && ev.role === "reviewer"),
        has_research: Boolean(prev?.has_research),
        updated_at: Math.max(prev?.updated_at ?? 0, atMs ?? now),
      };

      if (atMs !== null && atMs <= now) {
        if (ev.event === "report.captured") {
          recordReportProgress(threadProgress, ev.thread_id, ev.payload.report_hash, atMs);
        } else if (
          (ev.event === "pr.opened" || ev.event === "pr.updated" || ev.event === "pr.observed" || ev.event === "pr.merged")
          && ev.payload.evidence === "author"
          && ev.head_oid
        ) {
          recordHeadProgress(threadProgress, ev.thread_id, ev.repo, ev.pr, ev.head_oid, snapshot.seed_baseline ? 0 : atMs);
        }
      }
    }
  }

  const signalIndex = buildSignalIndex(project, mergedEvents, prior.revoked_receipts);
  const signals: IncidentSignal[] = [];

  // ---- W03: Merge & cross-family review clearance ----------------------------------------------
  const threadsObserved = prior.threads_observed || snapshot.threads !== undefined;
  const merges: Record<string, MergeWatch> = {};
  for (const k of Object.keys(prior.merges).sort()) {
    const m = prior.merges[k];
    merges[k] = {
      ...m,
      first_observed_at: m.first_observed_at + freezeDelta,
      poll_stamps: [...m.poll_stamps],
      failed_polls: [...m.failed_polls],
      source_merge_receipts: [...m.source_merge_receipts],
      author_threads: [...m.author_threads],
      cleared_receipts: [...m.cleared_receipts],
    };
  }

  // Register ALL merged targets (including prior watches and seed_baseline / backfilled ones as `baseline: true`).
  const mergedTargets = new Map<string, { repo: string; pr: number; onlineSeen: boolean }>();
  for (const m of Object.values(merges)) {
    mergedTargets.set(`${m.repo}#${m.pr}`, { repo: m.repo, pr: m.pr, onlineSeen: !m.baseline });
  }
  const registerMergedTarget = (repo: string, pr: number, isBackfilled: boolean) => {
    const key = `${repo}#${pr}`;
    const existing = mergedTargets.get(key);
    mergedTargets.set(key, {
      repo,
      pr,
      onlineSeen: Boolean(existing?.onlineSeen) || (!isBackfilled && !snapshot.seed_baseline),
    });
  };

  for (const ev of mergedEvents) {
    if (ev.event === "pr.merged" || (ev.event === "pr.observed" && ev.payload.state === "MERGED")) {
      registerMergedTarget(ev.repo, ev.pr, ev.backfilled);
    }
  }
  for (const list of signalIndex.mergeSignals.values()) {
    for (const sig of list) {
      if (sig.repo && sig.pr !== null) registerMergedTarget(sig.repo, sig.pr, sig.backfilled);
    }
  }

  const w03Findings: W03Finding[] = [];
  const w03Exceptions: W03Exception[] = [];
  const w03Cleared: { repo: string; pr: number; head_oid: string }[] = [];

  const candidatePollStamp = parseStamp(snapshot.last_pr_poll_at, now);

  for (const [targetKey, { repo, pr, onlineSeen }] of [...mergedTargets.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const targetStates = Object.values(targetThreads[targetKey] ?? {});
    const targetUnknown = Boolean(snapshot.pr_poll_failed) || projected.unknownPrTargets.has(targetKey);
    // Align with ticker.ts: non-resolved, non-deferred threads without sync_error poll PRs (multi-thread deduplicated).
    const tickerPollsTarget = threadsObserved ? targetStates.includes("active") : true;

    let watch = merges[targetKey];
    if (!watch) {
      const isBaseline = Boolean(snapshot.seed_baseline) || !onlineSeen;
      watch = merges[targetKey] = {
        repo,
        pr,
        first_observed_at: now,
        initial_poll_at: candidatePollStamp !== null && !targetUnknown && tickerPollsTarget ? candidatePollStamp : null,
        poll_stamps: [],
        failed_polls: candidatePollStamp !== null && (targetUnknown || !tickerPollsTarget) ? [candidatePollStamp] : [],
        baseline: isBaseline,
        head_oid: null,
        head_receipt: null,
        head_conflict: false,
        source_merge_ts: null,
        source_merge_from_event: false,
        source_merge_receipts: [],
        author_threads: [],
        exception_head: null,
        exception_receipt: null,
        cleared_head: null,
        cleared_receipts: [],
      };
    }
    if (watch.baseline) continue;

    // Share per-target failed/skipped watermarks across BOTH global poll watermarks and pr.observed event inputs (R3 P1-2).
    const incomingTargetObsStamps = incomingEvents
      .filter(
        (ev): ev is TelemetryEvent<"pr.observed"> =>
          ev.event === "pr.observed"
          && !ev.backfilled
          && !priorEventIds.has(ev.event_id)
          && ev.repo === repo
          && ev.pr === pr,
      )
      .map((ev) => parseStamp(ev.ts ?? ev.observed_at, now))
      .filter((ms): ms is number => ms !== null && ms > watch.first_observed_at);

    if (snapshot.last_pr_poll_at !== undefined && snapshot.last_pr_poll_at !== null) {
      if (candidatePollStamp !== null) {
        const alreadySeen =
          candidatePollStamp === watch.initial_poll_at
          || watch.poll_stamps.includes(candidatePollStamp)
          || watch.failed_polls.includes(candidatePollStamp);
        if (!alreadySeen && candidatePollStamp > watch.first_observed_at) {
          if (targetUnknown || !tickerPollsTarget) {
            watch.failed_polls.push(candidatePollStamp);
          } else {
            watch.poll_stamps.push(candidatePollStamp);
          }
        }
      }
      if (targetUnknown) {
        for (const ms of incomingTargetObsStamps) {
          if (!watch.failed_polls.includes(ms) && !watch.poll_stamps.includes(ms)) {
            watch.failed_polls.push(ms);
          }
        }
      }
    } else if (targetUnknown || !tickerPollsTarget) {
      for (const ms of incomingTargetObsStamps) {
        if (!watch.failed_polls.includes(ms) && !watch.poll_stamps.includes(ms)) {
          watch.failed_polls.push(ms);
        }
      }
    } else {
      // Pure event feed without last_pr_poll_at: accept at most one new, non-backfilled incoming pr.observed stamp not in failed_polls.
      const freshObsStamps = incomingTargetObsStamps.filter(
        (ms) =>
          ms !== watch.initial_poll_at
          && !watch.poll_stamps.includes(ms)
          && !watch.failed_polls.includes(ms),
      );
      if (freshObsStamps.length) {
        watch.poll_stamps.push(Math.max(...freshObsStamps));
      }
    }
    watch.poll_stamps.sort((a, b) => a - b);
    if (watch.poll_stamps.length > 8) watch.poll_stamps.splice(0, watch.poll_stamps.length - 8);
    watch.failed_polls.sort((a, b) => a - b);
    if (watch.failed_polls.length > 32) watch.failed_polls.splice(0, watch.failed_polls.length - 32);

    // Determine merged source head H (prefer independent receipt merges over author mirror; reviewer never supplies H).
    const hasConflictedMergeFact = mergedEvents.some(
      (e) =>
        (e.event === "pr.merged" || (e.event === "pr.observed" && e.payload.state === "MERGED"))
        && e.repo === repo
        && e.pr === pr
        && e.quality === "conflict",
    );
    const hasLiveMergeSignalForPr = mergedEvents.some(
      (sig) => sig.event === "external.signal" && sig.payload.kind === "merge" && sig.repo === repo && sig.pr === pr,
    );
    const receiptMerges = [
      ...(signalIndex.mergeSignals.get(targetKey) ?? []),
      ...mergedEvents.filter(
        (e): e is TelemetryEvent<"pr.merged" | "pr.observed"> =>
          (e.event === "pr.merged" || (e.event === "pr.observed" && e.payload.state === "MERGED"))
          && e.repo === repo
          && e.pr === pr
          && e.source === "receipt"
          && e.payload.evidence === "receipt"
          && e.quality !== "conflict",
      ),
    ];
    const receiptHeads = [...new Set(receiptMerges.map((e) => e.head_oid).filter((h): h is string => Boolean(h && OID.test(h))))];
    const authorMerges = mergedEvents.filter(
      (e): e is TelemetryEvent<"pr.merged" | "pr.observed"> =>
        (e.event === "pr.merged" || (e.event === "pr.observed" && e.payload.state === "MERGED"))
        && e.repo === repo
        && e.pr === pr
        && e.payload.evidence === "author"
        && e.quality !== "conflict",
    );
    const authorHeads = [...new Set(authorMerges.map((e) => e.head_oid).filter((h): h is string => Boolean(h && OID.test(h))))];

    let mergedHead: string | null = null;
    let headConflict = false;
    if (hasConflictedMergeFact || receiptHeads.length > 1) {
      headConflict = true;
      watch.head_receipt = null;
    } else if (receiptHeads.length === 1) {
      mergedHead = receiptHeads[0];
      const matchingHeadReceipts = receiptMerges.filter((e) => e.head_oid === mergedHead);
      const fromMergeEvent = matchingHeadReceipts.some((e) => e.event !== "external.signal");
      watch.head_receipt = fromMergeEvent
        ? null
        : ((matchingHeadReceipts[0] as TelemetryEvent<"external.signal">).payload.receipt_id);
    } else if (authorHeads.length > 1) {
      headConflict = true;
      watch.head_receipt = null;
    } else if (authorHeads.length === 1) {
      mergedHead = authorHeads[0];
      watch.head_receipt = null;
    } else if (receiptMerges.length === 0 && authorMerges.length === 0 && !hasLiveMergeSignalForPr) {
      if (watch.head_receipt !== null && signalIndex.revokedReceipts.has(watch.head_receipt)) {
        mergedHead = null;
        headConflict = false;
        watch.head_receipt = null;
      } else {
        mergedHead = watch.head_oid;
        headConflict = watch.head_conflict;
      }
    } else {
      watch.head_receipt = null;
    }

    // Invalidate any cached exception or clearance bound to a different H before updating watch.head_oid (R3 P1-3).
    if (headConflict || mergedHead === null || mergedHead !== watch.exception_head) {
      watch.exception_head = null;
      watch.exception_receipt = null;
    }
    if (headConflict || mergedHead === null || mergedHead !== watch.cleared_head) {
      watch.cleared_head = null;
      watch.cleared_receipts = [];
    }
    watch.head_oid = mergedHead;
    watch.head_conflict = headConflict;

    // Trusted merge source time ONLY from verified source-timed merge receipts, bound to issuing receipt_id (R3 P1-3).
    const validTimedReceiptMerges = receiptMerges.filter(
      (e) =>
        e.time_quality === "source"
        && isUtc(e.ts)
        && (e.head_oid === null || mergedHead === null || e.head_oid === mergedHead),
    );
    const distinctSourceMergeTimes = [...new Set(validTimedReceiptMerges.map((e) => e.ts!))].sort();
    let sourceMergeTs: string | null = null;
    if (distinctSourceMergeTimes.length > 1 || hasConflictedMergeFact) {
      sourceMergeTs = null;
      watch.source_merge_from_event = false;
      watch.source_merge_receipts = [];
    } else if (distinctSourceMergeTimes.length === 1) {
      sourceMergeTs = distinctSourceMergeTimes[0];
      watch.source_merge_from_event = validTimedReceiptMerges.some((e) => e.event !== "external.signal");
      watch.source_merge_receipts = [
        ...new Set(
          validTimedReceiptMerges
            .filter((e): e is TelemetryEvent<"external.signal"> => e.event === "external.signal")
            .map((e) => e.payload.receipt_id),
        ),
      ].sort();
    } else if (
      receiptMerges.length === 0
      && !hasLiveMergeSignalForPr
      && watch.source_merge_ts !== null
      && (
        watch.source_merge_from_event
        || (
          watch.source_merge_receipts.length > 0
          && watch.source_merge_receipts.some((id) => !signalIndex.revokedReceipts.has(id))
        )
      )
    ) {
      sourceMergeTs = watch.source_merge_ts;
      watch.source_merge_receipts = watch.source_merge_receipts.filter((id) => !signalIndex.revokedReceipts.has(id));
    } else {
      sourceMergeTs = null;
      watch.source_merge_from_event = false;
      watch.source_merge_receipts = [];
    }
    watch.source_merge_ts = sourceMergeTs;
    if (sourceMergeTs === null) {
      watch.cleared_head = null;
      watch.cleared_receipts = [];
    }

    const observedMergeTimes = [
      ...(sourceMergeTs ? [sourceMergeTs] : []),
      ...receiptMerges.filter((e) => isUtc(e.ts)).map((e) => e.ts!),
      ...mergedEvents
        .filter(
          (e) =>
            (e.event === "pr.merged" || (e.event === "pr.observed" && e.payload.state === "MERGED"))
            && e.repo === repo
            && e.pr === pr
            && isUtc(e.ts),
        )
        .map((e) => e.ts!),
    ].sort();
    const earliestObservedMergeTs = observedMergeTimes[0] ?? null;

    const authorThreads = new Set<string>(watch.author_threads);
    for (const ev of mergedEvents) {
      if ((ev.event === "pr.opened" || ev.event === "pr.updated" || ev.event === "pr.observed" || ev.event === "pr.merged")
        && ev.repo === repo && ev.pr === pr && ev.payload.evidence === "author" && ev.thread_id) {
        authorThreads.add(ev.thread_id);
      }
    }
    for (const [viewKey, v] of Object.entries(projected.prViews)) {
      if (viewKey.startsWith("author:") && v.repo === repo && v.pr === pr) authorThreads.add(v.thread);
    }
    watch.author_threads = [...authorThreads].sort();
    const singleAuthor = authorThreads.size === 1 ? [...authorThreads][0] : null;

    // Check confirmed pure-test / mock exception receipts bound strictly to [project, repo, pr, mergedHead] (R3 P1-3).
    const hasAnyExceptionEventForHead = mergedEvents.some(
      (sig): sig is TelemetryEvent<"external.signal"> =>
        sig.event === "external.signal"
        && sig.payload.kind === "exception"
        && matchesPrException(project, repo, pr, mergedHead, sig),
    );
    const exception = signalIndex.exceptionSignals.find((sig) => matchesPrException(project, repo, pr, mergedHead, sig));
    if (exception && mergedHead) {
      watch.exception_head = mergedHead;
      watch.exception_receipt = exception.payload.receipt_id;
      w03Exceptions.push({ repo, pr, head_oid: mergedHead, receipt_id: exception.payload.receipt_id });
      continue;
    }
    if (hasAnyExceptionEventForHead) {
      watch.exception_head = null;
      watch.exception_receipt = null;
    } else if (
      mergedHead
      && !headConflict
      && watch.exception_head === mergedHead
      && watch.exception_receipt !== null
      && !signalIndex.revokedReceipts.has(watch.exception_receipt)
    ) {
      w03Exceptions.push({ repo, pr, head_oid: mergedHead, receipt_id: watch.exception_receipt });
      continue;
    } else {
      watch.exception_head = null;
      watch.exception_receipt = null;
    }

    const allReviewsOnPr = mergedEvents.filter(
      (ev): ev is TelemetryEvent<"review.submitted"> => ev.event === "review.submitted" && ev.repo === repo && ev.pr === pr,
    );
    const allCapturesOnPr = mergedEvents.filter(
      (ev): ev is TelemetryEvent<"report.captured"> => ev.event === "report.captured" && ev.repo === repo && ev.pr === pr,
    );

    const hasLiveReviewFacts = allReviewsOnPr.length > 0 || allCapturesOnPr.length > 0;
    const headDecision = mergedHead && !headConflict && hasLiveReviewFacts
      ? evaluateHeadReviews(
          mergedHead,
          allReviewsOnPr,
          allCapturesOnPr,
          signalIndex.revokedReceipts,
          authorThreads,
          singleAuthor,
          sourceMergeTs,
          earliestObservedMergeTs,
        )
      : null;

    if (mergedHead && headDecision && headDecision.status === "pass" && headDecision.crossFamilyPass) {
      watch.cleared_head = mergedHead;
      watch.cleared_receipts = headDecision.clearingReceiptIds;
      w03Cleared.push({ repo, pr, head_oid: mergedHead });
      continue;
    }
    if (hasLiveReviewFacts) {
      watch.cleared_head = null;
      watch.cleared_receipts = [];
    } else if (
      mergedHead
      && !headConflict
      && sourceMergeTs !== null
      && watch.cleared_head === mergedHead
      && watch.cleared_receipts.length > 0
      && watch.cleared_receipts.every((id) => !signalIndex.revokedReceipts.has(id))
    ) {
      w03Cleared.push({ repo, pr, head_oid: mergedHead });
      continue;
    } else {
      watch.cleared_head = null;
      watch.cleared_receipts = [];
    }

    const elapsed = now - watch.first_observed_at;
    const polls = watch.poll_stamps.length;
    const graceComplete = elapsed >= W03_GRACE_MS && polls >= W03_MIN_POLLS;
    const lastPollAnchor = Math.max(watch.first_observed_at, watch.poll_stamps.at(-1) ?? 0);
    const pollTimedOut = !graceComplete && polls < W03_MIN_POLLS && now - lastPollAnchor >= W03_UNPOLLABLE_TIMEOUT_MS;

    const scope = w03Scope(repo, pr, mergedHead);
    const alertKey = computeAlertKey(project, "W03", "pr", scope);

    if (!graceComplete && !pollTimedOut) {
      const reason: W03Reason = !mergedHead || headConflict ? "unknown_head" : "missing_pass";
      const channels: AlertChannel[] = ["local", "inbox"];
      w03Findings.push({
        repo,
        pr,
        head_oid: mergedHead,
        scope,
        alert_key: alertKey,
        severity: "warning",
        channels,
        grace: true,
        polls,
        reason,
      });
      signals.push({
        rule: "W03",
        subject: "pr",
        scope,
        severity: "warning",
        channels,
        grace: true,
        cooldown_ms: W03_COOLDOWN_MS,
        context: { repo, pr, head_oid: mergedHead },
      });
      continue;
    }

    if (pollTimedOut) {
      const channels: AlertChannel[] = ["local", "inbox"];
      w03Findings.push({
        repo,
        pr,
        head_oid: mergedHead,
        scope,
        alert_key: alertKey,
        severity: "warning",
        channels,
        grace: false,
        polls,
        reason: "poll_timeout_evidence_missing",
      });
      signals.push({
        rule: "W03",
        subject: "pr",
        scope,
        severity: "warning",
        channels,
        grace: false,
        cooldown_ms: W03_COOLDOWN_MS,
        context: { repo, pr, head_oid: mergedHead },
      });
      continue;
    }

    let reason: W03Reason = !mergedHead || headConflict ? "unknown_head" : "missing_pass";
    let severity: "warning" | "critical" = "warning";

    if (mergedHead && !headConflict && headDecision) {
      // Check other heads on this PR using the SAME current-round/revocation rules (item 3 L17).
      const otherHeads = [
        ...new Set(
          allReviewsOnPr
            .map((r) => r.head_oid)
            .filter((h): h is string => Boolean(h && OID.test(h) && h !== mergedHead)),
        ),
      ];
      const activeWrongHeadPass = !headDecision.hasAnyStatement && otherHeads.some((otherH) => {
        const otherEval = evaluateHeadReviews(
          otherH,
          allReviewsOnPr,
          allCapturesOnPr,
          signalIndex.revokedReceipts,
          authorThreads,
          singleAuthor,
          sourceMergeTs,
          earliestObservedMergeTs,
        );
        return otherEval.trustedCurrentPass;
      });

      if (headDecision.sameFamilyPass) {
        severity = "critical";
        reason = "same_family";
      } else if (headDecision.postMergePass) {
        severity = "critical";
        reason = "post_merge";
      } else if (activeWrongHeadPass) {
        severity = "critical";
        reason = "wrong_head";
      } else if (headDecision.hasUntimedOrUnknownMergePass) {
        reason = "unknown_time";
      } else if (headDecision.hasUnknownFamilyPass) {
        reason = "unknown_family";
      } else if (!headDecision.hasAnyStatement && allReviewsOnPr.some((r) => r.head_oid === null)) {
        reason = "unknown_head";
      } else {
        reason = "missing_pass";
      }
    }

    const channels: AlertChannel[] = severity === "critical" ? ["local", "lark"] : ["local", "inbox"];
    w03Findings.push({
      repo,
      pr,
      head_oid: mergedHead,
      scope,
      alert_key: alertKey,
      severity,
      channels,
      grace: false,
      polls,
      reason,
    });
    signals.push({
      rule: "W03",
      subject: "pr",
      scope,
      severity,
      channels,
      grace: false,
      cooldown_ms: W03_COOLDOWN_MS,
      context: { repo, pr, head_oid: mergedHead },
    });
  }

  // ---- W04: Researcher (including PM) thread resolution (items 4, 6) ---------------------------
  const resolutions: Record<string, ResolutionWatch> = {};
  for (const k of Object.keys(prior.resolutions).sort()) {
    const r = prior.resolutions[k];
    resolutions[k] = { ...r, first_observed_at: r.first_observed_at + freezeDelta };
  }

  const w04Findings: W04Finding[] = [];
  const liveOpenThreads = new Set<string>(
    (snapshot.threads ?? []).filter((t) => t.status !== "resolved").map((t) => t.id),
  );
  for (const openId of liveOpenThreads) {
    delete resolutions[openId];
  }

  const resolvedEventsByThread = new Map<string, TelemetryEvent<"thread.resolved">>();
  for (const ev of mergedEvents) {
    if (ev.event === "thread.resolved" && ev.quality !== "conflict") {
      resolvedEventsByThread.set(ev.thread_id, ev);
    }
  }

  for (const ev of [...resolvedEventsByThread.values()].sort((a, b) => a.thread_id.localeCompare(b.thread_id))) {
    const threadId = ev.thread_id;
    if (liveOpenThreads.has(threadId)) continue;

    const meta = threadMeta[threadId];
    const isExplicit = ev.role_source === "explicit" || Boolean(meta?.explicit_role);
    const explicitRole = ev.role_source === "explicit" ? ev.role : meta?.explicit_role ?? null;
    const profile = ev.profile ?? meta?.profile ?? null;
    const prefix = profile?.split("-", 1)[0] ?? null;

    // Explicit role ALWAYS takes priority over profile prefix and review links (item 6 L34-35).
    let explicitResearcher = false;
    let inferredResearcher = false;
    if (isExplicit) {
      if (explicitRole === "worker" || explicitRole === "reviewer") {
        delete resolutions[threadId];
        continue;
      }
      explicitResearcher = explicitRole === "researcher";
    } else {
      if (ev.role === "reviewer" || ev.role === "triager" || meta?.has_reviews || prefix === "reviewer") {
        delete resolutions[threadId];
        continue;
      }
      inferredResearcher =
        ev.role === "researcher"
        || Boolean(meta?.has_research)
        || prefix === "fable"
        || prefix === "research"
        || prefix === "pm"
        || ev.task_type === "research"
        || ev.task_type === "pm";
    }
    if (!explicitResearcher && !inferredResearcher) {
      delete resolutions[threadId];
      continue;
    }

    const existingWatch = resolutions[threadId];
    if (!existingWatch) {
      resolutions[threadId] = {
        thread_id: threadId,
        first_observed_at: now,
        baseline: Boolean(snapshot.seed_baseline) || ev.backfilled,
        explicit: explicitResearcher,
        profile,
        reason: ev.payload.reason,
        approval_receipt: null,
        approval_revoked_at: null,
      };
    } else {
      existingWatch.explicit = explicitResearcher;
      existingWatch.profile = profile;
      existingWatch.reason = ev.payload.reason;
    }
  }

  for (const threadId of Object.keys(resolutions).sort()) {
    if (liveOpenThreads.has(threadId)) continue;
    const watch = resolutions[threadId];
    if (watch.baseline) continue;

    const ev = resolvedEventsByThread.get(threadId);
    const matchingSignals = mergedEvents.filter(
      (sig): sig is TelemetryEvent<"external.signal"> =>
        sig.event === "external.signal"
        && sig.payload.kind === "resolve_approval"
        && matchesThreadApproval(project, threadId, sig),
    );
    const latestRevokeTs = matchingSignals
      .filter((s) => s.payload.decision !== "confirmed" && s.time_quality === "source" && isUtc(s.ts))
      .map((s) => s.ts!)
      .sort()
      .at(-1) ?? null;
    if (latestRevokeTs !== null && (watch.approval_revoked_at === null || latestRevokeTs > watch.approval_revoked_at)) {
      watch.approval_revoked_at = latestRevokeTs;
    }

    const candidateApproval = signalIndex.approvalSignals.find((sig) => matchesThreadApproval(project, threadId, sig));
    const activeApproval =
      candidateApproval
      && !(watch.approval_revoked_at !== null && isUtc(candidateApproval.ts) && candidateApproval.ts <= watch.approval_revoked_at)
        ? candidateApproval
        : undefined;

    if (activeApproval) {
      watch.approval_receipt = activeApproval.payload.receipt_id;
      continue;
    }

    if (matchingSignals.length > 0) {
      watch.approval_receipt = null;
    } else if (
      ev
      && ev.payload.approval_id !== null
      && HASH_PATTERN.test(ev.payload.approval_id)
      && !signalIndex.revokedReceipts.has(ev.payload.approval_id)
      && watch.approval_revoked_at === null
    ) {
      watch.approval_receipt = ev.payload.approval_id;
      continue;
    } else if (
      watch.approval_receipt !== null
      && !signalIndex.revokedReceipts.has(watch.approval_receipt)
    ) {
      continue;
    } else {
      watch.approval_receipt = null;
    }

    const inGrace = now - watch.first_observed_at < W04_GRACE_MS;
    const reason = watch.reason;
    const explicitResearcher = watch.explicit;
    const inferredResearcher = !explicitResearcher;
    const profile = watch.profile;
    let severity: AlertSeverity;
    let channels: AlertChannel[];
    let classification: W04Reason;

    if (inferredResearcher) {
      severity = "info";
      channels = ["local"];
      classification = "inferred_role_check";
    } else if (reason === "auto" || reason === "merged" || reason === "reviewed PR merged") {
      severity = "critical";
      channels = ["local", "lark"];
      classification = "unauthorized_auto_resolve";
    } else {
      severity = "warning";
      channels = ["local", "inbox"];
      classification = "manual_missing_approval";
    }

    const alertKey = computeAlertKey(project, "W04", "thread", threadId);
    w04Findings.push({
      thread_id: threadId,
      scope: threadId,
      alert_key: alertKey,
      role: "researcher",
      role_source: explicitResearcher ? "explicit" : "inferred",
      profile,
      resolved_reason: reason,
      severity,
      channels,
      grace: inGrace,
      classification,
    });
    signals.push({
      rule: "W04",
      subject: "thread",
      scope: threadId,
      severity,
      channels,
      grace: inGrace,
      cooldown_ms: W04_COOLDOWN_MS,
      context: { thread_id: threadId },
    });
  }

  // ---- W06: Thread restart oscillation (items 7, 11) -------------------------------------------
  const baselineRestarts = new Set<string>(prior.baseline_restarts);
  if (snapshot.seed_baseline) {
    for (const ev of mergedEvents) {
      if (ev.event === "thread.restarted") baselineRestarts.add(ev.launch_id);
    }
  }

  const launchStages = new Map<string, { confirmed: boolean; unconfirmed: boolean; plannedStart: boolean; plannedCleanExit: boolean }>();
  for (const ev of mergedEvents) {
    if (ev.event !== "launch.observed") continue;
    const entry = launchStages.get(ev.launch_id) ?? {
      confirmed: false,
      unconfirmed: false,
      plannedStart: false,
      plannedCleanExit: false,
    };
    if (ev.payload.stage === "confirmed" || ev.payload.stage === "opened") entry.confirmed = true;
    if (ev.payload.stage === "unconfirmed") entry.unconfirmed = true;
    if ((ev.payload.stage === "intent" || ev.payload.stage === "confirmed") && ev.payload.planned === true) {
      entry.plannedStart = true;
    }
    if (
      ev.payload.stage === "exited"
      && ev.outcome === "ok"
      && (ev.payload.planned === true || ev.payload.executor === "pane")
    ) {
      entry.plannedCleanExit = true;
    }
    launchStages.set(ev.launch_id, entry);
  }

  interface RestartEntry extends ProfileHop {
    at_ms: number;
  }

  const restartsByThread = new Map<string, Map<string, RestartEntry>>();
  for (const ev of mergedEvents) {
    if (ev.event !== "thread.restarted" || ev.backfilled || ev.quality === "conflict") continue;
    const threadId = ev.thread_id;
    const launchId = ev.launch_id;
    if (baselineRestarts.has(launchId)) continue;
    if (
      signalIndex.replayThreads.has(threadId)
      || signalIndex.replayLaunches.has(launchId)
      || signalIndex.replayTargetHashes.has(sha256(launchId))
      || signalIndex.replayTargetHashes.has(sha256(canonicalJson([project, launchId])))
    ) {
      continue;
    }
    if (initialLaunches[threadId]?.has(launchId)) continue;
    if (ev.payload.previous_launch === launchId) continue;
    if (ev.payload.reason === "recheck") continue;

    const ownStage = launchStages.get(launchId);
    if (ownStage?.unconfirmed && !ownStage.confirmed) continue;
    if (ownStage?.plannedStart || Object.hasOwn(plannedHandoffs, launchId)) continue;

    const prevStage = ev.payload.previous_launch ? launchStages.get(ev.payload.previous_launch) : undefined;
    const switchedProfile = Boolean(
      ev.payload.from_profile && ev.payload.to_profile && ev.payload.from_profile !== ev.payload.to_profile,
    );
    const isPlannedIdleHandoff = Boolean(
      prevStage?.plannedCleanExit
      && ev.payload.fresh === false
      && !switchedProfile
      && ev.payload.reason !== "recover"
      && ev.payload.reason !== "resume_failed"
      && ev.payload.reason !== "profile",
    );
    if (isPlannedIdleHandoff) continue;

    const atMs = eventTimeMs(ev);
    if (atMs === null || atMs > now) continue;

    const perThread = restartsByThread.get(threadId) ?? new Map<string, RestartEntry>();
    if (!perThread.has(launchId)) {
      perThread.set(launchId, {
        launch_id: launchId,
        at: new Date(atMs).toISOString(),
        at_ms: atMs,
        from_profile: ev.payload.from_profile,
        to_profile: ev.payload.to_profile,
        fresh: ev.payload.fresh,
        reason: ev.payload.reason,
      });
      restartsByThread.set(threadId, perThread);
    }
  }

  const w06Findings: W06Finding[] = [];
  for (const [threadId, perThread] of [...restartsByThread.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const ordered = [...perThread.values()].sort((a, b) => a.at_ms - b.at_ms || a.launch_id.localeCompare(b.launch_id));
    const in15m = ordered.filter((r) => now - r.at_ms <= W06_WARN_WINDOW_MS);
    const in30m = ordered.filter((r) => now - r.at_ms <= W06_CRIT_WINDOW_MS);

    let progressed = false;
    if (in30m.length >= W06_CRIT_RESTARTS) {
      const anchorMs = in30m[in30m.length - W06_CRIT_RESTARTS].at_ms;
      const progress = threadProgress[threadId];
      const newReport = Object.values(progress?.reports ?? {}).some((firstAt) => firstAt > anchorMs && firstAt <= now);

      // Verify actual trusted H change per (repo, pr) — `change === "multiple"` can be state+comment without H moving (item 7 L45).
      const headsByPr = new Map<string, { head: string; firstAt: number }[]>();
      for (const [hKey, firstAt] of Object.entries(progress?.heads ?? {})) {
        const sep = hKey.lastIndexOf(":");
        if (sep < 0) continue;
        const prId = hKey.slice(0, sep);
        const head = hKey.slice(sep + 1);
        headsByPr.set(prId, [...(headsByPr.get(prId) ?? []), { head, firstAt }]);
      }
      let newHeadMoved = false;
      for (const [prId, entries] of headsByPr) {
        const hadPriorHead = entries.some((e) => e.firstAt <= anchorMs);
        const sawNewDistinctHead = entries.some((e) => e.firstAt > anchorMs && e.firstAt <= now);
        if (hadPriorHead && sawNewDistinctHead) {
          newHeadMoved = true;
          break;
        }
        const openedBrandNewPr = !hadPriorHead && mergedEvents.some(
          (ev) =>
            ev.event === "pr.opened"
            && ev.thread_id === threadId
            && `${ev.repo}#${ev.pr}` === prId
            && ev.head_oid !== null
            && (eventTimeMs(ev) ?? -1) > anchorMs
            && (eventTimeMs(ev) ?? Infinity) <= now,
        );
        if (openedBrandNewPr) {
          newHeadMoved = true;
          break;
        }
      }
      const explicitHeadChange = mergedEvents.some(
        (ev) =>
          ev.event === "pr.updated"
          && ev.thread_id === threadId
          && ev.head_oid !== null
          && ev.payload.change === "head"
          && (eventTimeMs(ev) ?? -1) > anchorMs
          && (eventTimeMs(ev) ?? Infinity) <= now,
      );

      progressed = newReport || newHeadMoved || explicitHeadChange;
    }

    const isCritical = in30m.length >= W06_CRIT_RESTARTS && !progressed;
    const isWarning = in15m.length >= W06_WARN_RESTARTS;
    if (!isCritical && !isWarning) continue;

    const severity: "warning" | "critical" = isCritical ? "critical" : "warning";
    const channels: AlertChannel[] = isCritical ? ["local", "lark"] : ["local", "inbox"];
    const windowRestarts = isCritical ? in30m : in15m;
    const hops: ProfileHop[] = windowRestarts.map(({ at_ms: _ignored, ...hop }) => hop);
    const switches = hops.filter(
      (hop) => hop.from_profile !== null && hop.to_profile !== null && hop.from_profile !== hop.to_profile,
    );

    const profileChain: string[] = [];
    for (const hop of hops) {
      if (hop.from_profile && profileChain.at(-1) !== hop.from_profile) profileChain.push(hop.from_profile);
      if (hop.to_profile && profileChain.at(-1) !== hop.to_profile) profileChain.push(hop.to_profile);
    }

    const reasons: W06Finding["reasons"] = {};
    let unknownCount = 0;
    for (const hop of hops) {
      reasons[hop.reason] = (reasons[hop.reason] ?? 0) + 1;
      if (hop.reason === "unknown") unknownCount += 1;
    }

    const alertKey = computeAlertKey(project, "W06", "thread", threadId);
    w06Findings.push({
      thread_id: threadId,
      scope: threadId,
      alert_key: alertKey,
      severity,
      channels,
      count_15m: in15m.length,
      count_30m: in30m.length,
      progressed,
      hops,
      switches,
      profile_chain: profileChain,
      reasons,
      unknown_reason_count: unknownCount,
      model_attributed: false,
      blamed_model: null,
    });
    signals.push({
      rule: "W06",
      subject: "thread",
      scope: threadId,
      severity,
      channels,
      grace: false,
      cooldown_ms: W06_COOLDOWN_MS,
      context: { thread_id: threadId },
    });
  }

  const stepped = advanceIncidents(prior.incidents, {
    project,
    now,
    signals,
    missing: false,
    frozen_keys: snapshot.frozen_keys,
    frozen_subjects: snapshot.frozen_subjects,
    suspended: snapshot.suspended,
    maintenance: snapshot.maintenance,
    mute: snapshot.mute,
    paused: snapshot.paused,
    enabled_channels: snapshot.enabled_channels,
  });

  // ---- Bounded retention & 32 MiB capacity protection (item 12 & R2 P1-3, P1-4) -----------------
  const incidentPrScopes = new Set<string>();
  const incidentThreads = new Set<string>();
  const activePrScopes = new Set<string>();
  const activeThreads = new Set<string>(liveOpenThreads);
  for (const inc of Object.values(stepped.state.incidents)) {
    if (inc.phase === "candidate" || isActivePhase(inc.phase)) {
      if (inc.rule === "W03" && typeof inc.scope === "string") {
        const parts = inc.scope.split("/");
        if (parts.length >= 3) {
          const tKey = `${parts[0]}/${parts[1]}#${parts[2]}`;
          incidentPrScopes.add(tKey);
          activePrScopes.add(tKey);
        }
      } else if (typeof inc.scope === "string" && threadPattern.test(inc.scope)) {
        incidentThreads.add(inc.scope);
        activeThreads.add(inc.scope);
      }
    }
  }
  // Never rewrite `m.baseline` or `r.baseline` after 14 days: `baseline` is strictly for initial seed_baseline / backfilled history!
  for (const [tKey, m] of Object.entries(merges)) {
    if (!m.baseline && now - m.first_observed_at <= INACTIVE_RETENTION_MS) activePrScopes.add(tKey);
  }
  for (const [tid, r] of Object.entries(resolutions)) {
    if (!r.baseline && now - r.first_observed_at <= INACTIVE_RETENTION_MS) activeThreads.add(tid);
  }

  const restartCutoff = now - RESTART_RETENTION_MS;
  const inactiveCutoff = now - INACTIVE_RETENTION_MS;
  const governanceCutoff = now - GOVERNANCE_RETENTION_MS;

  for (const [lid, seenAt] of Object.entries(plannedHandoffs)) {
    if (seenAt < restartCutoff) delete plannedHandoffs[lid];
  }

  const isW04TrackedResolution = (ev: TelemetryEvent): boolean =>
    ev.event === "thread.resolved" && Object.hasOwn(resolutions, ev.thread_id);

  const isActiveW06Event = (ev: TelemetryEvent): boolean => {
    const atMs = eventTimeMs(ev);
    const inW06Window = atMs === null || atMs >= restartCutoff;
    return inW06Window && (
      ev.event === "thread.restarted"
      || ev.event === "launch.observed"
      || ev.event === "pr.opened"
      || (ev.event === "pr.updated" && ev.payload.change === "head")
      || (ev.event === "external.signal" && ev.payload.kind === "replay")
    );
  };

  const prsWithReviews = new Set<string>();
  const prsWithRetainedReviews = new Set<string>();
  const submittedReportKeys = new Set<string>();
  for (const ev of mergedEvents) {
    if (ev.event === "review.submitted") {
      const prKey = `${ev.repo}#${ev.pr}`;
      prsWithReviews.add(prKey);
      submittedReportKeys.add(`${prKey}:${ev.thread_id}:${ev.payload.report_hash}`);
      const revAtMs = eventTimeMs(ev);
      if (
        revAtMs === null
        || revAtMs >= governanceCutoff
        || activePrScopes.has(prKey)
        || (ev.thread_id !== null && activeThreads.has(ev.thread_id))
      ) {
        prsWithRetainedReviews.add(prKey);
      }
    }
  }

  // PR-bound report.captured events that coexist with review.submitted on the same PR and could block/supersede an earlier pass
  // must never be evicted ahead of that review.submitted (R4 P1-1).
  const isReviewCompanionCapture = (ev: TelemetryEvent): boolean =>
    ev.event === "report.captured"
    && ev.repo !== null
    && ev.pr !== null
    && (prsWithReviews.has(`${ev.repo}#${ev.pr}`) || Object.hasOwn(targetThreads, `${ev.repo}#${ev.pr}`))
    && !(
      ev.payload.parse === "parsed"
      && ev.quality !== "conflict"
      && ev.thread_id !== null
      && submittedReportKeys.has(`${ev.repo}#${ev.pr}:${ev.thread_id}:${ev.payload.report_hash}`)
    );

  const isCoreGovernanceEvent = (ev: TelemetryEvent): boolean =>
    ev.event === "external.signal"
    || ev.event === "review.submitted"
    || ev.event === "pr.merged"
    || (ev.event === "pr.observed" && ev.payload.state === "MERGED")
    || isW04TrackedResolution(ev);

  // Compact strictly OLDER non-conflict timed PR report.captured events per (repo, pr, thread_id, head_oid, round),
  // while keeping ALL tied versions at the latest timestamp so unresolved ties never vanish on reload/empty scan (R3 P1-1).
  const latestPrCaptures = new Map<string, { maxTs: string; ids: Set<string> }>();
  for (const ev of mergedEvents) {
    if (ev.event !== "report.captured" || ev.repo === null || ev.pr === null) continue;
    if (ev.quality === "conflict" || ev.payload.parse === "conflict" || !isUtc(ev.ts)) continue;
    const bucket = `${ev.repo}#${ev.pr}:${ev.thread_id ?? ""}:${ev.head_oid ?? ""}:${ev.round ?? ""}`;
    const prev = latestPrCaptures.get(bucket);
    if (!prev || ev.ts > prev.maxTs) {
      latestPrCaptures.set(bucket, { maxTs: ev.ts, ids: new Set([ev.event_id]) });
    } else if (ev.ts === prev.maxTs) {
      prev.ids.add(ev.event_id);
    }
  }
  const keptTimedCaptureIds = new Set<string>();
  for (const entry of latestPrCaptures.values()) {
    for (const id of entry.ids) keptTimedCaptureIds.add(id);
  }

  let retainedEvents = mergedEvents.filter((ev) => {
    if (!STORED_EVENTS.has(ev.event)) return false;
    // Non-PR worker reports are only needed for W06's report progress map, never in state.events.
    // Compacted PR-bound report.captured shares the 365-day governance lifetime of review.submitted so >14d delayed merges
    // or >14d exception revocations never resurrect a superseded/tied old pass (R4 P1-1).
    if (ev.event === "report.captured") {
      if (ev.repo === null || ev.pr === null) return false;
      const specialCapture = ev.quality === "conflict" || ev.payload.parse === "conflict" || !isUtc(ev.ts);
      if (!specialCapture && !keptTimedCaptureIds.has(ev.event_id)) return false;
      const atMs = eventTimeMs(ev);
      const prKey = `${ev.repo}#${ev.pr}`;
      if (
        atMs !== null
        && atMs < governanceCutoff
        && !activePrScopes.has(prKey)
        && !(ev.thread_id !== null && activeThreads.has(ev.thread_id))
        && !prsWithRetainedReviews.has(prKey)
      ) {
        return false;
      }
      return true;
    }

    const atMs = eventTimeMs(ev);
    if (
      ev.event === "thread.restarted"
      || ev.event === "launch.observed"
      || ev.event === "pr.opened"
      || ev.event === "pr.updated"
      || (ev.event === "pr.observed" && ev.payload.state !== "MERGED")
      || (ev.event === "thread.resolved" && !isW04TrackedResolution(ev))
    ) {
      return atMs === null || atMs >= restartCutoff;
    }

    // Core governance events (`pr.merged`, `pr.observed(MERGED)`, `review.submitted`, W04 `thread.resolved`, `external.signal`).
    if (atMs !== null && atMs < governanceCutoff) {
      if (ev.repo !== null && ev.pr !== null && activePrScopes.has(`${ev.repo}#${ev.pr}`)) return true;
      if (ev.thread_id !== null && activeThreads.has(ev.thread_id)) return true;
      return false;
    }
    return true;
  });

  const takeTail = <T>(items: readonly T[], limit: number): T[] => (limit > 0 ? items.slice(-limit) : []);
  const sortEventsCanonical = (items: TelemetryEvent[]): TelemetryEvent[] =>
    items.sort((a, b) => (a.ts ?? a.observed_at).localeCompare(b.ts ?? b.observed_at) || a.event_id.localeCompare(b.event_id));

  const isIncidentBound = (ev: TelemetryEvent): boolean =>
    (ev.repo !== null && ev.pr !== null && incidentPrScopes.has(`${ev.repo}#${ev.pr}`))
    || (ev.thread_id !== null && incidentThreads.has(ev.thread_id));

  // Order Tier-3 core events so clearances/signals and blocking companion captures outlive older review.submitted/triggers when tail-sliced.
  const coreRetentionOrder = (ev: TelemetryEvent): number =>
    ev.event === "external.signal"
      ? 3
      : isReviewCompanionCapture(ev)
        ? 2
        : ev.event === "review.submitted"
          ? 1
          : 0;

  // Priority hierarchy (R3 P1-4 & R4 P1-1):
  // Tier 1: Active W06 rolling-window restart/launch/replay evidence + active/candidate incident core governance facts;
  // Tier 2: Active/candidate incident pending capture evidence;
  // Tier 3: Other core governance facts + review-companion blocking captures (never outlived by the review.submitted they block);
  // Tier 4: Remaining operational & orphan PR capture events.
  const trimEventsToLimit = (source: readonly TelemetryEvent[], maxCount: number): TelemetryEvent[] => {
    if (source.length <= maxCount) return [...source];
    const tier1 = source
      .filter((ev) => isActiveW06Event(ev) || (isCoreGovernanceEvent(ev) && isIncidentBound(ev)))
      .sort(
        (a, b) =>
          Number(isCoreGovernanceEvent(a) && isIncidentBound(a)) - Number(isCoreGovernanceEvent(b) && isIncidentBound(b))
          || (a.ts ?? a.observed_at).localeCompare(b.ts ?? b.observed_at)
          || a.event_id.localeCompare(b.event_id),
      );
    const tier1Set = new Set(tier1);
    const tier2 = source.filter((ev) => !tier1Set.has(ev) && isIncidentBound(ev));
    const tier2Set = new Set(tier2);
    const tier3 = source
      .filter((ev) => !tier1Set.has(ev) && !tier2Set.has(ev) && (isCoreGovernanceEvent(ev) || isReviewCompanionCapture(ev)))
      .sort(
        (a, b) =>
          coreRetentionOrder(a) - coreRetentionOrder(b)
          || (a.ts ?? a.observed_at).localeCompare(b.ts ?? b.observed_at)
          || a.event_id.localeCompare(b.event_id),
      );
    const tier3Set = new Set(tier3);
    const tier4 = source.filter((ev) => !tier1Set.has(ev) && !tier2Set.has(ev) && !tier3Set.has(ev));

    const picked: TelemetryEvent[] = [];
    for (const tier of [tier1, tier2, tier3, tier4]) {
      const remaining = maxCount - picked.length;
      if (remaining <= 0) break;
      picked.push(...takeTail(tier, remaining));
    }
    return sortEventsCanonical(picked);
  };

  if (retainedEvents.length > MAX_RETAINED_EVENTS) {
    retainedEvents = trimEventsToLimit(retainedEvents, MAX_RETAINED_EVENTS);
  }

  // Prune stale report hashes (> 2h) deterministically independent of object key insertion order (R2 P1-4).
  const reportCutoff = now - PROGRESS_REPORT_RETENTION_MS;
  for (const tid of Object.keys(threadProgress).sort()) {
    const entry = threadProgress[tid];
    const recentEntries: [string, number][] = [];
    let latestOldAt = -1;
    let latestOldHashes: string[] = [];
    for (const h of Object.keys(entry.reports).sort()) {
      const firstAt = entry.reports[h];
      if (firstAt >= reportCutoff) {
        recentEntries.push([h, firstAt]);
      } else if (firstAt > latestOldAt) {
        latestOldAt = firstAt;
        latestOldHashes = [h];
      } else if (firstAt === latestOldAt) {
        latestOldHashes.push(h);
      }
    }
    const metaAt = threadMeta[tid]?.updated_at ?? 0;
    const keepBaselineReport = activeThreads.has(tid) || metaAt >= inactiveCutoff;
    if (keepBaselineReport && latestOldHashes.length > 0) {
      for (const h of latestOldHashes.slice(0, MAX_TIED_BASELINE_REPORTS)) {
        recentEntries.push([h, latestOldAt]);
      }
    }
    const sortedReports: Record<string, number> = {};
    for (const [h, ts] of recentEntries.sort(([a], [b]) => a.localeCompare(b))) {
      sortedReports[h] = ts;
    }
    const sortedHeads: Record<string, number> = {};
    for (const hk of Object.keys(entry.heads).sort()) {
      sortedHeads[hk] = entry.heads[hk];
    }
    entry.reports = sortedReports;
    entry.heads = sortedHeads;

    if (!keepBaselineReport && Object.keys(entry.reports).length === 0) {
      const hasRecentHead = Object.values(entry.heads).some((at) => at >= inactiveCutoff);
      if (!hasRecentHead) delete threadProgress[tid];
    }
  }

  for (const tid of Object.keys(threadMeta)) {
    if (!activeThreads.has(tid) && threadMeta[tid].updated_at < inactiveCutoff && !threadProgress[tid]) {
      delete threadMeta[tid];
      delete initialLaunches[tid];
    }
  }

  const sortRecord = <T>(input: Record<string, T>): Record<string, T> => {
    const out: Record<string, T> = {};
    for (const k of Object.keys(input).sort()) out[k] = input[k];
    return out;
  };

  const serializedInitialLaunches: Record<string, string[]> = {};
  for (const tid of Object.keys(initialLaunches).sort()) {
    const arr = [...initialLaunches[tid]].sort();
    if (arr.length) serializedInitialLaunches[tid] = arr;
  }

  const sortedTargetThreads: Record<string, Record<string, string>> = {};
  for (const tKey of Object.keys(targetThreads).sort()) {
    sortedTargetThreads[tKey] = sortRecord(targetThreads[tKey]);
  }

  const revokedList = [...signalIndex.revokedReceipts].sort().slice(-MAX_REVOKED_RECEIPTS);

  const buildNextState = (eventsForState: TelemetryEvent[]): RulesState => {
    const retainedIds = new Set(eventsForState.map((e) => e.event_id));
    const nextConflicts: Record<string, number> = {};
    for (const id of Object.keys(folded.conflicts).sort()) {
      if (retainedIds.has(id)) nextConflicts[id] = folded.conflicts[id];
    }
    return {
      project,
      at: now,
      incidents: stepped.state,
      events: eventsForState,
      fact_conflicts: nextConflicts,
      revoked_receipts: revokedList,
      planned_handoffs: sortRecord(plannedHandoffs),
      initial_launches: serializedInitialLaunches,
      threads_observed: threadsObserved,
      target_threads: sortedTargetThreads,
      pr_views: sortRecord(projected.prViews),
      resolved_threads: sortRecord(projected.resolvedThreads),
      thread_meta: sortRecord(threadMeta),
      thread_progress: sortRecord(threadProgress),
      merges: sortRecord(merges),
      resolutions: sortRecord(resolutions),
      baseline_restarts: [...baselineRestarts].sort(),
    };
  };

  let nextState = buildNextState(retainedEvents);
  // Enforce actual 32 MiB byte budget (`MAX_STATE_BYTES = 24 MiB` soft ceiling) via guaranteed upper-bound precheck.
  const estimatedUpperBytes =
    retainedEvents.length * (MAX_LINE_BYTES + 16)
    + (Object.keys(merges).length + Object.keys(resolutions).length + Object.keys(threadMeta).length) * 512
    + revokedList.length * 72;
  if (estimatedUpperBytes > MAX_STATE_BYTES) {
    let serializedBytes = Buffer.byteLength(canonicalJson(encodeRulesValue(nextState)));
    while (serializedBytes > MAX_STATE_BYTES && retainedEvents.length > 0) {
      const targetCount = Math.min(
        retainedEvents.length - 1,
        Math.max(0, Math.floor((retainedEvents.length * MAX_STATE_BYTES) / serializedBytes) - 32),
      );
      retainedEvents = trimEventsToLimit(retainedEvents, targetCount);
      nextState = buildNextState(retainedEvents);
      serializedBytes = Buffer.byteLength(canonicalJson(encodeRulesValue(nextState)));
    }
  }

  return {
    state: nextState,
    alerts: stepped.alerts,
    derived_events: projected.derived,
    cards: stepped.cards,
    w03: {
      findings: w03Findings,
      exceptions: w03Exceptions,
      cleared: w03Cleared,
    },
    w04: {
      findings: w04Findings,
    },
    w06: {
      findings: w06Findings,
    },
  };
}

// ---- Persistence & strict integrity verification for cross-restart RulesState ------------------

function assertOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new Error(`${label}含未知字段: ${key}`);
  }
}

export function validateRulesState(value: unknown, expectedProject?: string): RulesState {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无法核对规则状态");
  const raw = value as Record<string, unknown>;
  assertOnlyKeys(raw, RULES_STATE_KEYS, "规则状态");
  if (typeof raw.project !== "string") throw new Error("规则状态缺少项目标识");
  validateSlug(raw.project);
  if (expectedProject !== undefined && raw.project !== expectedProject) throw new Error("规则状态项目不匹配");
  if (typeof raw.at !== "number" || !Number.isSafeInteger(raw.at) || raw.at < 0) throw new Error("规则状态时间无效");

  const incidents = validateIncidentState(raw.incidents, raw.project);
  if (!Array.isArray(raw.events)) throw new Error("规则事件缓存格式异常");
  const events = raw.events.map((ev) => {
    const validated = parseEventLine(serializeEventLine(ev));
    if (validated.project !== raw.project || !STORED_EVENTS.has(validated.event)) {
      throw new Error("规则事件缓存包含越界事件");
    }
    return validated;
  });

  if (!raw.fact_conflicts || typeof raw.fact_conflicts !== "object" || Array.isArray(raw.fact_conflicts)) {
    throw new Error("事件冲突索引格式异常");
  }
  const factConflicts: Record<string, number> = {};
  for (const key of Object.keys(raw.fact_conflicts as Record<string, unknown>).sort()) {
    const rank = (raw.fact_conflicts as Record<string, unknown>)[key];
    if (!HASH_PATTERN.test(key) || typeof rank !== "number" || !Number.isSafeInteger(rank) || rank < 0 || rank > 12) {
      throw new Error("事件冲突条目无效");
    }
    factConflicts[key] = rank;
  }

  if (!Array.isArray(raw.revoked_receipts) || !raw.revoked_receipts.every((h) => typeof h === "string" && HASH_PATTERN.test(h))) {
    throw new Error("已撤销回执集合格式异常");
  }

  if (!raw.planned_handoffs || typeof raw.planned_handoffs !== "object" || Array.isArray(raw.planned_handoffs)) {
    throw new Error("计划交接水位格式异常");
  }
  const plannedHandoffs: Record<string, number> = {};
  for (const key of Object.keys(raw.planned_handoffs as Record<string, unknown>).sort()) {
    const ts = (raw.planned_handoffs as Record<string, unknown>)[key];
    if (!UUID_PATTERN.test(key) || typeof ts !== "number" || !Number.isSafeInteger(ts) || ts < 0) {
      throw new Error("计划交接条目无效");
    }
    plannedHandoffs[key] = ts;
  }

  if (!raw.initial_launches || typeof raw.initial_launches !== "object" || Array.isArray(raw.initial_launches)) {
    throw new Error("初始启动索引格式异常");
  }
  const initialLaunches: Record<string, string[]> = {};
  for (const tid of Object.keys(raw.initial_launches as Record<string, unknown>).sort()) {
    const list = (raw.initial_launches as Record<string, unknown>)[tid];
    if (!threadPattern.test(tid) || !Array.isArray(list) || !list.every((id) => typeof id === "string" && UUID_PATTERN.test(id))) {
      throw new Error("初始启动条目无效");
    }
    initialLaunches[tid] = [...list];
  }

  if (typeof raw.threads_observed !== "boolean") {
    throw new Error("线程快照观测标记格式异常");
  }

  if (!raw.target_threads || typeof raw.target_threads !== "object" || Array.isArray(raw.target_threads)) {
    throw new Error("目标线程索引格式异常");
  }
  const targetThreads: Record<string, Record<string, string>> = {};
  for (const tKey of Object.keys(raw.target_threads as Record<string, unknown>).sort()) {
    const inner = (raw.target_threads as Record<string, unknown>)[tKey];
    if (!inner || typeof inner !== "object" || Array.isArray(inner)) throw new Error("目标线程映射无效");
    const cleanInner: Record<string, string> = {};
    for (const tid of Object.keys(inner as Record<string, unknown>).sort()) {
      const st = (inner as Record<string, unknown>)[tid];
      if (!threadPattern.test(tid) || typeof st !== "string") throw new Error("目标线程状态无效");
      cleanInner[tid] = st;
    }
    targetThreads[tKey] = cleanInner;
  }

  if (!raw.pr_views || typeof raw.pr_views !== "object" || Array.isArray(raw.pr_views)) throw new Error("PR 视图水位格式异常");
  if (!raw.resolved_threads || typeof raw.resolved_threads !== "object" || Array.isArray(raw.resolved_threads)) {
    throw new Error("结案水位格式异常");
  }
  if (!raw.thread_meta || typeof raw.thread_meta !== "object" || Array.isArray(raw.thread_meta)) {
    throw new Error("线程角色水位格式异常");
  }
  if (!raw.thread_progress || typeof raw.thread_progress !== "object" || Array.isArray(raw.thread_progress)) {
    throw new Error("线程进展水位格式异常");
  }
  if (!raw.merges || typeof raw.merges !== "object" || Array.isArray(raw.merges)) throw new Error("合并观察水位格式异常");
  if (!raw.resolutions || typeof raw.resolutions !== "object" || Array.isArray(raw.resolutions)) {
    throw new Error("调研结案观察水位格式异常");
  }
  if (!Array.isArray(raw.baseline_restarts) || !raw.baseline_restarts.every((id) => typeof id === "string")) {
    throw new Error("重启基线水位格式异常");
  }

  const merges: Record<string, MergeWatch> = {};
  for (const key of Object.keys(raw.merges as Record<string, unknown>).sort()) {
    const m = (raw.merges as Record<string, unknown>)[key] as Record<string, unknown>;
    if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error("合并观察条目无效");
    assertOnlyKeys(m, MERGE_WATCH_KEYS, "合并观察条目");
    if (
      typeof m.repo !== "string" || !REPO_PATTERN.test(m.repo)
      || typeof m.pr !== "number" || !Number.isSafeInteger(m.pr) || m.pr < 1
      || typeof m.first_observed_at !== "number" || !Number.isSafeInteger(m.first_observed_at) || m.first_observed_at < 0
      || (m.initial_poll_at !== null && (typeof m.initial_poll_at !== "number" || !Number.isSafeInteger(m.initial_poll_at)))
      || !Array.isArray(m.poll_stamps) || !m.poll_stamps.every((s) => typeof s === "number" && Number.isSafeInteger(s))
      || !Array.isArray(m.failed_polls) || !m.failed_polls.every((s) => typeof s === "number" && Number.isSafeInteger(s))
      || typeof m.baseline !== "boolean"
      || (m.head_oid !== null && (typeof m.head_oid !== "string" || !OID.test(m.head_oid)))
      || (m.head_receipt !== null && (typeof m.head_receipt !== "string" || !HASH_PATTERN.test(m.head_receipt)))
      || typeof m.head_conflict !== "boolean"
      || (m.source_merge_ts !== null && !isUtc(m.source_merge_ts))
      || typeof m.source_merge_from_event !== "boolean"
      || !Array.isArray(m.source_merge_receipts) || !m.source_merge_receipts.every((id) => typeof id === "string" && HASH_PATTERN.test(id))
      || !Array.isArray(m.author_threads) || !m.author_threads.every((id) => typeof id === "string" && threadPattern.test(id))
      || (m.exception_head !== null && (typeof m.exception_head !== "string" || !OID.test(m.exception_head)))
      || (m.exception_receipt !== null && (typeof m.exception_receipt !== "string" || !HASH_PATTERN.test(m.exception_receipt)))
      || (m.cleared_head !== null && (typeof m.cleared_head !== "string" || !OID.test(m.cleared_head)))
      || !Array.isArray(m.cleared_receipts) || !m.cleared_receipts.every((id) => typeof id === "string" && HASH_PATTERN.test(id))
    ) {
      throw new Error("合并观察条目无效");
    }
    merges[key] = {
      repo: m.repo,
      pr: m.pr,
      first_observed_at: m.first_observed_at,
      initial_poll_at: m.initial_poll_at as number | null,
      poll_stamps: [...(m.poll_stamps as number[])],
      failed_polls: [...(m.failed_polls as number[])],
      baseline: m.baseline,
      head_oid: m.head_oid as string | null,
      head_receipt: m.head_receipt as string | null,
      head_conflict: m.head_conflict,
      source_merge_ts: m.source_merge_ts as string | null,
      source_merge_from_event: m.source_merge_from_event,
      source_merge_receipts: [...(m.source_merge_receipts as string[])].sort(),
      author_threads: [...(m.author_threads as string[])].sort(),
      exception_head: m.exception_head as string | null,
      exception_receipt: m.exception_receipt as string | null,
      cleared_head: m.cleared_head as string | null,
      cleared_receipts: [...(m.cleared_receipts as string[])].sort(),
    };
  }

  const resolutions: Record<string, ResolutionWatch> = {};
  for (const key of Object.keys(raw.resolutions as Record<string, unknown>).sort()) {
    const r = (raw.resolutions as Record<string, unknown>)[key] as Record<string, unknown>;
    if (!r || typeof r !== "object" || Array.isArray(r)) throw new Error("调研结案观察条目无效");
    assertOnlyKeys(r, RESOLUTION_WATCH_KEYS, "调研结案观察条目");
    if (
      typeof r.thread_id !== "string" || !threadPattern.test(r.thread_id)
      || typeof r.first_observed_at !== "number" || !Number.isSafeInteger(r.first_observed_at) || r.first_observed_at < 0
      || typeof r.baseline !== "boolean"
      || typeof r.explicit !== "boolean"
      || (r.profile !== null && (typeof r.profile !== "string" || !NAME_PATTERN.test(r.profile)))
      || typeof r.reason !== "string" || !RESOLVED_REASONS.has(r.reason as never)
      || (r.approval_receipt !== null && (typeof r.approval_receipt !== "string" || !HASH_PATTERN.test(r.approval_receipt)))
      || (r.approval_revoked_at !== null && !isUtc(r.approval_revoked_at))
    ) {
      throw new Error("调研结案观察条目无效");
    }
    resolutions[key] = {
      thread_id: r.thread_id,
      first_observed_at: r.first_observed_at,
      baseline: r.baseline,
      explicit: r.explicit,
      profile: r.profile as string | null,
      reason: r.reason as ResolutionWatch["reason"],
      approval_receipt: r.approval_receipt as string | null,
      approval_revoked_at: r.approval_revoked_at as string | null,
    };
  }

  const resolvedThreads: Record<string, boolean> = {};
  for (const key of Object.keys(raw.resolved_threads as Record<string, unknown>).sort()) {
    const flag = (raw.resolved_threads as Record<string, unknown>)[key];
    if (!threadPattern.test(key) || typeof flag !== "boolean") throw new Error("结案线程标记无效");
    resolvedThreads[key] = flag;
  }

  const threadMeta: Record<string, ThreadMeta> = {};
  for (const key of Object.keys(raw.thread_meta as Record<string, unknown>).sort()) {
    const m = (raw.thread_meta as Record<string, unknown>)[key] as Record<string, unknown>;
    if (!threadPattern.test(key) || !m || typeof m !== "object" || Array.isArray(m)) {
      throw new Error("线程角色条目无效");
    }
    assertOnlyKeys(m, THREAD_META_KEYS, "线程角色条目");
    if (
      (m.explicit_role !== null && !ROLES.includes(m.explicit_role as never))
      || (m.profile !== null && (typeof m.profile !== "string" || !NAME_PATTERN.test(m.profile)))
      || typeof m.has_reviews !== "boolean"
      || typeof m.has_research !== "boolean"
      || typeof m.updated_at !== "number" || !Number.isSafeInteger(m.updated_at) || m.updated_at < 0
    ) {
      throw new Error("线程角色条目无效");
    }
    threadMeta[key] = {
      explicit_role: m.explicit_role as ThreadMeta["explicit_role"],
      profile: m.profile as string | null,
      has_reviews: m.has_reviews,
      has_research: m.has_research,
      updated_at: m.updated_at,
    };
  }

  const threadProgress: Record<string, ThreadProgress> = {};
  for (const key of Object.keys(raw.thread_progress as Record<string, unknown>).sort()) {
    const p = (raw.thread_progress as Record<string, unknown>)[key] as Record<string, unknown>;
    if (!threadPattern.test(key) || !p || typeof p !== "object" || Array.isArray(p)) {
      throw new Error("线程进展条目无效");
    }
    assertOnlyKeys(p, THREAD_PROGRESS_KEYS, "线程进展条目");
    if (!p.reports || typeof p.reports !== "object" || Array.isArray(p.reports)
      || !p.heads || typeof p.heads !== "object" || Array.isArray(p.heads)) {
      throw new Error("线程进展条目无效");
    }
    const reports: Record<string, number> = {};
    for (const rk of Object.keys(p.reports as Record<string, unknown>).sort()) {
      const rv = (p.reports as Record<string, unknown>)[rk];
      if (!HASH_PATTERN.test(rk) || typeof rv !== "number" || !Number.isSafeInteger(rv) || rv < 0) {
        throw new Error("报告进展记录无效");
      }
      reports[rk] = rv;
    }
    const heads: Record<string, number> = {};
    for (const hk of Object.keys(p.heads as Record<string, unknown>).sort()) {
      const hv = (p.heads as Record<string, unknown>)[hk];
      if (!HEAD_KEY_PATTERN.test(hk) || typeof hv !== "number" || !Number.isSafeInteger(hv) || hv < 0) {
        throw new Error("提交进展记录无效");
      }
      heads[hk] = hv;
    }
    threadProgress[key] = { reports, heads };
  }

  const prViews: Record<string, PrView> = {};
  for (const key of Object.keys(raw.pr_views as Record<string, unknown>).sort()) {
    const v = (raw.pr_views as Record<string, unknown>)[key] as unknown as Record<string, unknown>;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("PR 视图条目无效");
    assertOnlyKeys(v, PR_VIEW_KEYS, "PR 视图条目");
    if (
      typeof v.repo !== "string" || !REPO_PATTERN.test(v.repo)
      || typeof v.pr !== "number" || !Number.isSafeInteger(v.pr)
      || typeof v.thread !== "string" || !threadPattern.test(v.thread)
      || !v.identity || typeof v.identity !== "object" || Array.isArray(v.identity)
    ) {
      throw new Error("PR 视图条目无效");
    }
    assertOnlyKeys(v.identity as Record<string, unknown>, PR_VIEW_IDENTITY_KEYS, "PR 视图身份");
    prViews[key] = structuredClone(v as unknown as PrView);
  }

  return {
    project: raw.project,
    at: raw.at,
    incidents,
    events,
    fact_conflicts: factConflicts,
    revoked_receipts: [...(raw.revoked_receipts as string[])].sort(),
    planned_handoffs: plannedHandoffs,
    initial_launches: initialLaunches,
    threads_observed: raw.threads_observed,
    target_threads: targetThreads,
    pr_views: prViews,
    resolved_threads: resolvedThreads,
    thread_meta: threadMeta,
    thread_progress: threadProgress,
    merges,
    resolutions,
    baseline_restarts: [...(raw.baseline_restarts as string[])].sort(),
  };
}

function encodeRulesValue(state: RulesState): unknown {
  return {
    ...state,
    events: state.events.map((ev) => serializeEventLine(ev).slice(0, -1)),
  };
}

export function createRulesCheckpoint(state: RulesState): { version: 1; project: string; digest: string; wire: unknown } {
  const normalized = validateRulesState(state);
  const wire = encodeRulesValue(normalized);
  const digest = sha256(canonicalJson(wire));
  return { version: 1, project: normalized.project, digest, wire };
}

export function serializeRulesState(state: RulesState): string {
  const { version, project, digest, wire } = createRulesCheckpoint(state);
  return canonicalJson({ version, project, digest, state: wire }) + "\n";
}

export function deserializeRulesState(input: string | unknown, expectedProject?: string): RulesState {
  const raw = typeof input === "string" ? parseStrictJson(input) : input;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("无法核对规则持久化水位");
  const envelope = raw as Record<string, unknown>;
  assertOnlyKeys(envelope, new Set(["version", "project", "digest", "state"]), "规则持久化信封");
  if (envelope.version !== 1 || typeof envelope.project !== "string" || typeof envelope.digest !== "string") {
    throw new Error("规则持久化水位版本或摘要缺失");
  }
  if (expectedProject !== undefined && envelope.project !== expectedProject) {
    throw new Error("规则持久化水位项目不匹配");
  }
  const wireState = envelope.state as Record<string, unknown> | null;
  if (!wireState || typeof wireState !== "object" || Array.isArray(wireState) || !Array.isArray(wireState.events)) {
    throw new Error("规则持久化内容异常");
  }
  // Verify raw canonical digest BEFORE decoding or stripping unknown fields.
  if (envelope.digest !== sha256(canonicalJson(wireState))) {
    throw new Error("规则持久化水位完整性摘要不匹配");
  }
  const decodedEvents = wireState.events.map((line) => {
    if (typeof line !== "string") throw new Error("规则事件行格式异常");
    return parseEventLine(line);
  });
  return validateRulesState({ ...wireState, events: decodedEvents }, envelope.project);
}
