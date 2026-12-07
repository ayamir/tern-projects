// Independent execution layer. Each launch is owned by one detached local runner
// (bin/acp-agent.mjs without a frontend) recorded under .state/runs/<launchId>/, so the
// Worker outlives whichever CLI or frontend started it. Callers persist the intent under
// the project lock, start the runner outside it, then record the runner's reply.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { agentAdapter, agentProfile } from "./config.mjs";
import { readEvents } from "./acp-client.mjs";
import { REPO, now, readJson, readText, writeJson } from "./lib.mjs";
import { released } from "./lifecycle-lock.mjs";
import {
  busyError, carryPrompts, delivering, shutdownAccepted, interruptTurn, promptFiles, queuePrompt, requestShutdown, withdrawShutdown,
} from "./prompt-queue.mjs";
import { cancelTurn } from "./interactions.mjs";
import { dirIdentity } from "./working-copy.mjs";
import { isOpen, load } from "./thread-records.mjs";

// TP_RUNNER: test hook for a stand-in that holds the launch's agent lock and start marker like the runner.
const runner = () => process.env.TP_RUNNER || join(REPO, "bin", "acp-agent.mjs");
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
export const runPath = (project, id, ...parts) => project.path(".state", "runs", id, ...parts);
export const owns = (launch) => launch?.ui === "run";

// Test hook: the caller exits at one of its crash points around a launch
// (before-intent, after-intent, before-ack, after-ack).
export function fault(point) {
  if (process.env.TP_FAULT_POINT === point) process.exit(86);
}

// Persists the launch intent (configuration, directory identity, launch prompt) and records
// the unconfirmed launch. Nothing runs until ensure().
export function dispatch(project, record, options) {
  fault("before-intent");
  const adapter = agentAdapter(agentProfile(options.profile ?? "codex"), options.program, options.mode);
  const id = randomUUID();
  const location = runPath(project, id);
  mkdirSync(join(location, "queue"), { recursive: true, mode: 0o700 });
  mkdirSync(join(location, "sent"), { mode: 0o700 });
  const { previous, previousLocation, ...config } = options;
  if (previousLocation) carryPrompts(previousLocation, location);
  writeJson(join(location, "launch.json"), { ...config, identity: dirIdentity(options.cwd), id, adapter, executor: "run" }, true);
  if (options.prompt) queuePrompt(location, options.prompt, "launch");
  const launch = { id, at: now(), confirmed: false, ui: "run", ...(config.fresh_from && { fresh_from: config.fresh_from }) };
  record(launch);
  return launch;
}

// Starts the runner for a recorded intent unless one already started, then waits for its
// start marker. This is safe to repeat: the runner takes the launch's agent lock and creates
// `started` exclusively, so a second runner for the same launch exits without running.
export function ensure(project, launch, timeout = 10_000) {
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
      const { cwd } = readJson(config);
      spawn(process.execPath, [runner(), config, `tp-launch-${launch.id}`], { cwd, env, detached: true, stdio: ["ignore", log, log] }).unref();
    } finally { closeSync(log); }
  }
  for (const deadline = Date.now() + timeout; existsSync(config) && !readText(started) && !closed() && Date.now() < deadline;) pause(50);
  return live(project, launch);
}

// Starts a recorded intent outside the root lock, then records the runner's reply in a short
// commit if the owner (`read`) still points at that launch. Safe to repeat at every step: a
// started runner is confirmed, an unstarted intent is started, an unverifiable one is refused.
export function settle(project, launch, read, write, label) {
  if (!owns(launch) || launch.confirmed) return;
  fault("after-intent");
  let status;
  try { status = ensure(project, launch); }
  catch (error) { status = { state: "uncertain", reason: error.message }; }
  fault("before-ack");
  project.lock(() => {
    const record = read();
    if (record?.launch?.id !== launch.id || record.launch.confirmed) return;
    if (!status.pid || status.state === "uncertain") {
      const reason = status.reason ?? `the runner did not start (${status.state}); see ${runPath(project, launch.id, "runner.log")}`;
      write(record, { error: reason });
      throw new Error(`${label}: launch ${launch.id} is unconfirmed: ${reason}. Check it, then run tp recover ${project.slug}.`);
    }
    write(record, { launch: { ...record.launch, confirmed: true, pid: status.pid }, error: "" });
  });
  fault("after-ack");
}

// Waits until a started runner opened its session or ended. A runner that ended meanwhile (its
// adapter crashed, or the session could not be resumed as recorded) is an error with its reason;
// `fresh` names the command that opens a new session instead. One still opening when the wait ends
// is left running and reported as unconfirmed (`pending`); `check` names the command to look again.
// TP_READY_TIMEOUT_MS shortens the wait for tests.
export function ready(project, launch, { fresh, check }, timeout = Number(process.env.TP_READY_TIMEOUT_MS) || 15_000) {
  let status;
  for (const deadline = Date.now() + timeout; (status = live(project, launch)).state === "starting" && Date.now() < deadline;) pause(100);
  if (status.state === "starting") {
    throw Object.assign(new Error(`launch ${launch.id} has not opened its session after ${timeout / 1000}s; `
      + `it is still starting and no other session was opened. Check it with ${check}`), { pending: true });
  }
  if (!status.ended) return status;
  const { resume } = readJson(runPath(project, launch.id, "launch.json"), {});
  const reason = status.error || status.reason || `the runner ${status.state}; see ${runPath(project, launch.id, "runner.log")}`;
  throw new Error(resume
    ? `launch ${launch.id} could not resume session ${resume}: ${reason}. No other session was opened; check it, or run ${fresh} to open a new session.`
    : `launch ${launch.id} ended before its session opened: ${reason}`);
}

export function live(project, launch) {
  if (!launch) return { state: "unstarted" };
  const location = runPath(project, launch.id);
  if (!existsSync(join(location, "launch.json"))) return { state: "uncertain", reason: "the launch record is missing" };
  // Read in the reverse order a prompt advances (queue/ → claimed/ → runtime.json working), so a
  // prompt moving through meanwhile is seen in at least one of them.
  const queued = promptFiles(join(location, "queue")).length;
  const claimed = delivering(location);
  const state = readJson(join(location, "runtime.json"), {});
  const pid = Number(readText(join(location, "started"))) || undefined;
  let running;
  try { running = !released(location); }
  catch (error) { return { ...state, state: "uncertain", ended: false, reason: `runner liveness could not be checked: ${error.message}` }; }
  if (running) {
    const current = state.ended ? (state.state === "error" ? "error" : "exited")
      : state.state === "idle" && (queued || claimed) ? "working" : state.state ?? "starting";
    return { ...state, pid, queued, state: current, ...(shutdownAccepted(location) && { stopping: true }) };
  }
  if (state.ended) return { ...state, pid, ended: true, state: state.state === "error" ? "error" : "exited" };
  // Intent recorded but no runner has started: ensure() may still start this same launch,
  // unless close() ended it first. A runner that starts anyway sees shutdown.json and exits.
  if (!pid) return existsSync(join(location, "shutdown.json")) ? { state: "exited", ended: true } : { state: "starting", pending: true };
  if (!launch.confirmed) return { ...state, pid, state: "uncertain", reason: "the runner exited before its launch was confirmed" };
  return { ...state, pid, ended: true, state: "gone" };
}

// The launch's retained event stream in sequence order; `first` is the oldest retained sequence.
// Only independent launches keep a transcript.
export function events(project, launch) {
  const list = owns(launch) ? readEvents(runPath(project, launch.id, "events.jsonl")) : [];
  return { first: list[0]?.seq ?? 1, events: list };
}

// Interrupts the active turn, or only `turn` when given; the runner ignores a turn that already ended.
export function interrupt(project, launch, turn) {
  const state = live(project, launch);
  if (!state.turn || !["working", "blocked"].includes(state.state)) throw new Error(`there is no active turn (${state.state})`);
  if (turn !== undefined && turn !== state.turn) throw new Error(`turn ${turn} is not the active turn ${state.turn}`);
  // Accepting the stop decides the turn's open requests, so a later answer cannot approve them.
  cancelTurn(runPath(project, launch.id), state.turn);
  interruptTurn(runPath(project, launch.id), state.turn);
}

// A view acts on a launch only while it is still its owner's current, running launch: callers
// hold the project lock, so a restart, resolve or newer-format upgrade in between is seen here.
export function assertCurrent(project, id) {
  project.assertWritable();
  const { thread, coordinator } = readJson(runPath(project, id, "launch.json"))?.binding ?? {};
  const owner = thread ? load(project, thread) : coordinator ? project.coordinator() : undefined;
  const name = thread ?? "the coordinator";
  if (owner?.launch?.id !== id) throw new Error(`launch ${id} is no longer the current launch of ${name}`);
  if (thread && !isOpen(owner)) throw new Error(`${thread} is resolved`);
  const { state } = live(project, owner.launch);
  if (!["starting", "idle", "working", "blocked"].includes(state)) throw new Error(`launch ${id} is ${state}; restart ${name} with tp`);
  return owner.launch;
}

// Ends the runner and waits until its agent lock is free. An intent that never started is
// marked so a later ensure() cannot bring it up. `ifIdle` ends it only if the runner itself
// finds nothing queued, claimed or running; otherwise this throws a busy error and it keeps going.
export function close(project, launch, { ifIdle = false } = {}) {
  if (!launch) return;
  if (live(project, launch).state === "uncertain") throw new Error("cannot close an unconfirmed launch");
  const location = runPath(project, launch.id);
  const refused = requestShutdown(location, ifIdle);
  const answered = () => refused() || released(location);
  const wait = () => { for (let attempt = 0; attempt < 100 && !answered(); attempt++) pause(50); };
  wait();
  // A withdrawal that loses to the runner taking the request waits for that runner's answer.
  if (ifIdle && !answered() && !withdrawShutdown(location)) wait();
  if (refused()) throw busyError(launch.id, refused());
  if (released(location)) return;
  throw new Error("Agent stop could not be confirmed; retry after it exits");
}
