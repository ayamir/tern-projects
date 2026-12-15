// Project structured host failures only. Text, commands, environment, CI names and paths
// never enter the event. A model error or a normal test run is not a blocked interval.
import { sha256 } from "../lib.ts";
import { canonicalJson, isUtc, type TelemetryEvent, type TelemetryFact } from "../telemetry/codec.ts";
import { finish } from "./pr.ts";

type Span = TelemetryEvent<"friction.span">;
type Denial = TelemetryEvent<"sandbox.denied">["payload"];
type Cause = Span["payload"]["cause"];
type FailureEvent = TelemetryEvent<"agent.error" | "sandbox.denied" | "friction.span">;

// Frozen structured entries of known-ci-failures.md. Match the normalized feature,
// never an error substring or an empty checks list.
export interface CiFailure {
  repo: string;
  branch: string;
  baseline: string;
  check: string;
  failure: string;
  feature: string;
}

export interface Failure {
  origin: "model" | "api" | "proxy" | "sandbox" | "environment" | "ci" | "agent" | "preflight" | "service" | "acp";
  phase: Denial["phase"];
  capability?: Denial["capability"];
  status?: number;
  code?: string;
  reason?: "environment_init" | "capability_denied" | "invalid_json" | "timeout" | "crash" | "resume_failed" | "ci_flake";
  unexpected_eof?: boolean;
  retryable?: boolean;
  duration_ms?: number;
  ci?: CiFailure;
}

// Identity and source times come from the registered launch, never from the error.
export interface Incident {
  project: string;
  repo: string | null;
  thread_id: string;
  launch_id: string | null;
  policy_version: string | null;
  incident_id: string;
  ts: string;
  observed_at: string;
}

function knownFailure(repo: string | null, ci: CiFailure | undefined, entries: readonly CiFailure[]): string | null {
  if (!ci || ci.repo !== repo) return null;
  const { branch, baseline, check, failure, feature } = ci;
  const key = [repo, branch, baseline, check, failure, feature];
  if (key.some(value => typeof value !== "string" || !value.trim())) return null;
  return entries.some(row => row.repo === repo && row.branch === branch && row.baseline === baseline
    && row.check === check && row.failure === failure && row.feature === feature) ? sha256(canonicalJson(key)) : null;
}

function classify(f: Failure, known: string | null): Cause {
  if (f.origin === "ci") return known ? "known_ci" : f.reason === "ci_flake" ? "ci_flake" : "unknown";
  if (f.status === 403) return f.origin === "service" && f.capability && f.capability !== "unknown"
    ? "capability_denied" : "http_403";
  if (f.code === "EPERM") return "eperm";
  if (f.code === "EACCES") return "eacces";
  switch (f.reason) {
    case "invalid_json": return f.unexpected_eof === true ? "json_truncated" : "invalid_json";
    case "environment_init": case "capability_denied": case "timeout": case "crash": case "resume_failed": return f.reason;
    default: return "unknown";
  }
}

function sandboxOrigin(f: Failure): Denial["origin"] | null {
  switch (f.origin) {
    case "preflight": case "acp": case "service": return f.origin;
    case "proxy": return "service";
    case "sandbox": return "runtime";
    default: return null;
  }
}

export function frictionEvents(incident: Incident, failure: Failure, options: {
  knownFailures?: readonly CiFailure[];
  /** Independent evidence of blocking and (if known) recovery for this same operation. */
  block?: { incident_id: string; confirmed: boolean; recovered_at?: string; ongoing?: boolean };
} = {}): FailureEvent[] {
  const { project, repo, policy_version, thread_id, launch_id, incident_id, ts, observed_at } = incident;
  const { phase, capability = "unknown" } = failure;
  const known_failure_id = failure.origin === "ci" ? knownFailure(repo, failure.ci, options.knownFailures ?? []) : null;
  const cause = classify(failure, known_failure_id);
  const origin = sandboxOrigin(failure);
  const denied = origin && (cause === "eperm" || cause === "eacces" || cause === "capability_denied" || cause === "http_403");
  const common = {
    schema_version: 1, project, repo, policy_version, thread_id, launch_id, ts, observed_at, time_quality: "source",
    role: null, role_source: "unknown", profile: null, provider: null, model: null, family: null, issue: null, pr: null,
    head_oid: null, round: null, task_type: null, duration_ms: failure.duration_ms ?? null,
    backfilled: false, quality: "exact", missing: [],
    source: denied ? "sandbox" : failure.origin === "ci" ? "ci" : "runner",
  } satisfies Omit<TelemetryFact, "event" | "payload" | "outcome">;

  const facts: TelemetryFact<FailureEvent["event"]>[] = [denied && launch_id
    ? { ...common, event: "sandbox.denied", outcome: "denied", launch_id, payload: { incident_id, phase, cause, origin, capability } }
    : { ...common, event: "agent.error", outcome: "error", payload: { incident_id, phase, cause, retryable: failure.retryable ?? null } }];
  const infrastructure = denied || cause === "eperm" || cause === "eacces" || cause === "environment_init" || cause === "known_ci";
  if (infrastructure && failure.origin !== "model" && failure.origin !== "api") {
    const { block } = options;
    const confirmed = block?.confirmed === true && block.incident_id === incident_id;
    const end = confirmed && !block.ongoing && isUtc(block.recovered_at)
      && ts <= block.recovered_at && block.recovered_at <= observed_at ? block.recovered_at : null;
    const pending = confirmed && block.ongoing === true && block.recovered_at === undefined;
    const outcome = end ? "recovered" : pending ? "pending" : "unknown";
    facts.push({
      ...common, event: "friction.span", outcome, quality: end ? "exact" : "partial", missing: end ? [] : ["duration_ms"],
      duration_ms: end ? Date.parse(end) - Date.parse(ts) : null,
      payload: { incident_id, phase, cause, capability, known_failure_id, confirmed,
        span_id: sha256(canonicalJson([incident_id, ts, outcome, end])) },
    });
  }
  return facts.map(finish) as FailureEvent[];
}

type Group = Pick<Span["payload"], "phase" | "capability" | "cause" | "known_failure_id"> & { repo: string | null };
interface Charges {
  group: Group;
  sources: Set<Span["source"]>;
  threads: Set<string>;
  costs: Map<string, number>;
  unknown: number;
}
interface Edge {
  at: number;
  delta: number;
  charges: Charges;
  primary: boolean;
  source: Span["source"];
}

function change<T>(counts: Map<T, number>, key: T, delta: number): void {
  const count = (counts.get(key) ?? 0) + delta;
  if (count) counts.set(key, count);
  else counts.delete(key);
}

function summary({ group, sources, threads, costs, unknown }: Charges) {
  // Nearest-rank P90 over affected threads with measured time, not over sweep fragments.
  const measured = Array.from(costs.values()).sort((a, b) => a - b);
  const owner = group.cause === "shared" || sources.size > 1 ? "shared" :
    sources.has("ci") ? "ci" : sources.has("sandbox") ? "sandbox" : "environment";
  return {
    ...group, owner, sources: [...sources].sort(), threads: threads.size, unknown_count: unknown,
    thread_ms: measured.reduce((sum, ms) => sum + ms, 0), p90_ms: measured[Math.ceil(measured.length * 0.9) - 1] ?? null,
  };
}

// Distinct snapshots of the same block can arrive in any order. An open observation
// is only a lower bound as of its own observation time, never as of the query clock.
const rank = { unknown: 0, pending: 1, recovered: 2, conflict: 3 };
type State = keyof typeof rank;
function evidence(span: Span): State {
  if (span.quality === "conflict") return "conflict";
  if (!span.payload.confirmed || !span.ts || span.time_quality !== "source") return "unknown";
  if (span.outcome === "recovered" && span.duration_ms !== null
    && Date.parse(span.ts) + span.duration_ms <= Date.parse(span.observed_at)) return "recovered";
  return span.outcome === "pending" ? "pending" : "unknown";
}

interface Snapshot { span: Span; state: State; group: Group }

// The fact key omits classification: even equal event IDs can have different groups.
function tieKey({ span, group }: Snapshot): string {
  return canonicalJson([span.event_id, group, span.source, span.ts, span.duration_ms]);
}

function preferred(a: Snapshot, b: Snapshot): boolean {
  if (a.state !== b.state) return rank[a.state] > rank[b.state];
  if (a.span.observed_at !== b.span.observed_at) return a.span.observed_at > b.span.observed_at;
  return tieKey(a) < tieKey(b);
}

function blocks(project: string, events: readonly TelemetryEvent[]) {
  const spans = new Map<string, Snapshot>();
  const conflicts = new Set<string>();
  for (const span of events) {
    if (span.project !== project || span.event !== "friction.span" || !span.thread_id) continue;
    const { incident_id, phase, capability, cause, known_failure_id } = span.payload;
    const key = canonicalJson([span.thread_id, incident_id]);
    const group = { repo: span.repo, phase, capability, cause, known_failure_id };
    const prior = spans.get(key), next = { span, state: evidence(span), group };
    if (prior?.state === "recovered" && next.state === "recovered"
      && (prior.span.ts !== span.ts || prior.span.duration_ms !== span.duration_ms
        || canonicalJson(prior.group) !== canonicalJson(group))) {
      conflicts.add(key);
    }
    if (!prior || preferred(next, prior)) spans.set(key, next);
  }
  // A conflict disqualifies the whole incident, without changing how later ties are ranked.
  for (const key of conflicts) spans.get(key)!.state = "conflict";
  return spans;
}

/** Input is one codec-validated observation window. Only an independently verified
 * primary incident can win a contested interval. Confirmation of blocking alone cannot. */
export function frictionBill(project: string, events: readonly TelemetryEvent[], options: {
  top?: number; primary?: ReadonlySet<string>;
} = {}) {
  const groups = new Map<string, Charges>();
  function charges(group: Group): Charges {
    const key = canonicalJson(group);
    let row = groups.get(key);
    if (!row) {
      row = { group, sources: new Set(), threads: new Set(), costs: new Map(), unknown: 0 };
      groups.set(key, row);
    }
    return row;
  }

  const incidents = blocks(project, events);
  let unknown_count = 0;
  const ongoing: { incident_id: string; thread_id: string; waited_ms: number }[] = [];
  const calendar: [number, number][] = [];
  const threads = new Map<string, Edge[]>();
  for (const { span, state, group } of incidents.values()) {
    const { incident_id } = span.payload;
    const thread_id = span.thread_id!, row = charges(group);
    row.threads.add(thread_id);
    row.sources.add(span.source);
    if (state === "unknown" || state === "conflict") {
      unknown_count++;
      row.unknown++;
      continue;
    }
    const start = Date.parse(span.ts!);
    if (state === "pending") {
      ongoing.push({ incident_id, thread_id, waited_ms: Date.parse(span.observed_at) - start });
      continue;
    }
    const end = start + span.duration_ms!;
    row.costs.set(thread_id, 0);
    calendar.push([start, end]);
    const edges = threads.get(thread_id) ?? [];
    const info = { charges: row, primary: options.primary?.has(incident_id) === true, source: span.source };
    edges.push({ ...info, at: start, delta: 1 }, { ...info, at: end, delta: -1 });
    threads.set(thread_id, edges);
  }

  let thread_ms = 0, shared_ms = 0;
  for (const [thread, edges] of threads) {
    // Counts keep nested intervals in the same group active until their final end.
    const active = new Map<Charges, number>(), primary = new Map<Charges, number>();
    const repos = new Map<string | null, number>(), sources = new Map<Span["source"], number>();
    let last = 0;
    for (const edge of edges.sort((a, b) => a.at - b.at)) {
      const elapsed = edge.at - last;
      if (elapsed > 0 && active.size) {
        const owners = primary.size === 1 ? primary : active;
        let row: Charges;
        if (owners.size === 1) row = owners.keys().next().value!;
        else {
          const repo = repos.size === 1 ? repos.keys().next().value! : null;
          row = charges({ repo, phase: "unknown", capability: "unknown", cause: "shared", known_failure_id: null });
          row.threads.add(thread);
          for (const source of sources.keys()) row.sources.add(source);
          shared_ms += elapsed;
        }
        row.costs.set(thread, (row.costs.get(thread) ?? 0) + elapsed);
        thread_ms += elapsed;
      }
      change(active, edge.charges, edge.delta);
      if (edge.primary) change(primary, edge.charges, edge.delta);
      change(repos, edge.charges.group.repo, edge.delta);
      change(sources, edge.source, edge.delta);
      last = edge.at;
    }
  }

  let calendar_ms = 0, until = -Infinity;
  for (const [start, end] of calendar.sort(([a], [b]) => a - b)) {
    calendar_ms += Math.max(0, end - Math.max(start, until));
    until = Math.max(until, end);
  }
  const top = [...groups.entries()].sort(([a], [b]) => a < b ? -1 : 1).map(([, row]) => summary(row))
    .sort((a, b) => b.thread_ms - a.thread_ms).slice(0, Math.max(0, options.top ?? 5));
  ongoing.sort((a, b) => a.incident_id.localeCompare(b.incident_id) || a.thread_id.localeCompare(b.thread_id));
  return { incidents: incidents.size, unknown_count, ongoing, thread_ms, calendar_ms, shared_ms, top };
}
