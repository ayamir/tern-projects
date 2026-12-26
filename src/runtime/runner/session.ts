// The ACP session of one launch: opening it with the configuration the launch asked for, and the
// model and thinking choices attached views make while it runs.
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { unknownSession, type AcpError, type AcpMessage, type ConfigSelect, type InitializeResult, type SessionResult, type SessionUpdate } from "../../core/acp.ts";
import { autoModes } from "../../core/config.ts";
import { readJson, writeJson } from "../../core/lib.ts";
import { acceptsConfigValue, configChanges, configChangeTimeout, configKind, configOption, configReplyGrace, configSnapshot, sessionConfigOf,
  setConfigMethod, thinkingConfigId, type ConfigChange, type ConfigChangeReply, type ConfigSnapshot } from "../../core/session-config.ts";
import type { LaunchConfig, SessionConfig } from "../../core/types.ts";
import type { ClaudeSessionParams } from "../adapters/claude.ts";
import type { Rpc } from "./dialogs.ts";

const requestTimeout = 15_000;
const viewRequest = "tp-view-config-";

// A session configuration option this launch sets: model, thinking setting or mode.
interface ConfigOption { configId: string; value: unknown }
export interface SessionOpenParams extends ClaudeSessionParams { cwd: string; sessionId?: string; additionalDirectories?: string[]; configOptions?: ConfigOption[] }
// A session open in flight: its expected options, whether a profile switch configures it, and the
// place it opens (cwd, directories, Claude routing) a new session would start in.
interface Setup { resumed?: string; expected: ConfigOption[]; reconfigure: boolean; place: SessionOpenParams }

export interface SessionHost {
  config: LaunchConfig;
  location: string;
  toAgent(frame: unknown): void;
  toClient(frame: unknown): void;
  opened(): void;
  failed(reason: string): void;
  stop(reason: string): void;
  ending(): boolean;
  changed(): void;
}

export function createSession({ config, location, toAgent, toClient, opened, failed, stop, ending, changed }: SessionHost) {
  const claude = config.profile === "claude", antigravity = config.profile === "antigravity";
  const fullAccess = antigravity && config.mode === autoModes.antigravity;
  const thinkingOption = thinkingConfigId(config.profile);
  const viewConfig = config.resume && !config.reconfigure ? config.viewConfig : undefined;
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

  const requests = new Map<Rpc, { timer: NodeJS.Timeout; resolve: (result: SessionResult) => void; reject: (error: Error) => void }>();
  const setups = new Map<Rpc, Setup>();
  let id: string | undefined = config.resume, ready = false, startupMode: string | undefined, resumeFailed: boolean | undefined;
  // The session's model, mode and thinking setting as the client reported them. Until a resumed
  // session opens, the original session's are kept, as `id` keeps its ID.
  let sessionConfig: SessionConfig | null | undefined = config.resume ? config.original : undefined;
  let currentOptions: ConfigSelect[] = [], changing = false, viewEdited = Boolean(viewConfig), lastViewRequest: string | undefined;
  // The client answers session/options: the options a new session would start with.
  let startOptions = false;

  function refuse(rpc: Rpc, reason: string): AcpMessage {
    stop(reason);
    return { jsonrpc: "2.0", id: rpc, error: { code: -32602, message: reason } };
  }

  function remember(options: ConfigSelect[], edited = false): void {
    currentOptions = options;
    sessionConfig = sessionConfigOf(options, thinkingOption);
    viewEdited ||= edited;
    if (id) writeJson(configSnapshot(location), { sessionId: id, configOptions: options, edited: viewEdited } satisfies ConfigSnapshot, true);
  }

  function finishSetup(message: AcpMessage, session: unknown, expected: ConfigOption[]): AcpMessage {
    setups.delete(message.id);
    if (typeof session === "string" && session) {
      const options = (message.result as SessionResult).configOptions ?? [];
      const refused = expected.find(({ configId, value }) => configOption(options, configId)?.currentValue !== value);
      if (refused) return refuse(message.id, `ACP did not apply ${refused.configId} ${JSON.stringify(refused.value)}`);
      const actual = sessionConfigOf(options, thinkingOption);
      // A resumed session keeps the original session's configuration, except what this launch sets.
      // A profile switch confirmed every option the new model offers above instead.
      const requested = new Set(expected.map(({ configId }) => (configId === thinkingOption ? "thinking" : configId)));
      const changedOption = !ready && config.resume && !config.reconfigure && Object.entries(config.original ?? {})
        .find(([key, value]) => value !== undefined && !requested.has(key) && actual[key as keyof SessionConfig] !== value);
      if (changedOption) {
        const [key, value] = changedOption;
        return refuse(message.id, `ACP resumed session ${session} with ${key} ${JSON.stringify(actual[key as keyof SessionConfig] ?? null)}, not the original ${JSON.stringify(value)}`);
      }
      id = session;
      remember(options);
      startupMode = fullAccess ? autoModes.antigravity : configOption(options, "mode")?.currentValue as string | undefined;
      ready = true;
      opened();
    } else if (message.error) {
      const reason = message.error.message ?? "Could not open ACP session";
      failed(reason);
      if (!ready && config.resume && config.recheckCommit) {
        // Only a session the client no longer knows lets the recheck fall back to a new one.
        resumeFailed = unknownSession(message.error);
        stop(reason);
      }
    }
    changed();
    return message;
  }

  // A request of the runner's own to the agent, answered through settle().
  function request(method: string, params: object, timeout = requestTimeout, rpc = `tp-option-${randomUUID()}`): Promise<SessionResult> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        requests.delete(rpc);
        reject(new Error(`ACP did not respond to ${method}`));
      }, timeout);
      requests.set(rpc, { timer, resolve, reject });
      toAgent({ jsonrpc: "2.0", id: rpc, method, params });
    });
  }

  // Sets the options that the client did not take with the open request itself.
  async function configure(message: AcpMessage, session: string, setup: Setup): Promise<void> {
    const current = () => (message.result as SessionResult).configOptions ?? [];
    // Sets each option that differs; false once the setup was cancelled or the runner is ending.
    const apply = async (options: ConfigOption[]): Promise<boolean> => {
      for (const option of options) {
        if (current().find(({ id }) => id === option.configId)?.currentValue === option.value) continue;
        const result = await request(setConfigMethod, { sessionId: session, ...option });
        if (ending()) return false;
        (message.result as SessionResult).configOptions = result.configOptions;
      }
      return true;
    };
    // A profile switch sets each option its profile leaves out, and the session still offers, to what
    // a new session in the same place starts with, as the client reports it: the model first, then
    // the thinking level (known only for that starting model) and the mode TP or the client starts in.
    const reset: ConfigOption[] = [];
    let start: ConfigSelect[] | undefined;
    const startValue = async (option: string): Promise<unknown> => {
      if (!startOptions) return undefined;
      const { cwd, additionalDirectories, _meta } = setup.place;
      start ??= (await request("session/options", { cwd, ...(additionalDirectories && { additionalDirectories }), ...(_meta && { _meta }) })).configOptions ?? [];
      return start.find(({ id }) => id === option)?.currentValue;
    };
    const restore = async (option: string): Promise<boolean> => {
      if (setup.expected.some(({ configId }) => configId === option) || !current().some(({ id }) => id === option)) return true;
      const model = current().find(({ id }) => id === "model")?.currentValue;
      const value = option === "mode" && freshMode ? freshMode
        : option !== thinkingOption || model === await startValue("model") ? await startValue(option) : undefined;
      if (value === undefined) {
        throw new Error(`the client does not report the ${option} a new session starts with${option === thinkingOption ? ` on ${model}` : ""}; `
          + "set it in the profile or restart with --fresh");
      }
      reset.push({ configId: option, value });
      return apply([{ configId: option, value }]);
    };
    try {
      if (!await apply(setup.expected)) return;
      if (setup.reconfigure) for (const option of ["model", thinkingOption, "mode"]) if (!await restore(option)) return;
      toClient(finishSetup(message, session, [...setup.expected, ...reset]));
    } catch (failure) {
      if (!ending()) toClient(refuse(message.id, `ACP setup: ${(failure as Error).message}`));
    }
  }

  function publishViewConfig(options: ConfigSelect[]): void {
    remember(options, true);
    changed();
    toClient({ jsonrpc: "2.0", method: "session/update", params: { sessionId: id,
      update: { sessionUpdate: "config_option_update", configOptions: options } } });
  }

  async function applyViewConfig(change: ConfigChange): Promise<ConfigChangeReply> {
    const invalid = (message: string): ConfigChangeReply => ({ error: { code: -32602, message } });
    if (change.expectedLaunchId !== config.id) return invalid("configuration change belongs to a different launch");
    if (change.sessionId !== id) return invalid("session does not match this launch");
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
      lastViewRequest = `${viewRequest}${randomUUID()}`;
      const { configOptions: options } = await request(setConfigMethod, { sessionId: id, configId: option.id, value, ...(type && { type }) }, timeout, lastViewRequest);
      if (!Array.isArray(options) || options.find(({ id }) => id === option.id)?.currentValue !== value) {
        return { error: { code: -32000, message: `ACP did not apply ${option.id} ${JSON.stringify(value)}` } };
      }
      publishViewConfig(options);
      return { result: { configOptions: options } };
    } catch (failure) {
      const error = failure as Error & { rpcError?: AcpError };
      return { error: error.rpcError ?? { code: -32000, message: ending() ? `launch ${config.id} stopped before answering the configuration change` : error.message } };
    }
  }

  return {
    get id() { return id; },
    get ready() { return ready; },
    get config() { return sessionConfig; },
    get startupMode() { return startupMode; },
    get resumeFailed() { return resumeFailed; },
    get opening() { return setups.size > 0; },
    get changing() { return changing; },

    initialized(result: InitializeResult | undefined): void {
      startOptions = (result?.agentCapabilities as { sessionCapabilities?: { options?: unknown } } | undefined)?.sessionCapabilities?.options != null;
    },

    // Adds this launch's directories and options to the client's session/new or session/load.
    open(message: AcpMessage): void {
      const params = message.params as SessionOpenParams;
      const fresh = !config.resume;
      if (config.additionalDirectories?.length) params.additionalDirectories = [...config.additionalDirectories];
      const expected = fresh ? initialOptions : resumedOptions;
      if (!antigravity) {
        const options = [...expected];
        // Claude's default mode, unless a resumed session has its own to keep.
        if (claude && !options.some(({ configId }) => configId === "mode") && (fresh || config.original?.mode === undefined)) {
          options.push({ configId: "mode", value: "default" });
        }
        if (options.length) params.configOptions = options;
      }
      setups.set(message.id, { resumed: params.sessionId, expected, reconfigure: !fresh && config.reconfigure === true, place: params });
      changed();
    },

    // The agent's answer to open(): the frame for the client, or undefined once configuring it continues.
    answered(message: AcpMessage): AcpMessage | undefined {
      const setup = setups.get(message.id)!;
      const session = (message.result as SessionResult | undefined)?.sessionId ?? (message.result && setup.resumed);
      if (session && !ready && config.resume && session !== config.resume) {
        throw new Error(`ACP resumed a different session (${session}, not the original ${config.resume})`);
      }
      if (session && (setup.reconfigure || ((antigravity || viewConfig) && setup.expected.length))) {
        void configure(message, session as string, setup);
        return undefined;
      }
      return finishSetup(message, session, setup.expected);
    },
    awaits: (rpc: Rpc): boolean => setups.has(rpc),

    // Takes the agent's answer to one of the runner's own requests; false for any other frame.
    settle(message: AcpMessage): boolean {
      const waiting = requests.get(message.id);
      if (waiting) {
        requests.delete(message.id);
        clearTimeout(waiting.timer);
        if (message.result && typeof message.result === "object") waiting.resolve(message.result as SessionResult);
        else waiting.reject(Object.assign(new Error(message.error?.message ?? "Could not set ACP configuration"), { rpcError: message.error }));
        return true;
      }
      if (typeof message.id !== "string" || !message.id.startsWith(viewRequest)) return false;
      // A timed-out caller may be gone when its agent finally applies the change. A response to
      // a superseded request cannot replace the current options.
      const options = (message.result as SessionResult | undefined)?.configOptions;
      if (message.id === lastViewRequest && Array.isArray(options)) publishViewConfig(options);
      return true;
    },

    // Keeps the recorded configuration current when the client changes it during the session.
    track(message: AcpMessage): void {
      if (!ready || setups.has(message.id)) return;
      const { sessionId, update } = (message.params ?? {}) as SessionUpdate;
      const own = sessionId === id ? update : undefined;
      const options = (message.result as SessionResult | undefined)?.configOptions ?? own?.configOptions;
      if (Array.isArray(options)) remember(options);
      else if (own?.sessionUpdate === "current_mode_update") sessionConfig = { ...sessionConfig, mode: own.currentModeId };
      else return;
      changed();
    },

    // Applies one configuration change a view queued.
    poll(): void {
      if (!ready || changing) return;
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
        changing = true;
        void applyViewConfig(change).then((reply) => writeJson(response, reply, true)).catch((failure: NodeJS.ErrnoException) => {
          // The view can close or remove its request while the agent is answering.
          if (failure.code !== "ENOENT") console.error(`ACP configuration change: ${failure.message}`);
        }).finally(() => { changing = false; });
        return;
      }
    },

    close(reason: string): void {
      for (const { timer, reject } of requests.values()) {
        clearTimeout(timer);
        reject(new Error(reason || "ACP adapter closed during setup"));
      }
      requests.clear();
    },
  };
}
