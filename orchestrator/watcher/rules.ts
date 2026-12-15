// Deterministic governance rules W03 (merge & review), W04 (researcher resolution)
// and W06 (thread restart oscillation) on top of E04 clearance and incidents.ts (spec 5.2, 5.3).
// Zero model calls, zero network requests, zero writes to TP or external notification channels.
import { sha256, validateSlug } from "../lib.ts";
import {
  canonicalJson,
  isUtc,
  parseEventLine,
  serializeEventLine,
  threadPattern,
  type TelemetryEvent,
} from "../telemetry/codec.ts";
import { ROLES } from "../thread-role.ts";
import type { ThreadRecord } from "../types.ts";
import {
  advanceIncidents,
  computeAlertKey,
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
  sameTarget,
  type PrView,
} from "./pr.ts";
import { clearance, collapse } from "./review.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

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
  baseline: boolean;
}

export interface ResolutionWatch {
  thread_id: string;
  first_observed_at: number;
  baseline: boolean;
}

export interface ThreadMeta {
  explicit_role: "worker" | "reviewer" | "researcher" | null;
  profile: string | null;
  has_reviews: boolean;
  has_research?: boolean;
}

export interface ThreadProgress {
  reports: Record<string, number>;
  heads: Record<string, number>;
}

export interface RulesState {
  project: string;
  at: number;
  incidents: IncidentState;
  events: TelemetryEvent[];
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
const RESOLVED_REASONS = new Set<TelemetryEvent<"thread.resolved">["payload"]["reason"]>([
  "manual",
  "auto",
  "merged",
  "reviewed PR merged",
  "unknown",
]);
const RETAINED_EVENTS = new Set<TelemetryEvent["event"]>([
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
    pr_views: {},
    resolved_threads: {},
    thread_meta: {},
    thread_progress: {},
    merges: {},
    resolutions: {},
    baseline_restarts: [],
  };
}

function recordProgress(map: Record<string, ThreadProgress>, threadId: string, kind: "reports" | "heads", key: string, atMs: number) {
  const entry = (map[threadId] ??= { reports: {}, heads: {} });
  const prev = entry[kind][key];
  if (prev === undefined || atMs < prev) entry[kind][key] = atMs;
}

function normalizeResolvedReason(raw: unknown): TelemetryEvent<"thread.resolved">["payload"]["reason"] {
  return typeof raw === "string" && RESOLVED_REASONS.has(raw as never)
    ? (raw as TelemetryEvent<"thread.resolved">["payload"]["reason"])
    : "unknown";
}

function projectThreadTransitions(
  project: string,
  threads: readonly ThreadRecord[] | undefined,
  priorViews: Record<string, PrView>,
  priorResolved: Record<string, boolean>,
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
    };

    if (typeof thread.report_hash === "string" && HASH_PATTERN.test(thread.report_hash)) {
      const explicitChange = parseStamp(thread.last_report_change, nowMs);
      const fallbackAt = seedBaseline || !seenThreadBefore ? (parseStamp(thread.created, nowMs) ?? 0) : nowMs;
      recordProgress(progressMap, thread.id, "reports", thread.report_hash, explicitChange ?? fallbackAt);
    }

    if (thread.pr_unknown) {
      for (const candidate of [prTarget(thread.pr), prTarget(thread.reviews), prTarget(thread.reviewed_pr?.url)]) {
        if (candidate) unknownPrTargets.add(`${candidate.repo}#${candidate.pr}`);
      }
    }

    for (const [label, view] of [["author", authorView(thread)], ["reviewer", reviewerView(thread)]] as const) {
      const key = `${label}:${thread.id}`;
      const before = prViews[key] ?? null;
      if (view) {
        prViews[key] = view;
        if (label === "author" && view.head_oid) {
          recordProgress(progressMap, thread.id, "heads", view.head_oid, nowMs);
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

interface SignalIndex {
  revokedReceipts: Set<string>;
  mergeSignals: Map<string, TelemetryEvent<"external.signal">[]>;
  exceptionSignals: TelemetryEvent<"external.signal">[];
  approvalSignals: TelemetryEvent<"external.signal">[];
  replayThreads: Set<string>;
  replayLaunches: Set<string>;
}

function buildSignalIndex(events: readonly TelemetryEvent[]): SignalIndex {
  const signals = events
    .filter((e): e is TelemetryEvent<"external.signal"> => e.event === "external.signal")
    .sort((a, b) => (a.ts ?? a.observed_at).localeCompare(b.ts ?? b.observed_at) || a.event_id.localeCompare(b.event_id));

  const revokedReceipts = new Set<string>();
  for (const sig of signals) {
    if (sig.payload.decision === "revoked" || sig.payload.decision === "rejected") {
      revokedReceipts.add(sig.payload.receipt_id);
      if (sig.payload.kind === "correction") revokedReceipts.add(sig.payload.target_id);
    }
  }

  const mergeByTarget = new Map<string, TelemetryEvent<"external.signal">[]>();
  const latestException = new Map<string, TelemetryEvent<"external.signal">>();
  const latestApproval = new Map<string, TelemetryEvent<"external.signal">>();
  const replayThreads = new Set<string>();
  const replayLaunches = new Set<string>();

  for (const sig of signals) {
    if (sig.payload.kind === "correction") continue;
    if (revokedReceipts.has(sig.payload.receipt_id) && sig.payload.decision === "confirmed") continue;

    if (sig.payload.kind === "replay" && sig.payload.decision === "confirmed") {
      if (sig.thread_id) replayThreads.add(sig.thread_id);
      if (sig.launch_id) replayLaunches.add(sig.launch_id);
      continue;
    }
    if (sig.payload.kind === "merge" && sig.repo && sig.pr !== null) {
      const key = `${sig.repo}#${sig.pr}`;
      const list = mergeByTarget.get(key) ?? [];
      if (sig.payload.decision === "revoked" || sig.payload.decision === "rejected") {
        mergeByTarget.set(
          key,
          list.filter((item) => item.payload.target_id !== sig.payload.target_id && (!sig.head_oid || item.head_oid !== sig.head_oid)),
        );
      } else if (sig.payload.decision === "confirmed") {
        list.push(sig);
        mergeByTarget.set(key, list);
      }
      continue;
    }
    if (sig.payload.kind === "exception") {
      const key = `${sig.repo ?? ""}:${sig.pr ?? ""}:${sig.head_oid ?? ""}:${sig.payload.target_id}`;
      latestException.set(key, sig);
      continue;
    }
    if (sig.payload.kind === "resolve_approval") {
      const key = `${sig.thread_id ?? ""}:${sig.payload.target_id}`;
      latestApproval.set(key, sig);
    }
  }

  return {
    revokedReceipts,
    mergeSignals: mergeByTarget,
    exceptionSignals: [...latestException.values()].filter((s) => s.payload.decision === "confirmed" && !revokedReceipts.has(s.payload.receipt_id)),
    approvalSignals: [...latestApproval.values()],
    replayThreads,
    replayLaunches,
  };
}

function matchesPrException(
  project: string,
  repo: string,
  pr: number,
  mergedHead: string | null,
  signal: TelemetryEvent<"external.signal">,
): boolean {
  if (signal.head_oid !== null && (mergedHead === null || signal.head_oid !== mergedHead)) return false;
  if (signal.repo !== null || signal.pr !== null) {
    if (signal.repo !== repo || signal.pr !== pr) return false;
    return true;
  }
  const candidates = new Set<string>([
    sha256(canonicalJson([project, repo, pr])),
    sha256(canonicalJson([repo, pr])),
  ]);
  if (mergedHead) {
    candidates.add(sha256(canonicalJson([project, repo, pr, mergedHead])));
    candidates.add(sha256(canonicalJson([repo, pr, mergedHead])));
  }
  return candidates.has(signal.payload.target_id);
}

function matchesThreadApproval(
  project: string,
  threadId: string,
  signal: TelemetryEvent<"external.signal">,
): boolean {
  if (signal.thread_id !== null) return signal.thread_id === threadId;
  const candidates = new Set<string>([
    sha256(canonicalJson([project, threadId])),
    sha256(canonicalJson([threadId])),
    sha256(threadId),
  ]);
  return candidates.has(signal.payload.target_id);
}

function isCompleteReviewReceipt(review: TelemetryEvent<"review.submitted">): boolean {
  const { evidence, receipt_id } = review.payload;
  return (evidence === "verified" || evidence === "adjudicated")
    && receipt_id !== null
    && HASH_PATTERN.test(receipt_id)
    && review.quality !== "conflict"
    && review.head_oid !== null
    && OID.test(review.head_oid)
    && review.round !== null
    && review.time_quality === "source"
    && review.ts !== null;
}

/**
 * Deterministically evaluate W03, W04 and W06 and advance the unified incident state machine.
 */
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
    for (const [k, m] of Object.entries(prior.merges)) {
      shiftedMerges[k] = {
        ...m,
        first_observed_at: m.first_observed_at + freezeDelta,
        poll_stamps: m.poll_stamps.map((s) => s + freezeDelta),
      };
    }
    const shiftedResolutions: Record<string, ResolutionWatch> = {};
    for (const [k, r] of Object.entries(prior.resolutions)) {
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

  const incomingEvents = (snapshot.events ?? []).filter(
    (e) => e.project === project && RETAINED_EVENTS.has(e.event),
  );
  const projected = projectThreadTransitions(
    project,
    snapshot.threads,
    prior.pr_views,
    prior.resolved_threads,
    threadMeta,
    threadProgress,
    [...prior.events, ...incomingEvents],
    observedAt,
    now,
    Boolean(snapshot.seed_baseline),
  );

  // Fold retained + incoming + thread-derived events deterministically via E04 collapse().
  const mergedEvents = collapse([...prior.events, ...incomingEvents, ...projected.derived]);

  for (const ev of mergedEvents) {
    if (ev.thread_id && threadPattern.test(ev.thread_id)) {
      const prev = threadMeta[ev.thread_id];
      const explicitRole = ev.role_source === "explicit" && ROLES.includes(ev.role as never)
        ? (ev.role as ThreadMeta["explicit_role"])
        : null;
      const profile = typeof ev.profile === "string" && NAME_PATTERN.test(ev.profile) ? ev.profile : null;
      threadMeta[ev.thread_id] = {
        explicit_role: explicitRole ?? prev?.explicit_role ?? null,
        profile: profile ?? prev?.profile ?? null,
        has_reviews: Boolean(prev?.has_reviews) || ev.role === "reviewer",
        has_research: Boolean(prev?.has_research),
      };

      const atMs = eventTimeMs(ev);
      if (atMs !== null && atMs <= now) {
        if (ev.event === "report.captured") {
          recordProgress(threadProgress, ev.thread_id, "reports", ev.payload.report_hash, atMs);
        } else if (
          (ev.event === "pr.opened" || ev.event === "pr.updated" || ev.event === "pr.observed")
          && ev.payload.evidence === "author"
          && ev.head_oid
        ) {
          recordProgress(threadProgress, ev.thread_id, "heads", ev.head_oid, atMs);
        }
      }
    }
  }

  const signalIndex = buildSignalIndex(mergedEvents);
  const signals: IncidentSignal[] = [];

  // ---- W03: Merge & cross-family review clearance ----------------------------------------------
  const merges: Record<string, MergeWatch> = {};
  for (const [k, m] of Object.entries(prior.merges)) {
    merges[k] = {
      ...m,
      first_observed_at: m.first_observed_at + freezeDelta,
      poll_stamps: m.poll_stamps.map((s) => s + freezeDelta),
    };
  }

  const pollStamp = snapshot.pr_poll_failed ? null : parseStamp(snapshot.last_pr_poll_at, now);
  const mergedTargets = new Map<string, { repo: string; pr: number }>();
  for (const ev of mergedEvents) {
    if (ev.backfilled) continue;
    if (ev.event === "pr.merged" || (ev.event === "pr.observed" && ev.payload.state === "MERGED")) {
      mergedTargets.set(`${ev.repo}#${ev.pr}`, { repo: ev.repo, pr: ev.pr });
    }
  }
  for (const [key, list] of signalIndex.mergeSignals) {
    const active = list.find((s) => !s.backfilled && s.repo && s.pr !== null);
    if (active && active.repo && active.pr !== null) mergedTargets.set(key, { repo: active.repo, pr: active.pr });
  }

  const w03Findings: W03Finding[] = [];
  const w03Exceptions: W03Exception[] = [];
  const w03Cleared: { repo: string; pr: number; head_oid: string }[] = [];

  for (const [targetKey, { repo, pr }] of [...mergedTargets.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const prFailed = Boolean(snapshot.pr_poll_failed) || projected.unknownPrTargets.has(targetKey);
    let watch = merges[targetKey];
    if (!watch) {
      watch = merges[targetKey] = {
        repo,
        pr,
        first_observed_at: now,
        initial_poll_at: !prFailed ? pollStamp : null,
        poll_stamps: [],
        baseline: Boolean(snapshot.seed_baseline),
      };
    }
    if (watch.baseline) continue;

    if (!prFailed && pollStamp !== null && pollStamp > watch.first_observed_at && pollStamp !== watch.initial_poll_at) {
      if (!watch.poll_stamps.includes(pollStamp)) watch.poll_stamps.push(pollStamp);
    }
    if (!prFailed) {
      for (const ev of mergedEvents) {
        if (ev.event === "pr.observed" && ev.repo === repo && ev.pr === pr) {
          const obsMs = parseStamp(ev.ts ?? ev.observed_at, now);
          if (obsMs !== null && obsMs > watch.first_observed_at && !watch.poll_stamps.includes(obsMs)) {
            watch.poll_stamps.push(obsMs);
          }
        }
      }
    }
    watch.poll_stamps.sort((a, b) => a - b);
    if (watch.poll_stamps.length > 8) watch.poll_stamps.splice(0, watch.poll_stamps.length - 8);

    // Determine merged source head H (prefer independent merge receipts over author mirror; reviewer never supplies H).
    const receiptMerges = [
      ...(signalIndex.mergeSignals.get(targetKey) ?? []),
      ...mergedEvents.filter(
        (e): e is TelemetryEvent<"pr.merged" | "pr.observed"> =>
          (e.event === "pr.merged" || (e.event === "pr.observed" && e.payload.state === "MERGED"))
          && e.repo === repo
          && e.pr === pr
          && e.payload.evidence === "receipt",
      ),
    ];
    const receiptHeads = [...new Set(receiptMerges.map((e) => e.head_oid).filter((h): h is string => Boolean(h && OID.test(h))))];
    const authorMerges = mergedEvents.filter(
      (e): e is TelemetryEvent<"pr.merged" | "pr.observed"> =>
        (e.event === "pr.merged" || (e.event === "pr.observed" && e.payload.state === "MERGED"))
        && e.repo === repo
        && e.pr === pr
        && e.payload.evidence === "author",
    );
    const authorHeads = [...new Set(authorMerges.map((e) => e.head_oid).filter((h): h is string => Boolean(h && OID.test(h))))];

    let mergedHead: string | null = null;
    let headConflict = false;
    if (receiptHeads.length > 1) {
      headConflict = true;
    } else if (receiptHeads.length === 1) {
      mergedHead = receiptHeads[0];
    } else if (authorHeads.length > 1) {
      headConflict = true;
    } else if (authorHeads.length === 1) {
      mergedHead = authorHeads[0];
    }

    // Effective merge time: prefer verified source merge timestamp, fallback to earliest observed merge discovery.
    const sourceMergeTimes = [
      ...receiptMerges.filter((e) => e.time_quality === "source" && isUtc(e.ts)).map((e) => e.ts!),
      ...mergedEvents
        .filter((e) => e.event === "pr.merged" && e.repo === repo && e.pr === pr && e.time_quality === "source" && isUtc(e.ts))
        .map((e) => e.ts!),
    ].sort();
    const observedMergeTimes = [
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
    const mergeTs = sourceMergeTimes[0] ?? observedMergeTimes[0] ?? null;

    // Check confirmed pure-test / mock exception receipts (listed separately, never false-alarmed).
    const exception = signalIndex.exceptionSignals.find((sig) => matchesPrException(project, repo, pr, mergedHead, sig));
    if (exception) {
      w03Exceptions.push({ repo, pr, head_oid: mergedHead, receipt_id: exception.payload.receipt_id });
      continue;
    }

    // Known author thread(s) for this PR to guarantee reviewer independence.
    const authorThreads = new Set<string>();
    for (const ev of mergedEvents) {
      if ((ev.event === "pr.opened" || ev.event === "pr.updated" || ev.event === "pr.observed" || ev.event === "pr.merged")
        && ev.repo === repo && ev.pr === pr && ev.payload.evidence === "author" && ev.thread_id) {
        authorThreads.add(ev.thread_id);
      }
    }
    if (snapshot.threads) {
      for (const t of snapshot.threads) {
        if (sameTarget(prTarget(t.pr), { repo, pr })) authorThreads.add(t.id);
      }
    }
    const singleAuthor = authorThreads.size === 1 ? [...authorThreads][0] : null;

    const targetReviewEvents = mergedEvents.filter((ev) => {
      if (ev.event === "report.captured") return ev.repo === repo && ev.pr === pr;
      if (ev.event !== "review.submitted") return false;
      if (ev.repo !== repo || ev.pr !== pr) return false;
      if (ev.payload.receipt_id && signalIndex.revokedReceipts.has(ev.payload.receipt_id)) return false;
      // Exclude non-independent self-reviews or reviews bound to a different author thread.
      if (ev.payload.author_thread === ev.thread_id) return false;
      if (authorThreads.has(ev.thread_id)) return false;
      if (singleAuthor && ev.payload.author_thread !== null && ev.payload.author_thread !== singleAuthor) return false;
      return true;
    });

    const preMergeReviewEvents = mergeTs === null
      ? []
      : targetReviewEvents.filter((ev) => ev.time_quality === "source" && ev.ts !== null && ev.ts <= mergeTs);

    if (mergedHead && !headConflict && mergeTs !== null) {
      const pre = clearance(preMergeReviewEvents, { repo, pr, head_oid: mergedHead });
      const overall = clearance(targetReviewEvents, { repo, pr, head_oid: mergedHead });
      if (pre.status === "pass" && pre.cross_family_pass && overall.status === "pass" && overall.cross_family_pass) {
        w03Cleared.push({ repo, pr, head_oid: mergedHead });
        continue;
      }
    }

    const elapsed = now - watch.first_observed_at;
    const polls = watch.poll_stamps.length;
    const graceComplete = elapsed >= W03_GRACE_MS && polls >= W03_MIN_POLLS;
    const lastPollAnchor = watch.poll_stamps.at(-1) ?? watch.first_observed_at;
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

    // Grace complete: check complete verified review receipts for critical escalation vs warning.
    let reason: W03Reason = !mergedHead || headConflict ? "unknown_head" : "missing_pass";
    let severity: "warning" | "critical" = "warning";

    if (mergedHead && !headConflict) {
      const allSubmitted = mergedEvents.filter(
        (ev): ev is TelemetryEvent<"review.submitted"> =>
          ev.event === "review.submitted"
          && ev.repo === repo
          && ev.pr === pr
          && !(ev.payload.receipt_id && signalIndex.revokedReceipts.has(ev.payload.receipt_id)),
      );
      const verifiedReceipts = allSubmitted.filter(isCompleteReviewReceipt);
      const preOnMergedHead = mergeTs !== null
        ? clearance(preMergeReviewEvents, { repo, pr, head_oid: mergedHead })
        : { status: "pending" as const, cross_family_pass: false, rounds: [] };
      const hasReviewOnMergedHead = allSubmitted.some((r) => r.head_oid === mergedHead);
      const verifiedSameHeadPasses = verifiedReceipts.filter(
        (r) =>
          r.head_oid === mergedHead
          && r.payload.verdict === "pass"
          && (r.payload.blocking_p01 ?? 0) === 0
          && (mergeTs === null || r.ts! <= mergeTs),
      );
      const verifiedPostMerge = mergeTs !== null && preOnMergedHead.status !== "pass"
        ? verifiedReceipts.filter((r) => r.ts! > mergeTs && (r.head_oid === mergedHead || r.payload.verdict === "pass"))
        : [];
      const verifiedWrongHeadPasses = !hasReviewOnMergedHead
        ? verifiedReceipts.filter(
            (r) => r.head_oid !== mergedHead && r.payload.verdict === "pass" && (r.payload.blocking_p01 ?? 0) === 0,
          )
        : [];

      const selfReviewedPass = verifiedSameHeadPasses.some(
        (r) => r.payload.author_thread === r.thread_id || authorThreads.has(r.thread_id),
      );
      const sameFamilyCleared = preOnMergedHead.status === "pass"
        && !preOnMergedHead.cross_family_pass
        && verifiedSameHeadPasses.some(
          (r) => r.family !== null && r.payload.author_family !== null && r.payload.cross_family === false,
        );

      if (sameFamilyCleared || selfReviewedPass) {
        severity = "critical";
        reason = "same_family";
      } else if (verifiedPostMerge.length > 0) {
        severity = "critical";
        reason = "post_merge";
      } else if (verifiedWrongHeadPasses.length > 0) {
        severity = "critical";
        reason = "wrong_head";
      } else {
        const sameHeadCandidates = allSubmitted.filter((r) => r.head_oid === mergedHead && r.payload.verdict === "pass");
        if (sameHeadCandidates.some((r) => r.time_quality !== "source" || r.ts === null || mergeTs === null)) {
          reason = "unknown_time";
        } else if (sameHeadCandidates.some((r) => r.payload.cross_family === null)) {
          reason = "unknown_family";
        } else if (allSubmitted.some((r) => r.head_oid === null)) {
          reason = "unknown_head";
        } else {
          reason = "missing_pass";
        }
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

  // ---- W04: Researcher (including PM) thread resolution ----------------------------------------
  const resolutions: Record<string, ResolutionWatch> = {};
  for (const [k, r] of Object.entries(prior.resolutions)) {
    resolutions[k] = { ...r, first_observed_at: r.first_observed_at + freezeDelta };
  }

  const w04Findings: W04Finding[] = [];
  const liveOpenThreads = new Set<string>(
    (snapshot.threads ?? []).filter((t) => t.status !== "resolved").map((t) => t.id),
  );

  const resolvedEvents = mergedEvents.filter(
    (ev): ev is TelemetryEvent<"thread.resolved"> => ev.event === "thread.resolved" && !ev.backfilled,
  );

  for (const ev of resolvedEvents.sort((a, b) => a.thread_id.localeCompare(b.thread_id))) {
    const threadId = ev.thread_id;
    if (liveOpenThreads.has(threadId)) continue;

    const meta = threadMeta[threadId];
    const isExplicit = ev.role_source === "explicit" || Boolean(meta?.explicit_role);
    const explicitRole = ev.role_source === "explicit" ? ev.role : meta?.explicit_role ?? null;
    const profile = ev.profile ?? meta?.profile ?? null;
    const prefix = profile?.split("-", 1)[0] ?? null;

    // Explicit worker (even on research-* / fable / pm-* profile) and reviewers are excluded.
    if (isExplicit && (explicitRole === "worker" || explicitRole === "reviewer")) continue;
    if (ev.role === "reviewer" || meta?.has_reviews || prefix === "reviewer") continue;

    const explicitResearcher = isExplicit && explicitRole === "researcher";
    const inferredResearcher = !isExplicit && (
      ev.role === "researcher"
      || Boolean(meta?.has_research)
      || prefix === "fable"
      || prefix === "research"
      || prefix === "pm"
      || ev.task_type === "research"
      || ev.task_type === "pm"
    );
    if (!explicitResearcher && !inferredResearcher) continue;

    let watch = resolutions[threadId];
    if (!watch) {
      watch = resolutions[threadId] = {
        thread_id: threadId,
        first_observed_at: now,
        baseline: Boolean(snapshot.seed_baseline),
      };
    }
    if (watch.baseline) continue;

    const inlineApproved = ev.payload.approval_id !== null
      && HASH_PATTERN.test(ev.payload.approval_id)
      && !signalIndex.revokedReceipts.has(ev.payload.approval_id);
    const matchingApprovalSignals = signalIndex.approvalSignals.filter((sig) => matchesThreadApproval(project, threadId, sig));
    const latestApprovalSignal = matchingApprovalSignals.at(-1);
    const signalApproved = Boolean(
      latestApprovalSignal
      && latestApprovalSignal.payload.decision === "confirmed"
      && !signalIndex.revokedReceipts.has(latestApprovalSignal.payload.receipt_id),
    );
    const signalRevoked = Boolean(
      latestApprovalSignal && (latestApprovalSignal.payload.decision === "revoked" || latestApprovalSignal.payload.decision === "rejected"),
    );

    if ((inlineApproved && !signalRevoked) || signalApproved) continue;

    const inGrace = now - watch.first_observed_at < W04_GRACE_MS;
    const reason = ev.payload.reason;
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

  // ---- W06: Thread restart oscillation ---------------------------------------------------------
  const baselineRestarts = new Set<string>(prior.baseline_restarts);
  if (snapshot.seed_baseline) {
    for (const ev of mergedEvents) {
      if (ev.event === "thread.restarted") baselineRestarts.add(ev.launch_id);
    }
  }

  const plannedHandoffs = new Set<string>(snapshot.planned_handoffs ?? []);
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

  const initialStarts = new Map<string, Set<string>>();
  for (const ev of mergedEvents) {
    if (ev.event !== "thread.started") continue;
    const set = initialStarts.get(ev.thread_id) ?? new Set<string>();
    set.add(ev.launch_id);
    initialStarts.set(ev.thread_id, set);
  }

  interface RestartEntry extends ProfileHop {
    at_ms: number;
  }

  const restartsByThread = new Map<string, Map<string, RestartEntry>>();
  for (const ev of mergedEvents) {
    if (ev.event !== "thread.restarted" || ev.backfilled) continue;
    const threadId = ev.thread_id;
    const launchId = ev.launch_id;
    if (baselineRestarts.has(launchId)) continue;
    if (signalIndex.replayThreads.has(threadId) || signalIndex.replayLaunches.has(launchId)) continue;
    if (initialStarts.get(threadId)?.has(launchId)) continue;
    if (ev.payload.previous_launch === launchId) continue;
    if (ev.payload.reason === "recheck") continue;

    const ownStage = launchStages.get(launchId);
    if (ownStage?.unconfirmed && !ownStage.confirmed) continue;
    if (ownStage?.plannedStart || plannedHandoffs.has(launchId)) continue;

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
      const headEntries = Object.entries(progress?.heads ?? {});
      const hadPriorHead = headEntries.some(([, firstAt]) => firstAt <= anchorMs);
      const openedAfterAnchor = mergedEvents.some(
        (ev) =>
          ev.event === "pr.opened"
          && ev.thread_id === threadId
          && ev.head_oid !== null
          && (eventTimeMs(ev) ?? -1) > anchorMs
          && (eventTimeMs(ev) ?? Infinity) <= now,
      );
      const movedHeadAfterAnchor = mergedEvents.some(
        (ev) =>
          ev.event === "pr.updated"
          && ev.thread_id === threadId
          && ev.head_oid !== null
          && (ev.payload.change === "head" || ev.payload.change === "multiple")
          && (eventTimeMs(ev) ?? -1) > anchorMs
          && (eventTimeMs(ev) ?? Infinity) <= now,
      );
      const newDistinctHead = hadPriorHead && headEntries.some(([, firstAt]) => firstAt > anchorMs && firstAt <= now);
      progressed = newReport || openedAfterAnchor || movedHeadAfterAnchor || newDistinctHead;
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

  // Prune restart/launch events far outside the 30-min rolling window (keep >= 2h for safety) when clock moves forward.
  const retainCutoff = now - 2 * HOUR;
  const retainedEvents = mergedEvents.filter((ev) => {
    if (ev.event !== "thread.restarted" && ev.event !== "launch.observed") return true;
    const atMs = eventTimeMs(ev);
    return atMs === null || atMs >= retainCutoff;
  });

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

  const nextState: RulesState = {
    project,
    at: now,
    incidents: stepped.state,
    events: retainedEvents,
    pr_views: projected.prViews,
    resolved_threads: projected.resolvedThreads,
    thread_meta: threadMeta,
    thread_progress: threadProgress,
    merges,
    resolutions,
    baseline_restarts: [...baselineRestarts].sort(),
  };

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

// ---- Persistence & integrity verification for cross-restart RulesState -------------------------

export function validateRulesState(value: unknown, expectedProject?: string): RulesState {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无法核对规则状态");
  const raw = value as Record<string, unknown>;
  if (typeof raw.project !== "string") throw new Error("规则状态缺少项目标识");
  validateSlug(raw.project);
  if (expectedProject !== undefined && raw.project !== expectedProject) throw new Error("规则状态项目不匹配");
  if (typeof raw.at !== "number" || !Number.isSafeInteger(raw.at) || raw.at < 0) throw new Error("规则状态时间无效");

  const incidents = validateIncidentState(raw.incidents, raw.project);
  if (!Array.isArray(raw.events)) throw new Error("规则事件缓存格式异常");
  const events = raw.events.map((ev) => {
    const validated = parseEventLine(serializeEventLine(ev));
    if (validated.project !== raw.project || !RETAINED_EVENTS.has(validated.event)) {
      throw new Error("规则事件缓存包含越界事件");
    }
    return validated;
  });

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
    if (!m || typeof m !== "object" || typeof m.repo !== "string" || !REPO_PATTERN.test(m.repo)
      || typeof m.pr !== "number" || !Number.isSafeInteger(m.pr) || m.pr < 1
      || typeof m.first_observed_at !== "number" || !Number.isSafeInteger(m.first_observed_at) || m.first_observed_at < 0
      || (m.initial_poll_at !== null && (typeof m.initial_poll_at !== "number" || !Number.isSafeInteger(m.initial_poll_at)))
      || !Array.isArray(m.poll_stamps) || !m.poll_stamps.every((s) => typeof s === "number" && Number.isSafeInteger(s))
      || typeof m.baseline !== "boolean") {
      throw new Error("合并观察条目无效");
    }
    merges[key] = {
      repo: m.repo,
      pr: m.pr,
      first_observed_at: m.first_observed_at,
      initial_poll_at: m.initial_poll_at as number | null,
      poll_stamps: [...(m.poll_stamps as number[])],
      baseline: m.baseline,
    };
  }

  const resolutions: Record<string, ResolutionWatch> = {};
  for (const key of Object.keys(raw.resolutions as Record<string, unknown>).sort()) {
    const r = (raw.resolutions as Record<string, unknown>)[key] as Record<string, unknown>;
    if (!r || typeof r !== "object" || typeof r.thread_id !== "string" || !threadPattern.test(r.thread_id)
      || typeof r.first_observed_at !== "number" || !Number.isSafeInteger(r.first_observed_at) || r.first_observed_at < 0
      || typeof r.baseline !== "boolean") {
      throw new Error("调研结案观察条目无效");
    }
    resolutions[key] = {
      thread_id: r.thread_id,
      first_observed_at: r.first_observed_at,
      baseline: r.baseline,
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
    if (!threadPattern.test(key) || !m || typeof m !== "object"
      || (m.explicit_role !== null && !ROLES.includes(m.explicit_role as never))
      || (m.profile !== null && (typeof m.profile !== "string" || !NAME_PATTERN.test(m.profile)))
      || typeof m.has_reviews !== "boolean"
      || (m.has_research !== undefined && typeof m.has_research !== "boolean")) {
      throw new Error("线程角色条目无效");
    }
    threadMeta[key] = {
      explicit_role: m.explicit_role as ThreadMeta["explicit_role"],
      profile: m.profile as string | null,
      has_reviews: m.has_reviews,
      ...(m.has_research !== undefined ? { has_research: m.has_research } : {}),
    };
  }

  const threadProgress: Record<string, ThreadProgress> = {};
  for (const key of Object.keys(raw.thread_progress as Record<string, unknown>).sort()) {
    const p = (raw.thread_progress as Record<string, unknown>)[key] as Record<string, unknown>;
    if (!threadPattern.test(key) || !p || typeof p !== "object"
      || !p.reports || typeof p.reports !== "object" || Array.isArray(p.reports)
      || !p.heads || typeof p.heads !== "object" || Array.isArray(p.heads)) {
      throw new Error("线程进展条目无效");
    }
    const reports: Record<string, number> = {};
    for (const [rk, rv] of Object.entries(p.reports as Record<string, unknown>)) {
      if (!HASH_PATTERN.test(rk) || typeof rv !== "number" || !Number.isSafeInteger(rv) || rv < 0) {
        throw new Error("报告进展记录无效");
      }
      reports[rk] = rv;
    }
    const heads: Record<string, number> = {};
    for (const [hk, hv] of Object.entries(p.heads as Record<string, unknown>)) {
      if (!OID.test(hk) || typeof hv !== "number" || !Number.isSafeInteger(hv) || hv < 0) {
        throw new Error("提交进展记录无效");
      }
      heads[hk] = hv;
    }
    threadProgress[key] = { reports, heads };
  }

  const prViews: Record<string, PrView> = {};
  for (const key of Object.keys(raw.pr_views as Record<string, unknown>).sort()) {
    const v = (raw.pr_views as Record<string, unknown>)[key] as PrView;
    if (!v || typeof v !== "object" || typeof v.repo !== "string" || !REPO_PATTERN.test(v.repo)
      || typeof v.pr !== "number" || !Number.isSafeInteger(v.pr) || typeof v.thread !== "string" || !threadPattern.test(v.thread)) {
      throw new Error("PR 视图条目无效");
    }
    prViews[key] = structuredClone(v);
  }

  return {
    project: raw.project,
    at: raw.at,
    incidents,
    events,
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
  // TelemetryEvent payloads can carry fractional score_pct / remaining_pct, so serialize events via codec lines
  // or preserve canonical JSON for pure integer/string structures while validating full digest over wire JSON.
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
  if (Object.keys(envelope).some((key) => !["version", "project", "digest", "state"].includes(key))) {
    throw new Error("规则持久化水位含未知字段");
  }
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
  if (envelope.digest !== sha256(canonicalJson(wireState))) {
    throw new Error("规则持久化水位完整性摘要不匹配");
  }
  const decodedEvents = wireState.events.map((line) => {
    if (typeof line !== "string") throw new Error("规则事件行格式异常");
    return parseEventLine(line);
  });
  return validateRulesState({ ...wireState, events: decodedEvents }, envelope.project);
}
