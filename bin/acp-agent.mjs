import { spawn } from "node:child_process";
import { closeSync, openSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { lifecycleStdio, withLifecycleLock } from "../orchestrator/lifecycle-lock.mjs";
import { now, readJson, sh, writeJson } from "../orchestrator/lib.mjs";
import { claimPrompt, nextPrompt, verifyLaunch } from "../orchestrator/tern.mjs";

const config = readJson(process.argv[2]);
const location = dirname(process.argv[2]);
const runtime = join(location, "runtime.json");
const shutdown = join(location, "shutdown.json");
const interrupt = join(location, "interrupt.json");
const sessionMethods = new Set(["session/new", "session/load", "session/resume", "session/fork"]);
const interactions = new Set(["session/request_permission", "elicitation/create"]);
const steeringMethod = "_session/steering";
const inputTimeout = 15_000;

function writeState(state) {
  writeJson(runtime, { ...state, ui: "acp", at: now() }, true);
}

function send(...input) {
  const { command, socket, configDir } = config.tern;
  const result = sh([command, "send", process.env.TERN_PANE, ...input], undefined, undefined, {
    timeout: 4000,
    env: { TERN_DAEMON_SOCKET: socket || process.env.TERN_DAEMON_SOCKET, TERN_CONFIG_DIR: configDir || undefined },
  });
  if (!result.ok) throw new Error(`Tern ACP input: ${result.out}`);
}

async function relay() {
  const { command, args, env } = config.adapter;
  const agentEnv = { ...process.env, ...env };
  if (config.profile === "claude") {
    delete agentEnv.CLAUDECODE;
    if (config.model?.includes("/")) agentEnv.ANTHROPIC_CUSTOM_MODEL_OPTION = config.model;
  }
  const initialOptions = [
    ["model", config.model], [config.profile === "claude" ? "effort" : "reasoning_effort", config.thinking], ["mode", config.mode],
  ].filter(([, value]) => value !== undefined).map(([configId, value]) => ({ configId, value }));
  const resumedOptions = initialOptions.filter(({ configId }) => configId === "mode");
  const child = spawn(command, args, { cwd: config.cwd, env: agentEnv, stdio: lifecycleStdio() });
  const setups = new Map();
  const prompts = new Map();
  const dialogs = new Map();
  const exited = Promise.withResolvers();
  let session = config.resume, ready = false, ending = false, ended = false, error = "";
  let startupMode;
  let initializeId, steering = false, delivery, deliveryError = "", killTimer, interval;

  function status() {
    const state = ended ? (error ? "error" : "exited") : dialogs.size ? "blocked"
      : prompts.size || delivery ? "working" : ready ? "idle" : "starting";
    writeState({ state, session, turn: prompts.values().next().value?.turn, steering, startup_mode: startupMode, ended, error: error || deliveryError });
  }

  function confirmDelivery() {
    claimPrompt(location, delivery.file);
    delivery = undefined;
    deliveryError = "";
  }

  function stop(reason = "") {
    if (ending) return;
    ending = true;
    error = reason;
    clearInterval(interval);
    child.stdin.end();
    if (child.pid) {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 1500);
      killTimer.unref();
    }
  }

  function fromTern(message) {
    if (!message.method) {
      if (dialogs.delete(message.id)) status();
      return;
    }
    if (message.method === "initialize") initializeId = message.id;
    if (message.method === "$/cancel_request" && setups.delete(message.params?.requestId)) status();
    if (sessionMethods.has(message.method)) {
      if (realpathSync(message.params.cwd) !== config.cwd) throw new Error("ACP requested an unexpected working directory");
      if (!ready && config.resume && message.method === "session/new") {
        throw new Error("Tern ACP could not resume the original session");
      }
      if (config.additionalDirectories?.length) {
        message.params.additionalDirectories = [...new Set([
          ...(message.params.additionalDirectories ?? []), ...config.additionalDirectories,
        ])];
      }
      let expected = [];
      if (message.method === "session/new" && !config.resume) expected = initialOptions;
      else if (message.method !== "session/fork") expected = resumedOptions;
      const options = (message.params.configOptions ?? []).filter(({ configId }) => !expected.some((entry) => entry.configId === configId));
      options.push(...expected);
      if (config.profile === "claude" && message.method !== "session/fork" && !options.some(({ configId }) => configId === "mode")) {
        options.push({ configId: "mode", value: "default" });
      }
      if (options.length) message.params.configOptions = options;
      setups.set(message.id, { resumed: message.params.sessionId, expected });
      status();
      return JSON.stringify(message);
    }
    if ((message.method === "session/prompt" || message.method === steeringMethod)
      && delivery && delivery.steerId === undefined && message.params.sessionId === session
      && message.params.prompt.some(({ type, text }) => type === "text" && text === delivery.text)) {
      if (message.method === steeringMethod) delivery.steerId = message.id;
      else confirmDelivery();
    }
    if (message.method === "session/prompt") {
      prompts.set(message.id, { turn: randomUUID(), session: message.params.sessionId });
      status();
    }
  }

  function fromAgent(message) {
    if (message.method) {
      if (interactions.has(message.method)) {
        dialogs.set(message.id, message.params?.sessionId);
        status();
      } else if (message.method === "$/cancel_request" && dialogs.delete(message.params?.requestId)) status();
      return;
    }
    if (initializeId !== undefined && message.id === initializeId) {
      initializeId = undefined;
      steering = message.result?._meta?.steering?.supported === true;
      status();
    }
    if (delivery?.steerId !== undefined && message.id === delivery.steerId) {
      const outcome = message.result?.outcome;
      if (outcome === "injected" || outcome === "startedNewTurn") confirmDelivery();
      else {
        delete delivery.steerId;
        if (outcome !== "promptRequired") deliveryError = message.error?.message ?? "ACP could not steer the active turn";
      }
      status();
    }
    if (setups.has(message.id)) {
      const { resumed, expected } = setups.get(message.id);
      setups.delete(message.id);
      const opened = message.result?.sessionId ?? (message.result && resumed);
      if (typeof opened === "string" && opened) {
        if (!ready && config.resume && opened !== config.resume) throw new Error("ACP resumed a different session");
        const options = message.result.configOptions ?? [];
        const refused = expected.find(({ configId, value }) => options.find(({ id }) => id === configId)?.currentValue !== value);
        if (refused) {
          stop(`ACP did not apply ${refused.configId} ${JSON.stringify(refused.value)}`);
          return JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: error } });
        }
        session = opened;
        startupMode = options.find(({ id }) => id === "mode")?.currentValue;
        ready = true;
        error = "";
      } else if (message.error) error = message.error.message ?? "Could not open ACP session";
      status();
    }
    const prompt = prompts.get(message.id);
    if (prompt) {
      prompts.delete(message.id);
      for (const [id, owner] of dialogs) if (owner === prompt.session) dialogs.delete(id);
      status();
    }
  }

  function connect(input, output, observe) {
    const reader = createInterface({ input, crlfDelay: Infinity });
    reader.on("line", (line) => {
      if (ending || !line.trim()) return;
      try {
        const forwarded = observe(JSON.parse(line)) ?? line;
        output.write(`${forwarded}\n`);
      } catch (failure) { stop(failure.message); }
    });
    return reader;
  }

  function poll() {
    if (readJson(shutdown)) { stop(); return; }
    const request = readJson(interrupt);
    if (request) {
      rmSync(interrupt);
      if (request.turn === prompts.values().next().value?.turn) send("keys", "Escape");
    }
    if (delivery) {
      if (prompts.size) delivery.deadline = Date.now() + inputTimeout;
      else if (Date.now() >= delivery.deadline) throw new Error("Tern ACP did not accept the queued prompt");
      return;
    }
    if (!ready || setups.size || (prompts.size ? !steering : dialogs.size)) return;
    const queued = nextPrompt(location, { steerOnly: prompts.size > 0 });
    if (!queued) return;
    delivery = { ...queued, deadline: Date.now() + inputTimeout };
    status();
    const event = { ev: "send", sf: "acp", id: "dock.composer.line.input", text: queued.text };
    send("text", `\x1b_tsp;e;${JSON.stringify(event)}\x1b\\`);
  }

  status();
  const clientInput = connect(process.stdin, child.stdin, fromTern);
  const agentInput = connect(child.stdout, process.stdout, fromAgent);
  child.stderr.pipe(process.stderr, { end: false });
  clientInput.on("close", () => stop());
  child.stdin.on("error", (failure) => stop(failure.message));
  process.stdout.on("error", () => stop());
  child.on("error", (failure) => stop(failure.message));
  child.once("close", (code, signal) => {
    stop(code === 0 ? "" : `ACP adapter exited (${signal ?? code})`);
    clearTimeout(killTimer);
    ended = true;
    dialogs.clear();
    prompts.clear();
    status();
    exited.resolve();
  });
  const signals = ["SIGHUP", "SIGTERM", "SIGINT"];
  const handleSignal = () => stop();
  for (const signal of signals) process.on(signal, handleSignal);
  interval = setInterval(() => {
    try { poll(); } catch (failure) { stop(failure.message); }
  }, 250);
  await exited.promise;
  clientInput.close();
  agentInput.close();
  process.stdin.pause();
  for (const signal of signals) process.off(signal, handleSignal);
  if (error) throw new Error(error);
}

try {
  await withLifecycleLock({ root: location }, async () => {
    if (process.argv[3] !== `tp-launch-${config.id}`) throw new Error("invalid launch marker");
    closeSync(openSync(join(location, "started"), "wx", 0o600));
    try {
      verifyLaunch(config);
      if (!/^[1-9]\d*$/.test(process.env.TERN_PANE ?? "")) throw new Error("Tern pane ID is missing");
      if (readJson(shutdown)) writeState({ state: "exited", session: config.resume, ended: true });
      else await relay();
    } catch (failure) {
      if (!readJson(runtime)?.ended) {
        writeState({ state: "error", session: config.resume, ended: true, error: failure.message });
      }
      throw failure;
    }
  }, ".agent.lock");
} catch (failure) {
  console.error(failure.message);
  process.exitCode = 1;
}
