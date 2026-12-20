import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import type { SessionUpdate } from "../acp-client.ts";
import * as interactions from "../interactions.ts";
import { sha256, validateSlug } from "../lib.ts";
import { LifecycleBusy, withLifecycleLock } from "../lifecycle-lock.ts";
import { Project, rootOf, SCHEMA_VERSION } from "../project.ts";
import { promptFiles, type PromptRecord } from "../prompt-queue.ts";
import * as runs from "../runs.ts";
import { isUtc, type TelemetryEvent } from "../telemetry/codec.ts";
import { startHintServer, type Hint } from "../telemetry/emit.ts";
import { identity, readOnline, regular } from "../telemetry/segments.ts";
import { Capacity, withTelemetryStore } from "../telemetry/store.ts";
import { assertDirectory, list, pathExists } from "../thread-records.ts";
import { status as tickerStatus, type TickerRecord, type TickerState } from "../ticker.ts";
import type { CoordinatorRecord, LaunchRecord, RuntimeRecord } from "../types.ts";
import { checkGovernance, type GovernanceAlert } from "./governance.ts";
import { checkedEvent, HealthFiles, observation, type Health } from "./health.ts";
import { scanInbox, sourceJson, type InboxCursor } from "./inbox.ts";
import { grants, observeProject, type ObservationState } from "./index.ts";
import { notifyDecision } from "./notify/index.ts";
import { scanLaunches, type LaunchHint } from "./launch.ts";

const minute = 60_000;
type Rule = "W01" | "W02" | "W09";
type Subject = "coordinator" | "inbox" | "ticker" | "source";
type Alert = TelemetryEvent<"watcher.alert">;
type Severity = "warning" | "critical";

interface Coordinator {
  launch: string;
  state: "starting" | "working" | "blocked" | "idle" | "exited" | "stopped" | "unknown";
  turn?: string;
  transport: number;
  progress: number;
  completed: number;
  pending: number;
  deadline?: number;
}

interface Ticker {
  live: boolean;
  heartbeat?: number;
  poll?: number;
}

export interface Snapshot {
  project: string;
  coordinator: Coordinator | null;
  ticker: Ticker | null; // null means this project does not expect a running ticker.
  active: number;
  unseen: number[]; // creation times, never the original item IDs
  maintenance?: boolean;
  mute?: boolean;
  sourceError?: boolean;
  suspended?: boolean;
}

interface Incident {
  rule: Rule;
  subject: Subject;
  subject_id: string;
  phase: "normal" | "candidate" | "open" | "escalated" | "recovered";
  episode: number;
  hits: number;
  urgent: number;
  clear: number;
  last_card?: number;
}

interface Card {
  rule: Rule;
  subject: Subject;
  alert_key: string;
  episode: number;
  severity: Severity;
  affected: number;
  due: boolean;
}

export interface WatchState {
  project: string;
  at: number;
  coordinator: Coordinator | null;
  last_progress: number;
  last_transport: number;
  ticker: Ticker | null;
  ticker_since: number;
  exited_since?: number;
  error_since?: number;
  incidents: Record<string, Incident>;
  cards: Card[];
}

const active = (i: Incident) => i.phase === "open" || i.phase === "escalated";
const samples = (rule: Rule) => rule === "W02" ? 2 : 3;

// Rule clocks count measured time, never a historical runtime timestamp or a sleeping host.
// The only exception is W02, whose age is a property of an extant, dated inbox item.
export function evaluate(previous: WatchState | undefined, snapshot: Snapshot, now: number) {
  const { project, coordinator, ticker, unseen } = snapshot;
  if (previous?.project !== project) previous = undefined;
  const delta = previous ? now - previous.at : 0;
  const reset = !!snapshot.suspended || delta < 0 || delta > 90_000;
  const missing = !!snapshot.sourceError;
  const freeze = reset || missing || previous?.error_since !== undefined;
  const since = (time?: number) => time === undefined ? now : freeze ? time + delta : time;
  const prior = previous?.coordinator;
  const sameLaunch = !!coordinator && coordinator.launch === prior?.launch;
  const sameTurn = sameLaunch && coordinator.turn === prior.turn && coordinator.state === prior.state;
  const progress = !sameTurn || coordinator.progress > prior.progress
    || coordinator.completed > prior.completed || coordinator.pending < prior.pending;
  const transport = !sameTurn || coordinator.transport > prior.transport;
  const oldTicker = previous?.ticker;
  // A missed hint followed by a replay of the same hint is still one observation.
  const observedTicker = ticker && { ...ticker };
  let renewed = true;
  if (observedTicker && oldTicker && ticker.live === oldTicker.live) {
    for (const field of ["heartbeat", "poll"] as const) {
      const last = oldTicker[field], current = observedTicker[field];
      if (last !== undefined && (current === undefined || current < last)) observedTicker[field] = last;
    }
    renewed = observedTicker.heartbeat !== oldTicker.heartbeat || observedTicker.poll !== oldTicker.poll;
  }
  const exit = previous?.exited_since;
  const next: WatchState = {
    project, at: now,
    coordinator: missing ? prior ?? null : coordinator && { ...coordinator },
    ticker: missing ? oldTicker ?? null : observedTicker,
    last_progress: !missing && progress ? now : since(previous?.last_progress),
    last_transport: !missing && transport ? now : since(previous?.last_transport),
    ticker_since: !missing && renewed ? now : since(previous?.ticker_since),
    exited_since: missing ? (exit === undefined ? undefined : since(exit))
      : coordinator?.state === "exited" ? since(sameLaunch ? exit : undefined) : undefined,
    error_since: missing ? (reset ? since(previous?.error_since) : previous?.error_since ?? now) : undefined,
    incidents: {}, cards: [],
  };
  const alerts: Alert[] = [];
  const levels = new Map<string, Severity>();
  function condition(rule: Rule, subject: Subject, scope: string, urgent: boolean) {
    const key = sha256(JSON.stringify([project, rule, subject, scope]));
    levels.set(key, urgent ? "critical" : "warning");
    next.incidents[key] = {
      rule, subject, subject_id: sha256(JSON.stringify([project, subject, scope])),
      phase: "normal", episode: 0, hits: 0, urgent: 0, clear: 0,
    };
  }

  if (coordinator?.state === "working" && coordinator.turn
    && (coordinator.deadline === undefined || now >= coordinator.deadline + 2 * minute)) {
    const stalled = now - next.last_progress, both = Math.min(stalled, now - next.last_transport);
    if (both >= 12 * minute || stalled >= 30 * minute) {
      condition("W01", "coordinator", coordinator.launch, both >= 25 * minute || stalled >= 45 * minute);
    }
  }
  const old = (minutes: number) => unseen.filter(created => now - created >= minutes * minute).length;
  if (old(10) || old(5) >= 5) condition("W02", "inbox", "project", old(30) > 0 || old(15) >= 10);
  const critical = (since: number) => snapshot.active > 0 && now - since >= 15 * minute;
  if (ticker && now - next.ticker_since >= (ticker.live ? 8 : 3) * minute) {
    condition("W09", "ticker", "project", critical(next.ticker_since));
  }
  if (coordinator && next.exited_since !== undefined && now - next.exited_since >= 3 * minute) {
    condition("W09", "coordinator", coordinator.launch, critical(next.exited_since));
  }
  if (next.error_since !== undefined && now - next.error_since >= 2 * minute) condition("W09", "source", "project", false);

  // Missing evidence cannot close an existing incident. Debounce warning, escalation
  // and recovery separately. An already critical first observation opens just once.
  for (const [key, prior] of Object.entries(previous?.incidents ?? {})) next.incidents[key] = { ...prior };
  for (const [key, incident] of Object.entries(next.incidents)) {
    const { rule, subject, subject_id } = incident;
    const frozen = (missing && subject !== "source") || (coordinator?.state === "unknown" && subject === "coordinator");
    if (reset || frozen || snapshot.maintenance) incident.hits = incident.urgent = incident.clear = 0;
    if (frozen || snapshot.maintenance) continue;
    const severity = levels.get(key), threshold = samples(rule);
    function emit(transition: Alert["payload"]["transition"], severity: Alert["payload"]["severity"]) {
      alerts.push(checkedEvent<"watcher.alert">({
        ...observation(project, new Date(now).toISOString(), "watcher"), event: "watcher.alert", backfilled: false,
        outcome: transition === "recover" ? "recovered" : transition === "escalate" ? "escalated" : "open",
        payload: { alert_key: key, rule, subject_id, episode: incident.episode, severity, transition, channels: ["local"] },
      }));
    }
    if (!severity) {
      incident.hits = incident.urgent = 0;
      if (active(incident)) {
        if (++incident.clear >= 2) {
          incident.phase = "recovered";
          emit("recover", "info");
        }
      } else if (!incident.episode) delete next.incidents[key];
      else incident.phase = "recovered";
      continue;
    }
    incident.clear = 0;
    incident.hits = Math.min(threshold, incident.hits + 1);
    incident.urgent = severity === "critical" ? Math.min(threshold, incident.urgent + 1) : 0;
    if (!active(incident)) {
      incident.phase = "candidate";
      if (incident.hits < threshold) continue;
      incident.episode++;
      incident.phase = incident.urgent === threshold ? "escalated" : "open";
      emit("open", incident.phase === "escalated" ? "critical" : "warning");
    } else if (incident.phase === "open" && incident.urgent === threshold) {
      incident.phase = "escalated";
      emit("escalate", "critical");
    }
  }

  // The ledger preserves independent transitions. The local card joins backlog with
  // its stalled/exited coordinator, while unrelated ticker and source faults stay separate.
  const cards = new Map<string, Card>();
  for (const [key, i] of Object.entries(next.incidents)) {
    if (!active(i) || (missing && i.subject !== "source")) continue;
    const group = i.subject === "inbox" ? "coordinator" : i.subject;
    const severity = i.phase === "escalated" ? "critical" : "warning";
    const current = cards.get(group);
    const affected = (current?.affected ?? 0) + (i.rule === "W02" ? unseen.length : 1);
    if (!current || (severity === "critical" && current.severity !== severity)
      || (current.severity === severity && current.rule === "W02")) {
      cards.set(group, { rule: i.rule, subject: i.subject, alert_key: key, episode: i.episode, severity, affected, due: false });
    } else current.affected = affected;
  }
  for (const card of cards.values()) {
    const i = next.incidents[card.alert_key];
    const raised = alerts.some(e => e.payload.alert_key === card.alert_key && e.payload.transition === "escalate");
    card.due = !snapshot.maintenance && !snapshot.mute && i.hits >= samples(i.rule)
      && (raised || i.last_card === undefined || now - i.last_card >= 30 * minute);
    if (card.due) i.last_card = now;
    next.cards.push(card);
  }
  return { next, alerts };
}

function registered(root: string, slug: string) {
  validateSlug(slug);
  const dir = join(root, slug);
  assertDirectory(dir);
  assertDirectory(join(dir, ".state"));
  regular(lstatSync(join(dir, ".state", "project.json")), false);
  const project = Project.open(root, slug);
  const state = project.state();
  const status = state.schemaVersion === SCHEMA_VERSION && ["active", "paused", "archived"].includes(state.status ?? "")
    ? state.status! : "unsupported";
  return { project, status, id: identity(lstatSync(dir)) };
}

// Read the owner and its immutable launch binding on both sides of the observation.
// The digest stays in the sampler and contains no prompt, session or command.
function owners(project: Project) {
  const launch = sourceJson<CoordinatorRecord>(project.path(".state", "coordinator.json"))?.launch;
  const threads = list(project);
  let bound = true;
  if (launch && !runs.runIdPattern.test(launch.id)) throw new Error("无法核对协调者启动记录");
  if (runs.owns(launch) && launch.confirmed) {
    const config = sourceJson<{ id: string; executor: string; binding?: { coordinator?: string; thread?: string } }>(
      runs.runPath(project, launch.id, "launch.json"));
    bound = config?.id === launch.id && config.executor === "run"
      && config.binding?.coordinator === project.slug && !config.binding.thread;
  }
  const owner = (l?: LaunchRecord | null) => l && [l.id, l.ui, l.pid, l.confirmed];
  const stamp = sha256(JSON.stringify([bound, owner(launch), threads.map(t =>
    [t.id, owner(t.launch), t.status, t.report_hash, t.acked_report_hash, t.state_sequence, t.pr, t.pr_sequence,
      t.pr_summary?.head_oid, t.pr_summary?.state, t.reviewed_pr, t.role, t.origin, t.repo, t.last_group])]));
  return { launch, threads, stamp, bound };
}

function coordinatorSample(project: Project, launch: LaunchRecord | null | undefined, now: number): Coordinator | null {
  if (!launch) return null;
  const sample: Coordinator = { launch: launch.id, state: "unknown", transport: 0, progress: 0, completed: 0, pending: 0 };
  // No legacy pane probe. An unconfirmed intent or a PID cannot prove liveness.
  if (!runs.owns(launch) || !launch.confirmed) return sample;
  const dir = runs.runPath(project, launch.id);
  assertDirectory(dir);
  const live = runs.live(project, launch);
  if (live.state === "uncertain" || !live.pid || (launch.pid && live.pid !== launch.pid)) throw new Error("协调者状态无法核实");
  if (live.stopping || pathExists(join(dir, "shutdown.json")) || pathExists(join(dir, "shutdown-accepted.json"))) {
    return { ...sample, state: "stopped" };
  }
  if (live.ended) return { ...sample, state: "exited" };
  // runs.live also reports "working" for an idle runner with a queued delivery.
  const runtime = sourceJson<RuntimeRecord>(join(dir, "runtime.json"));
  if (!runtime || (runtime.pid && live.pid !== runtime.pid) || runtime.ended) throw new Error("运行记录不完整");
  if (runtime.state === "idle" || runtime.state === "starting") return { ...sample, state: runtime.state };
  if (runtime.state !== "working" && runtime.state !== "blocked") throw new Error("运行状态未知");
  if (!runtime.turn || !runs.runIdPattern.test(runtime.turn)) return sample;
  sample.state = runtime.state;
  sample.turn = runtime.turn;
  const folder = join(dir, "interactions");
  if (pathExists(folder)) assertDirectory(folder);
  sample.pending = interactions.list(dir).filter(r => r.state === "pending" && interactions.methods.has(r.method)
    && (!r.turn || r.turn === runtime.turn)).length;
  const sent = join(dir, "sent");
  if (pathExists(sent)) assertDirectory(sent);
  for (const file of promptFiles(sent)) {
    const delivery = sourceJson<PromptRecord>(join(sent, file));
    if (delivery?.completed && isUtc(delivery.completed.at) && Date.parse(delivery.completed.at) <= now) sample.completed++;
  }
  // Only monotonic frame numbers leave this block. Repeated updates to the same
  // tool phase and ordinary transcript chunks are transport, not business progress.
  const phases = new Map<string, string>(), deadlines = new Map<string, number>();
  const file = join(dir, "events.jsonl");
  if (pathExists(file)) regular(lstatSync(file), false);
  const { events } = runs.events(project, launch);
  if (!events.length && runtime.state === "working") throw new Error("没有可核对的回合记录");
  for (const { seq, direction, message } of events) {
    if (!Number.isSafeInteger(seq) || seq <= sample.transport) throw new Error("传输序号异常");
    sample.transport = seq;
    if (direction === "out" && message.method === "session/prompt") {
      phases.clear();
      deadlines.clear();
      sample.progress = seq;
    }
    if (direction !== "in" || !message.method) continue;
    if (interactions.methods.has(message.method) && message.id !== undefined) sample.progress = seq;
    if (message.method !== "session/update") continue;
    const update = (message.params as SessionUpdate | undefined)?.update;
    if (!update || (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update")) continue;
    const id = update.toolCallId, phase = update.status ?? (update.sessionUpdate === "tool_call" ? "pending" : undefined);
    if (typeof id !== "string" || !id || typeof phase !== "string"
      || !["pending", "in_progress", "completed", "failed"].includes(phase) || phases.get(id) === phase) continue;
    phases.set(id, phase);
    sample.progress = seq;
    if (phase === "completed" || phase === "failed") deadlines.delete(id);
    else if (isUtc(update.deadline_at)) deadlines.set(id, Date.parse(update.deadline_at));
  }
  for (const at of deadlines.values()) sample.deadline = Math.max(sample.deadline ?? 0, at);
  return sample;
}

interface Request {
  root: string;
  slug: string;
  now: number;
  cursor: InboxCursor;
  hints: Hint[];
  expectTicker?: boolean;
  hadCoordinator: boolean;
  previous?: TelemetryEvent[];
  state?: ObservationState;
  key: string;
  suspended: boolean;
  maintenance?: boolean;
}

function tickerSample(project: Project, request: Request): Ticker | null {
  const { expectTicker, now, hints } = request;
  if (expectTicker === false) return null;
  const path = join(project.root, ".ticker.json");
  if (!pathExists(path)) return expectTicker ? { live: false } : null;
  const registration = sourceJson<TickerRecord>(path);
  if (!registration || !Number.isSafeInteger(registration.pid) || registration.pid <= 0
    || !registration.token || !isUtc(registration.started)) throw new Error("轮询服务登记不完整");
  const record = tickerStatus(project.root);
  if (!record) return { live: false };
  const state = project.path(".state", "ticker.json");
  const poll = sourceJson<TickerState>(state)?.last_pr_poll;
  if (!isUtc(poll) || Date.parse(poll) > now) throw new Error("无法核对最近轮询");
  // A ticker hint is optional. Require both the live instance and a corresponding
  // committed project state update. File mtime alone never proves a successful tick.
  const modified = lstatSync(state).mtimeMs;
  let heartbeat: number | undefined;
  for (const h of hints) {
    if (h.event === "ticker.tick" && h.at_ms !== undefined && h.at_ms <= now && h.at_ms >= Date.parse(record.started)
      && Math.abs(modified - h.at_ms) <= 3000) heartbeat = Math.max(heartbeat ?? 0, h.at_ms);
  }
  return { live: true, poll: Date.parse(poll), heartbeat };
}

async function collect(request: Request) {
  const { root, slug, now, hints, cursor } = request;
  const { project, status, id } = registered(root, slug);
  if (status !== "active") return;
  const first = owners(project);
  if (!first.bound || (request.hadCoordinator && !first.launch)) throw new Error("无法核对协调者归属");
  const coordinator = coordinatorSample(project, first.launch, now);
  const ticker = tickerSample(project, request);
  const inbox = scanInbox(project, now, cursor, first.threads);
  const { mute } = project.read().settings;
  const previous = request.previous ?? [];
  if (!request.previous) readOnline(project, event => {
    if (event.event.startsWith("thread.") || event.event === "coordinator.turn" || event.event === "launch.observed" || event.event === "change.observed") previous.push(event);
  });
  let gaps = 0;
  // E03 validates each scalar hint against its on-disk owner and receipt before use.
  const launches = await scanLaunches(project, {
    observedAt: new Date(now).toISOString(), previous, hints: hints as LaunchHint[], onGap: () => gaps++,
  });
  const poll = sourceJson<TickerState>(project.path(".state", "ticker.json"))?.last_pr_poll;
  const observation = await observeProject(project, { ...request, previous, poll, launches, threads: first.threads });
  gaps += observation.gaps;
  const active = first.threads.filter(t => t.status !== "resolved" && t.status !== "deferred").length;
  if (owners(project).stamp !== first.stamp) return;
  return { id, snapshot: { project: slug, coordinator, ticker, unseen: inbox.unseen, active, mute },
    inbox, launches, observation, previous: request.previous ? undefined : previous, gaps };
}

type Sample = Awaited<ReturnType<typeof collect>>;

// Synchronous TP readers include ps and read-only lock probes. Give each scan a
// separate execution context, no inherited lifecycle lock and a hard time budget.
const sampler = "tp-watcher-sample";
const governanceSampler = "tp-watcher-governance";
if (!isMainThread && workerData?.kind === sampler) {
  collect(workerData.request).then(result => parentPort!.postMessage({ result }), () => parentPort!.postMessage({ error: true }));
}
if (!isMainThread && workerData?.kind === governanceSampler) {
  try {
    const { project, status, id } = registered(workerData.root, workerData.slug);
    const result = status === "active" ? { id, alerts: checkGovernance(project) } : undefined;
    parentPort!.postMessage({ result });
  } catch { parentPort!.postMessage({ error: true }); }
}

function sampleWorker<T>(input: { kind: string }): Promise<T> {
  const worker = new Worker(new URL(import.meta.url), { workerData: input });
  return new Promise<T>((resolve, reject) => {
    const fail = () => reject(new Error("无法完成本轮监护采样"));
    const timer = setTimeout(fail, 3000);
    worker.once("message", message => message.error ? fail() : resolve(message.result));
    worker.once("error", fail);
    worker.once("exit", () => { clearTimeout(timer); fail(); });
  }).finally(() => worker.terminate());
}

function sample(request: Request): Promise<Sample> {
  const input = { kind: sampler, request };
  return sampleWorker<Sample>(input);
}

async function syncGovernance(files: HealthFiles, root: string, slug: string, checkedAt: string) {
  try {
    const input = { kind: governanceSampler, root, slug };
    const result = await sampleWorker<{ id: string; alerts: GovernanceAlert[] } | undefined>(input);
    const current = registered(root, slug);
    if (result && current.status === "active" && current.id === result.id) {
      files.publishGovernance(slug, checkedAt, result.alerts);
    }
  } catch {
    // This snapshot is local diagnostic data. Dashboard and doctor always check
    // the source files, even when Watcher cannot refresh its own snapshot.
  }
}

interface Checkpoint {
  watch?: WatchState;
  observation?: ObservationState;
  inbox: InboxCursor;
  pending: Alert[];
  health: Health;
}

interface Monitor {
  checkpoint?: Checkpoint;
  history?: TelemetryEvent[];
  status?: string;
  hints: Hint[];
  dropped: number;
  fault?: string;
  observed?: Set<string>;
}

export interface DaemonOptions {
  root: string;
  projects: string[];
  once?: boolean;
  signal?: AbortSignal;
  intervalMs?: number;
  now?: () => number;
  expectTicker?: boolean;
  maintenance?: boolean;
}

function empty(at: string): Health {
  return { heartbeat_at: at, last_ok: null, gaps: 0, bad_lines: 0, dropped_known: 0 };
}

// E02 caches a writer until the store closes and close() performs a final flush.
// Limit that lifetime to a synchronous commit under the outer, reentrant daemon.lock.
// Thus no timer, queued batch or shutdown flush can outlive an active registration.
async function commit(capacity: Capacity, root: string, slug: string, events: TelemetryEvent[], health: Health) {
  return withTelemetryStore(root, store => {
    const writer = store(slug);
    for (const event of events) {
      // A cold scan can discover more than one FIFO of retained receipts.
      if (writer.health.queued >= 128 && !writer.flush()) break;
      writer.enqueue(event);
    }
    const ok = writer.flush();
    const result = writer.health;
    health.gaps += result.gaps;
    health.dropped_known += result.dropped_known;
    health.bad_lines = result.bad_lines;
    if (!ok || result.dropped_known) throw Object.assign(new Error("事件写入中断"), { code: result.fault });
  }, capacity);
}

function reason(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "state_budget" || code === "low_space" || code === "root_budget" ? code : "io";
}

async function cycle(files: HealthFiles, capacity: Capacity, options: DaemonOptions, slug: string, monitor: Monitor,
  now: number, suspended: boolean, deliveries: Promise<void>[]) {
  const { root, maintenance } = options, at = new Date(now).toISOString();
  monitor.fault = undefined;
  const before = registered(root, slug);
  const resume = monitor.status !== undefined && monitor.status !== "active";
  if (before.status !== "active") {
    if (monitor.status !== before.status) {
      files.publish(slug, { ...empty(at), status: before.status === "paused" ? "paused" : before.status === "archived"
        ? "archived" : "unsupported", gaps: Number(!["paused", "archived"].includes(before.status ?? "")) });
    }
    monitor.status = before.status;
    monitor.history = monitor.observed = undefined;
    monitor.hints.length = 0;
    return;
  }
  monitor.status = "active";
  const previous = monitor.checkpoint ??= files.load<Checkpoint>(slug)
    ?? { inbox: {}, pending: [], health: empty(at) };
  const health = { ...previous.health, heartbeat_at: at, dropped_known: previous.health.dropped_known + monitor.dropped };
  monitor.dropped = 0;
  const flags = { maintenance, suspended: suspended || resume };
  const key = files.privateKey(slug, !!previous.observation);
  let result: Sample;
  try {
    result = await sample({
      root, slug, now, ...flags, key, state: previous.observation, cursor: previous.inbox, previous: monitor.history, hints: monitor.hints.splice(0),
      hadCoordinator: !!previous.watch?.coordinator,
      expectTicker: options.expectTicker ?? (previous.watch?.ticker ? true : undefined),
    });
    if (!result) return; // A moving owner invalidates the entire round, including recovery votes.
  } catch { health.gaps++; }
  const after = registered(root, slug);
  if (after.status !== "active" || before.id !== after.id || (result && result.id !== after.id)) return;
  files.check();

  const fault: Snapshot = { project: slug, sourceError: true, ...flags, coordinator: null, ticker: null, active: 0, unseen: [] };
  let decision = evaluate(previous.watch, result ? { ...result.snapshot, ...flags } : fault, now);
  const events = [...previous.pending, ...decision.alerts, ...(result?.inbox.events ?? []), ...(result?.launches ?? []),
    ...(result?.observation.events.filter(event => !monitor.observed?.has(event.event_id)) ?? [])];
  let pending: Alert[] = [];
  try {
    capacity.check(after.project, 0);
    if (events.length || !monitor.history || previous.watch?.error_since !== undefined) {
      await commit(capacity, root, slug, events, health);
    }
  } catch (error) {
    monitor.fault = reason(error);
    // Never advance input cursors on a failed append. Keep source transitions locally
    // until E02 can fold a retry by event_id, even across a daemon restart.
    health.gaps++;
    result = undefined;
    decision = evaluate(previous.watch, fault, now);
    pending = previous.pending.concat(decision.alerts);
  }
  if (result) {
    health.last_ok = at;
    health.gaps += result.gaps;
  }
  const { next } = decision;
  const checkpoint = { watch: next, inbox: result?.inbox.cursor ?? previous.inbox, pending, health,
    observation: result?.observation.next ?? previous.observation };
  files.save(slug, checkpoint);
  monitor.checkpoint = checkpoint;
  if (result) {
    // 相邻快照常包含同一份报告和清理回执。这里只缓存一轮编号，冷启动仍由账本去重。
    monitor.observed = new Set(result.observation.events.map(e => e.event_id));
    monitor.history ??= result.previous ?? [];
    monitor.history.push(...result.launches, ...result.observation.events.filter(e => e.event === "change.observed"));
    monitor.history = monitor.history.filter(e => e.event !== "change.observed" || now - Date.parse(e.observed_at) < 5 * minute);
  }
  const coordinator = next.coordinator;
  files.publish(slug, {
    ...health, status: result ? "active" : "source_error", maintenance: !!maintenance, muted: result?.snapshot.mute,
    coordinator: !result || coordinator?.state === "unknown" ? "状态不可核实"
      : coordinator?.state === "blocked" && coordinator.pending ? "等待答复" : coordinator?.state ?? null,
    last_progress: coordinator ? next.last_progress : null, last_transport: coordinator ? next.last_transport : null,
    inbox: result && { ...result.inbox.summary, unseen: result.inbox.unseen.length,
      oldest_unseen: result.inbox.unseen.reduce<number | null>((oldest, created) => Math.min(oldest ?? now, created), null),
      delivered_label: "已送达待处理", user_label: "等待用户答复" },
    cards: [...next.cards, ...result?.observation.cards ?? []],
    observation: result?.observation.summary,
  });
  // 先提交账本、状态与健康，再按当轮授权合并通知。失败不能回滚事实或阻塞 TP。
  if (result || (!monitor.fault && decision.alerts.length)) {
    const delivery = notifyDecision(after.project, result?.snapshot ?? fault, decision, {
      ...result && grants(after.project), maintenance, now: () => now,
    }, result?.observation.notices);
    // 各项目不串行等待网络。进入下一轮或释放锁之前收齐本轮有时限的发送结果。
    deliveries.push(delivery.then(d => { if (!d.available) monitor.fault = "io"; }));
  }
  return health;
}

async function serve(files: HealthFiles, options: DaemonOptions) {
  const instance = randomUUID(), clock = options.now ?? Date.now;
  const monitors = new Map<string, Monitor>(options.projects.map(slug => [slug, { hints: [], dropped: 0 }]));
  const controller = new AbortController();
  const stop = () => controller.abort();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const server = startHintServer(process.env.TP_WATCHER_SOCKET ?? "", hint => {
    const monitor = monitors.get(hint.project);
    if (!monitor) return;
    if (monitor.hints.length >= 128) monitor.dropped++;
    else monitor.hints.push(hint);
  });
  const capacity = new Capacity();
  const started = clock(), started_at = new Date(started).toISOString();
  const registration = { instance, pid: process.pid, started_at };
  let heartbeat = empty(started_at);
  try {
    if (!options.once) files.heartbeat({ ...heartbeat, ...registration, running: true });
    let last_ok: string | null = null, offset: number | undefined;
    const order = [...monitors.keys()];
    while (!signal.aborted && !files.stopRequested(instance)) {
      // W05 要求同一对线程两次实测间隔小于 90 秒，预留采样与提交时间。
      const monotonic = performance.now(), due = monotonic + Math.min(options.intervalMs ?? 30_000, 60_000);
      const now = offset === undefined ? started : clock(), at = new Date(now).toISOString();
      // The monotonic clock can stop during host sleep, including sleeps shorter
      // than the 90 s scan-gap guard. An injected clock owns its own timeline.
      const suspended = !options.now && offset !== undefined && Math.abs(now - monotonic - offset) > 1000;
      offset = now - monotonic;
      const totals = empty(at);
      const deliveries: Promise<void>[] = [];
      const governanceScans: Promise<void>[] = [];
      const faults: Record<string, string> = {};
      let failed = false, unsupported = 0;
      for (const slug of order) {
        if (signal.aborted) break;
        const monitor = monitors.get(slug)!;
        try {
          const health = await cycle(files, capacity, options, slug, monitor, now, suspended, deliveries);
          if (monitor.status === "unsupported") unsupported++;
          if (health) {
            totals.gaps += health.gaps;
            totals.dropped_known += health.dropped_known;
            totals.bad_lines += health.bad_lines;
            if (monitor.checkpoint?.watch?.error_since !== undefined) failed = true;
          } else if (monitor.status === "active" || monitor.status === "unsupported") totals.gaps++;
        } catch (error) {
          monitor.fault = reason(error);
        }
        if (monitor.status === "active") governanceScans.push(syncGovernance(files, options.root, slug, at));
      }
      await Promise.all([...deliveries, ...governanceScans]);
      for (const [slug, monitor] of monitors) {
        if (!monitor.fault) continue;
        failed = true;
        totals.gaps++;
        faults[slug] = monitor.fault;
      }
      if (!failed && !unsupported) last_ok = at;
      heartbeat = { ...totals, last_ok, ...(Object.keys(faults).length && { faults }) };
      files.heartbeat({ ...heartbeat, ...registration, running: options.once ? undefined : true });
      if (options.once) return failed ? 5 : unsupported === order.length ? 3 : 0;
      if (order.length) order.push(order.shift()!);
      while (!signal.aborted && performance.now() < due && !files.stopRequested(instance)) {
        await sleep(Math.min(250, due - performance.now()), undefined, { signal }).catch(() => {});
      }
    }
    return 0;
  } finally {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    if (!options.once) files.heartbeat({ ...heartbeat, ...registration, running: false });
  }
}

export async function runDaemon(options: DaemonOptions): Promise<number> {
  const { projects, intervalMs } = options;
  if (!options.root || !projects.length || new Set(projects).size !== projects.length
    || (intervalMs !== undefined && (!Number.isSafeInteger(intervalMs) || intervalMs < 1))) return 2;
  const root = rootOf(options.root);
  try { for (const slug of projects) registered(root, slug); }
  catch { return 2; }
  try {
    const files = new HealthFiles(root);
    return await withLifecycleLock({ root: files.dir }, () => serve(files, { ...options, root }), "daemon.lock", { wait: 0 });
  } catch (error) { return error instanceof LifecycleBusy ? 4 : 5; }
}

// Standalone opt-in entry point. E11 owns the shared TP argument table.
if (isMainThread && import.meta.main) {
  try {
    const { root, project, once } = parseArgs({ options: {
      root: { type: "string" }, project: { type: "string", multiple: true }, once: { type: "boolean" },
    } }).values;
    process.exitCode = await runDaemon({ root: root ?? "", projects: project ?? [], once });
  } catch { process.exitCode = 2; }
}
