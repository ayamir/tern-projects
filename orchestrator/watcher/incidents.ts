// Unified cross-restart incident state machine (spec 5.1, 5.2 and 5.3).
// Pure deterministic transitions: normal -> candidate -> open -> escalated -> recovered.
// Separates episode peak phase from current notifiable severity, preserves per-severity
// cooldown timers across episodes, and enforces strict rule-scoped identities and checkpoints.
import { sha256, validateSlug } from "../lib.ts";
import { canonicalJson, isUtc, threadPattern, type TelemetryEvent } from "../telemetry/codec.ts";
import { checkedEvent, observation } from "./health.ts";
import { OID } from "./pr.ts";

export type RuleId = "W01" | "W02" | "W03" | "W04" | "W05" | "W06" | "W07" | "W08" | "W09";
export type AlertChannel = "local" | "inbox" | "lark";
export type AlertSeverity = "info" | "warning" | "critical";
export type IncidentPhase = "normal" | "candidate" | "open" | "escalated" | "recovered";
export type ScopeAtom = string | number | null;
export type AlertScope = string | number | readonly ScopeAtom[];

export interface NotifiedBySeverity {
  info: number | null;
  warning: number | null;
  critical: number | null;
}

export interface IncidentContext {
  thread_id?: string | null;
  repo?: string | null;
  pr?: number | null;
  head_oid?: string | null;
}

export interface IncidentSignal {
  rule: RuleId;
  subject: string;
  scope: AlertScope;
  severity: AlertSeverity;
  channels?: readonly AlertChannel[];
  /** True while waiting inside a pre-check grace window (e.g. W03 5m+2polls, W04 2m). */
  grace?: boolean;
  debounce_samples?: number;
  cooldown_ms?: number;
  context?: IncidentContext;
}

export interface IncidentRecord {
  alert_key: string;
  rule: RuleId;
  subject: string;
  scope: AlertScope;
  subject_id: string;
  /** Historical lifecycle phase of the current/last episode (open -> escalated never re-emits escalate in the same episode). */
  phase: IncidentPhase;
  /** Current active & notifiable severity (null when normal/candidate/recovered; downgrades if critical evidence is revoked while warning remains). */
  severity: AlertSeverity | null;
  channels: AlertChannel[];
  episode: number;
  hits: number;
  warn: number;
  urgent: number;
  clear: number;
  opened_at: number | null;
  updated_at: number;
  last_notified_at: number | null;
  notified_at: NotifiedBySeverity;
}

export interface IncidentCard {
  alert_key: string;
  rule: RuleId;
  subject: string;
  subject_id: string;
  episode: number;
  phase: "open" | "escalated";
  transition: "open" | "escalate";
  severity: AlertSeverity;
  channels: AlertChannel[];
  duration_ms: number | null;
  due: boolean;
}

export interface IncidentState {
  project: string;
  at: number;
  incidents: Record<string, IncidentRecord>;
}

export interface IncidentCheckpoint {
  version: 1;
  project: string;
  digest: string;
  state: IncidentState;
}

export interface IncidentStepOptions {
  project: string;
  now: number;
  signals: readonly IncidentSignal[];
  missing?: boolean;
  frozen_keys?: ReadonlySet<string> | readonly string[];
  frozen_subjects?: ReadonlySet<string> | readonly string[];
  suspended?: boolean;
  maintenance?: boolean;
  mute?: boolean;
  paused?: boolean;
  enabled_channels?: readonly AlertChannel[];
}

export interface RulePolicy {
  debounce_samples: number;
  cooldown_ms: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const RECOVERY_SAMPLES = 2;
export const SCAN_GAP_RESET_MS = 90_000;

const RULE_PATTERN = /^W0[1-9]$/;
const SUBJECT_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const IDENT_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const UUID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const REPO_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}$/;
const W03_SCOPE_PATTERN = /^([a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99})\/([1-9][0-9]{0,8})\/([a-f0-9]{40}(?:[a-f0-9]{24})?|unknown)$/;

const CHANNEL_ORDER: readonly AlertChannel[] = ["local", "inbox", "lark"];
const PHASES: readonly IncidentPhase[] = ["normal", "candidate", "open", "escalated", "recovered"];
const SEVERITIES: readonly AlertSeverity[] = ["info", "warning", "critical"];
const SEVERITY_RANK: Readonly<Record<AlertSeverity, number>> = { info: 1, warning: 2, critical: 3 };

const RECORD_KEYS = new Set([
  "alert_key",
  "rule",
  "subject",
  "scope",
  "subject_id",
  "phase",
  "severity",
  "channels",
  "episode",
  "hits",
  "warn",
  "urgent",
  "clear",
  "opened_at",
  "updated_at",
  "last_notified_at",
  "notified_at",
]);
const STATE_KEYS = new Set(["project", "at", "incidents"]);
const NOTIFIED_KEYS = new Set(["info", "warning", "critical"]);

const DEFAULT_POLICIES: Readonly<Record<RuleId, RulePolicy>> = {
  W01: { debounce_samples: 3, cooldown_ms: 30 * MINUTE },
  W02: { debounce_samples: 2, cooldown_ms: 30 * MINUTE },
  W03: { debounce_samples: 2, cooldown_ms: 24 * HOUR },
  W04: { debounce_samples: 2, cooldown_ms: 24 * HOUR },
  W05: { debounce_samples: 3, cooldown_ms: 60 * MINUTE },
  W06: { debounce_samples: 2, cooldown_ms: 30 * MINUTE },
  W07: { debounce_samples: 2, cooldown_ms: 6 * HOUR },
  W08: { debounce_samples: 2, cooldown_ms: 60 * MINUTE },
  W09: { debounce_samples: 3, cooldown_ms: 30 * MINUTE },
};

export function isRuleId(value: unknown): value is RuleId {
  return typeof value === "string" && RULE_PATTERN.test(value);
}

export function defaultRulePolicy(rule: RuleId): RulePolicy {
  if (!isRuleId(rule)) throw new TypeError(`无效的规则编号: ${String(rule)}`);
  return DEFAULT_POLICIES[rule];
}

export function defaultChannels(rule: RuleId, severity: AlertSeverity): AlertChannel[] {
  if (severity === "info") return ["local"];
  if (severity === "critical") return ["local", "lark"];
  return rule === "W01" || rule === "W09" ? ["local"] : ["local", "inbox"];
}

export function isActivePhase(phase: IncidentPhase): phase is "open" | "escalated" {
  return phase === "open" || phase === "escalated";
}

export function phaseOf(state: IncidentState | undefined, alertKey: string): IncidentPhase {
  return state?.incidents[alertKey]?.phase ?? "normal";
}

function validIdentifierAtom(atom: unknown): atom is ScopeAtom {
  if (atom === null) return true;
  if (typeof atom === "number") return Number.isSafeInteger(atom) && atom >= 0;
  return typeof atom === "string" && IDENT_TOKEN_PATTERN.test(atom);
}

export function normalizeScope(scope: AlertScope): AlertScope {
  if (typeof scope === "string") {
    if (!IDENT_TOKEN_PATTERN.test(scope)) {
      throw new TypeError("告警作用域必须是不含空白、键值号或自由标点的稳定标识");
    }
    return scope;
  }
  if (typeof scope === "number") {
    throw new TypeError("裸数字不能单独作为告警作用域");
  }
  if (
    !Array.isArray(scope)
    || scope.length < 1
    || scope.length > 8
    || !scope.every(validIdentifierAtom)
    || !scope.some((item) => typeof item === "string" && IDENT_TOKEN_PATTERN.test(item))
  ) {
    throw new TypeError("告警作用域数组必须由稳定标识组成");
  }
  return [...scope];
}

function validW03Scope(scope: AlertScope): boolean {
  if (typeof scope === "string") {
    const match = W03_SCOPE_PATTERN.exec(scope);
    if (!match) return false;
    const pr = Number(match[2]);
    return Number.isSafeInteger(pr) && pr >= 1 && pr <= 999_999_999;
  }
  if (!Array.isArray(scope) || scope.length !== 3) return false;
  const [repo, pr, head] = scope;
  return typeof repo === "string"
    && REPO_PATTERN.test(repo)
    && typeof pr === "number"
    && Number.isSafeInteger(pr)
    && pr >= 1
    && pr <= 999_999_999
    && (head === null || head === "unknown" || (typeof head === "string" && OID.test(head)));
}

function assertRuleScope(rule: RuleId, subject: string, scope: AlertScope): AlertScope {
  const clean = normalizeScope(scope);
  switch (rule) {
    case "W01":
      if (subject !== "coordinator" || typeof clean !== "string" || !UUID_PATTERN.test(clean)) {
        throw new TypeError("W01 作用域必须为协调者启动 UUID");
      }
      return clean;
    case "W02":
      if (subject !== "inbox" || clean !== "project") {
        throw new TypeError("W02 作用域必须为 project");
      }
      return clean;
    case "W03":
      if (subject !== "pr" || !validW03Scope(clean)) {
        throw new TypeError("W03 作用域必须为 repo/pr/H 稳定标识");
      }
      return clean;
    case "W04":
    case "W06":
      if (subject !== "thread" || typeof clean !== "string" || !threadPattern.test(clean)) {
        throw new TypeError(`${rule} 作用域必须为稳定 thread_id`);
      }
      return clean;
    case "W09":
      if (subject === "coordinator") {
        if (typeof clean !== "string" || !UUID_PATTERN.test(clean)) throw new TypeError("W09 协调者作用域必须为启动 UUID");
        return clean;
      }
      if ((subject !== "ticker" && subject !== "source") || clean !== "project") {
        throw new TypeError("W09 ticker/source 作用域必须为 project");
      }
      return clean;
    case "W05":
    case "W07":
    case "W08":
      if (subject === "thread" && (typeof clean !== "string" || !threadPattern.test(clean))) {
        throw new TypeError("thread 对象作用域必须为稳定 thread_id");
      }
      return clean;
  }
}

function assertIdentity(project: string, rule: RuleId, subject: string, scope: AlertScope): AlertScope {
  validateSlug(project);
  if (!isRuleId(rule)) throw new TypeError(`无效的规则编号: ${String(rule)}`);
  if (typeof subject !== "string" || !SUBJECT_PATTERN.test(subject)) throw new TypeError(`无效的告警对象类型: ${String(subject)}`);
  return assertRuleScope(rule, subject, scope);
}

/** `alert_key = sha256(canonicalJson([project, rule, subject, scope]))` (spec 5.3). */
export function computeAlertKey(project: string, rule: RuleId, subject: string, scope: AlertScope): string {
  const cleanScope = assertIdentity(project, rule, subject, scope);
  return sha256(canonicalJson([project, rule, subject, cleanScope]));
}

export function computeSubjectId(project: string, subject: string, scope: AlertScope): string {
  validateSlug(project);
  if (typeof subject !== "string" || !SUBJECT_PATTERN.test(subject)) throw new TypeError(`无效的告警对象类型: ${String(subject)}`);
  if (subject === "thread" && (typeof scope !== "string" || !threadPattern.test(scope))) {
    throw new TypeError("thread 对象作用域必须为稳定 thread_id");
  }
  if (subject === "pr" && !validW03Scope(scope)) {
    throw new TypeError("pr 对象作用域必须为 repo/pr/H");
  }
  const cleanScope = normalizeScope(scope);
  return sha256(canonicalJson([project, subject, cleanScope]));
}

function normalizeChannels(
  rule: RuleId,
  severity: AlertSeverity,
  requested: readonly AlertChannel[] | undefined,
  options?: Pick<IncidentStepOptions, "mute" | "paused" | "enabled_channels">,
): AlertChannel[] {
  const raw = requested?.length ? requested : defaultChannels(rule, severity);
  for (const channel of raw) {
    if (!CHANNEL_ORDER.includes(channel)) throw new TypeError(`无效的通知通道: ${String(channel)}`);
  }
  if (options?.mute || options?.paused) return ["local"];
  const allowed = options?.enabled_channels ? new Set<AlertChannel>(["local", ...options.enabled_channels]) : null;
  const set = new Set<AlertChannel>(["local", ...raw]);
  return CHANNEL_ORDER.filter((channel) => set.has(channel) && (!allowed || allowed.has(channel)));
}

function sanitizeContext(context?: IncidentContext): Required<IncidentContext> {
  const thread_id = typeof context?.thread_id === "string" && threadPattern.test(context.thread_id) ? context.thread_id : null;
  const repo = typeof context?.repo === "string" && REPO_PATTERN.test(context.repo) ? context.repo : null;
  const pr = typeof context?.pr === "number" && Number.isSafeInteger(context.pr) && context.pr >= 1 && context.pr <= 999_999_999 ? context.pr : null;
  const head_oid = typeof context?.head_oid === "string" && OID.test(context.head_oid) ? context.head_oid : null;
  return { thread_id, repo, pr, head_oid };
}

function mergeSignal(existing: IncidentSignal | undefined, incoming: IncidentSignal): IncidentSignal {
  if (!existing) return incoming;
  const existingGrace = Boolean(existing.grace);
  const incomingGrace = Boolean(incoming.grace);
  if (existingGrace !== incomingGrace) return existingGrace ? incoming : existing;
  const winner = SEVERITY_RANK[incoming.severity] >= SEVERITY_RANK[existing.severity] ? incoming : existing;
  const channels = CHANNEL_ORDER.filter((ch) =>
    (existing.channels ?? defaultChannels(existing.rule, existing.severity)).includes(ch)
    || (incoming.channels ?? defaultChannels(incoming.rule, incoming.severity)).includes(ch));
  return { ...winner, channels };
}

function toSet(items?: ReadonlySet<string> | readonly string[]): Set<string> {
  return !items ? new Set() : items instanceof Set ? new Set(items) : new Set(items);
}

function emptyNotified(): NotifiedBySeverity {
  return { info: null, warning: null, critical: null };
}

function stampNotified(notified: NotifiedBySeverity, sentSeverity: AlertSeverity, now: number): void {
  const rank = SEVERITY_RANK[sentSeverity];
  for (const level of SEVERITIES) {
    if (SEVERITY_RANK[level] <= rank) notified[level] = now;
  }
}

/**
 * Advance the unified incident state machine by one observation step.
 */
export function advanceIncidents(
  previous: IncidentState | undefined,
  options: IncidentStepOptions,
): { state: IncidentState; alerts: TelemetryEvent<"watcher.alert">[]; cards: IncidentCard[] } {
  const { project, now } = options;
  validateSlug(project);
  if (!Number.isSafeInteger(now) || now < 0) throw new TypeError("观测时间戳必须为非负毫秒整数");
  const observedAt = new Date(now).toISOString();
  if (!isUtc(observedAt)) throw new TypeError("观测时间超出 UTC ISO 范围");

  const prior = previous?.project === project ? previous : undefined;
  const delta = prior ? now - prior.at : 0;
  const reset = Boolean(options.suspended) || delta < 0 || delta > SCAN_GAP_RESET_MS;
  const frozenKeys = toSet(options.frozen_keys);
  const frozenSubjects = toSet(options.frozen_subjects);

  const signalsByKey = new Map<string, IncidentSignal>();
  for (const raw of options.signals) {
    if (!SEVERITIES.includes(raw.severity)) throw new TypeError(`无效的告警级别: ${String(raw.severity)}`);
    const scope = assertIdentity(project, raw.rule, raw.subject, raw.scope);
    const key = computeAlertKey(project, raw.rule, raw.subject, scope);
    signalsByKey.set(key, mergeSignal(signalsByKey.get(key), { ...raw, scope }));
  }

  const nextIncidents: Record<string, IncidentRecord> = {};
  for (const [key, rec] of Object.entries(prior?.incidents ?? {})) {
    nextIncidents[key] = {
      ...rec,
      scope: assertIdentity(project, rec.rule, rec.subject, rec.scope),
      channels: [...rec.channels],
      notified_at: { ...rec.notified_at },
    };
  }
  for (const [key, sig] of signalsByKey) {
    if (!nextIncidents[key]) {
      nextIncidents[key] = {
        alert_key: key,
        rule: sig.rule,
        subject: sig.subject,
        scope: assertIdentity(project, sig.rule, sig.subject, sig.scope),
        subject_id: computeSubjectId(project, sig.subject, sig.scope),
        phase: "normal",
        severity: null,
        channels: ["local"],
        episode: 0,
        hits: 0,
        warn: 0,
        urgent: 0,
        clear: 0,
        opened_at: null,
        updated_at: now,
        last_notified_at: null,
        notified_at: emptyNotified(),
      };
    }
  }

  const alerts: TelemetryEvent<"watcher.alert">[] = [];
  const openedKeys = new Set<string>();
  const escalatedKeys = new Set<string>();

  for (const key of Object.keys(nextIncidents).sort()) {
    const incident = nextIncidents[key];
    const signal = signalsByKey.get(key);
    const frozen = (Boolean(options.missing) && !(incident.rule === "W09" && incident.subject === "source"))
      || frozenKeys.has(key)
      || frozenSubjects.has(incident.subject);

    if (reset || frozen || options.maintenance) {
      incident.hits = 0;
      incident.warn = 0;
      incident.urgent = 0;
      incident.clear = 0;
    }
    if (frozen || options.maintenance) {
      if (incident.phase === "normal" && incident.episode === 0) delete nextIncidents[key];
      continue;
    }

    const ctx = sanitizeContext(signal?.context);
    const emit = (transition: "open" | "escalate" | "recover", severity: AlertSeverity, channels: AlertChannel[]) => {
      alerts.push(checkedEvent<"watcher.alert">({
        ...observation(project, observedAt, "watcher"),
        ...ctx,
        event: "watcher.alert",
        backfilled: false,
        outcome: transition === "recover" ? "recovered" : transition === "escalate" ? "escalated" : "open",
        payload: {
          alert_key: key,
          rule: incident.rule,
          episode: incident.episode,
          transition,
          severity,
          channels,
          subject_id: incident.subject_id,
        },
      }));
    };

    if (!signal) {
      incident.hits = 0;
      incident.warn = 0;
      incident.urgent = 0;
      if (isActivePhase(incident.phase)) {
        incident.clear += 1;
        incident.updated_at = now;
        if (incident.clear >= RECOVERY_SAMPLES) {
          incident.phase = "recovered";
          incident.severity = null;
          incident.channels = ["local"];
          incident.clear = 0;
          emit("recover", "info", ["local"]);
        }
      } else if (incident.episode === 0) {
        delete nextIncidents[key];
      } else {
        incident.clear = 0;
        incident.phase = "recovered";
        incident.severity = null;
        incident.channels = ["local"];
      }
      continue;
    }

    if (signal.grace) {
      incident.clear = 0;
      if (!isActivePhase(incident.phase)) {
        incident.phase = "candidate";
        incident.hits = 0;
        incident.warn = 0;
        incident.urgent = 0;
        incident.updated_at = now;
      }
      continue;
    }

    const policy = defaultRulePolicy(incident.rule);
    const threshold = signal.debounce_samples ?? policy.debounce_samples;
    if (!Number.isSafeInteger(threshold) || threshold < 1) throw new TypeError("防抖采样阈值必须为正整数");

    incident.clear = 0;
    incident.hits = Math.min(threshold, incident.hits + 1);
    incident.warn = SEVERITY_RANK[signal.severity] >= 2 ? Math.min(threshold, incident.warn + 1) : 0;
    incident.urgent = signal.severity === "critical" ? Math.min(threshold, incident.urgent + 1) : 0;
    incident.updated_at = now;

    if (!isActivePhase(incident.phase)) {
      incident.phase = "candidate";
      if (incident.hits < threshold) continue;
      // Opening a new episode preserves `incident.notified_at` across episodes (spec 5.2 cooldown invariant).
      incident.episode += 1;
      const openSeverity: AlertSeverity = incident.urgent >= threshold ? "critical" : incident.warn >= threshold ? "warning" : "info";
      incident.phase = openSeverity === "critical" ? "escalated" : "open";
      incident.severity = openSeverity;
      incident.opened_at = now;
      const channels = normalizeChannels(incident.rule, openSeverity, openSeverity === signal.severity ? signal.channels : undefined, options);
      incident.channels = channels;
      openedKeys.add(key);
      emit("open", openSeverity, channels);
    } else {
      const currentSeverity = incident.severity ?? (incident.phase === "escalated" ? "critical" : "warning");
      if (SEVERITY_RANK[signal.severity] < SEVERITY_RANK[currentSeverity]) {
        // Critical/warning evidence disappeared while a lower-level anomaly still holds:
        // downgrade current notifiable severity immediately without faking a recover transition.
        incident.severity = signal.severity;
        incident.channels = normalizeChannels(incident.rule, signal.severity, signal.channels, options);
      } else if (incident.urgent >= threshold && currentSeverity !== "critical") {
        const firstEscalationInEpisode = incident.phase === "open";
        incident.phase = "escalated";
        incident.severity = "critical";
        const channels = normalizeChannels(incident.rule, "critical", signal.channels, options);
        incident.channels = channels;
        if (firstEscalationInEpisode) {
          escalatedKeys.add(key);
          emit("escalate", "critical", channels);
        }
      } else if (currentSeverity === "info" && incident.warn >= threshold) {
        incident.severity = "warning";
        const channels = normalizeChannels(
          incident.rule,
          "warning",
          signal.severity === "warning" ? signal.channels : undefined,
          options,
        );
        incident.channels = channels;
        if (incident.phase === "open") {
          escalatedKeys.add(key);
          emit("escalate", "warning", channels);
        }
      } else {
        incident.severity = currentSeverity;
        incident.channels = normalizeChannels(
          incident.rule,
          currentSeverity,
          currentSeverity === signal.severity ? signal.channels : undefined,
          options,
        );
      }
    }
  }

  const cards: IncidentCard[] = [];
  const suppressed = Boolean(options.maintenance || options.mute || options.paused);
  for (const key of Object.keys(nextIncidents).sort()) {
    const incident = nextIncidents[key];
    if (!isActivePhase(incident.phase)) continue;
    const frozen = (Boolean(options.missing) && !(incident.rule === "W09" && incident.subject === "source"))
      || frozenKeys.has(key)
      || frozenSubjects.has(incident.subject);
    if (frozen) continue;
    const signal = signalsByKey.get(key);
    const policy = defaultRulePolicy(incident.rule);
    const threshold = signal?.debounce_samples ?? policy.debounce_samples;
    const cooldownMs = signal?.cooldown_ms ?? policy.cooldown_ms;
    const severity = incident.severity ?? (incident.phase === "escalated" ? "critical" : "warning");
    const channels = normalizeChannels(incident.rule, severity, incident.channels, options);
    incident.channels = channels;

    const lastAtLevel = incident.notified_at[severity];
    const due = !suppressed
      && incident.hits >= threshold
      && (lastAtLevel === null || now - lastAtLevel >= cooldownMs);
    if (due) {
      incident.last_notified_at = now;
      stampNotified(incident.notified_at, severity, now);
    }

    const transition: "open" | "escalate" =
      escalatedKeys.has(key) || (severity === "critical" && incident.phase === "escalated" && !openedKeys.has(key))
        ? "escalate"
        : "open";
    const durationMs = incident.opened_at !== null && now >= incident.opened_at ? now - incident.opened_at : null;
    cards.push({
      alert_key: key,
      rule: incident.rule,
      subject: incident.subject,
      subject_id: incident.subject_id,
      episode: incident.episode,
      phase: incident.phase,
      transition,
      severity,
      channels,
      duration_ms: durationMs,
      due,
    });
  }

  cards.sort((first, second) =>
    SEVERITY_RANK[second.severity] - SEVERITY_RANK[first.severity]
    || first.rule.localeCompare(second.rule)
    || first.alert_key.localeCompare(second.alert_key));

  return {
    state: { project, at: now, incidents: nextIncidents },
    alerts,
    cards,
  };
}

// ---- Strict persistence & integrity verification -----------------------------------------------

function assertOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new Error(`${label}含未知字段: ${key}`);
  }
}

function validateNotifiedAt(value: unknown): NotifiedBySeverity {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("事件单通知计时格式异常");
  const raw = value as Record<string, unknown>;
  assertOnlyKeys(raw, NOTIFIED_KEYS, "事件单通知计时");
  const check = (v: unknown) => v === null || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
  if (!check(raw.info) || !check(raw.warning) || !check(raw.critical)) {
    throw new Error("事件单通知计时数值无效");
  }
  return {
    info: raw.info as number | null,
    warning: raw.warning as number | null,
    critical: raw.critical as number | null,
  };
}

function validateRecord(project: string, key: string, value: unknown): IncidentRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("事件单水位格式异常");
  const rec = value as Record<string, unknown>;
  assertOnlyKeys(rec, RECORD_KEYS, "事件单记录");
  if (typeof rec.rule !== "string" || !isRuleId(rec.rule)) throw new Error("事件单规则编号无效");
  if (typeof rec.subject !== "string" || !SUBJECT_PATTERN.test(rec.subject)) throw new Error("事件单对象类型无效");
  const scope = assertIdentity(project, rec.rule, rec.subject, rec.scope as AlertScope);
  const expectedKey = computeAlertKey(project, rec.rule, rec.subject, scope);
  const expectedSubjectId = computeSubjectId(project, rec.subject, scope);
  if (rec.alert_key !== key || rec.alert_key !== expectedKey || rec.subject_id !== expectedSubjectId) {
    throw new Error("事件单身份校验失败");
  }
  if (typeof rec.phase !== "string" || !PHASES.includes(rec.phase as IncidentPhase)) throw new Error("事件单阶段无效");
  const phase = rec.phase as IncidentPhase;
  const severity = rec.severity;
  if (severity !== null && (typeof severity !== "string" || !SEVERITIES.includes(severity as AlertSeverity))) {
    throw new Error("事件单级别无效");
  }
  if (isActivePhase(phase) && severity === null) throw new Error("活动事件单缺少级别");
  if (!Array.isArray(rec.channels) || rec.channels.length > 3
    || new Set(rec.channels).size !== rec.channels.length
    || !rec.channels.every((ch) => typeof ch === "string" && CHANNEL_ORDER.includes(ch as AlertChannel))) {
    throw new Error("事件单通道列表无效");
  }
  const nonNegInt = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (!nonNegInt(rec.episode) || (isActivePhase(phase) && (rec.episode as number) < 1)
    || (phase === "recovered" && (rec.episode as number) < 1)
    || !nonNegInt(rec.hits) || !nonNegInt(rec.warn) || !nonNegInt(rec.urgent) || !nonNegInt(rec.clear)
    || !nonNegInt(rec.updated_at)
    || (rec.opened_at !== null && !nonNegInt(rec.opened_at))
    || (rec.last_notified_at !== null && !nonNegInt(rec.last_notified_at))) {
    throw new Error("事件单计数或时间字段无效");
  }
  const notified_at = validateNotifiedAt(rec.notified_at);
  return {
    alert_key: expectedKey,
    rule: rec.rule,
    subject: rec.subject,
    scope,
    subject_id: expectedSubjectId,
    phase,
    severity: severity as AlertSeverity | null,
    channels: [...(rec.channels as AlertChannel[])],
    episode: rec.episode as number,
    hits: rec.hits as number,
    warn: rec.warn as number,
    urgent: rec.urgent as number,
    clear: rec.clear as number,
    opened_at: rec.opened_at as number | null,
    updated_at: rec.updated_at as number,
    last_notified_at: rec.last_notified_at as number | null,
    notified_at,
  };
}

export function validateIncidentState(value: unknown, expectedProject?: string): IncidentState {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无法核对事件单状态");
  const raw = value as Record<string, unknown>;
  assertOnlyKeys(raw, STATE_KEYS, "事件单状态");
  if (typeof raw.project !== "string") throw new Error("事件单状态缺少项目标识");
  validateSlug(raw.project);
  if (expectedProject !== undefined && raw.project !== expectedProject) throw new Error("事件单项目归属不匹配");
  if (typeof raw.at !== "number" || !Number.isSafeInteger(raw.at) || raw.at < 0) throw new Error("事件单水位时间无效");
  if (!raw.incidents || typeof raw.incidents !== "object" || Array.isArray(raw.incidents)) throw new Error("事件单集合格式异常");
  const incidents: Record<string, IncidentRecord> = {};
  for (const key of Object.keys(raw.incidents as Record<string, unknown>).sort()) {
    incidents[key] = validateRecord(raw.project, key, (raw.incidents as Record<string, unknown>)[key]);
  }
  return { project: raw.project, at: raw.at, incidents };
}

export function parseStrictJson(text: string): unknown {
  if (typeof text !== "string" || !text.trim()) throw new Error("持久化水位为空");
  let members = 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text, (_key, item) => {
      if (item !== null && typeof item === "object" && !Array.isArray(item)) members += Object.keys(item).length;
      return item;
    });
  } catch {
    throw new Error("持久化水位 JSON 解析失败");
  }
  const wire = text.replace(/"(?:[^"\\]|\\.)*"/g, "");
  if (wire.split(":").length !== members + 1) throw new Error("持久化水位包含重复字段");
  return parsed;
}

export function createIncidentCheckpoint(state: IncidentState): IncidentCheckpoint {
  const normalized = validateIncidentState(state);
  const digest = sha256(canonicalJson(normalized));
  return { version: 1, project: normalized.project, digest, state: normalized };
}

export function serializeIncidentState(state: IncidentState): string {
  return canonicalJson(createIncidentCheckpoint(state)) + "\n";
}

export function deserializeIncidentState(input: string | unknown, expectedProject?: string): IncidentState {
  const raw = typeof input === "string" ? parseStrictJson(input) : input;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("无法核对事件单持久化水位");
  const envelope = raw as Record<string, unknown>;
  assertOnlyKeys(envelope, new Set(["version", "project", "digest", "state"]), "持久化水位信封");
  if (envelope.version !== 1 || typeof envelope.project !== "string" || typeof envelope.digest !== "string") {
    throw new Error("持久化水位版本或摘要缺失");
  }
  if (expectedProject !== undefined && envelope.project !== expectedProject) {
    throw new Error("持久化水位项目不匹配");
  }
  // Verify raw canonical digest BEFORE normalizing, so extra/foreign properties cannot slip past digest checks.
  if (envelope.digest !== sha256(canonicalJson(envelope.state))) {
    throw new Error("持久化水位完整性摘要不匹配");
  }
  return validateIncidentState(envelope.state, envelope.project);
}
