import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { AcpMessage, PromptBlock } from "../../src/core/acp.ts";

type Env = Record<string, string | undefined>;
// Every request field this stand-in reads; each test drives it with the requests it expects.
interface FixtureParams {
  clientCapabilities?: { elicitation?: { form?: unknown } };
  cwd: string;
  sessionId?: string;
  additionalDirectories?: string[];
  configOptions?: { configId: string; value: string }[];
  _meta: { claudeCode: { options: { env: Env; settings: Env & { env: Env } } }; steering: { idleBehavior?: string } };
  prompt: PromptBlock[];
  configId: string;
  value: string;
  modeId?: string;
}
// A frontend's reply to a permission request or elicitation.
interface FixtureReply { action?: string; content: { format?: string }; outcome?: { optionId?: string } }
interface FixtureTurn {
  chunks?: string[];
  toolAfterText?: boolean;
  stopReason?: string;
  error?: string;
  release?: string;
  exit?: boolean;
}

const profile = process.argv[2];
const antigravity = profile === "antigravity";
const autoComplete = process.argv.includes("--auto-complete");
// Set once a session opens; every use comes after that.
let state = process.env.TP_FIXTURE_STATE as string;
// Codex ACP starts in the mode the launch names; the others start in their own until one is set.
const initialMode = antigravity ? "plan" : profile === "claude" ? "default" : process.env.INITIAL_AGENT_MODE ?? "workspace-write";
const output = profile === "claude" ? "Claude fixture output\n" : "fixture output\n";
const initialLabel = profile === "claude" ? "Manual" : "Workspace access";
type Choice = [value: string, name: string];
const modes: Choice[] = [[profile === "codex" ? "workspace-write" : initialMode, initialLabel], ["plan", "Plan"]];
if (antigravity) modes.splice(0, 1, ["default", "Default"]);
else if (profile === "claude") modes.push(["bypassPermissions", "Bypass permissions"]);
else modes.push(["agent-full-access", "Full access"]);
const models: Choice[] = [["fixture-model", "Fixture model"], ["another-model", "Another model"]];
const orchestrator = "gemini-pro-orchestrator";
if (antigravity) models.push([orchestrator, "Orchestrator"]);
const customModel = process.env.ANTHROPIC_CUSTOM_MODEL_OPTION;
if (profile === "claude" && customModel) models.push([customModel, customModel]);
const customConfigIds = process.env.TP_FIXTURE_CUSTOM_CONFIG_IDS;
const modeId = customConfigIds ? "access-policy" : "mode";
const modelId = customConfigIds ? "engine" : "model";
const thinkingId = customConfigIds ? "thinking-budget" : antigravity ? "thought_level" : profile === "claude" ? "effort" : "reasoning_effort";
// TP_FIXTURE_EFFORTS: the thinking levels as the pinned Codex ACP lists them (no "default" choice).
// A new session starts at the first one, or at the level a .fixture-effort file in its working
// directory names, as a workspace configuration would set it.
const efforts: Choice[] = process.env.TP_FIXTURE_EFFORTS ? process.env.TP_FIXTURE_EFFORTS.split(",").map((level) => [level, level]) : [["default", "Default"], ["high", "High"]];
const startEffort = existsSync(".fixture-effort") ? readFileSync(".fixture-effort", "utf8").trim() : efforts[0][0];
type Id = AcpMessage["id"];
let sessionId: string | undefined, promptId: Id, pending: { id: string; toolCall?: object; elicitation?: boolean } | undefined, detail: string,
  capabilities: { elicitation?: { form?: unknown } } | undefined, counter = 0, mode = initialMode, model = "fixture-model", effort = startEffort;
// Like a real adapter, a loaded session comes back with the configuration it was saved with.
// TP_FIXTURE_RESUME_DRIFT loses it; TP_FIXTURE_RESUME_OTHER answers a load with another session.
let sessions: string | undefined;
const saveSession = () => sessions && writeFileSync(sessions, JSON.stringify({ ...JSON.parse(existsSync(sessions) ? readFileSync(sessions, "utf8") : "{}"), [sessionId as string]: { mode, model, effort } }));
const promptCapabilities = process.env.TP_FIXTURE_PROMPT_CAPABILITIES && JSON.parse(process.env.TP_FIXTURE_PROMPT_CAPABILITIES);
const promptText = (prompt: PromptBlock[]) => prompt.filter(({ type }) => type === "text").map(({ text }) => text).join("\n");

const emit = (message: AcpMessage): void => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const reply = (id: Id, result: unknown): void => emit({ id, result });
const update = (fields: Record<string, unknown>): void => emit({ method: "session/update", params: { sessionId, update: fields } });
const chunk = (text: string): void => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const select = (id: string, category: string, name: string, currentValue: string, options: Choice[]) => ({
  id, name, category, type: "select", currentValue,
  options: options.map(([value, name]) => ({ value, name })),
});
// The options of the open session, or of a new one in the same place (session/options).
const configOptions = (current = { mode, model, effort }) => [
  select(modeId, "mode", "Mode", current.mode, modes),
  select(modelId, "model", "Model", current.model, models),
  ...(current.model === orchestrator ? [] : [select(thinkingId, "thought_level", "Effort", current.effort, efforts)]),
];

// Every client reports its context use; only Claude adds the session's running cost.
let cost = 0;
function complete(stopReason = "end_turn", message = stopReason === "cancelled" ? "Fixture interrupted" : "Fixture done") {
  chunk(message);
  cost += 0.25;
  update({ sessionUpdate: "usage_update", used: 1, size: 2, ...(profile === "claude" && { cost: { amount: cost, currency: "USD" } }) });
  reply(promptId, { stopReason, usage: { inputTokens: 1200, outputTokens: 34, cachedReadTokens: 1000, totalTokens: 2234 } });
  promptId = undefined;
  pending = undefined;
}

function scriptedTurn({ chunks = [], toolAfterText, stopReason = "end_turn", error, release, exit }: FixtureTurn): void {
  for (const text of chunks) chunk(text);
  if (toolAfterText) update({ sessionUpdate: "tool_call", toolCallId: `read-${++counter}`, title: "Read fixture", status: "completed" });
  const finish = () => {
    if (exit) process.exit(0);
    if (error) emit({ id: promptId, error: { code: -32603, message: error } });
    else reply(promptId, { stopReason });
    promptId = undefined;
  };
  if (!release) return finish();
  const id = promptId;
  const gate = setInterval(() => {
    if (promptId === id && !existsSync(join(detail ?? process.cwd(), release))) return;
    clearInterval(gate);
    if (promptId === id) finish();
  }, 25);
}

function askPermission(extendedOptions = false) {
  const id = `permission-${++counter}`;
  const toolCall = { toolCallId: id, title: "Write fixture output", kind: "execute", status: "pending" };
  pending = { id, toolCall };
  update({ sessionUpdate: "tool_call", ...toolCall });
  emit({ id, method: "session/request_permission", params: { sessionId, toolCall, options: [
    { optionId: "allow", kind: "allow_once", name: "Allow once" },
    { optionId: "reject", kind: "reject_once", name: "Deny" },
    ...(extendedOptions ? [
      { optionId: "reject-always", kind: "reject_always", name: "Always deny" },
      { optionId: "allow-always", kind: "allow_always", name: "Always allow" },
    ] : []),
  ] } });
}

// A structured question (form elicitation), asked only of a client that declares form support.
function askFormat() {
  if (!capabilities?.elicitation?.form) return complete("refusal");
  const id = `elicit-${++counter}`;
  pending = { id, elicitation: true };
  emit({ id, method: "elicitation/create", params: { sessionId, mode: "form", message: "Which format?", requestedSchema: {
    type: "object", required: ["format"],
    properties: { format: { type: "string", title: "Format", oneOf: [{ const: "json", title: "JSON" }, { const: "yaml", title: "YAML" }] } },
  } } });
}

function report(allowed: boolean): void {
  if (allowed) writeFileSync(join(detail, "library", "result.txt"), output);
  writeFileSync(join(detail, "report.md"), `## Report\n\n${allowed ? "Approved" : "Denied"} in fixture.\n\n## Next\n\n- Review the result\n\n## Remember\n\nKeep this lesson.\n`);
}

function projectCLI(args: string[], extraEnv: Record<string, string> = {}): void {
  execFileSync(process.execPath, [process.env.TP_FIXTURE_CLI!, "--root", dirname(process.cwd()), ...args], {
    env: { ...process.env, ...extraEnv },
  });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const { method, params, id, result }: AcpMessage & { params: FixtureParams; result?: FixtureReply } = JSON.parse(line);
  if (method === "initialize") {
    if (process.env.TP_FIXTURE_INITIAL_QUESTION) projectCLI(JSON.parse(process.env.TP_FIXTURE_INITIAL_QUESTION));
    capabilities = params.clientCapabilities;
    const _meta = antigravity ? { antigravity: { tier: true } }
      : process.env.TP_FIXTURE_NO_STEERING ? {} : { steering: { supported: true } };
    // Like the pinned Codex and Claude adapters, not Antigravity, it reports a new session's options.
    reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true, ...(promptCapabilities && { promptCapabilities }),
      ...(!antigravity && { sessionCapabilities: { options: {} } }) }, authMethods: [], _meta });
  } else if (method === "session/options") {
    assert.equal(antigravity, false);
    assert.equal(params.cwd, process.cwd());
    reply(id, { configOptions: configOptions({ mode: initialMode, model: "fixture-model", effort: startEffort }) });
  } else if (method === "session/new" || method === "session/load" || method === "session/resume") {
    assert.equal(params.cwd, process.cwd());
    const expiredSession = process.env.TP_FIXTURE_EXPIRED_SESSION;
    if (params.sessionId && expiredSession && existsSync(expiredSession)) {
      emit({ id, error: { code: -32602, message: "Fixture session expired" } });
      return;
    }
    // TP_FIXTURE_LOAD_ERROR: the JSON-RPC error a load answers with.
    if (params.sessionId && process.env.TP_FIXTURE_LOAD_ERROR) {
      emit({ id, error: JSON.parse(process.env.TP_FIXTURE_LOAD_ERROR) });
      return;
    }
    if (!params.sessionId && process.env.TP_FIXTURE_NEW_ERROR) {
      emit({ id, error: { code: -32603, message: "Fixture cannot open sessions" } });
      return;
    }
    if (params.sessionId && process.env.TP_FIXTURE_LOAD_UNAVAILABLE) {
      emit({ id, error: { code: -32603, message: "Session service temporarily unavailable" } });
      return;
    }
    const sandboxed = !process.env.TP_FIXTURE_STATE;
    if (sandboxed) {
      // A coordinator started without Tern has no thread directory; keep its state in its cwd.
      const threadDir = params.additionalDirectories?.[0];
      state = mkdtempSync(join(threadDir ?? process.cwd(), "fixture-acp-"));
      if (threadDir) writeFileSync(join(threadDir, "fixture-transcript"), state);
    }
    sessions = join(params.additionalDirectories?.[0] ?? (sandboxed ? process.cwd() : state), "fixture-sessions.json");
    const saved = params.sessionId && !process.env.TP_FIXTURE_RESUME_DRIFT && existsSync(sessions)
      ? JSON.parse(readFileSync(sessions, "utf8"))[params.sessionId] : undefined;
    if (saved) ({ mode, model, effort } = saved);
    const { additionalDirectories, native } = sandboxed ? {} : JSON.parse(readFileSync(join(state, "launch.json"), "utf8"));
    if (additionalDirectories) assert.deepEqual(params.additionalDirectories, additionalDirectories);
    if (native) assert.ok(process.env.PATH!.split(delimiter).includes(join(homedir(), ".local", "bin")));
    if (native && profile === "codex") {
      assert.equal(process.env.MODEL_PROVIDER, "openai");
      assert.equal(process.env.OPENAI_BASE_URL, undefined);
      assert.equal(process.env.OPENAI_API_KEY, undefined);
      assert.equal(JSON.parse(process.env.CODEX_CONFIG!).model_provider, "openai");
    }
    if (profile === "claude") {
      const requestedMode = params.configOptions?.find(({ configId }: { configId: string }) => configId === "mode")?.value;
      // A resumed session without a configured mode keeps its own.
      if (!params.sessionId) assert.ok(modes.some(([option]) => option === requestedMode), `mode ${requestedMode}`);
      if (native) {
        const { env, settings } = params._meta.claudeCode.options;
        for (const variables of [process.env, env, settings.env]) {
          assert.equal(variables.ANTHROPIC_BASE_URL, "");
          assert.equal(variables.ANTHROPIC_AUTH_TOKEN, "");
          assert.equal(variables.ANTHROPIC_CUSTOM_MODEL_OPTION, settings.model);
        }
        assert.equal(settings.apiKeyHelper, "");
      }
      if (requestedMode !== undefined) mode = requestedMode;
    } else if (!antigravity) assert.ok(modes.some(([option]) => option === process.env.INITIAL_AGENT_MODE), `mode ${process.env.INITIAL_AGENT_MODE}`);
    for (const { configId, value } of antigravity ? [] : params.configOptions ?? []) {
      if (configId === modeId && modes.some(([option]) => option === value)) mode = value;
      if (configId === modelId && models.some(([option]) => option === value)) model = value;
      if (configId === thinkingId && efforts.some(([option]) => option === value)) effort = value;
    }
    sessionId = params.sessionId && !process.env.TP_FIXTURE_RESUME_OTHER ? params.sessionId : randomUUID();
    saveSession();
    if (params.sessionId) chunk("Replayed fixture history");
    reply(id, { sessionId, configOptions: configOptions() });
  } else if (method === "session/prompt") {
    assert.equal(params.sessionId, sessionId);
    const text = promptText(params.prompt);
    if (antigravity && promptId !== undefined) {
      appendFileSync(join(state, "steers.jsonl"), `${JSON.stringify(text)}\n`);
      if (text === "decline steering") emit({ id, error: { code: -32602, message: "Fixture declined steering" } });
      else {
        reply(promptId, { stopReason: "end_turn" });
        promptId = id;
      }
      return;
    }
    assert.equal(promptId, undefined);
    promptId = id;
    appendFileSync(join(state, "prompts.jsonl"), `${JSON.stringify(text)}\n`);
    const attachments = params.prompt.filter(({ type }: { type: string }) => type !== "text");
    if (attachments.length) appendFileSync(join(state, "attachments.jsonl"), `${JSON.stringify(attachments.map(({ type, mimeType }: { type: string; mimeType?: string }) => ({ type, mimeType })))}\n`);
    const brief = /^Read ("(?:[^"\\]|\\.)+") and (perform|continue) the task/.exec(text);
    if (brief) detail = dirname(JSON.parse(brief[1]));
    if (brief?.[2] === "perform" && process.env.TP_FIXTURE_LAUNCH_TURN) {
      scriptedTurn(JSON.parse(process.env.TP_FIXTURE_LAUNCH_TURN));
    } else if (text.startsWith("play fixture turn ")) {
      scriptedTurn(JSON.parse(text.slice("play fixture turn ".length)));
    } else if (text.startsWith("record fixture question ")) {
      projectCLI(JSON.parse(text.slice("record fixture question ".length)));
      complete();
    } else if (text.startsWith("start fixture dispatcher ")) {
      projectCLI(["dispatcher", "start", basename(process.cwd())], { TP_FIXTURE_INITIAL_QUESTION: text.slice("start fixture dispatcher ".length) });
      complete();
    } else if (brief?.[2] === "perform" && autoComplete) {
      if (!process.env.TP_FIXTURE_STATE) {
        // Exercise the same progress entry point the generated brief gives a sandboxed worker.
        const projectDir = dirname(dirname(detail));
        const tp = process.env.TP_FIXTURE_CLI as string;
        execFileSync(process.execPath, [tp, "--root", dirname(projectDir), "report", "--thread",
          `${basename(projectDir)}/${basename(detail)}`, "--percent", "90", "--activity", "Checking"]);
      }
      report(true);
      complete();
    } else if (brief?.[2] === "perform" || text === "wait for permission") askPermission();
    else if (text === "race for permission") askPermission(true);
    else if (text === "ask structured") askFormat();
    else if (text === "stream fixture output") {
      chunk("stream ");
      setTimeout(() => { chunk("🙂 middle "); chunk("end"); complete(); }, 200);
    } else if (text !== "wait for interrupt" && text !== "hold for steering") {
      if (text === "ask a question") chunk("Which format?");
      if (text === "Summary") chunk("Question answered");
      complete("end_turn", attachments.length && promptCapabilities ? `Fixture received: ${params.prompt.map(({ type }) => type).join(", ")}` : undefined);
    }
  } else if (method === "_session/steering") {
    assert.equal(antigravity, false);
    assert.equal(params.sessionId, sessionId);
    assert.equal(params._meta.steering.idleBehavior, "promptRequired");
    const text = promptText(params.prompt);
    appendFileSync(join(state, "steers.jsonl"), `${JSON.stringify(text)}\n`);
    if (text === "decline steering") {
      emit({ id, error: { code: -32602, message: "Fixture declined steering" } });
    } else if (promptId === undefined || text === "steer as turn ends") {
      reply(id, { outcome: "promptRequired", reason: "noRunningTurn" });
      if (promptId !== undefined) complete();
    } else reply(id, { outcome: "injected" });
  } else if (method === "session/set_config_option" || method === "session/set_mode") {
    if (process.env.TP_FIXTURE_BUSY_CONFIG && promptId !== undefined && params.configId === modelId) {
      if (pending) emit({ id, error: { code: -32004, message: "Fixture cannot switch model with a pending permission", data: { sessionId } } });
      return;
    }
    if (antigravity) {
      const { configId, value } = params;
      const option = configOptions().find(({ id }) => id === configId);
      if (!option?.options.some((item) => item.value === value)) {
        emit({ id, error: { code: -32602, message: `Fixture does not offer ${configId} ${value}` } });
        return;
      }
    }
    if (params.configId === modelId) model = params.value;
    else if (params.configId === thinkingId || (!customConfigIds && ["effort", "reasoning_effort", "thought_level"].includes(params.configId))) effort = params.value;
    else mode = params.modeId ?? params.value;
    saveSession();
    reply(id, { configOptions: configOptions() });
  } else if (method === "session/cancel" && promptId !== undefined) {
    if (pending) emit({ method: "$/cancel_request", params: { requestId: pending.id } });
    complete("cancelled");
  } else if (!method && pending?.elicitation && id === pending.id) {
    chunk(`Format ${result?.action === "accept" ? result.content.format : result?.action}`);
    complete();
  } else if (!method && pending && id === pending.id) {
    const allowed = result?.outcome?.optionId === "allow";
    report(allowed);
    update({ sessionUpdate: "tool_call_update", toolCallId: pending.id, status: allowed ? "completed" : "failed" });
    complete();
  }
});
