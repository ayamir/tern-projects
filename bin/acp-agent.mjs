import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { antigravityFullAccess, nativeCodexEnv } from "../orchestrator/config.mjs";
import { lifecycleStdio, withLifecycleLock } from "../orchestrator/lifecycle-lock.mjs";
import { now, readJson, readText, sh, writeJson } from "../orchestrator/lib.mjs";
import { withWorkerSandbox } from "../orchestrator/safehouse.mjs";
import { headlessClient, unknownSession } from "../orchestrator/acp-client.mjs";
import {
  acceptDelivery, acceptShutdown, beginDelivery, completeDelivery, delivering, deliveryRpc, endDelivery, nextPrompt, promptFiles,
} from "../orchestrator/prompt-queue.mjs";
import { verifyLaunch } from "../orchestrator/working-copy.mjs";
import * as interactions from "../orchestrator/interactions.mjs";

const config = readJson(process.argv[2]);
// Older thread launch records carry the brief but predate the sandbox field.
const sandboxed = config.sandbox === "safehouse" || Boolean(config.brief);
const location = dirname(process.argv[2]);
// An independent launch has no frontend on stdin/stdout; its runner is the ACP client.
const client = config.executor === "run"
  ? headlessClient({ cwd: config.cwd, resume: config.resume, transcript: join(location, "events.jsonl") }) : undefined;
const runtime = join(location, "runtime.json");
// A resumed launch keeps the original session's configuration until its session opens.
const original = config.resume ? config.original : undefined;
const shutdown = join(location, "shutdown.json");
const interrupt = join(location, "interrupt.json");
const sessionMethods = new Set(["session/new", "session/load", "session/resume", "session/fork"]);
const steeringMethod = "_session/steering";
const inputTimeout = 15_000;
// `done(error)` runs once the frame is written to the stream, or with the error if it could not be.
const writeFrame = (stream, frame, done) => stream.write(`${JSON.stringify(frame)}\n`, done);
const toClient = client?.output ?? process.stdout;

const nativeClaudeEnv = {
  ANTHROPIC_BASE_URL: "", ANTHROPIC_AUTH_TOKEN: "", ANTHROPIC_API_KEY: "", CLAUDE_CODE_OAUTH_TOKEN: "",
  ANTHROPIC_CUSTOM_HEADERS: "", ANTHROPIC_MODEL: "", CLAUDE_CODE_MODEL_CAPABILITIES: "",
  ANTHROPIC_DEFAULT_OPUS_MODEL: "", ANTHROPIC_DEFAULT_SONNET_MODEL: "", ANTHROPIC_DEFAULT_HAIKU_MODEL: "", ANTHROPIC_SMALL_FAST_MODEL: "",
  CLAUDE_CODE_USE_BEDROCK: "0", CLAUDE_CODE_USE_VERTEX: "0", CLAUDE_CODE_USE_FOUNDRY: "0",
};

function useNativeClaude(params, env) {
  const meta = params._meta ??= {};
  const claude = meta.claudeCode ??= {};
  const options = claude.options ?? {};
  const settings = typeof options.settings === "string" ? readJson(resolve(config.cwd, options.settings), {}) : options.settings;
  claude.options = {
    ...options, env: { ...options.env, ...env },
    settings: { ...settings, ...(config.model && { model: config.model }), apiKeyHelper: "", env: { ...settings?.env, ...env } },
  };
}

// close_if_idle: this runner refuses an idle-only shutdown request while busy. Runners released
// before it (c4df246) stop on any request, so TP never sends them one it means to be conditional.
function writeState(state) {
  writeJson(runtime, { ...state, ui: "acp", pid: process.pid, close_if_idle: true, at: now() }, true);
}

function send(...input) {
  const { command, socket, configDir } = config.tern;
  const result = sh([command, "send", process.env.TERN_PANE, ...input], undefined, undefined, {
    timeout: 4000,
    env: { TERN_DAEMON_SOCKET: socket || process.env.TERN_DAEMON_SOCKET, TERN_CONFIG_DIR: configDir || undefined },
  });
  if (!result.ok) throw new Error(`Tern ACP input: ${result.out}`);
}

async function startAgent() {
  const { env } = config.adapter;
  const claude = config.profile === "claude";
  const inheritedEnv = { ...process.env, ...env };
  const localBin = join(homedir(), ".local", "bin");
  const searchPath = (inheritedEnv.PATH ?? "/usr/bin:/bin").split(delimiter);
  if (!searchPath.includes(localBin)) inheritedEnv.PATH = [...searchPath, localBin].join(delimiter);
  const agentEnv = config.native && config.profile === "codex" ? nativeCodexEnv(inheritedEnv) : inheritedEnv;
  const claudeEnv = claude && config.native
    ? { ...nativeClaudeEnv, ANTHROPIC_CUSTOM_MODEL_OPTION: config.model ?? "" } : undefined;
  if (claude) {
    delete agentEnv.CLAUDECODE;
    if (claudeEnv) Object.assign(agentEnv, claudeEnv);
    else if (config.model?.includes("/")) agentEnv.ANTHROPIC_CUSTOM_MODEL_OPTION = config.model;
  }
  const run = launch => relay(launch, claudeEnv);
  if (sandboxed) return withWorkerSandbox(config, location, agentEnv, run);
  return run({ ...config.adapter, env: agentEnv });
}

async function relay(launch, claudeEnv) {
  const claude = config.profile === "claude";
  const antigravity = config.profile === "antigravity";
  const fullAccess = antigravity && config.mode === antigravityFullAccess;
  const thinkingOption = antigravity ? "thought_level" : claude ? "effort" : "reasoning_effort";
  const initialOptions = [
    ["model", config.model], [thinkingOption, config.thinking], ["mode", fullAccess ? "default" : config.mode],
  ].filter(([, value]) => value !== undefined).map(([configId, value]) => ({ configId, value }));
  const resumedOptions = config.native ? initialOptions : initialOptions.filter(({ configId }) => configId === "mode");
  const child = spawn(launch.command, launch.args, { cwd: config.cwd, env: launch.env, stdio: lifecycleStdio() });
  const optionRequests = new Map();
  const setups = new Map();
  const prompts = new Map();
  // Pending requests for a person, by the agent's JSON-RPC ID: { session, id (interaction ID), record }.
  const dialogs = new Map();
  // Requests already resolved: a late reply from a frontend to one of these never reaches the agent.
  const settled = new Set();
  // The runner's own replies passing through the headless client, by JSON-RPC ID: run once written.
  const ownReplies = new Map();
  // The turn an accepted interrupt cancelled: its requests are only ever answered as cancelled.
  let cancelledTurn;
  const exited = Promise.withResolvers();
  let session = config.resume, ready = false, ending = false, ended = false, error = "";
  // The session's model, mode and thinking setting as the client reported them. Until a resumed
  // session opens, the original session's are kept, as `session` keeps its ID.
  let startupMode, resumeFailed, sessionConfig = original, pipeFailed = false;
  let initializeId, steering = false, delivery, deliveryError = "", killTimer, interval, crashed = false;
  // Deliveries accepted into each turn, recorded as completed when that turn ends.
  const turnDeliveries = new Map();
  const currentTurn = () => prompts.values().next().value?.turn;

  function status() {
    const state = ended ? (error ? "error" : "exited") : dialogs.size ? "blocked"
      : prompts.size || delivery ? "working" : ready ? "idle" : "starting";
    writeState({
      state, session, session_config: sessionConfig, turn: prompts.values().next().value?.turn, steering, startup_mode: startupMode,
      ended, error: error || deliveryError, resume_failed: resumeFailed,
    });
  }

  // Test hook (TP_RUNNER_FAULT=after-send:<request ID>): the runner dies after handing that
  // delivery to ACP but before recording it, optionally TP_RUNNER_FAULT_DELAY ms later.
  function crashAfterSend() {
    if (process.env.TP_RUNNER_FAULT !== `after-send:${delivery.key}`) return false;
    crashed = true;
    setTimeout(() => process.exit(87), Number(process.env.TP_RUNNER_FAULT_DELAY) || 0);
    return true;
  }

  function confirmDelivery(turn) {
    if (!crashAfterSend()) {
      acceptDelivery(location, delivery.file);
      if (turn) turnDeliveries.set(turn, [...turnDeliveries.get(turn) ?? [], delivery.file]);
    }
    delivery = undefined;
    deliveryError = "";
  }

  function completeTurn(turn, message) {
    const files = turnDeliveries.get(turn) ?? [];
    turnDeliveries.delete(turn);
    if (crashed) return;
    for (const file of files) completeDelivery(location, file, { stopReason: message.result?.stopReason, error: message.error?.message });
  }

  function recordSteeringDelivery(message) {
    if (delivery?.steerId === undefined || delivery.steerId !== message.id) return;
    const outcome = message.result?.outcome;
    if (outcome === "injected" || outcome === "startedNewTurn") confirmDelivery(currentTurn());
    else {
      // Not steered: the text waits to go out as an ordinary prompt once the turn ends.
      delete delivery.steerId;
      delete delivery.attempt;
      if (outcome !== "promptRequired") deliveryError = message.error?.message ?? "ACP could not steer the active turn";
    }
    status();
  }

  // Writes a reply to the agent; `done(error)` runs when the write completed or failed.
  function reply(rpc, result, done) {
    const frame = { jsonrpc: "2.0", id: rpc, result };
    if (client) {
      ownReplies.set(rpc, done);
      client.respond(frame);
    } else writeFrame(child.stdin, frame, done);
  }

  // Applies an accepted interrupt of the current turn before anything else reaches that turn: the
  // poll, a frontend's reply and a new request from the agent all take it first.
  function takeInterrupt() {
    const request = readJson(interrupt);
    if (!request) return;
    rmSync(interrupt, { force: true });
    if (request.turn !== currentTurn()) return;
    cancelledTurn = request.turn;
    if (client) {
      // ACP: after session/cancel the client answers the turn's pending requests as cancelled.
      client.cancel(session);
      for (const [rpc, dialog] of dialogs) {
        if (dialog.session === session) settleDialog(rpc, { outcome: "cancelled", reason: "its turn was interrupted" });
      }
    } else send("keys", "Escape");
  }

  // Sends the decision in force (this one unless another came first) to the agent, once. A request
  // of an interrupted turn is answered as cancelled whatever was decided.
  function settleDialog(rpc, decision) {
    const dialog = dialogs.get(rpc);
    dialogs.delete(rpc);
    settled.add(rpc);
    const final = interactions.decide(location, dialog.id, decision);
    let checked;
    try { checked = interactions.check(dialog.record, final); } catch { checked = { outcome: "cancelled" }; }
    const interrupted = !checked.outcome && dialog.record.turn !== undefined && dialog.record.turn === cancelledTurn;
    // Delivery is recorded only once the write to the agent completed; a failed write is recorded
    // as failed, and a runner gone before either leaves it unconfirmed.
    reply(rpc, interactions.reply(dialog.record, interrupted ? { outcome: "cancelled" } : checked), (error) => {
      if (checked.outcome) return;
      if (interrupted) interactions.delivered(location, dialog.id, "withdrawn", "its turn was interrupted before the answer was sent");
      else if (error) interactions.delivered(location, dialog.id, "failed", `the reply could not be written to the agent: ${error.message}`);
      else interactions.delivered(location, dialog.id, "delivered");
    });
    status();
  }

  // The agent no longer waits for this request: an undecided one is closed, an answer not yet
  // sent is recorded as withdrawn.
  function endDialog(rpc, outcome, reason) {
    const dialog = dialogs.get(rpc);
    dialogs.delete(rpc);
    settled.add(rpc);
    if (!interactions.decide(location, dialog.id, { outcome, reason }).outcome) interactions.delivered(location, dialog.id, "withdrawn", reason);
    status();
  }

  function stop(reason = "") {
    if (ending) return;
    ending = true;
    error = reason;
    clearInterval(interval);
    for (const { timer, reject } of optionRequests.values()) {
      clearTimeout(timer);
      reject(new Error(reason || "ACP adapter closed during setup"));
    }
    optionRequests.clear();
    child.stdin.end();
    if (child.pid) {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 1500);
      killTimer.unref();
    }
  }

  function refuseSetup(id, reason) {
    stop(reason);
    return { jsonrpc: "2.0", id, error: { code: -32602, message: reason } };
  }

  function finishSetup(message, opened, expected) {
    setups.delete(message.id);
    if (typeof opened === "string" && opened) {
      const options = message.result.configOptions ?? [];
      const refused = expected.find(({ configId, value }) => options.find(({ id }) => id === configId)?.currentValue !== value);
      if (refused) return refuseSetup(message.id, `ACP did not apply ${refused.configId} ${JSON.stringify(refused.value)}`);
      const actual = readConfig(options);
      // A resumed session keeps the original session's configuration, except what this launch sets.
      const requested = new Set(expected.map(({ configId }) => (configId === thinkingOption ? "thinking" : configId)));
      const changed = !ready && config.resume && Object.entries(config.original ?? {})
        .find(([key, value]) => value !== undefined && !requested.has(key) && actual[key] !== value);
      if (changed) {
        const [key, value] = changed;
        return refuseSetup(message.id, `ACP resumed session ${opened} with ${key} ${JSON.stringify(actual[key] ?? null)}, not the original ${JSON.stringify(value)}`);
      }
      sessionConfig = actual;
      session = opened;
      startupMode = fullAccess ? antigravityFullAccess : options.find(({ id }) => id === "mode")?.currentValue;
      ready = true;
      error = "";
    } else if (message.error) {
      error = message.error.message ?? "Could not open ACP session";
      if (!ready && config.resume && config.recheckCommit) {
        // Only a session the client no longer knows lets the recheck fall back to a new one.
        resumeFailed = unknownSession(message.error);
        stop(error);
      }
    }
    status();
    return message;
  }

  function readConfig(options) {
    const current = (id) => options.find((option) => option.id === id)?.currentValue;
    return { model: current("model"), mode: current("mode"), thinking: current(thinkingOption) };
  }

  // Keeps the recorded configuration current when a frontend changes it during the session.
  function trackConfig(message) {
    if (!ready || setups.has(message.id)) return;
    const update = message.params?.sessionId === session ? message.params.update : undefined;
    const options = message.result?.configOptions ?? update?.configOptions;
    if (Array.isArray(options)) sessionConfig = readConfig(options);
    else if (update?.sessionUpdate === "current_mode_update") sessionConfig = { ...sessionConfig, mode: update.currentModeId };
    else return;
    status();
  }

  function setOption(sessionId, option) {
    const id = `tp-option-${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        optionRequests.delete(id);
        reject(new Error(`Antigravity ACP did not respond to ${option.configId} setup`));
      }, inputTimeout);
      optionRequests.set(id, { timer, resolve, reject });
      writeFrame(child.stdin, { jsonrpc: "2.0", id, method: "session/set_config_option", params: { sessionId, ...option } });
    });
  }

  async function configureSession(message, opened, setup) {
    try {
      for (const option of setup.expected) {
        if (message.result.configOptions?.find(({ id }) => id === option.configId)?.currentValue === option.value) continue;
        const result = await setOption(opened, option);
        if (ending || !setups.has(message.id)) return;
        message.result.configOptions = result.configOptions;
      }
      writeFrame(toClient, finishSetup(message, opened, setup.expected));
    } catch (failure) {
      if (ending || !setups.has(message.id)) return;
      writeFrame(toClient, refuseSetup(message.id, `Antigravity ACP setup: ${failure.message}`));
    }
  }

  function fromTern(message) {
    let accepted;
    if (!message.method) {
      const sent = ownReplies.get(message.id);
      if (sent) {
        ownReplies.delete(message.id);
        writeFrame(child.stdin, message, sent);
        return false;
      }
      takeInterrupt();
      const dialog = dialogs.get(message.id);
      // A late frontend reply to a request already resolved stays here; other replies pass.
      if (!dialog) return settled.has(message.id) ? false : undefined;
      // A frontend answered natively; it competes with every other connection for the one decision.
      let decision;
      try { decision = interactions.check(dialog.record, interactions.fromReply(dialog.record, message)); }
      catch { return false; }
      settleDialog(message.id, decision);
      return false;
    }
    if (message.method === "initialize") {
      initializeId = message.id;
      if (sandboxed) {
        message.params.clientCapabilities = { ...message.params.clientCapabilities, fs: {}, terminal: false };
        return JSON.stringify(message);
      }
    }
    if (message.method === "$/cancel_request") {
      const requestId = message.params?.requestId;
      if (setups.delete(requestId)) status();
      if (antigravity && requestId !== undefined) {
        const continuation = [...prompts].find(([, entry]) => entry.replyTo === requestId && entry.replaces === undefined);
        if (continuation) return JSON.stringify({ ...message, params: { ...message.params, requestId: continuation[0] } });
      }
    }
    if (sessionMethods.has(message.method)) {
      if (realpathSync(message.params.cwd) !== config.cwd) throw new Error("ACP requested an unexpected working directory");
      if (!ready && config.resume && message.method === "session/new") {
        if (config.recheckCommit) {
          resumeFailed = true;
          writeFrame(toClient, refuseSetup(message.id, "Tern ACP could not resume the original session"));
          return false;
        }
        throw new Error("Tern ACP could not resume the original session");
      }
      if (config.additionalDirectories?.length) {
        message.params.additionalDirectories = [...new Set([
          ...(message.params.additionalDirectories ?? []), ...config.additionalDirectories,
        ])];
      }
      if (claudeEnv) useNativeClaude(message.params, claudeEnv);
      const fresh = message.method === "session/new" && !config.resume;
      const expected = message.method === "session/fork" && !config.native ? [] : fresh || antigravity ? initialOptions : resumedOptions;
      if (!antigravity) {
        const options = (message.params.configOptions ?? []).filter(({ configId }) => !expected.some((entry) => entry.configId === configId));
        options.push(...expected);
        // Claude's default mode, unless a resumed session has its own to keep.
        if (claude && message.method !== "session/fork" && !options.some(({ configId }) => configId === "mode")
          && (fresh || config.original?.mode === undefined)) {
          options.push({ configId: "mode", value: "default" });
        }
        if (options.length) message.params.configOptions = options;
      }
      setups.set(message.id, { resumed: message.params.sessionId, expected });
      status();
      return JSON.stringify(message);
    }
    if ((message.method === "session/prompt" || message.method === steeringMethod)
      && delivery && delivery.steerId === undefined && message.params.sessionId === session
      && message.params.prompt.some(({ type, text }) => type === "text" && text === delivery.text)) {
      if (message.method === steeringMethod) delivery.steerId = message.id;
      else accepted = delivery;
    }
    if (antigravity && message.method === steeringMethod) {
      const { sessionId, prompt } = message.params;
      const active = [...prompts].find(([, entry]) => entry.session === sessionId && entry.replaces === undefined);
      if (active && ![...prompts.values()].some(({ replaces }) => replaces === active[0])) {
        prompts.set(message.id, { ...active[1], replaces: active[0] });
        status();
        return JSON.stringify({ ...message, method: "session/prompt", params: { sessionId, prompt } });
      }
      const response = active
        ? { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "Antigravity is applying another steer" } }
        : { jsonrpc: "2.0", id: message.id, result: { outcome: "promptRequired", reason: "noRunningTurn" } };
      recordSteeringDelivery(response);
      writeFrame(toClient, response);
      return false;
    }
    if (message.method === "session/prompt") {
      const turn = randomUUID();
      prompts.set(message.id, { turn, session: message.params.sessionId });
      if (accepted) confirmDelivery(turn);
      status();
    }
  }

  function fromAgent(message) {
    if (sandboxed && /^(fs|terminal)\//.test(message.method)) {
      if (message.id !== undefined) writeFrame(child.stdin, { jsonrpc: "2.0", id: message.id,
        error: { code: -32601, message: "Worker filesystem and terminal tools must run inside Safehouse" } });
      return false;
    }
    if (message.method) {
      trackConfig(message);
      // A new request reusing an ID: only replies to the earlier, resolved request are dropped.
      if (message.id !== undefined) settled.delete(message.id);
      if (interactions.methods.has(message.method) && message.id !== undefined) {
        takeInterrupt();
        const record = { launchId: config.id, turn: currentTurn(), method: message.method, params: message.params ?? {} };
        dialogs.set(message.id, { session: message.params?.sessionId, id: interactions.open(location, record), record });
        // A request of a turn already interrupted is answered as cancelled at once, never left pending.
        if (record.turn !== undefined && record.turn === cancelledTurn) {
          settleDialog(message.id, { outcome: "cancelled", reason: "its turn was interrupted" });
          return client ? undefined : false;
        }
        status();
      } else if (message.method === "$/cancel_request" && dialogs.has(message.params?.requestId)) {
        endDialog(message.params.requestId, "cancelled", "the agent withdrew it");
      }
      return;
    }
    const optionRequest = optionRequests.get(message.id);
    if (optionRequest) {
      optionRequests.delete(message.id);
      clearTimeout(optionRequest.timer);
      if (message.result) optionRequest.resolve(message.result);
      else optionRequest.reject(new Error(message.error?.message ?? "Could not set ACP configuration"));
      return false;
    }
    trackConfig(message);
    let rewritten = false;
    if (initializeId !== undefined && message.id === initializeId) {
      initializeId = undefined;
      if (antigravity && message.result) {
        message.result._meta = { ...message.result._meta, steering: { supported: true } };
        rewritten = true;
      }
      steering = message.result?._meta?.steering?.supported === true;
      status();
    }
    const prompt = prompts.get(message.id);
    if (antigravity && prompt && message.result?.stopReason === "end_turn") {
      const continuation = [...prompts].find(([, entry]) => entry.replaces === message.id);
      if (continuation) {
        const [id, entry] = continuation;
        prompts.delete(message.id);
        delete entry.replaces;
        entry.replyTo = prompt.replyTo ?? message.id;
        const response = { jsonrpc: "2.0", id, result: { outcome: "injected" } };
        recordSteeringDelivery(response);
        return JSON.stringify(response);
      }
    }
    if (prompt?.replaces !== undefined && message.result) {
      message.result = { outcome: "injected" };
      rewritten = true;
    }
    recordSteeringDelivery(message);
    const setup = setups.get(message.id);
    if (setup) {
      const opened = message.result?.sessionId ?? (message.result && setup.resumed);
      if (opened && !ready && config.resume && opened !== config.resume) {
        throw new Error(`ACP resumed a different session (${opened}, not the original ${config.resume})`);
      }
      if (antigravity && opened && setup.expected.length) {
        void configureSession(message, opened, setup);
        return false;
      }
      return JSON.stringify(finishSetup(message, opened, setup.expected));
    }
    if (prompt) {
      prompts.delete(message.id);
      if (![...prompts.values()].some((entry) => entry.turn === prompt.turn)) completeTurn(prompt.turn, message);
      if (![...prompts.values()].some((entry) => entry.session === prompt.session)) {
        for (const [id, { session: owner }] of dialogs) if (owner === prompt.session) endDialog(id, "expired", "its turn ended");
      }
      if (prompt.replaces === undefined && prompt.replyTo !== undefined) {
        message.id = prompt.replyTo;
        rewritten = true;
      }
      status();
    }
    if (rewritten) return JSON.stringify(message);
  }

  function connect(input, output, observe) {
    const reader = createInterface({ input, crlfDelay: Infinity });
    reader.on("line", (line) => {
      if (ending || !line.trim()) return;
      try {
        const forwarded = observe(JSON.parse(line));
        if (forwarded !== false) output.write(`${forwarded ?? line}\n`);
      } catch (failure) { stop(failure.message); }
    });
    return reader;
  }

  // Headless: steer into the active turn, otherwise send an ordinary prompt.
  function handOver() {
    delivery.attempt = prompts.size ? "steer" : "prompt";
    client[delivery.attempt](session, delivery.text, deliveryRpc(delivery.file, delivery.attempt));
  }

  // What keeps an idle-only shutdown from being accepted, or "" when idle.
  function busy() {
    if (!ready || setups.size) return "its session is opening";
    if (dialogs.size) return "a request waits for an answer";
    if (prompts.size) return "a turn is running";
    if (delivery || delivering(location)) return "a prompt is claimed";
    return promptFiles(join(location, "queue")).length ? "a prompt is queued" : "";
  }

  // TP_RUNNER_SHUTDOWN_HOLD suspends the runner, while that file exists, at an idle-only request:
  // between finding itself idle and taking it (the file is empty), or after taking it and checking
  // again (the file says "accepted"), so tests can interleave a caller at that point.
  function holdShutdown(point) {
    const hold = process.env.TP_RUNNER_SHUTDOWN_HOLD;
    if (!hold || !existsSync(hold) || readText(hold).trim() !== point) return;
    writeFileSync(`${hold}.held`, "");
    while (existsSync(hold)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }

  function poll() {
    // Checked before anything is claimed below, so an accepted idle-only request ends an idle runner.
    const request = readJson(shutdown);
    if (request) {
      let reason = request.ifIdle ? busy() : "";
      // An idle-only request is taken only if its caller has not withdrawn it meanwhile (then the
      // runner goes on), and is still refused if a prompt arrived before it was taken.
      if (request.ifIdle && !reason) {
        holdShutdown("");
        reason = acceptShutdown(location) ? busy() : undefined;
        if (reason === "") holdShutdown("accepted");
      }
      if (reason === "") { stop(); return; }
      if (reason) {
        const { id } = readJson(join(location, "shutdown-accepted.json")) ?? request;
        // Prompts may be queued again once the accepted request is gone, before its caller hears why.
        rmSync(join(location, "shutdown-accepted.json"), { force: true });
        rmSync(shutdown, { force: true });
        writeJson(join(location, "shutdown-refused.json"), { id, reason, at: now() }, true);
      }
    }
    // An accepted interrupt goes first, so no answer decided meanwhile reaches its turn.
    takeInterrupt();
    // Answers another connection recorded for a pending request.
    for (const [rpc, { id, record }] of dialogs) {
      if (record.turn !== undefined && record.turn === cancelledTurn) continue;
      const decision = interactions.read(location, id)?.decision;
      if (decision) settleDialog(rpc, decision);
    }
    if (delivery) {
      // The headless client may confirm synchronously, clearing `delivery`.
      if (client && !delivery.attempt && !prompts.size) return handOver();
      if (prompts.size) delivery.deadline = Date.now() + inputTimeout;
      else if (Date.now() >= delivery.deadline) throw new Error("Tern ACP did not accept the queued prompt");
      return;
    }
    if (crashed || !ready || setups.size || (prompts.size ? !steering : dialogs.size)) return;
    const queued = nextPrompt(location, { steerOnly: prompts.size > 0 });
    if (!queued || !beginDelivery(location, queued.file)) return;
    delivery = { ...queued, deadline: Date.now() + inputTimeout };
    status();
    if (client) {
      handOver();
      return;
    }
    const event = { ev: "send", sf: "acp", id: "dock.composer.line.input", text: queued.text };
    send("text", `\x1b_tsp;e;${JSON.stringify(event)}\x1b\\`);
  }

  status();
  const clientInput = connect(client?.input ?? process.stdin, child.stdin, fromTern);
  const agentInput = connect(child.stdout, toClient, fromAgent);
  child.stderr.pipe(process.stderr, { end: false });
  clientInput.on("close", () => stop());
  child.stdin.on("error", (failure) => {
    pipeFailed = !ending && failure.code === "EPIPE";
    stop(failure.message);
  });
  process.stdout.on("error", () => stop());
  child.on("error", (failure) => stop(failure.message));
  child.once("close", (code, signal) => {
    const exit = code === 0 ? "" : `ACP adapter exited (${signal ?? code})`;
    // An adapter that exited on its own: its exit status explains the failed write to it.
    if (exit && pipeFailed) error = exit;
    stop(exit);
    clearTimeout(killTimer);
    ended = true;
    // The relay never forwarded a pending prompt; a steer it forwarded may have been applied.
    if (delivery && !crashed) {
      endDelivery(location, delivery.file, delivery.steerId === undefined ? "failed" : "uncertain", error || "the runner stopped");
    }
    for (const id of dialogs.keys()) endDialog(id, "expired", "the runner stopped");
    prompts.clear();
    status();
    exited.resolve();
  });
  const signals = ["SIGHUP", "SIGTERM", "SIGINT"];
  const handleSignal = () => stop();
  for (const signal of signals) process.on(signal, handleSignal);
  // TP_RUNNER_POLL_MS lets tests hold a recorded decision before the runner delivers it.
  interval = setInterval(() => {
    try { poll(); } catch (failure) { stop(failure.message); }
  }, Number(process.env.TP_RUNNER_POLL_MS) || 250);
  client?.open().catch((failure) => stop(`ACP session: ${failure.message}`));
  await exited.promise;
  clientInput.close();
  agentInput.close();
  if (!client) process.stdin.pause();
  for (const signal of signals) process.off(signal, handleSignal);
  if (error) throw new Error(error);
}

try {
  await withLifecycleLock({ root: location }, async () => {
    if (process.argv[3] !== `tp-launch-${config.id}`) throw new Error("invalid launch marker");
    const marker = openSync(join(location, "started"), "wx", 0o600);
    try { writeSync(marker, String(process.pid)); } finally { closeSync(marker); }
    try {
      verifyLaunch(config);
      if (!client && !/^[1-9]\d*$/.test(process.env.TERN_PANE ?? "")) throw new Error("Tern pane ID is missing");
      // An idle-only request is answered once the session is open (poll()).
      const pendingShutdown = readJson(shutdown);
      if (pendingShutdown && !pendingShutdown.ifIdle) writeState({ state: "exited", session: config.resume, session_config: original, ended: true });
      else await startAgent();
    } catch (failure) {
      if (!readJson(runtime)?.ended) {
        writeState({ state: "error", session: config.resume, session_config: original, ended: true, error: failure.message });
      }
      throw failure;
    }
  }, ".agent.lock", { wait: client ? 2000 : 0 });
} catch (failure) {
  console.error(failure.message);
  process.exitCode = 1;
}
