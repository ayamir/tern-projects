import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { randomUUID } from "node:crypto";
import { antigravityFullAccess, nativeCodexEnv } from "../orchestrator/config.ts";
import { lifecycleStdio, withLifecycleLock } from "../orchestrator/lifecycle-lock.ts";
import { now, readJson, readText, sh, writeJson } from "../orchestrator/lib.ts";
import { withWorkerSandbox, type SandboxLaunch } from "../orchestrator/safehouse.ts";
import { headlessClient, quotaNoticeLimit, quotaTurnError, unknownSession, type AcpError, type AcpMessage, type AgentCapabilities, type ConfigSelect, type InitializeResult, type PromptParams, type SessionResult, type SessionUpdate, type TurnResult } from "../orchestrator/acp-client.ts";
import {
  acceptDelivery, acceptShutdown, beginDelivery, bootstrapFile, completeDelivery, delivering, deliveryRpc, endDelivery, nextPrompt, promptFiles, type PromptRecord,
} from "../orchestrator/prompt-queue.ts";
import { verifyLaunch, type LaunchPlacement } from "../orchestrator/working-copy.ts";
import * as interactions from "../orchestrator/interactions.ts";
import { acceptsConfigValue, configChanges, configChangeTimeout, configKind, configOption, configReplyGrace, configSnapshot, sessionConfigOf,
  setConfigMethod, thinkingConfigId,
  type ConfigChange, type ConfigChangeReply, type ConfigSnapshot } from "../orchestrator/session-config.ts";
import type { Decision, InteractionParams } from "../orchestrator/interactions.ts";
import type { LaunchConfig, RuntimeRecord, SessionConfig } from "../orchestrator/types.ts";
import { hostEmitter } from "../orchestrator/telemetry/emit.ts";
import { setWorkerObserver } from "../orchestrator/worker-services.ts";
import { hintLaunch } from "../orchestrator/watcher/launch.ts";

// The host emitter has captured its endpoint. Even helper processes started during
// sandbox preparation must not inherit it.
const sendFailure = hostEmitter();
delete process.env.TP_WATCHER_SOCKET;

type Rpc = AcpMessage["id"];
type Env = Record<string, string | undefined>;
// What `done(error)` gets once a frame was written.
type Written = (error?: Error | null) => void;
// A session configuration option this launch sets: model, thinking setting or mode.
interface ConfigOption { configId: string; value: unknown }
// A session open this runner relays: its expected options, whether a profile switch configures it,
// and the place it opens (cwd, directories, Claude routing) a new session would start in.
interface Setup { resumed?: string; expected: ConfigOption[]; reconfigure?: boolean; place?: SessionParams & { cwd: string; additionalDirectories?: string[] } }
interface ClaudeSettings { env?: Env; [key: string]: unknown }
interface ClaudeOptions { env?: Env; settings?: string | ClaudeSettings; [key: string]: unknown }
interface SessionParams { _meta?: { claudeCode?: { options?: ClaudeOptions; [key: string]: unknown }; [key: string]: unknown }; [key: string]: unknown }
// session/new, load, resume and fork params from the frontend.
interface SessionOpenParams extends SessionParams { cwd: string; sessionId?: string; additionalDirectories?: string[]; configOptions?: ConfigOption[] }

// Why a session/new, load, resume or fork request from the frontend cannot be relayed, or "" when
// it can. Load, resume and fork name an existing session; a config option sets an ID to a value ID
// (a string) or, marked `type: "boolean"`, to a boolean, as the pinned ACP SDK schema types it.
function invalidSessionParams(method: string, params: unknown): string {
  if (!params || typeof params !== "object") return "params must be an object";
  const { cwd, sessionId, additionalDirectories, configOptions } = params as Record<string, unknown>;
  if (typeof cwd !== "string") return "cwd must be a path";
  if ((["session/load", "session/resume", "session/fork"].includes(method) || sessionId != null) && (typeof sessionId !== "string" || !sessionId)) {
    return "sessionId must be a nonempty string";
  }
  if (additionalDirectories !== undefined && !(Array.isArray(additionalDirectories) && additionalDirectories.every((path) => typeof path === "string"))) {
    return "additionalDirectories must be an array of paths";
  }
  if (configOptions !== undefined && !(Array.isArray(configOptions) && configOptions.every((option) => {
    const { configId, type, value } = (option ?? {}) as Partial<ConfigOption> & { type?: unknown };
    return typeof option === "object" && typeof configId === "string" && configId !== "" && typeof value === (type === "boolean" ? "boolean" : "string");
  }))) {
    return 'configOptions must be an array of { configId, value } with a string ID and a string value, or a boolean one marked type: "boolean"';
  }
  return "";
}
interface InitializeParams { clientCapabilities?: Record<string, unknown>; [key: string]: unknown }
interface CancelParams { requestId?: Rpc; [key: string]: unknown }
// A request sent to the agent, by its JSON-RPC ID, until the agent answers it.
interface PromptEntry {
  turn: string; session?: string; replaces?: Rpc; replyTo?: Rpc;
  output: { text: string | null };
  observation?: { sequence: number; start: number };
}
// A request for a person, by the agent's JSON-RPC ID.
interface Dialog {
  session?: string;
  id: string;
  record: { launchId?: string; turn?: string; method: string; params: InteractionParams };
}
// The queued prompt being handed to the agent.
interface RunnerDelivery extends PromptRecord {
  file: string;
  deadline: number;
  steerId?: Rpc;
  attempt?: "steer" | "prompt";
}
interface ShutdownRequest { id?: string; ifIdle?: boolean }

// The runner starts only for a launch record; without one it fails at once, as before.
const config = readJson<LaunchConfig>(process.argv[2])!;
// Older thread launch records carry the brief but predate the sandbox field.
const sandboxed = config.sandbox !== "none" && (config.sandbox === "safehouse" || Boolean(config.brief));
const location = dirname(process.argv[2]);
const binding = config.binding as { coordinator?: string; thread?: string } | undefined;
const project = basename(resolve(location, "../../.."));
const observe = config.executor === "run" && config.id && (binding?.thread || binding?.coordinator === project) ? hintLaunch : undefined;
if (observe && sendFailure && binding?.thread) {
  setWorkerObserver(({ reason, ...fields }) => sendFailure({
    event: "agent.error", project, thread_id: binding.thread!, launch_id: config.id!,
    ...fields, ...(reason && { failure: reason }),
  }));
}
// An independent launch has no frontend on stdin/stdout; its runner is the ACP client.
const client = config.executor === "run"
  ? headlessClient({ cwd: config.cwd, resume: config.resume, transcript: join(location, "events.jsonl") }) : undefined;
const runtime = join(location, "runtime.json");
// A resumed launch keeps the original session's configuration until its session opens.
const original = config.resume ? config.original : undefined;
const viewConfig = config.resume && !config.reconfigure ? config.viewConfig : undefined;
const launchModel = viewConfig ? original?.model : config.model;
const shutdown = join(location, "shutdown.json");
const interrupt = join(location, "interrupt.json");
const sessionMethods = new Set(["session/new", "session/load", "session/resume", "session/fork"]);
const steeringMethod = "_session/steering";
const inputTimeout = 15_000;
// `done(error)` runs once the frame is written to the stream, or with the error if it could not be.
const writeFrame = (stream: Writable | NodeJS.WritableStream, frame: unknown, done?: Written): boolean => stream.write(`${JSON.stringify(frame)}\n`, done);
const toClient = client?.output ?? process.stdout;

const nativeClaudeEnv: Record<string, string> = {
  ANTHROPIC_BASE_URL: "", ANTHROPIC_AUTH_TOKEN: "", ANTHROPIC_API_KEY: "", CLAUDE_CODE_OAUTH_TOKEN: "",
  ANTHROPIC_CUSTOM_HEADERS: "", ANTHROPIC_MODEL: "", CLAUDE_CODE_MODEL_CAPABILITIES: "",
  ANTHROPIC_DEFAULT_OPUS_MODEL: "", ANTHROPIC_DEFAULT_SONNET_MODEL: "", ANTHROPIC_DEFAULT_HAIKU_MODEL: "", ANTHROPIC_SMALL_FAST_MODEL: "",
  CLAUDE_CODE_USE_BEDROCK: "0", CLAUDE_CODE_USE_VERTEX: "0", CLAUDE_CODE_USE_FOUNDRY: "0",
};

function useNativeClaude(params: SessionParams, env: Env): void {
  const meta = params._meta ??= {};
  const claude = meta.claudeCode ??= {};
  const options = claude.options ?? {};
  const settings = typeof options.settings === "string" ? readJson<ClaudeSettings>(resolve(config.cwd, options.settings), {}) : options.settings;
  claude.options = {
    ...options, env: { ...options.env, ...env },
    settings: { ...settings, ...(launchModel && { model: launchModel }), apiKeyHelper: "", env: { ...settings?.env, ...env } },
  };
}

// close_if_idle: this runner refuses an idle-only shutdown request while busy. Runners released
// before it (c4df246) stop on any request, so TP never sends them one it means to be conditional.
let opened = false;
function writeState(state: RuntimeRecord): void {
  writeJson(runtime, { ...state, ui: "acp", pid: process.pid, close_if_idle: true, at: now() }, true);
  if (observe && (state.ended || (state.opened && !opened))) {
    opened = true;
    observe({ event: "launch.observed", project, thread_id: binding?.thread, launch_id: config.id!,
      stage: state.ended ? "exited" : "opened", at_ms: Date.now() });
  }
}

function send(...input: string[]): void {
  const { command, socket, configDir } = config.tern!;
  const result = sh([command, "send", process.env.TERN_PANE as string, ...input], undefined, undefined, {
    timeout: 4000,
    env: { TERN_DAEMON_SOCKET: socket || process.env.TERN_DAEMON_SOCKET, TERN_CONFIG_DIR: configDir || undefined },
  });
  if (!result.ok) throw new Error(`Tern ACP input: ${result.out}`);
}

async function startAgent(): Promise<void> {
  const { env } = config.adapter;
  const claude = config.profile === "claude";
  const inheritedEnv: Env = { ...process.env, ...env };
  delete inheritedEnv.TP_WATCHER_SOCKET;
  const localBin = join(homedir(), ".local", "bin");
  const searchPath = (inheritedEnv.PATH ?? "/usr/bin:/bin").split(delimiter);
  if (!searchPath.includes(localBin)) inheritedEnv.PATH = [...searchPath, localBin].join(delimiter);
  const agentEnv = config.native && config.profile === "codex" ? nativeCodexEnv(inheritedEnv) : inheritedEnv;
  const claudeEnv = claude && config.native
    ? { ...nativeClaudeEnv, ANTHROPIC_CUSTOM_MODEL_OPTION: launchModel ?? "" } : undefined;
  if (claude) {
    delete agentEnv.CLAUDECODE;
    if (claudeEnv) Object.assign(agentEnv, claudeEnv);
    else if (launchModel?.includes("/")) agentEnv.ANTHROPIC_CUSTOM_MODEL_OPTION = launchModel;
  }
  const run = (launch: SandboxLaunch) => relay(launch, claudeEnv);
  if (sandboxed) return withWorkerSandbox(config, location, agentEnv, run);
  return run({ ...config.adapter, env: agentEnv });
}

async function relay(launch: SandboxLaunch, claudeEnv?: Env): Promise<void> {
  const claude = config.profile === "claude";
  const antigravity = config.profile === "antigravity";
  const fullAccess = antigravity && config.mode === antigravityFullAccess;
  const thinkingOption = thinkingConfigId(config.profile);
  const initialOptions: ConfigOption[] = [
    ["model", config.model], [thinkingOption, config.thinking], ["mode", fullAccess ? "default" : config.mode],
  ].filter(([, value]) => value !== undefined).map(([configId, value]) => ({ configId: configId as string, value }));
  // The mode TP opens a new session with when the profile names none: Claude's default, or the one
  // Codex takes from INITIAL_AGENT_MODE. Otherwise the client reports its own (session/options).
  const freshMode = claude ? "default" : config.adapter.env?.INITIAL_AGENT_MODE;
  // An ordinary resume carries the view's latest choices along with the mode from TP. Sessions
  // with no view edits keep the client-specific resume behavior.
  const modeOptions = initialOptions.filter(({ configId }) => configId === "mode");
  const resumedOptions = viewConfig ? [...viewConfig, ...modeOptions]
    : config.native || config.reconfigure || antigravity ? initialOptions : modeOptions;
  // stdin, stdout and stderr are always pipes; lifecycleStdio() only adds lock descriptors after them.
  const child = spawn(launch.command, launch.args, { cwd: config.cwd, env: launch.env, stdio: lifecycleStdio() }) as ChildProcessWithoutNullStreams;
  const optionRequests = new Map<Rpc, { timer: NodeJS.Timeout; resolve: (result: SessionResult) => void; reject: (error: Error) => void }>();
  let currentOptions: ConfigSelect[] = [], changingConfig = false, viewEdited = Boolean(viewConfig), lastViewConfig: string | undefined;
  // The client answers session/options: the options a new session would start with.
  let startOptions = false;
  const setups = new Map<Rpc, Setup>();
  const prompts = new Map<Rpc, PromptEntry>();
  let turnSequence = 0;
  // Pending requests for a person, by the agent's JSON-RPC ID: { session, id (interaction ID), record }.
  const dialogs = new Map<Rpc, Dialog>();
  // Requests already resolved: a late reply from a frontend to one of these never reaches the agent.
  const settled = new Set<Rpc>();
  // The runner's own replies passing through the headless client, by JSON-RPC ID: run once written.
  const ownReplies = new Map<Rpc, Written | undefined>();
  // The turn an accepted interrupt cancelled: its requests are only ever answered as cancelled.
  let cancelledTurn: string | undefined;
  const exited = Promise.withResolvers<void>();
  let session: string | undefined = config.resume, ready = false, ending = false, ended = false, error = "";
  let turnError: string | undefined;
  // The session's model, mode and thinking setting as the client reported them. Until a resumed
  // session opens, the original session's are kept, as `session` keeps its ID.
  let startupMode: string | undefined, resumeFailed: boolean | undefined, sessionConfig: SessionConfig | null | undefined = original, pipeFailed = false;
  let initializeId: Rpc, steering = false, delivery: RunnerDelivery | undefined, deliveryError = "", killTimer: NodeJS.Timeout | undefined,
    interval: NodeJS.Timeout | undefined, crashed = false;
  let agentCapabilities: AgentCapabilities | undefined;
  // Deliveries accepted into each turn, recorded as completed when that turn ends.
  const turnDeliveries = new Map<string, string[]>();
  const currentTurn = () => prompts.values().next().value?.turn;

  function status(): void {
    const failure = turnError || error;
    const state = ended ? (failure ? "error" : "exited") : dialogs.size ? "blocked"
      : prompts.size || delivery ? "working" : turnError ? "error" : ready ? "idle" : "starting";
    writeState({
      state, session, session_config: sessionConfig, turn: prompts.values().next().value?.turn, steering, startup_mode: startupMode,
      agent_capabilities: agentCapabilities,
      // The session opened with this launch's configuration confirmed.
      ...(ready && { opened: true }),
      ended, error: failure || deliveryError, resume_failed: resumeFailed,
    });
  }

  // Test hook (TP_RUNNER_FAULT=after-send:<request ID>): the runner dies after handing that
  // delivery to ACP but before recording it, optionally TP_RUNNER_FAULT_DELAY ms later.
  function crashAfterSend(): boolean {
    if (process.env.TP_RUNNER_FAULT !== `after-send:${delivery!.key}`) return false;
    crashed = true;
    setTimeout(() => process.exit(87), Number(process.env.TP_RUNNER_FAULT_DELAY) || 0);
    return true;
  }

  function confirmDelivery(turn: string | undefined): void {
    if (!crashAfterSend()) {
      acceptDelivery(location, delivery!.file);
      if (binding?.thread && delivery!.file !== bootstrapFile) observe?.({ event: "thread.prompted", project, thread_id: binding.thread,
        launch_id: config.id!, at_ms: delivery!.at });
      if (turn) turnDeliveries.set(turn, [...turnDeliveries.get(turn) ?? [], delivery!.file]);
    }
    delivery = undefined;
    deliveryError = "";
  }

  function completeTurn(turn: string, stopReason: string | undefined, error: string | undefined): void {
    const files = turnDeliveries.get(turn) ?? [];
    turnDeliveries.delete(turn);
    if (crashed) return;
    for (const file of files) completeDelivery(location, file, { stopReason, error });
  }

  function observeEnd({ turn, observation }: PromptEntry, message?: AcpMessage, finished?: number, failure?: string): void {
    if (!observation) return;
    const stop = (message?.result as TurnResult | undefined)?.stopReason;
    const outcome = cancelledTurn === turn || stop === "cancelled" ? "cancelled"
      : failure ? "failed" : stop === "end_turn" ? "ok" : "uncertain";
    observe?.({ event: "coordinator.turn", project, launch_id: config.id!, turn_id: turn, stage: "end", outcome,
      at_ms: Date.now(), duration_ms: finished === undefined ? undefined : Math.round(finished - observation.start), sequence: observation.sequence });
  }

  function recordSteeringDelivery(message: AcpMessage): void {
    if (delivery?.steerId === undefined || delivery.steerId !== message.id) return;
    const outcome = (message.result as TurnResult | undefined)?.outcome;
    if (outcome === "injected" || outcome === "startedNewTurn") confirmDelivery(currentTurn());
    else {
      // Input that wasn't steered goes out as an ordinary prompt once the turn ends.
      delete delivery.steerId;
      delete delivery.attempt;
      if (outcome !== "promptRequired") deliveryError = message.error?.message ?? "ACP could not steer the active turn";
    }
    status();
  }

  // Writes a reply to the agent; `done(error)` runs when the write completed or failed.
  function reply(rpc: Rpc, result: unknown, done: Written): void {
    const frame = { jsonrpc: "2.0", id: rpc, result };
    if (client) {
      ownReplies.set(rpc, done);
      client.respond(frame);
    } else writeFrame(child.stdin, frame, done);
  }

  // Applies an accepted interrupt of the current turn before anything else reaches that turn: the
  // poll, a frontend's reply and a new request from the agent all take it first.
  function takeInterrupt(): void {
    const request = readJson<{ turn?: string }>(interrupt);
    if (!request) return;
    rmSync(interrupt, { force: true });
    if (request.turn === undefined || request.turn !== currentTurn() || request.turn === cancelledTurn) return;
    cancelledTurn = request.turn;
    if (client) {
      // ACP: after session/cancel the client answers the turn's pending requests as cancelled.
      client.cancel(session as string);
      for (const [rpc, dialog] of dialogs) {
        if (dialog.session === session) settleDialog(rpc, { outcome: "cancelled", reason: "its turn was interrupted" });
      }
    } else send("keys", "Escape");
  }

  // Sends the decision in force (this one unless another came first) to the agent, once. A request
  // of an interrupted turn is answered as cancelled whatever was decided.
  function settleDialog(rpc: Rpc, decision: Decision): void {
    const dialog = dialogs.get(rpc)!;
    const final = interactions.decide(location, dialog.id, decision);
    // Stop can publish its interrupt while we read or claim the decision. Recheck before
    // writing the reply. Taking the interrupt can settle this dialog itself.
    takeInterrupt();
    if (!dialogs.delete(rpc)) return;
    settled.add(rpc);
    let checked: Decision;
    try { checked = interactions.check(dialog.record, final!); } catch { checked = { outcome: "cancelled" }; }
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
  function endDialog(rpc: Rpc, outcome: string, reason: string): void {
    const dialog = dialogs.get(rpc)!;
    dialogs.delete(rpc);
    settled.add(rpc);
    if (!interactions.decide(location, dialog.id, { outcome, reason })!.outcome) interactions.delivered(location, dialog.id, "withdrawn", reason);
    status();
  }

  function stop(reason = ""): void {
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

  function refuseSetup(id: Rpc, reason: string): AcpMessage {
    stop(reason);
    return { jsonrpc: "2.0", id, error: { code: -32602, message: reason } };
  }

  function finishSetup(message: AcpMessage, opened: unknown, expected: ConfigOption[]): AcpMessage {
    setups.delete(message.id);
    if (typeof opened === "string" && opened) {
      const options = (message.result as SessionResult).configOptions ?? [];
      const refused = expected.find(({ configId, value }) => options.find(({ id }) => id === configId)?.currentValue !== value);
      if (refused) return refuseSetup(message.id, `ACP did not apply ${refused.configId} ${JSON.stringify(refused.value)}`);
      const actual = sessionConfigOf(options, thinkingOption);
      // A resumed session keeps the original session's configuration, except what this launch sets.
      // A profile switch confirmed every option the new model offers above instead.
      const requested = new Set(expected.map(({ configId }) => (configId === thinkingOption ? "thinking" : configId)));
      const changed = !ready && config.resume && !config.reconfigure && Object.entries(config.original ?? {})
        .find(([key, value]) => value !== undefined && !requested.has(key) && actual[key as keyof SessionConfig] !== value);
      if (changed) {
        const [key, value] = changed;
        return refuseSetup(message.id, `ACP resumed session ${opened} with ${key} ${JSON.stringify(actual[key as keyof SessionConfig] ?? null)}, not the original ${JSON.stringify(value)}`);
      }
      session = opened;
      rememberConfig(options);
      startupMode = fullAccess ? antigravityFullAccess : options.find(({ id }) => id === "mode")?.currentValue as string | undefined;
      ready = true;
      error = "";
      turnError = undefined;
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

  function rememberConfig(options: ConfigSelect[], edited = false): void {
    currentOptions = options;
    sessionConfig = sessionConfigOf(options, thinkingOption);
    viewEdited ||= edited;
    if (client && session) writeJson(configSnapshot(location), { sessionId: session, configOptions: options, edited: viewEdited } satisfies ConfigSnapshot, true);
  }

  // Keeps the recorded configuration current when a frontend changes it during the session.
  function trackConfig(message: AcpMessage): void {
    if (!ready || setups.has(message.id)) return;
    const update = (message.params as SessionUpdate | undefined)?.sessionId === session ? (message.params as SessionUpdate).update : undefined;
    const options = (message.result as SessionResult | undefined)?.configOptions ?? update?.configOptions;
    if (Array.isArray(options)) rememberConfig(options);
    else if (update?.sessionUpdate === "current_mode_update") sessionConfig = { ...sessionConfig, mode: update.currentModeId };
    else return;
    status();
  }

  // A request of the runner's own to the agent, answered through optionRequests.
  function request(method: string, params: object, timeout = inputTimeout, id = `tp-option-${randomUUID()}`): Promise<SessionResult> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        optionRequests.delete(id);
        reject(new Error(`ACP did not respond to ${method}`));
      }, timeout);
      optionRequests.set(id, { timer, resolve, reject });
      writeFrame(child.stdin, { jsonrpc: "2.0", id, method, params });
    });
  }

  function publishViewConfig(options: ConfigSelect[]): void {
    rememberConfig(options, true);
    status();
    writeFrame(toClient, { jsonrpc: "2.0", method: "session/update", params: { sessionId: session,
      update: { sessionUpdate: "config_option_update", configOptions: options } } });
  }

  async function applyViewConfig(change: ConfigChange): Promise<ConfigChangeReply> {
    const invalid = (message: string): ConfigChangeReply => ({ error: { code: -32602, message } });
    if (change.expectedLaunchId !== config.id) return invalid("configuration change belongs to a different launch");
    if (change.sessionId !== session) return invalid("session does not match this launch");
    const { configId, value, type } = change;
    const option = configOption(currentOptions, configId);
    const kind = option && configKind(option);
    if (configId === "mode" || kind === "mode") return invalid("permission mode is managed by TP and cannot be changed in an attached view");
    if (!option) return invalid(`the current session does not declare configuration option ${configId}`);
    if (!kind) return invalid(`configuration option ${configId} cannot be changed in an attached view`);
    if (!acceptsConfigValue(option, change)) return invalid(`the current session does not offer ${JSON.stringify(value)} for ${option.id}`);
    const timeout = change.deadline - Date.now();
    if (timeout <= 0) return { error: { code: -32000, message: "configuration change timed out before it reached the ACP agent" } };
    try {
      lastViewConfig = `tp-view-config-${randomUUID()}`;
      const result = await request(setConfigMethod, { sessionId: session, configId: option.id, value, ...(type && { type }) }, timeout, lastViewConfig);
      const options = result.configOptions;
      if (!Array.isArray(options) || options.find(({ id }) => id === option.id)?.currentValue !== value) {
        return { error: { code: -32000, message: `ACP did not apply ${option.id} ${JSON.stringify(value)}` } };
      }
      publishViewConfig(options);
      return { result: { configOptions: options } };
    } catch (failure) {
      const error = failure as Error & { rpcError?: AcpError };
      return { error: error.rpcError ?? { code: -32000, message: ending ? `launch ${config.id} stopped before answering the configuration change` : error.message } };
    }
  }

  function pollConfig(): void {
    if (!client || !ready || changingConfig) return;
    const root = configChanges(location);
    if (!existsSync(root)) return;
    for (const name of readdirSync(root).sort()) {
      if (!/^\d+-[a-f0-9-]{36}$/.test(name)) continue;
      const dir = join(root, name);
      if (Date.now() >= Number(name.split("-", 1)[0]) + configChangeTimeout + 2 * configReplyGrace) {
        rmSync(dir, { recursive: true, force: true });
        continue;
      }
      const response = join(dir, "response.json");
      if (existsSync(response)) continue;
      const change = readJson<ConfigChange>(join(dir, "request.json"));
      if (!change) continue;
      changingConfig = true;
      void applyViewConfig(change).then((reply) => writeJson(response, reply, true)).catch((failure: NodeJS.ErrnoException) => {
        // The view can close or remove its request while the agent is answering.
        if (failure.code !== "ENOENT") console.error(`ACP configuration change: ${failure.message}`);
      }).finally(() => { changingConfig = false; });
      return;
    }
  }

  async function configureSession(message: AcpMessage, opened: string, setup: Setup): Promise<void> {
    const current = () => (message.result as SessionResult).configOptions ?? [];
    // Sets each option that differs; false once the setup was cancelled or the runner is ending.
    const apply = async (options: ConfigOption[]): Promise<boolean> => {
      for (const option of options) {
        if (current().find(({ id }) => id === option.configId)?.currentValue === option.value) continue;
        const result = await request(setConfigMethod, { sessionId: opened, ...option });
        if (ending || !setups.has(message.id)) return false;
        (message.result as SessionResult).configOptions = result.configOptions;
      }
      return true;
    };
    // A profile switch sets each option its profile leaves out, and the session still offers, to what
    // a new session in the same place starts with, as the client reports it: the model first, then
    // the thinking level (known only for that starting model) and the mode TP or the client starts in.
    const reset: ConfigOption[] = [];
    let start: ConfigSelect[] | undefined;
    const startValue = async (id: string): Promise<unknown> => {
      if (!startOptions) return undefined;
      const { cwd, additionalDirectories, _meta } = setup.place!;
      start ??= (await request("session/options", { cwd, ...(additionalDirectories && { additionalDirectories }), ...(_meta && { _meta }) })).configOptions ?? [];
      return start.find((option) => option.id === id)?.currentValue;
    };
    const restore = async (id: string): Promise<boolean> => {
      if (setup.expected.some(({ configId }) => configId === id) || !current().some((option) => option.id === id)) return true;
      const model = current().find((option) => option.id === "model")?.currentValue;
      const value = id === "mode" && freshMode ? freshMode
        : id !== thinkingOption || model === await startValue("model") ? await startValue(id) : undefined;
      if (value === undefined) {
        throw new Error(`the client does not report the ${id} a new session starts with${id === thinkingOption ? ` on ${model}` : ""}; `
          + "set it in the profile or restart with --fresh");
      }
      reset.push({ configId: id, value });
      return apply([{ configId: id, value }]);
    };
    try {
      if (!await apply(setup.expected)) return;
      if (setup.reconfigure) for (const id of ["model", thinkingOption, "mode"]) if (!await restore(id)) return;
      writeFrame(toClient, finishSetup(message, opened, [...setup.expected, ...reset]));
    } catch (failure) {
      if (ending || !setups.has(message.id)) return;
      writeFrame(toClient, refuseSetup(message.id, `ACP setup: ${(failure as Error).message}`));
    }
  }

  // What goes on to the agent: false drops the frame, a string replaces it, undefined forwards it.
  function fromTern(message: AcpMessage): string | false | undefined {
    let accepted: RunnerDelivery | undefined;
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
      let decision: Decision;
      try { decision = interactions.check(dialog.record, interactions.fromReply(dialog.record, message as { result?: interactions.ReplyResult; error?: AcpMessage["error"] })); }
      catch { return false; }
      settleDialog(message.id, decision);
      return false;
    }
    if (message.method === "initialize") {
      initializeId = message.id;
      if (sandboxed) {
        (message.params as InitializeParams).clientCapabilities = { ...(message.params as InitializeParams).clientCapabilities, fs: {}, terminal: false };
        return JSON.stringify(message);
      }
    }
    if (message.method === "$/cancel_request") {
      const requestId = (message.params as CancelParams | undefined)?.requestId;
      if (setups.delete(requestId)) status();
      if (antigravity && requestId !== undefined) {
        const continuation = [...prompts].find(([, entry]) => entry.replyTo === requestId && entry.replaces === undefined);
        if (continuation) return JSON.stringify({ ...message, params: { ...(message.params as CancelParams), requestId: continuation[0] } });
      }
    }
    if (sessionMethods.has(message.method)) {
      const invalid = invalidSessionParams(message.method, message.params);
      if (invalid) {
        writeFrame(toClient, refuseSetup(message.id, `${message.method}: ${invalid}`));
        return false;
      }
      const params = message.params as SessionOpenParams;
      if (realpathSync(params.cwd) !== config.cwd) throw new Error("ACP requested an unexpected working directory");
      if (!ready && config.resume && message.method === "session/new") {
        if (config.recheckCommit) {
          resumeFailed = true;
          writeFrame(toClient, refuseSetup(message.id, "Tern ACP could not resume the original session"));
          return false;
        }
        throw new Error("Tern ACP could not resume the original session");
      }
      if (config.additionalDirectories?.length) {
        params.additionalDirectories = [...new Set([
          ...(params.additionalDirectories ?? []), ...config.additionalDirectories,
        ])];
      }
      if (claudeEnv) useNativeClaude(params, claudeEnv);
      const fresh = message.method === "session/new" && !config.resume;
      const expected = message.method === "session/fork" && !config.native ? [] : fresh ? initialOptions : resumedOptions;
      if (!antigravity) {
        const options: ConfigOption[] = (params.configOptions ?? []).filter(({ configId }: ConfigOption) => !expected.some((entry) => entry.configId === configId));
        options.push(...expected);
        // Claude's default mode, unless a resumed session has its own to keep.
        if (claude && message.method !== "session/fork" && !options.some(({ configId }) => configId === "mode")
          && (fresh || config.original?.mode === undefined)) {
          options.push({ configId: "mode", value: "default" });
        }
        if (options.length) params.configOptions = options;
      }
      setups.set(message.id, { resumed: params.sessionId, expected, reconfigure: !ready && !fresh && message.method !== "session/fork" && config.reconfigure === true, place: params });
      status();
      return JSON.stringify(message);
    }
    if ((message.method === "session/prompt" || message.method === steeringMethod) && delivery && delivery.steerId === undefined) {
      const kind = message.method === steeringMethod ? "steer" : "prompt";
      const params = message.params as Partial<PromptParams> | undefined;
      // Independent launches assign the RPC ID when sending; legacy panes still submit text
      // through Tern's composer, which assigns its own ID.
      const matches = client ? delivery.attempt === kind && message.id === deliveryRpc(delivery.file, kind)
        : Array.isArray(params?.prompt) && params.prompt.some(({ type, text }) => type === "text" && text === delivery!.text);
      if (matches && params?.sessionId === session) {
        if (kind === "steer") delivery.steerId = message.id;
        else accepted = delivery;
      }
    }
    if (antigravity && message.method === steeringMethod) {
      const { sessionId, prompt } = message.params as PromptParams;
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
      const entry: PromptEntry = { turn, session: (message.params as PromptParams).sessionId, output: { text: "" } };
      turnError = undefined;
      if (observe && binding?.coordinator === project) {
        entry.observation = { sequence: ++turnSequence, start: performance.now() };
      }
      prompts.set(message.id, entry);
      if (accepted) confirmDelivery(turn);
      status();
      if (entry.observation) observe?.({ event: "coordinator.turn", project, launch_id: config.id!, turn_id: turn, stage: "begin",
        at_ms: Date.now(), sequence: entry.observation.sequence });
    }
  }

  function trackTurnOutput(message: AcpMessage): void {
    if (message.method !== "session/update" || !prompts.size) return;
    const { sessionId, update } = (message.params as SessionUpdate | undefined) ?? {};
    const turn = [...prompts.values()].find((entry) => entry.session === sessionId);
    if (!turn || !update) return;
    const { output } = turn;
    // Start a fresh text segment after tool activity so detection uses the final assistant text.
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") output.text = "";
    else if (update.sessionUpdate === "agent_message_chunk" && output.text !== null) {
      const { content } = update;
      output.text = content?.type === "text" && typeof content.text === "string" && output.text.length + content.text.length <= quotaNoticeLimit
        ? output.text + content.text : null;
    }
  }

  // What goes on to the client: false drops the frame, a string replaces it, undefined forwards it.
  function fromAgent(message: AcpMessage): string | false | undefined {
    if (sandboxed && /^(fs|terminal)\//.test(message.method as string)) {
      if (message.id !== undefined) writeFrame(child.stdin, { jsonrpc: "2.0", id: message.id,
        error: { code: -32601, message: "Worker filesystem and terminal tools must run inside Safehouse" } });
      return false;
    }
    if (message.method) {
      trackConfig(message);
      trackTurnOutput(message);
      // A new request reusing an ID: only replies to the earlier, resolved request are dropped.
      if (message.id !== undefined) settled.delete(message.id);
      if (interactions.methods.has(message.method) && message.id !== undefined) {
        takeInterrupt();
        const record: Dialog["record"] = { launchId: config.id, turn: currentTurn(), method: message.method, params: (message.params ?? {}) as InteractionParams };
        dialogs.set(message.id, { session: (message.params as { sessionId?: string } | undefined)?.sessionId, id: interactions.open(location, record), record });
        // A request of a turn already interrupted is answered as cancelled at once, never left pending.
        if (record.turn !== undefined && record.turn === cancelledTurn) {
          settleDialog(message.id, { outcome: "cancelled", reason: "its turn was interrupted" });
          return client ? undefined : false;
        }
        status();
      } else if (message.method === "$/cancel_request" && dialogs.has((message.params as CancelParams | undefined)?.requestId)) {
        endDialog((message.params as CancelParams).requestId, "cancelled", "the agent withdrew it");
      }
      return;
    }
    const optionRequest = optionRequests.get(message.id);
    if (optionRequest) {
      optionRequests.delete(message.id);
      clearTimeout(optionRequest.timer);
      if (message.result && typeof message.result === "object") optionRequest.resolve(message.result as SessionResult);
      else optionRequest.reject(Object.assign(new Error(message.error?.message ?? "Could not set ACP configuration"), { rpcError: message.error }));
      return false;
    }
    if (client && typeof message.id === "string" && message.id.startsWith("tp-view-config-")) {
      // A timed-out caller may be gone when its agent finally applies the change. A response to
      // a superseded request cannot replace the current options.
      const options = (message.result as SessionResult | undefined)?.configOptions;
      if (message.id === lastViewConfig && Array.isArray(options)) publishViewConfig(options);
      return false;
    }
    trackConfig(message);
    let rewritten = false;
    if (initializeId !== undefined && message.id === initializeId) {
      initializeId = undefined;
      if (client && message.result) agentCapabilities = (message.result as InitializeResult).agentCapabilities ?? {};
      if (antigravity && message.result) {
        (message.result as SessionResult)._meta = { ...(message.result as SessionResult)._meta, steering: { supported: true } };
        rewritten = true;
      }
      steering = (message.result as SessionResult | undefined)?._meta?.steering?.supported === true;
      startOptions = (message.result as { agentCapabilities?: { sessionCapabilities?: { options?: unknown } } } | undefined)?.agentCapabilities?.sessionCapabilities?.options != null;
      status();
    }
    const prompt = prompts.get(message.id);
    const stopReason = (message.result as TurnResult | undefined)?.stopReason;
    if (antigravity && prompt && stopReason === "end_turn") {
      const continuation = [...prompts].find(([, entry]) => entry.replaces === message.id);
      if (continuation) {
        const [id, entry] = continuation;
        prompts.delete(message.id);
        delete entry.replaces;
        entry.replyTo = prompt.replyTo ?? message.id;
        const response: AcpMessage = { jsonrpc: "2.0", id, result: { outcome: "injected" } };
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
      const opened = (message.result as SessionResult | undefined)?.sessionId ?? (message.result && setup.resumed);
      if (opened && !ready && config.resume && opened !== config.resume) {
        throw new Error(`ACP resumed a different session (${opened}, not the original ${config.resume})`);
      }
      if (opened && (setup.reconfigure || ((antigravity || viewConfig) && setup.expected.length))) {
        void configureSession(message, opened as string, setup);
        return false;
      }
      return JSON.stringify(finishSetup(message, opened, setup.expected));
    }
    if (prompt) {
      prompts.delete(message.id);
      const last = ![...prompts.values()].some((entry) => entry.turn === prompt.turn);
      const finished = last && prompt.observation ? performance.now() : undefined;
      if (last) {
        const rpcError = message.error;
        const cancelled = stopReason === "cancelled" || cancelledTurn === prompt.turn;
        turnError = rpcError ? rpcError.message?.trim() || `ACP prompt failed (${rpcError.code ?? "unspecified code"})`
          : stopReason && !cancelled ? quotaTurnError(prompt.output.text) : undefined;
        completeTurn(prompt.turn, stopReason, turnError);
      }
      if (![...prompts.values()].some((entry) => entry.session === prompt.session)) {
        for (const [id, { session: owner }] of dialogs) if (owner === prompt.session) endDialog(id, "expired", "its turn ended");
      }
      if (prompt.replaces === undefined && prompt.replyTo !== undefined) {
        message.id = prompt.replyTo;
        rewritten = true;
      }
      status();
      if (finished !== undefined) observeEnd(prompt, message, finished, turnError);
    }
    if (rewritten) return JSON.stringify(message);
  }

  function connect(input: Readable | NodeJS.ReadableStream, output: Writable | NodeJS.WritableStream, observe: (message: AcpMessage) => string | false | undefined) {
    const reader = createInterface({ input, crlfDelay: Infinity });
    reader.on("line", (line) => {
      if (ending || !line.trim()) return;
      try {
        const forwarded = observe(JSON.parse(line));
        if (forwarded !== false) output.write(`${forwarded ?? line}\n`);
      } catch (failure) { stop((failure as Error).message); }
    });
    return reader;
  }

  // Headless: steer into the active turn, otherwise send an ordinary prompt.
  function handOver(): void {
    delivery!.attempt = prompts.size ? "steer" : "prompt";
    client![delivery!.attempt](session as string, delivery!.text, deliveryRpc(delivery!.file, delivery!.attempt), delivery!.prompt);
  }

  // What keeps an idle-only shutdown from being accepted, or "" when idle.
  function busy(): string {
    if (!ready || setups.size) return "its session is opening";
    if (dialogs.size) return "a request waits for an answer";
    if (prompts.size) return "a turn is running";
    if (changingConfig) return "a session configuration change is pending";
    if (delivery || delivering(location)) return "a prompt is claimed";
    return promptFiles(join(location, "queue")).length ? "a prompt is queued" : "";
  }

  // TP_RUNNER_SHUTDOWN_HOLD suspends the runner, while that file exists, at an idle-only request:
  // between finding itself idle and taking it (the file is empty), or after taking it and checking
  // again (the file says "accepted"), so tests can interleave a caller at that point.
  function holdShutdown(point: string): void {
    const hold = process.env.TP_RUNNER_SHUTDOWN_HOLD;
    if (!hold || !existsSync(hold) || readText(hold).trim() !== point) return;
    writeFileSync(`${hold}.held`, "");
    while (existsSync(hold)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }

  function poll(): void {
    // Checked before anything is claimed below, so an accepted idle-only request ends an idle runner.
    const request = readJson<ShutdownRequest>(shutdown);
    if (request) {
      let reason: string | undefined = request.ifIdle ? busy() : "";
      // An idle-only request is taken only if its caller has not withdrawn it meanwhile (then the
      // runner goes on), and is still refused if a prompt arrived before it was taken.
      if (request.ifIdle && !reason) {
        holdShutdown("");
        reason = acceptShutdown(location) ? busy() : undefined;
        if (reason === "") holdShutdown("accepted");
      }
      if (reason === "") { stop(); return; }
      if (reason) {
        const { id } = readJson<ShutdownRequest>(join(location, "shutdown-accepted.json")) ?? request;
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
    pollConfig();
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
  child.stdin.on("error", (failure: NodeJS.ErrnoException) => {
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
    const unfinished = observe && new Map([...prompts.values()].map(entry => [entry.turn, entry]));
    prompts.clear();
    status();
    unfinished?.forEach(entry => observeEnd(entry));
    exited.resolve();
  });
  const signals = ["SIGHUP", "SIGTERM", "SIGINT"];
  const handleSignal = () => stop();
  for (const signal of signals) process.on(signal, handleSignal);
  // TP_RUNNER_POLL_MS lets tests hold a recorded decision before the runner delivers it.
  interval = setInterval(() => {
    try { poll(); } catch (failure) { stop((failure as Error).message); }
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
      // Every recorded launch carries the identity of its working directory.
      verifyLaunch(config as LaunchPlacement);
      if (!client && !/^[1-9]\d*$/.test(process.env.TERN_PANE ?? "")) throw new Error("Tern pane ID is missing");
      // An idle-only request is answered once the session is open (poll()).
      const pendingShutdown = readJson<ShutdownRequest>(shutdown);
      if (pendingShutdown && !pendingShutdown.ifIdle) writeState({ state: "exited", session: config.resume, session_config: original, ended: true });
      else await startAgent();
    } catch (failure) {
      if (!readJson<RuntimeRecord>(runtime)?.ended) {
        writeState({ state: "error", session: config.resume, session_config: original, ended: true, error: (failure as Error).message });
      }
      throw failure;
    }
  }, ".agent.lock", { wait: client ? 2000 : 0 });
} catch (failure) {
  console.error((failure as Error).message);
  process.exitCode = 1;
}
