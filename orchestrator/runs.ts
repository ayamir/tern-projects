// Independent execution layer. Each launch is owned by one detached local runner
// (bin/acp-agent.ts without a frontend) recorded under .state/runs/<launchId>/, so the
// Worker outlives whichever CLI or frontend started it. Callers persist the intent under
// the project lock, start the runner outside it, then record the runner's reply.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { agentAdapter, agentProfile } from "./config.ts";
import { readEvents } from "./acp-client.ts";
import { REPO, now, readJson, readText, writeJson } from "./lib.ts";
import { released } from "./lifecycle-lock.ts";
import {
  busyError, carryPrompts, delivering, shutdownAccepted, interruptTurn, promptFiles, queuePrompt, requestShutdown, withdrawShutdown, type PromptRecord,
} from "./prompt-queue.ts";
import { cancelTurn } from "./interactions.ts";
import { dirIdentity } from "./working-copy.ts";
import { isOpen, load } from "./thread-records.ts";
import { configChanges, configChangeTimeout, configReplyGrace, configSnapshot, sessionConfigOf, thinkingConfigId, viewSelections,
  type ConfigChange, type ConfigChangeReply, type ConfigSnapshot } from "./session-config.ts";
import { hintConfirmation, hintLaunch } from "./watcher/launch.ts";
import type { Project } from "./project.ts";
import type { TranscriptEvent } from "./acp-client.ts";
import type { LaunchConfig, LaunchRecord, LiveState, RuntimeRecord, ThreadRecord } from "./types.ts";

// What dispatch() persists as launch.json besides the caller's options.
export interface RunOptions extends Partial<LaunchConfig> {
  cwd: string;
  previous?: unknown;
  previousLocation?: string;
  keepQueuedPrompt?: (record: PromptRecord) => boolean;
}

// The project record that owns a launch.
type Owner = { launch?: LaunchRecord | null };

// TP_RUNNER: test hook for a stand-in that holds the launch's agent lock and start marker like the runner.
const runner = () => process.env.TP_RUNNER || join(REPO, "bin", "acp-agent.ts");
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
export const runPath = (project: Project, id: string, ...parts: string[]): string => project.path(".state", "runs", id, ...parts);
export const owns = (launch: LaunchRecord | null | undefined): launch is LaunchRecord & { ui: "run" } => launch?.ui === "run";
export const runIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

// Test hook: the caller exits at one of its crash points around a launch
// (before-intent, after-intent, before-ack, after-ack).
export function fault(point: string): void {
  if (process.env.TP_FAULT_POINT === point) process.exit(86);
}

// Persists the launch intent (configuration, directory identity, launch prompt) and records
// the unconfirmed launch. Nothing runs until ensure().
export function dispatch(project: Project, record: (launch: LaunchRecord) => void, options: RunOptions): LaunchRecord {
  fault("before-intent");
  const adapter = agentAdapter(agentProfile(options.profile ?? "codex"), options.program as string, options.mode);
  const id = randomUUID();
  const location = runPath(project, id);
  mkdirSync(join(location, "queue"), { recursive: true, mode: 0o700 });
  mkdirSync(join(location, "sent"), { mode: 0o700 });
  const { previous, previousLocation, keepQueuedPrompt, ...config } = options;
  if (previousLocation) {
    carryPrompts(previousLocation, location, keepQueuedPrompt);
    if (config.resume && !config.reconfigure) {
      const saved = readJson<ConfigSnapshot>(configSnapshot(previousLocation));
      if (saved?.sessionId === config.resume && saved.edited) {
        config.viewConfig = viewSelections(saved.configOptions);
        const { model, thinking } = sessionConfigOf(saved.configOptions, thinkingConfigId(config.profile));
        const final = readJson<RuntimeRecord>(join(previousLocation, "runtime.json"))?.session_config ?? config.original;
        config.original = { ...final, model, thinking };
      } else if (!saved) {
        // A failed resume may have ended before it could write its own options snapshot.
        const previous = readJson<LaunchConfig>(join(previousLocation, "launch.json"));
        if (previous?.resume === config.resume && previous.viewConfig) config.viewConfig = previous.viewConfig;
      }
    }
  }
  writeJson(join(location, "launch.json"), { ...config, identity: dirIdentity(options.cwd), id, adapter, executor: "run" }, true);
  if (options.prompt) queuePrompt(location, options.prompt, "launch");
  const launch: LaunchRecord = { id, at: now(), confirmed: false, ui: "run", ...(config.fresh_from && { fresh_from: config.fresh_from }) };
  record(launch);
  return launch;
}

// Starts the runner for a recorded intent unless one already started, then waits for its
// start marker. This is safe to repeat: the runner takes the launch's agent lock and creates
// `started` exclusively, so a second runner for the same launch exits without running.
export function ensure(project: Project, launch: LaunchRecord, timeout = 10_000): LiveState {
  const location = runPath(project, launch.id);
  const config = join(location, "launch.json");
  const started = join(location, "started");
  // close() marked an intent that never started: it must not come up later.
  const closed = () => existsSync(join(location, "shutdown.json"));
  if (existsSync(config) && !existsSync(started) && !closed() && released(location)) {
    const log = openSync(join(location, "runner.log"), "a", 0o600);
    try {
      // The runner belongs to no caller: drop the caller's fault hook and Tern pane identity.
      const env = { ...process.env };
      for (const key of ["TP_FAULT_POINT", "TERN_PANE", "TERN_WINDOW_KEY"]) delete env[key];
      // The runner verifies it starts in the recorded working directory.
      const { cwd } = readJson<LaunchConfig>(config)!;
      spawn(process.execPath, [runner(), config, `tp-launch-${launch.id}`], { cwd, env, detached: true, stdio: ["ignore", log, log] }).unref();
    } finally { closeSync(log); }
  }
  for (const deadline = Date.now() + timeout; existsSync(config) && !readText(started) && !closed() && Date.now() < deadline;) pause(50);
  return live(project, launch);
}

// Starts a recorded intent outside the root lock, then records the runner's reply in a short
// commit if the owner (`read`) still points at that launch. Safe to repeat at every step: a
// started runner is confirmed, an unstarted intent is started, an unverifiable one is refused.
export function settle<R extends Owner>(project: Project, launch: LaunchRecord | null | undefined, read: () => R | null | undefined, write: (record: R, change: Partial<Owner> & { error: string }) => void, label: string): void {
  if (!owns(launch) || launch.confirmed) return;
  fault("after-intent");
  let status: LiveState;
  try { status = ensure(project, launch); }
  catch (error) { status = { state: "uncertain", reason: (error as Error).message }; }
  fault("before-ack");
  project.lock(() => {
    const record = read();
    if (record?.launch?.id !== launch.id || record.launch.confirmed) return;
    const thread_id = label.startsWith("t-") ? label : undefined;
    if (!status.pid || status.state === "uncertain") {
      const reason = status.reason ?? `the runner did not start (${status.state}); see ${runPath(project, launch.id, "runner.log")}`;
      write(record, { error: reason });
      if (label !== "dispatcher") hintLaunch?.({ event: "launch.observed", project: project.slug, thread_id, launch_id: launch.id, stage: "unconfirmed", at_ms: Date.now() });
      throw new Error(`${label}: launch ${launch.id} is unconfirmed: ${reason}. Check it, then run tp recover ${project.slug}.`);
    }
    write(record, { launch: { ...record.launch!, confirmed: true, pid: status.pid }, error: "" });
    if (label !== "dispatcher") hintConfirmation(project.slug, launch, thread_id);
  });
  fault("after-ack");
}

// Waits until a started runner opened its session or ended. A runner that ended meanwhile (its
// adapter crashed, or the session could not be resumed as recorded) is an error with its reason;
// `fresh` names the command that opens a new session instead. One still opening when the wait ends
// is left running and reported as unconfirmed (`pending`); `check` names the command to look again.
// TP_READY_TIMEOUT_MS shortens the wait for tests.
export function ready(project: Project, launch: LaunchRecord, { fresh, check }: { fresh: string; check: string }, timeout = Number(process.env.TP_READY_TIMEOUT_MS) || 15_000): LiveState {
  let status: LiveState;
  for (const deadline = Date.now() + timeout; (status = live(project, launch)).state === "starting" && Date.now() < deadline;) pause(100);
  if (status.state === "starting") {
    throw Object.assign(new Error(`launch ${launch.id} has not opened its session after ${timeout / 1000}s; `
      + `it is still starting and no other session was opened. Check it with ${check}`), { pending: true });
  }
  // An unverifiable launch is neither opened nor failed: report it like one still opening.
  if (status.state === "uncertain") {
    throw Object.assign(new Error(`launch ${launch.id} could not be verified: ${status.reason ?? "its state is unknown"}. `
      + `No other session was opened. Check it with ${check}`), { pending: true, state: status.state });
  }
  if (!status.ended) return status;
  const { resume } = readJson<Partial<LaunchConfig>>(runPath(project, launch.id, "launch.json"), {});
  const reason = status.error || status.reason || `the runner ${status.state}; see ${runPath(project, launch.id, "runner.log")}`;
  throw new Error(resume
    ? `launch ${launch.id} could not resume session ${resume}: ${reason}. No other session was opened; check it, or run ${fresh} to open a new session.`
    : `launch ${launch.id} ended before its session opened: ${reason}`);
}

// A failed turn remains visible to the board, while a live session can still take another
// prompt and can be restarted with the same idle-only handoff as a successful turn.
export function runningState(runtime: RuntimeRecord, pending: boolean): LiveState {
  const { state, ended, opened } = runtime;
  if (ended) return { ...runtime, state: state === "error" ? "error" : "exited" };
  const failedTurn = state === "error" && opened === true;
  if (failedTurn || state === "idle") {
    return { ...runtime, state: pending ? "working" : "idle", ...(failedTurn && !pending && { turn_error: true }) };
  }
  return { ...runtime, state: state ?? "starting" };
}

// `isReleased` is the liveness check; tests replace it to run a runner's start or exit in the
// middle of an observation.
export function live(project: Project, launch: LaunchRecord | null | undefined, isReleased: (location: string) => boolean = released): LiveState {
  if (!launch) return { state: "unstarted" };
  const location = runPath(project, launch.id);
  if (!existsSync(join(location, "launch.json"))) return { state: "uncertain", reason: "the launch record is missing" };
  // Read in the reverse order a prompt advances (queue/ → claimed/ → runtime.json working), so a
  // prompt moving through meanwhile is seen in at least one of them.
  const queued = promptFiles(join(location, "queue")).length;
  const claimed = delivering(location);
  const state = readJson<RuntimeRecord>(join(location, "runtime.json"), {});
  const pid = Number(readText(join(location, "started"))) || undefined;
  let running;
  try { running = !isReleased(location); }
  catch (error) { return { ...state, state: "uncertain", ended: false, reason: `runner liveness could not be checked: ${(error as Error).message}` }; }
  if (running) {
    return { ...runningState(state, queued > 0 || claimed), pid, queued, ...(shutdownAccepted(location) && { stopping: true }) };
  }
  // The runner may have written its final state and exited after the reads above; once it
  // released its lock that state no longer changes, so read it again.
  const final = readJson<RuntimeRecord>(join(location, "runtime.json"), {});
  const finalPid = Number(readText(join(location, "started"))) || undefined;
  // A runner writes `started` only while it holds its lock. One that first appears now may have
  // taken the lock after the check above, which then proves nothing: observe again. That pass
  // reads `started` before its lock check, so it does not come back here.
  if (!pid && finalPid) return live(project, launch, isReleased);
  if (final.ended) return { ...final, pid: finalPid, ended: true, state: final.state === "error" ? "error" : "exited" };
  // Intent recorded but no runner has started: ensure() may still start this same launch,
  // unless close() ended it first. A runner that starts anyway sees shutdown.json and exits.
  if (!finalPid) return existsSync(join(location, "shutdown.json")) ? { state: "exited", ended: true } : { state: "starting", pending: true };
  if (!launch.confirmed) return { ...final, pid: finalPid, state: "uncertain", reason: "the runner exited before its launch was confirmed" };
  return { ...final, pid: finalPid, ended: true, state: "gone" };
}

// The launch's retained event stream in sequence order; `first` is the oldest retained sequence.
// Only independent launches keep a transcript.
export function events(project: Project, launch: LaunchRecord | null | undefined): { first: number; events: TranscriptEvent[] } {
  const list = owns(launch) ? readEvents(runPath(project, launch.id, "events.jsonl")) : [];
  return { first: list[0]?.seq ?? 1, events: list };
}

// Interrupts the active turn, or only `turn` when given; the runner ignores a turn that already ended.
export function interrupt(project: Project, launch: LaunchRecord, turn?: string): void {
  const state = live(project, launch);
  if (!state.turn || !["working", "blocked"].includes(state.state)) throw new Error(`there is no active turn (${state.state})`);
  if (turn !== undefined && turn !== state.turn) throw new Error(`turn ${turn} is not the active turn ${state.turn}`);
  const location = runPath(project, launch.id);
  // Publish the interrupt before its decisions can be relayed to the agent.
  interruptTurn(location, state.turn);
  cancelTurn(location, state.turn);
}

// A view acts on a launch only while it is still its owner's current, running launch: callers
// hold the project lock, so a restart, resolve or newer-format upgrade in between is seen here.
export function assertCurrent(project: Project, id: string): LaunchRecord {
  project.assertWritable();
  const { thread, coordinator, dispatcher } = readJson<LaunchConfig>(runPath(project, id, "launch.json"))?.binding ?? {};
  const owner = thread ? load(project, thread) : dispatcher === project.slug ? project.dispatcher() : coordinator ? project.coordinator() : undefined;
  const name = thread ?? (dispatcher ? "the dispatcher" : "the coordinator");
  if (owner?.launch?.id !== id) throw new Error(`launch ${id} is no longer the current launch of ${name}`);
  if (thread && !isOpen(owner as ThreadRecord)) throw new Error(`${thread} is resolved`);
  const { state } = live(project, owner!.launch);
  if (!["starting", "idle", "working", "blocked"].includes(state)) throw new Error(`launch ${id} is ${state}; restart ${name} with tp`);
  return owner!.launch!;
}

// Publish under the project lock for the current launch; the caller waits for its reply outside
// the lock. A private directory per request keeps simultaneous views from overwriting each other.
export function queueConfigChange(project: Project, launch: LaunchRecord, change: Omit<ConfigChange, "deadline">, poll: number): () => Promise<ConfigChangeReply> {
  const location = runPath(project, launch.id);
  if (shutdownAccepted(location)) throw new Error(`launch ${launch.id} is stopping; attach to its next launch with tp`);
  if (!existsSync(configSnapshot(location))) throw new Error(`launch ${launch.id} does not support changes to session configuration`);
  const submitted = Date.now();
  const deadline = submitted + configChangeTimeout;
  const dir = join(configChanges(location), `${submitted}-${randomUUID()}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { writeJson(join(dir, "request.json"), { ...change, deadline }, true); }
  catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  const response = join(dir, "response.json");
  return async () => {
    try {
      for (;;) {
        const reply = readJson<ConfigChangeReply>(response);
        if (reply) return reply;
        if (released(location)) {
          const final = readJson<ConfigChangeReply>(response);
          if (final) return final;
          throw new Error(`launch ${launch.id} ended before answering the configuration change`);
        }
        if (Date.now() >= deadline + configReplyGrace) throw new Error(`launch ${launch.id} timed out answering the configuration change`);
        await sleep(poll);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
}

// Ends the runner and waits until its agent lock is free. An intent that never started is
// marked so a later ensure() cannot bring it up. `ifIdle` ends it only if the runner itself
// finds nothing queued, claimed or running; otherwise this throws a busy error and it keeps going.
export function close(project: Project, launch: LaunchRecord | null | undefined, { ifIdle = false }: { ifIdle?: boolean } = {}): void {
  if (!launch) return;
  if (live(project, launch).state === "uncertain") throw new Error("cannot close an unconfirmed launch");
  const location = runPath(project, launch.id);
  const refused = requestShutdown(location, ifIdle);
  const answered = () => refused() || released(location);
  const wait = () => { for (let attempt = 0; attempt < 100 && !answered(); attempt++) pause(50); };
  wait();
  // A withdrawal that loses to the runner taking the request waits for that runner's answer.
  if (ifIdle && !answered() && !withdrawShutdown(location)) wait();
  if (refused()) throw busyError(launch.id, refused()!);
  if (released(location)) return;
  throw new Error("Agent stop could not be confirmed; retry after it exits");
}
