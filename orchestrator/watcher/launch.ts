// Host hints are optional. No codec compilation, file access or network work on the TP path.
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { now, readJson, readText, sha256 } from "../lib.ts";
import { released } from "../lifecycle-lock.ts";
import { bootstrapFile, promptFiles, type PromptRecord } from "../prompt-queue.ts";
import { readEvents, type TurnResult } from "../acp-client.ts";
import { assertDirectory, load } from "../thread-records.ts";
import { ROLES, threadRole } from "../thread-role.ts";
import { grantDrift } from "../worker-permissions.ts";
import type { Project } from "../project.ts";
import type { LaunchConfig, LaunchRecord, RuntimeRecord, ThreadRecord } from "../types.ts";
import type { CommonFields, TelemetryEvent, TelemetryFact } from "../telemetry/codec.ts";

type Restart = TelemetryFact<"thread.restarted">["payload"];
export type RestartReason = Exclude<Restart["reason"], "unknown">;
type RestartHint = { previous_launch: string; from_profile?: string; to_profile?: string; fresh: boolean; reason: RestartReason };
type TurnOutcome = "ok" | "failed" | "uncertain" | "cancelled";
type TurnHint = { event: "coordinator.turn"; launch_id: string; turn_id: string; sequence: number } & (
  | { stage: "begin" }
  | { stage: "end"; outcome: TurnOutcome; duration_ms?: number }
);
export type LaunchHint = { project: string; at_ms: number } & (
  | { event: "thread.recorded"; thread_id: string }
  | { event: "launch.observed"; launch_id: string; thread_id?: string; stage: "intent" | "confirmed" | "unconfirmed" | "opened" | "exited" }
  | { event: "thread.started"; launch_id: string; thread_id: string }
  | ({ event: "thread.restarted"; launch_id: string; thread_id: string } & RestartHint)
  | { event: "thread.prompted"; launch_id: string; thread_id: string }
  | TurnHint
);

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const reasons = new Set<Restart["reason"]>(["manual", "profile", "grant", "recover", "recheck", "resume_failed", "unknown"]);
const hintKeys: Record<LaunchHint["event"], string[]> = {
  "thread.recorded": ["thread_id"],
  "launch.observed": ["thread_id", "launch_id", "stage"],
  "thread.started": ["thread_id", "launch_id"],
  "thread.prompted": ["thread_id", "launch_id"],
  "thread.restarted": ["thread_id", "launch_id", "previous_launch", "from_profile", "to_profile", "fresh", "reason"],
  "coordinator.turn": ["launch_id", "turn_id", "stage", "sequence", "outcome", "duration_ms"],
};

function validHint(hint: LaunchHint): boolean {
  if (!hint || !Object.hasOwn(hintKeys, hint.event) || Object.entries(hint).some(([key, value]) =>
    typeof value === "object" || (!["event", "project", "at_ms"].includes(key) && !hintKeys[hint.event].includes(key)))) return false;
  if (typeof hint.project !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(hint.project) || !Number.isSafeInteger(hint.at_ms) || hint.at_ms < 0
    || ("launch_id" in hint && !uuid.test(hint.launch_id))
    || ("thread_id" in hint && hint.thread_id !== undefined && !/^t-[0-9]{4,12}$/.test(hint.thread_id))) return false;
  switch (hint.event) {
    case "thread.recorded": return !!hint.thread_id;
    case "thread.started":
    case "thread.prompted": return !!hint.thread_id && !!hint.launch_id;
    case "launch.observed": return !!hint.launch_id && ["intent", "confirmed", "unconfirmed", "opened", "exited"].includes(hint.stage);
    case "thread.restarted": return !!hint.thread_id && !!hint.launch_id && uuid.test(hint.previous_launch ?? "")
      && hint.previous_launch !== hint.launch_id && reasons.has(hint.reason) && typeof hint.fresh === "boolean"
      && [hint.from_profile, hint.to_profile].every(name => name === undefined || /^[a-z][a-z0-9_-]{0,47}$/i.test(name));
    case "coordinator.turn": return !!hint.launch_id && Number.isSafeInteger(hint.sequence) && hint.sequence > 0 && uuid.test(hint.turn_id)
      && ((hint.stage === "begin" && !("duration_ms" in hint) && !("outcome" in hint))
      || (hint.stage === "end" && ["ok", "failed", "cancelled", "uncertain"].includes(hint.outcome)
        && (hint.duration_ms === undefined || (Number.isSafeInteger(hint.duration_ms) && hint.duration_ms >= 0))));
    default: return false;
  }
}

// Match the shared sender's private-directory and endpoint checks, only after the lock stack unwinds.
function endpoint(path: string) {
  const dir = dirname(path), parent = lstatSync(dir), uid = process.getuid?.();
  if (resolve(path) !== path || !parent.isDirectory() || (parent.mode & 0o777) !== 0o700
    || parent.uid !== uid || realpathSync(dir) !== dir) return;
  const socket = lstatSync(path, { throwIfNoEntry: false });
  if (socket?.isSocket() && socket.uid === uid && socket.nlink === 1) return [socket.dev, socket.ino].join(":");
}

// One-way JSON lines. A short-lived CLI may exit before any of these reach the observer.
function sendHints(path: string, hints: LaunchHint[]): void {
  const target = endpoint(path);
  if (!target) return;
  const socket = new Socket();
  const timeout = setTimeout(() => socket.destroy(), 20).unref();
  socket.on("error", () => socket.destroy());
  socket.once("close", () => clearTimeout(timeout));
  socket.connect(path, () => {
    try {
      if (endpoint(path) !== target) return void socket.destroy();
      for (const hint of hints) {
        const line = JSON.stringify(hint) + "\n";
        if (Buffer.byteLength(line) <= 2048 && !socket.write(line)) break;
      }
      socket.end();
    } catch { socket.destroy(); }
  }).unref();
}

// The integration can inject the shared telemetry transport here. Only TP-owned scalar
// fields enter this queue. Even an injected sender runs after synchronous commit locks unwind.
export function createLaunchEmitter(path = process.env.TP_WATCHER_SOCKET, send = sendHints) {
  if (!path?.startsWith("/") || path.includes("\0") || Buffer.byteLength(path) > 103) return;
  const pending: LaunchHint[] = [];
  function flush() {
    const batch = pending.splice(0, 32);
    try { Promise.resolve(send(path!, batch)).catch(() => {}); } catch { /* lossy by design */ }
    if (pending.length) setImmediate(flush).unref();
  }
  return (hint: LaunchHint): void => {
    try {
      if (pending.length >= 128 || !validHint(hint)) return;
      // The transport accepts only present, typed scalars. Omit unavailable fields.
      const frame = Object.fromEntries(Object.entries(hint).filter(([, value]) => value !== undefined)) as LaunchHint;
      if (pending.push(frame) === 1) setImmediate(flush).unref();
    } catch { /* Observation must not affect a committed TP operation. */ }
  };
}

export const hintLaunch = createLaunchEmitter();
// dispatch strips previous before persisting launch.json. Keep only scalar context for the
// winning settle() in this process. A different process recovering the ID may lack this hint.
const pending = hintLaunch && new WeakMap<LaunchRecord, RestartHint | null>();
export function rememberLaunch(launch: LaunchRecord, restart: RestartHint | null): void {
  pending?.set(launch, restart);
}

export function hintConfirmation(project: string, launch: LaunchRecord, thread_id?: string): void {
  if (!hintLaunch) return;
  const at_ms = Date.now(), launch_id = launch.id;
  const restart = pending?.get(launch);
  if (thread_id && restart !== undefined) {
    if (restart) hintLaunch({ event: "thread.restarted", project, thread_id, launch_id, at_ms, ...restart });
    else hintLaunch({ event: "thread.started", project, thread_id, launch_id, at_ms });
  }
  hintLaunch({ event: "launch.observed", project, thread_id, launch_id, stage: "confirmed", at_ms });
}

interface ScanOptions {
  observedAt?: string;
  backfilled?: boolean;
  /** Already committed, codec-validated events for this observation window. */
  previous?: readonly TelemetryEvent[];
  hints?: readonly LaunchHint[];
  onGap?: () => void;
}

type Config = LaunchConfig & { binding?: { coordinator?: string; thread?: string; fingerprint?: string; request_id?: string } };
type Stage = TelemetryFact<"launch.observed">["payload"]["stage"];
type Fields = Omit<CommonFields, "event" | "event_id">;

function regular(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Invalid observation source");
  return true;
}

const json = <T>(path: string) => regular(path) ? readJson<T>(path) : null;
const iso = (ms: number | undefined) => ms !== undefined && Number.isSafeInteger(ms) && ms >= 0 && ms <= 253402300799999
  ? new Date(ms).toISOString() : null;

function matches(config: Config | null, id: string, project: string, thread?: ThreadRecord): config is Config {
  if (config?.id !== id || !config.binding) return false;
  const { coordinator, thread: owner, fingerprint, request_id } = config.binding;
  return thread ? owner === thread.id && !coordinator
    && (!fingerprint || fingerprint === thread.fingerprint) && (!request_id || request_id === thread.request_id)
    : coordinator === project && !owner;
}

function restartReason(project: Project, thread: ThreadRecord, previous: string | null, config: Config, switched: boolean): Restart["reason"] {
  if (!config.recheckCommit && (switched || config.reconfigure)) return "profile";
  const fallback = config.recheckCommit ? "recheck" : "unknown";
  if (!previous) return fallback;
  const directory = project.path(".state", "runs", previous);
  if (!lstatSync(directory, { throwIfNoEntry: false })) return fallback;
  assertDirectory(directory);
  const old = json<Config>(join(directory, "launch.json"));
  if (!matches(old, previous, project.slug, thread)) return fallback;
  if (config.recheckCommit && config.fresh_from?.launch === previous
    && json<RuntimeRecord>(join(directory, "runtime.json"))?.resume_failed === true) return "resume_failed";
  if (!config.recheckCommit && config.grant && old.grant && old.profile === config.profile
    && grantDrift(config.grant, old.grant).length) return "grant";
  return fallback;
}

// Read the final state again after observing a free lock, as runs.live does. A PID alone
// never confirms a launch. A legacy pane cannot be probed without contacting the frontend.
function runtimeAt(location: string, run: boolean, launch: LaunchRecord, backfilled: boolean) {
  const marker = join(location, "started");
  const pid = run && regular(marker) ? Number(readText(marker)) : undefined;
  const file = join(location, "runtime.json");
  let runtime = json<RuntimeRecord>(file);
  const stopped = !backfilled && !!pid && !runtime?.ended && released(location);
  if (stopped) runtime = json<RuntimeRecord>(file);
  const conflict = !!pid && [launch.pid, runtime?.pid].some(value => value !== undefined && value !== pid);
  return { runtime, conflict, gone: stopped && !runtime?.ended && launch.confirmed === true };
}

function* accepted(location: string, gap: () => void) {
  const dir = join(location, "sent");
  if (!lstatSync(dir, { throwIfNoEntry: false })) return;
  assertDirectory(dir);
  // sent wins over a leftover claim. Neither queue/ nor a transcript-projected claim is a receipt.
  for (const file of promptFiles(dir).sort()) {
    if (file === bootstrapFile) continue;
    try {
      const record = json<PromptRecord>(join(dir, file));
      const delivery_id = file.slice(0, -5);
      if (!record || !Number.isSafeInteger(record.at) || record.at < 0 || (record.state && record.state !== "accepted")
        || (record.steer !== undefined && typeof record.steer !== "boolean")
        || (record.key !== undefined && (typeof record.key !== "string" || sha256(record.key) !== delivery_id))) {
        gap();
        continue;
      }
      yield { delivery_id, at_ms: record.at, steer: record.steer ?? (record.state ? false : null), at: record.accepted_at, completed: record.completed?.at };
    } catch { gap(); }
  }
}

type Turn = {
  id: string; seq: number; at: string; cancelled?: boolean;
  reply?: { seq: number; at: string; outcome: TurnOutcome };
};

// A headless runner logs session/prompt once per real turn. It rewrites Antigravity's
// replacement reply to the original RPC ID, so a steering reply is never a turn boundary.
// The transcript itself has no turn UUID. Bind it via the live runner, retained begin or
// matching runner hint, never via a generated UUID, a session ID or a view.
function coordinatorTurns(location: string, runtime: RuntimeRecord | null, ended: boolean,
  hints: LaunchHint[], prior: TelemetryEvent[], gap: () => void) {
  const file = join(location, "events.jsonl");
  const stream = regular(file) ? readEvents(file) : [];
  const turns = new Map<string, Turn>();
  let active: Turn | undefined;
  for (const { seq, at, direction, message } of stream) {
    if (!Number.isSafeInteger(seq) || seq < 1) continue;
    const { id, method } = message;
    if (direction === "out" && method === "session/cancel" && active) active.cancelled = true;
    if (typeof id !== "string") continue;
    if (direction === "out" && method === "session/prompt") {
      active = { id, seq, at };
      turns.set(id, active);
    }
    const turn = turns.get(id);
    if (turn && direction === "in" && !method && (message.result || message.error)) {
      const stop = (message.result as TurnResult | undefined)?.stopReason;
      const outcome = turn.cancelled || stop === "cancelled" ? "cancelled" : message.error ? "failed" : stop === "end_turn" ? "ok" : "uncertain";
      turn.reply = { seq, at, outcome };
      if (active === turn) active = undefined;
    }
  }

  const observations = new Map<number, { id: string; end?: TurnHint & { stage: "end" } }>();
  for (const event of prior) {
    if (event.event !== "coordinator.turn" || event.payload.stage !== "begin" || event.payload.progress_seq === null) continue;
    observations.set(event.payload.progress_seq, { id: event.payload.turn_id });
  }
  if (active && runtime?.turn && uuid.test(runtime.turn)
    && json<RuntimeRecord>(join(location, "runtime.json"))?.turn === runtime.turn) {
    observations.set(active.seq, { id: runtime.turn });
  }
  // Only a complete prefix lets us match the runner's per-launch turn ordinal.
  // After rotation, require the live UUID or an already committed begin instead.
  const ordered = stream[0]?.seq === 1 ? [...turns.values()] : [];
  for (const hint of hints) {
    if (hint.event !== "coordinator.turn") continue;
    const turn = ordered[hint.sequence - 1];
    if (!turn) continue;
    const known = observations.get(turn.seq);
    if (known && known.id !== hint.turn_id) { gap(); continue; }
    observations.set(turn.seq, { id: hint.turn_id, end: hint.stage === "end" ? hint : known?.end });
  }
  const result = [];
  for (const turn of turns.values()) {
    const observation = observations.get(turn.seq);
    if (!observation) { gap(); continue; }
    const { id, end } = observation;
    const { reply } = turn;
    const duration = reply ? end?.duration_ms ?? (Date.parse(reply.at) - Date.parse(turn.at)) : null;
    result.push({ turn_id: id, seq: turn.seq, at: turn.at,
      end: reply ? { ...reply, duration: duration !== null && Number.isSafeInteger(duration) && duration >= 0 ? duration : null }
        : ended || (end && end.duration_ms === undefined) ? {
          seq: stream.at(-1)!.seq, at: null, duration: null,
          outcome: turn.cancelled || end?.outcome === "cancelled" ? "cancelled" as const : "uncertain" as const,
        } : null });
  }
  return result;
}

// No implicit cursor or writes. Pass the committed events back on the next scan to join
// transitions across launches. A frozen scan uses the same keys with its own cutoff.
export async function scanLaunches(project: Project, {
  observedAt = now(), backfilled = false, previous = [], hints = [], onGap = () => {},
}: ScanOptions = {}): Promise<TelemetryEvent[]> {
  const codec: typeof import("../telemetry/codec.ts") = await import("../telemetry/codec.ts");
  const { computeEventId, factKey, isUtc, threadPattern } = codec;
  if (!isUtc(observedAt)) throw new TypeError("Invalid observation time");
  const slug = project.slug;
  const received = hints.filter(h => validHint(h) && h.project === slug && h.at_ms <= Date.parse(observedAt));
  const result: TelemetryEvent[] = [];
  const seen = new Set<string>();
  const history = new Map<string | null, TelemetryEvent[]>();
  for (const event of previous) {
    if (event.project !== slug || seen.has(event.event_id)) continue;
    seen.add(event.event_id);
    const events = history.get(event.thread_id) ?? [];
    events.push(event);
    history.set(event.thread_id, events);
  }

  function add(fact: TelemetryFact) {
    const event_id = computeEventId(slug, fact.event, factKey(fact));
    if (seen.has(event_id)) return;
    const event = { ...fact, event_id };
    codec.validateEvent(event);
    seen.add(event_id);
    result.push(event);
  }

  assertDirectory(project.dir);
  assertDirectory(project.path(".state"));
  const { settings, profiles } = project.read();
  function registered(name: unknown, coordinator: boolean) {
    const allowed = coordinator ? settings.coordinator_profiles : settings.thread_profiles;
    return typeof name === "string" && profiles.has(name) && (!allowed.length || allowed.includes(name)) ? name : null;
  }
  function fields(thread: ThreadRecord | undefined, name: string | null, source: CommonFields["source"],
    launch?: LaunchRecord, config?: Config, runtime?: RuntimeRecord | null): Fields {
    const role = thread ? threadRole(thread) : "coordinator";
    const profile = registered(name, !thread);
    // A thread's mutable agent settings may now describe a different launch.
    const stored = source === "queue" || (source === "thread" && thread?.launch) ? undefined : thread?.agent_settings;
    const client = config?.profile ?? stored?.agent;
    const provider = client === "codex" || client === "claude" || client === "antigravity" ? client : null;
    const actual = runtime?.session_config?.model;
    const modelId = actual ?? config?.model ?? stored?.model;
    const model = modelId && /^[A-Za-z0-9][A-Za-z0-9._/\[\]-]{0,127}$/.test(modelId)
      && [...profiles.values()].some(p => registered(p.name, !thread) && p.agent === provider && p.model === modelId) ? modelId : null;
    const missing: CommonFields["missing"] = ["policy_version", "family"];
    if (!profile) missing.push("profile");
    if (!provider) missing.push("provider");
    if (!model) missing.push("model");
    return {
      schema_version: 1, project: slug, observed_at: observedAt, ts: null, time_quality: "unknown", backfilled, source,
      thread_id: thread?.id ?? null, launch_id: launch?.id ?? null, role,
      role_source: !thread ? "binding" : thread.role && ROLES.includes(thread.role) ? "explicit" : "inferred",
      profile, provider, model, family: null, policy_version: null, task_type: null, repo: null, pr: null,
      head_oid: null, issue: null, round: null, duration_ms: null, outcome: "unknown",
      quality: source === "pane" || !profile ? "partial" : (model && !actual) || (thread && !thread.role) ? "derived" : "exact",
      missing,
    };
  }

  function timed(base: Fields, at?: string | null, observed = false): Fields {
    if (isUtc(at) && at <= observedAt) return { ...base, ts: at, time_quality: "source" };
    const quality = base.quality === "conflict" ? "conflict" : "partial";
    if (observed && !backfilled) return { ...base, ts: observedAt, time_quality: "observed", quality };
    return { ...base, quality, missing: [...base.missing, "ts"] };
  }

  function receipts(location: string, thread: ThreadRecord, current?: Fields) {
    const unknown = fields(thread, null, "queue");
    unknown.missing.push("launch_id");
    for (const { at, completed, ...delivery } of accepted(location, onGap)) {
      // A receipt carried into a new launch can predate its intent. Do not attribute
      // an older delivery to today's profile when the original launch is unknown.
      const intent = thread.launch?.at;
      const carried = isUtc(at) && isUtc(intent) && at < intent;
      const prompt = timed(current && !carried ? current : unknown, at);
      const elapsed = isUtc(at) && isUtc(completed) && completed <= observedAt ? Date.parse(completed) - Date.parse(at) : -1;
      add({ ...prompt, thread_id: thread.id, role: threadRole(thread), event: "thread.prompted", source: "queue", outcome: "accepted",
        duration_ms: elapsed >= 0 ? elapsed : null, payload: { ...delivery, purpose: "unknown", review_id: null } });
    }
  }

  function observeTurns(location: string, launch_id: string, base: Fields, runtime: RuntimeRecord | null,
    terminal: boolean, signals: LaunchHint[]) {
    const known = (history.get(null) ?? []).filter(e => e.launch_id === launch_id && e.event === "coordinator.turn");
    const turns = coordinatorTurns(location, runtime, terminal, signals, known, onGap);
    const owner = { thread_id: null, role: "coordinator", launch_id } as const;
    for (const { turn_id, seq, at, end } of turns) {
      add({ ...timed(base, at), ...owner, event: "coordinator.turn", outcome: "pending",
        payload: { turn_id, stage: "begin", progress_seq: seq } });
      if (end) {
        const finish = timed(base, end.at);
        if (end.duration === null) finish.missing = [...finish.missing, "duration_ms"];
        add({ ...finish, ...owner, event: "coordinator.turn", outcome: end.outcome, duration_ms: end.duration,
          payload: { turn_id, stage: "end", progress_seq: end.seq } });
      }
    }
    // A transcript can rotate after a begin was committed. Never invent an end
    // time or use the launch's last write as that turn's duration.
    if (terminal) for (const event of known) {
      if (event.event !== "coordinator.turn" || event.payload.stage !== "begin") continue;
      const finish = timed(base);
      finish.missing.push("duration_ms");
      add({ ...finish, ...owner, event: "coordinator.turn", outcome: "uncertain",
        payload: { turn_id: event.payload.turn_id, stage: "end", progress_seq: event.payload.progress_seq } });
    }
  }

  function scan(launch: LaunchRecord, name: string | undefined, thread?: ThreadRecord) {
    if (!uuid.test(launch.id)) { onGap(); return; }
    const launch_id = launch.id;
    const run = launch.ui === "run";
    const executor = run ? "run" : "pane";
    const location = project.path(".state", run ? "runs" : "panes", launch_id);
    const prior = history.get(thread?.id ?? null) ?? [];
    const signals = received.filter(h => "launch_id" in h && h.launch_id === launch_id
      && ("thread_id" in h ? h.thread_id : undefined) === thread?.id);
    const exists = lstatSync(location, { throwIfNoEntry: false });
    if (exists) assertDirectory(location);
    const config = exists ? json<Config>(join(location, "launch.json")) : null;
    // Older panes predate binding. Their owner's exact launch ID still identifies
    // receipts, but does not establish the initial confirmation chain.
    const legacy = !run && config?.id === launch_id && !config.binding;
    const bound = (legacy || matches(config, launch_id, slug, thread)) && (run ? config.executor === "run" : config.executor !== "run");
    const { runtime, conflict, gone } = bound ? runtimeAt(location, run, launch, backfilled) : { runtime: null, conflict: false, gone: false };
    const base = fields(thread, name ?? null, executor, launch, bound ? config : undefined, runtime);
    const confirmed = bound && !conflict && launch.confirmed === true;
    const signalTime = (stage: Stage) => iso(signals.find(h => h.event === "launch.observed" && h.stage === stage)?.at_ms);
    function stage(stage: Stage, outcome: CommonFields["outcome"], at?: string | null, planned: boolean | null = null) {
      add({ ...timed(base, at, true), event: "launch.observed", launch_id, outcome, payload: { executor, stage, planned } });
    }

    // Re-read the owner after the run snapshot. A late hint can never acknowledge an
    // orphaned intent, a replaced launch or a different thread's binding.
    const current = thread ? load(project, thread.id).launch : project.coordinator()?.launch;
    if (current?.id !== launch_id || current.confirmed !== launch.confirmed) { onGap(); return; }
    if (!bound || conflict) {
      base.quality = conflict || config ? "conflict" : "partial";
      stage("unconfirmed", "uncertain");
      onGap();
      return;
    }
    stage("intent", "pending", launch.at);
    const ack = signalTime("confirmed") ?? iso(signals.find(h => h.event === "thread.started" || h.event === "thread.restarted")?.at_ms);
    if (confirmed) stage("confirmed", "ok", ack);
    else stage("unconfirmed", "uncertain", signalTime("unconfirmed"));
    if (runtime?.opened === true) stage("opened", confirmed ? "ok" : "uncertain", signalTime("opened"));
    if (runtime?.ended === true) {
      const planned = regular(join(location, "shutdown-accepted.json")) || regular(join(location, "shutdown.json"));
      stage("exited", !confirmed ? "uncertain" : runtime.state === "error" ? "failed" : "ok", runtime.at, planned || null);
    } else if (gone) stage("gone", "uncertain");

    if (!thread) {
      if (!run) return;
      observeTurns(location, launch_id, base, runtime, gone || runtime?.ended === true, signals);
      return;
    }

    const thread_id = thread.id, role = threadRole(thread);
    const starts = prior.filter(e => e.event === "thread.started" || e.event === "thread.restarted");
    if (confirmed && !legacy && !starts.some(e => e.launch_id === launch_id)) {
      const start = { ...timed(base, ack, true), thread_id, launch_id, role, outcome: "ok" } as const;
      const hint = signals.find(h => h.event === "thread.restarted");
      const before = prior.filter(e => e.event === "launch.observed" && e.payload.stage === "intent"
        && e.launch_id !== launch_id && e.time_quality === "source" && e.ts && launch.at && e.ts < launch.at)
        .sort((a, b) => b.ts!.localeCompare(a.ts!))[0];
      const freshFrom = config.fresh_from?.launch ?? launch.fresh_from?.launch;
      const previous_launch = hint?.previous_launch ?? freshFrom ?? before?.launch_id ?? null;
      if (previous_launch === launch_id || (previous_launch && !uuid.test(previous_launch))) { onGap(); return; }
      if (previous_launch || config.resume || config.recheckCommit || config.reconfigure) {
        const from_profile = registered(hint?.from_profile ?? (before?.launch_id === previous_launch ? before?.profile : null), false);
        const to_profile = base.profile;
        const fresh = typeof hint?.fresh === "boolean" ? hint.fresh : freshFrom ? true : config.resume ? false : null;
        const switched = !!from_profile && !!to_profile && from_profile !== to_profile;
        const reason = hint?.reason ?? restartReason(project, thread, previous_launch, config, switched);
        add({ ...start, event: "thread.restarted", quality: hint ? start.quality : "partial",
          payload: { previous_launch, from_profile, to_profile, fresh, reason } });
      } else if (!starts.length && (isUtc(launch.at) || ack)) {
        add({ ...start, event: "thread.started", payload: { executor } });
      } else onGap();
    }
    receipts(location, thread, base);
  }

  const directory = project.path("threads");
  assertDirectory(directory);
  for (const file of readdirSync(directory).sort()) {
    const id = file.slice(0, -5);
    if (!file.endsWith(".json") || !threadPattern.test(id)) continue;
    try {
      const thread = load(project, id);
      const kind = ["tab", "worktree", "checkout"].includes(thread.kind) ? thread.kind : "unknown";
      const base = fields(thread, thread.launch ? null : thread.profile ?? null, "thread");
      add({ ...timed(base, thread.created), thread_id: id, event: "thread.recorded", outcome: "ok", payload: { kind } });
      if (thread.launch) scan(thread.launch, thread.profile, thread);
    } catch { onGap(); }
  }
  // A fresh launch does not carry the old queue. During backfill an older bound
  // run can still prove acceptance, but its PID cannot prove an acknowledgement.
  const runs = project.path(".state", "runs");
  if (backfilled && lstatSync(runs, { throwIfNoEntry: false })) {
    assertDirectory(runs);
    for (const id of readdirSync(runs).sort()) {
      if (!uuid.test(id)) continue;
      try {
        const location = join(runs, id);
        assertDirectory(location);
        const config = json<Config>(join(location, "launch.json"));
        const owner = config?.binding?.thread;
        if (!owner || !threadPattern.test(owner) || config.executor !== "run") continue;
        const thread = load(project, owner);
        if (thread.launch?.id !== id && matches(config, id, slug, thread)) receipts(location, thread);
      } catch { onGap(); }
    }
  }
  try {
    const coordinator = regular(project.path(".state", "coordinator.json")) && project.coordinator();
    if (coordinator && coordinator.launch) {
      scan(coordinator.launch, coordinator.profile);
      // A coordinator may have been replaced between polls. Finish only previously
      // observed turns, using their original launch and its own retained replies.
      const replaced = new Set<string>();
      for (const e of history.get(null) ?? []) {
        if (e.event !== "coordinator.turn" || e.payload.stage !== "begin" || e.launch_id === coordinator.launch.id) continue;
        if (!seen.has(computeEventId(slug, e.event, [e.launch_id, e.payload.turn_id, "end"]))) replaced.add(e.launch_id);
      }
      for (const id of replaced) {
        const location = join(runs, id);
        assertDirectory(location);
        const config = json<Config>(join(location, "launch.json"));
        if (!matches(config, id, slug) || config.executor !== "run") continue;
        observeTurns(location, id, fields(undefined, null, "run", { id }, config), null, true, []);
      }
    }
  } catch { onGap(); }
  return result;
}
