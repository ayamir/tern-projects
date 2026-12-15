import { Ajv2020 } from "ajv/dist/2020.js";
import { sha256 } from "../lib.ts";
import schema from "./event.schema.json" with { type: "json" };

type Client = "codex" | "claude" | "antigravity";
type Family = "gpt" | "claude" | "gemini";
type WorkerRole = "worker" | "reviewer" | "researcher";
type Executor = "run" | "pane" | "unknown";
type Phase = "prepare" | "startup" | "adapter" | "delivery" | "turn" | "service" | "tool" | "test" | "ci" | "cleanup" | "unknown";
type Denial = "eperm" | "eacces" | "capability_denied" | "http_403" | "unknown";
type Cause = Denial | "json_truncated" | "invalid_json" | "timeout" | "crash" | "resume_failed" | "environment_init" | "ci_flake" | "known_ci" | "shared";
type Capability = "workspace" | "test_runtime" | "ide_test" | "release" | "browser" | "ssh" | "docker" | "lark" | "host_test" | "acp_fs" | "acp_terminal" | "other" | "unknown";
type Count = number | null;
type Flag = boolean | null;

interface NullableFields {
  ts: string | null;
  policy_version: string | null;
  thread_id: string | null;
  launch_id: string | null;
  role: WorkerRole | "coordinator" | null;
  profile: string | null;
  provider: Client | null;
  model: string | null;
  family: Family | null;
  repo: string | null;
  issue: Count;
  pr: Count;
  head_oid: string | null;
  round: Count;
  task_type: "bug" | "feature" | "refactor" | "docs" | "test" | "infra" | "research" | "pm" | "other" | null;
  duration_ms: Count;
}

export interface CommonFields extends NullableFields {
  schema_version: 1;
  event_id: string;
  event: EventName;
  observed_at: string;
  time_quality: "source" | "observed" | "unknown";
  project: string;
  role_source: "explicit" | "inferred" | "binding" | "unknown";
  outcome: "ok" | "failed" | "uncertain" | "pending" | "accepted" | "pass" | "reject" | "merged" | "resolved"
    | "removed" | "blocked" | "error" | "retained" | "already_gone" | "denied" | "cancelled" | "open" | "escalated" | "recovered" | "unknown";
  source: "thread" | "run" | "pane" | "activity" | "receipt" | "ticker" | "inbox" | "quota" | "gc" | "runner"
    | "sandbox" | "assignment" | "inventory" | "ci" | "watcher" | "queue";
  backfilled: boolean;
  quality: "exact" | "derived" | "partial" | "conflict";
  missing: (keyof NullableFields)[];
}

type Thread = { thread_id: string };
type Start = Thread & { launch_id: string; role: WorkerRole; outcome: "ok" };
type PullRequest = { repo: string; pr: number };
type PrData = {
  state: "OPEN" | "MERGED" | "CLOSED"; sequence: Count;
  change: "first" | "head" | "state" | "metadata" | "multiple" | "snapshot";
  evidence: "author" | "reviewer" | "receipt";
};

interface EventDetails {
  "thread.recorded": Thread & { outcome: "ok"; payload: { kind: "worktree" | "tab" | "checkout" | "unknown" } };
  "task.assigned": Thread & { payload: {
    receipt_id: string; cluster_id: string; complexity: "small" | "normal" | "large" | "unknown";
    arm: "a" | "b" | "none" | "unknown"; probe: Flag; pm_first: Flag; research_tier: Flag;
  } };
  "launch.observed": { launch_id: string; payload: {
    executor: Executor; stage: "intent" | "confirmed" | "opened" | "exited" | "gone" | "unconfirmed"; planned: Flag;
  } };
  "thread.started": Start & { payload: { executor: Executor } };
  "thread.restarted": Start & { payload: {
    previous_launch: string | null; from_profile: string | null; to_profile: string | null; fresh: Flag;
    reason: "manual" | "profile" | "grant" | "recover" | "recheck" | "resume_failed" | "unknown";
  } };
  "thread.prompted": Thread & { role: WorkerRole; outcome: "accepted"; payload: {
    delivery_id: string; at_ms: number; purpose: "repair" | "review" | "routine" | "followup" | "unknown"; steer: Flag; review_id: string | null;
  } };
  "inbox.changed": { payload: {
    item_id: string; stage: "created" | "seen" | "done" | "acked";
    kind: "completion" | "waiting" | "sync_blocked" | "cleanup" | "other"; silent: Flag; report_hash: string | null;
  } };
  "report.captured": Thread & { payload: { report_hash: string; parse: "not_review" | "parsed" | "insufficient" | "conflict" | "invalid" } };
  "pr.observed": PullRequest & Thread & { payload: PrData };
  "pr.opened": PullRequest & { payload: PrData & { state: "OPEN" } };
  "pr.updated": PullRequest & Thread & { payload: PrData & { sequence: number } };
  "pr.merged": PullRequest & { outcome: "merged"; payload: PrData & { state: "MERGED" } };
  "review.submitted": PullRequest & Thread & { role: "reviewer"; outcome: "pass" | "reject"; payload: {
    report_hash: string; author_thread: string | null; author_family: Family | null; cross_family: Flag;
    verdict: "pass" | "reject"; score_pct: Count; p0: Count; p1: Count; p2: Count; p3: Count; attributed_p1: Count;
    blocking_p01: Count; rule_ids: string[]; evidence: "verified" | "structured" | "parsed" | "adjudicated"; receipt_id: string | null;
  } };
  "thread.resolved": Thread & { outcome: "resolved"; payload: {
    reason: "manual" | "auto" | "merged" | "reviewed PR merged" | "unknown"; approval_id: string | null;
  } };
  "cleanup.completed": { outcome: "removed" | "blocked" | "error" | "retained" | "already_gone"; payload: {
    resource: "worktree" | "scratch" | "release_work" | "orphan_scratch" | "runs" | "views";
    resource_id: string; attempt_id: string; released_bytes: Count; residual_bytes: Count; measurement: "du" | "blocks" | "unavailable";
    reason: "none" | "keep" | "invalid_keep" | "active" | "unarchived" | "referenced" | "locked" | "legacy_writer" | "retention" | "identity" | "filesystem" | "unknown";
  } };
  "agent.error": { outcome: "error"; payload: { incident_id: string; phase: Phase; cause: Cause; retryable: Flag } };
  "sandbox.denied": { launch_id: string; outcome: "denied"; payload: {
    incident_id: string; phase: Phase; capability: Capability; cause: Denial; origin: "preflight" | "service" | "acp" | "runtime";
  } };
  "coordinator.turn": { thread_id: null; launch_id: string; role: "coordinator"; payload: {
    turn_id: string; stage: "begin" | "end"; progress_seq: Count;
  } };
  "quota.sampled": { profile: string; payload: {
    sample_id: string; quota_provider: Client; pool: "gemini" | "3p" | "shared" | "model" | "unknown";
    window_min: Count; remaining_pct: Count; resets_at: string | null;
    availability: "available" | "exhausted" | "unlimited" | "unavailable" | "single_candidate";
    failure: "timeout" | "invalid" | "missing" | "unavailable" | null;
  } };
  "change.observed": Thread & { launch_id: string; payload: {
    scope_digest: string; batch_id: string; chunk: number; chunks: number; file_ids: string[]; method: "planned" | "measured"; expires_at: string;
  } };
  "friction.span": { payload: { incident_id: string; span_id: string; phase: Phase; cause: Cause; capability: Capability; known_failure_id: string | null; confirmed: boolean } };
  "external.signal": { payload: {
    receipt_id: string; kind: "merge" | "regression" | "manual_reject" | "hotfix" | "replay" | "resolve_approval" | "review" | "correction" | "exception" | "rollback" | "deployment";
    target_id: string; merge_oid: string | null; severity: "p0" | "p1" | "p2" | "p3" | null; decision: "confirmed" | "rejected" | "revoked" | "unknown";
  } };
  "watcher.alert": { backfilled: false; outcome: "open" | "escalated" | "recovered"; payload: {
    alert_key: string; rule: string; episode: number; transition: "open" | "escalate" | "recover";
    severity: "info" | "warning" | "critical"; channels: ("local" | "inbox" | "lark")[]; subject_id: string;
  } };
}

export type EventName = keyof EventDetails;
export type TelemetryFact<N extends EventName = EventName> = Omit<CommonFields, "event" | "event_id">
  & { [K in N]: { event: K } & EventDetails[K] }[N];
export type TelemetryEvent<N extends EventName = EventName> = TelemetryFact<N> & { event_id: string };
export type FactKey = readonly (string | number | null)[];

export const MAX_LINE_BYTES = 8192;
export const isEventName = (name: string): name is EventName => schema.properties.event.enum.includes(name);
export const threadPattern = new RegExp(schema.$defs.thread.pattern);
const projectPattern = new RegExp(schema.properties.project.pattern);

// Round-tripping rejects rollover dates (e.g. February 30) as well as non-UTC or sub-millisecond forms.
export function isUtc(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 24) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

const matchesSchema = new Ajv2020({
  strict: true, ownProperties: true,
  formats: { "date-time": isUtc, uuid: /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i },
}).compile<TelemetryEvent>(schema);

// Write the members directly: JSON.stringify on a sorted object would reorder integer-like names.
// Only schema-checked events can contain fractional percentages. Hash inputs use safe integers.
function encode(value: unknown, percentages: boolean, parents: Set<object>): string {
  if (value === null || typeof value === "boolean" || (typeof value === "string" && value.isWellFormed())) return JSON.stringify(value);
  if (typeof value === "number" && (Number.isSafeInteger(value) || (percentages && value >= 0 && value <= 100))) return JSON.stringify(value);
  if (typeof value !== "object" || parents.has(value)) throw new TypeError("Invalid canonical JSON value");
  const array = Array.isArray(value);
  const proto = Object.getPrototypeOf(value);
  if (array ? proto !== Array.prototype : proto !== null && proto !== Object.prototype) throw new TypeError("Expected a plain JSON value");

  parents.add(value);
  const keys = Object.keys(value);
  if (Reflect.ownKeys(value).length !== keys.length + Number(array) || (array && keys.length !== value.length)) {
    throw new TypeError("Unexpected JSON property or sparse array");
  }
  if (!array) keys.sort();
  const parts = keys.map((key, index) => {
    const field = Object.getOwnPropertyDescriptor(value, key)!;
    if (!key.isWellFormed() || !("value" in field) || (array && key !== String(index))) throw new TypeError("Invalid JSON member");
    const item = encode(field.value, percentages, parents);
    return array ? item : JSON.stringify(key) + ":" + item;
  });
  parents.delete(value);
  return array ? "[" + parts.join(",") + "]" : "{" + parts.join(",") + "}";
}

export function canonicalJson(value: unknown): string {
  return encode(value, false, new Set());
}

export function computeEventId(project: string, event: EventName, key: FactKey): string {
  if (typeof project !== "string" || !projectPattern.test(project) || !isEventName(event)
    || !Array.isArray(key) || !key.length || key.some(part => part !== null && typeof part !== "number"
      && (typeof part !== "string" || !/^[!-~]+$/.test(part)))) throw new TypeError("Invalid telemetry identity");
  return sha256(canonicalJson([1, project, event, key]));
}

// The fact key excludes observation time, runner identity and parser version. An acknowledgement
// refers to the report, even if the corresponding inbox item has already been moved or pruned.
export function factKey(fact: TelemetryFact): FactKey {
  const { event, payload, thread_id: t, launch_id: launch, repo, pr } = fact;
  switch (event) {
    case "thread.recorded":
    case "task.assigned":
    case "thread.resolved": return [t];
    case "launch.observed": return [launch, payload.stage];
    case "thread.started":
    case "thread.restarted": return [t, launch];
    case "thread.prompted": return [t, payload.delivery_id, payload.at_ms];
    case "inbox.changed": return payload.stage === "acked" ? [t, payload.report_hash, payload.stage] : [payload.item_id, payload.stage];
    case "report.captured":
    case "review.submitted": return [t, payload.report_hash];
    case "pr.observed": {
      const { state, sequence, change, evidence } = payload;
      const digest = sha256(canonicalJson({ state, sequence, change, evidence, head_oid: fact.head_oid }));
      return [repo, pr, t, digest];
    }
    case "pr.opened":
    case "pr.merged": return [repo, pr];
    case "pr.updated": return [repo, pr, t, payload.sequence];
    case "cleanup.completed": return [t, payload.resource_id, payload.attempt_id];
    case "agent.error": return [launch ?? t, payload.incident_id];
    case "sandbox.denied": return [launch, payload.incident_id];
    case "coordinator.turn": return [launch, payload.turn_id, payload.stage];
    case "quota.sampled": return [fact.profile, payload.sample_id];
    case "change.observed": return [t, launch, payload.scope_digest];
    case "friction.span": return [payload.incident_id, payload.span_id];
    case "external.signal": return [payload.receipt_id];
    case "watcher.alert": return [payload.alert_key, payload.episode, payload.transition];
  }
}

function checked(value: unknown): TelemetryEvent {
  if (!matchesSchema(value)) throw new TypeError("Invalid telemetry event v1");
  // For a backfill, observed_at is the dataset cutoff, which can be later than discovery.
  if ((!value.backfilled && value.time_quality === "observed" && value.ts !== value.observed_at)
    || (value.ts !== null && value.ts > value.observed_at)) {
    throw new TypeError("Inconsistent telemetry time");
  }
  if (value.missing.some(field => value[field] !== null)
    || (value.role === "coordinator" && (value.thread_id !== null || value.missing.includes("thread_id")))) {
    throw new TypeError("Inconsistent telemetry fields");
  }
  if (value.event === "review.submitted") {
    const { author_family, cross_family } = value.payload;
    if (cross_family !== null && (!author_family || !value.family || cross_family !== (author_family !== value.family))) {
      throw new TypeError("Inconsistent review families");
    }
  }
  const key = factKey(value);
  if ((value.event !== "cleanup.completed" && key.includes(null)) || computeEventId(value.project, value.event, key) !== value.event_id) {
    throw new TypeError("Invalid telemetry fact key");
  }
  return value;
}

export function serializeEventLine(value: unknown): string {
  const line = encode(checked(value), true, new Set()) + "\n";
  if (Buffer.byteLength(line) > MAX_LINE_BYTES) throw new RangeError("Telemetry line too long");
  return line;
}

export function validateEvent(value: unknown): asserts value is TelemetryEvent {
  serializeEventLine(value);
}

// Compare decimal digits before and after conversion to Number, allowing equivalent forms
// like 78.50 and 7.85e1. Rounding must not turn a fraction into an integer or hide overflow.
function decimal(token: string): string {
  const [mantissa, exponent = "0"] = token.split(/e/i);
  const [whole, fraction = ""] = mantissa.replace(/^-/, "").split(".");
  const digits = (whole + fraction).replace(/^0+/, "");
  if (!digits) return "0";
  const sign = token.startsWith("-") ? "-" : "";
  return sign + digits.replace(/0+$/, "") + "e" + (Number(exponent) + digits.length - fraction.length);
}

// Accept a complete line or its contents from a line reader. Charge the LF in either case.
// The file reader must discard unfinished tails. Never propagate JSON.parse excerpts.
export function parseEventLine(line: string): TelemetryEvent {
  const text = line.endsWith("\n") ? line.slice(0, -1) : line;
  if (Buffer.byteLength(text) + 1 > MAX_LINE_BYTES) throw new RangeError("Telemetry line too long");
  if (!text || /[\r\n]/.test(text)) throw new TypeError("Expected one telemetry line");
  let value: unknown, members = 0;
  try {
    value = JSON.parse(text, (_key, item, context?: { source: string }) => {
      if (item !== null && typeof item === "object" && !Array.isArray(item)) members += Object.keys(item).length;
      if (typeof item === "number" && context && context.source !== String(item)
        && decimal(context.source) !== decimal(String(item))) throw new TypeError();
      return item;
    });
  } catch { throw new TypeError("Invalid telemetry JSON"); }
  // Every colon outside a JSON string introduces a member. JSON.parse silently collapses
  // duplicates, including differently escaped spellings of the same name.
  const wire = text.replace(/"(?:[^"\\]|\\.)*"/g, "");
  if (wire.split(":").length !== members + 1) throw new TypeError("Duplicate telemetry field");
  return checked(value);
}
