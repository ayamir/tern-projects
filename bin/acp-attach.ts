// One frontend's ACP view of an independent launch. The runner owns the transcript and every
// turn. The view replays events and uses the same project writes as TP's CLI for permitted input.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { isPrompt, promptText, readEvents, type AcpMessage, type InitializeResult, type PromptBlock, type PromptCapabilities, type PromptParams, type SessionResult, type SessionUpdate, type TranscriptEvent, type TurnResult } from "../orchestrator/acp-client.ts";
import * as coordinator from "../orchestrator/coordinator.ts";
import * as dispatcher from "../orchestrator/dispatcher.ts";
import { nativeLaunch } from "../orchestrator/frontends/paseo-bindings.ts";
import * as interactions from "../orchestrator/interactions.ts";
import { readJson, sha256 } from "../orchestrator/lib.ts";
import { Project } from "../orchestrator/project.ts";
import { delivery } from "../orchestrator/prompt-queue.ts";
import { assertCurrent, interrupt, live, queueConfigChange } from "../orchestrator/runs.ts";
import { configSnapshot, setConfigMethod, type ConfigChange, type ConfigSnapshot } from "../orchestrator/session-config.ts";
import * as threads from "../orchestrator/threads.ts";
import type { Delivery } from "../orchestrator/prompt-queue.ts";
import type { LaunchConfig, LaunchRecord, RuntimeRecord } from "../orchestrator/types.ts";

// A transcript event, or a note that retention dropped events this view never saw.
type Shown = Partial<TranscriptEvent> & { gap?: { from: number; to: number } | false };
type PromptInput = { text: string; prompt?: PromptBlock[] };
const requiredCapability = new Map<string, keyof PromptCapabilities>([
  ["image", "image"], ["audio", "audio"], ["resource", "embeddedContext"],
]);

const paseo = process.argv[2] === "--paseo";
if (paseo && process.env.NO_BROWSER === "true" && process.env.PASEO_AGENT_ID === undefined) {
  // Both supported Paseo daemons open a disposable ACP session to discover models and modes.
  // A catalog probe has no agent binding and cannot read or write a TP launch.
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => {
    let message: AcpMessage;
    try { message = JSON.parse(line); } catch { return; }
    if (message?.id === undefined) return;
    const { id, method } = message;
    const result = method === "initialize" ? { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
      : method === "session/new" ? { sessionId: "tp-provider-probe" } : undefined;
    const frame = result ? { id, result } : { id, error: { code: -32601, message: "A TP view binding is required" } };
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
  });
  await once(input, "close");
  process.exit(0);
}
let launchFile: string;
try {
  launchFile = paseo ? nativeLaunch(process.env.PASEO_AGENT_ID) : process.argv[2];
} catch (error) {
  console.error("tp attach: " + (error as Error).message);
  process.exit(2);
}
const config = launchFile ? readJson<LaunchConfig>(launchFile) : null;
if (!config || config.executor !== "run" || typeof config.id !== "string" || (!paseo && process.argv[3] !== `tp-launch-${config.id}`)) {
  console.error("tp attach: expected a bound independent launch");
  process.exit(2);
}
const launchId = config.id;
const location = dirname(launchFile);
const transcript = join(location, "events.jsonl");
// <root>/<slug>/.state/runs/<launchId>
const projectDir = dirname(dirname(dirname(location)));
let project: Project | undefined;
// Every write is a short project commit that first rechecks the project format and that this
// launch is still its owner's current, running one; `fn` gets that launch.
const locked = <T>(fn: (launch: LaunchRecord) => T): T => {
  project ??= Project.open(dirname(projectDir), basename(projectDir));
  return project.lock(() => fn(assertCurrent(project!, launchId)));
};
const runtime = () => readJson<RuntimeRecord>(join(location, "runtime.json"), {});
const poll = Number(process.env.TP_ATTACH_POLL_MS) || 150;
// TP_ATTACH_TRACE: test hook, a file that receives every frame this view exchanges with its frontend.
const trace = (direction: "in" | "out", frame: unknown) => process.env.TP_ATTACH_TRACE && appendFileSync(process.env.TP_ATTACH_TRACE!, `${JSON.stringify({ launchId: config.id, direction, frame })}\n`);
const write = (frame: AcpMessage) => {
  trace("out", frame);
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
};

let session: string | undefined, opening = false, offset = 0, seq = 0, file: string | undefined, timer: NodeJS.Timeout | undefined;
// Submissions already in this view, including a steer retried as an ordinary prompt.
const visiblePrompts = new Set<string>();
// Requests shown natively, by interaction ID.
const shown = new Set<string>();

// New transcript events since the last one shown. Retention replaces the file with a newer suffix
// (a new inode, possibly as long as the old file), so a replaced or shorter file is read again
// from its start; sequence numbers keep an event from showing twice. Events retention dropped
// before this view saw them are reported as a gap.
function newEvents(): Shown[] {
  let fd: number;
  try { fd = openSync(transcript, "r"); } catch { return []; }
  let text: string;
  try {
    const { dev, ino, size } = fstatSync(fd);
    if (`${dev}:${ino}` !== file || size < offset) [file, offset] = [`${dev}:${ino}`, 0];
    if (size === offset) return [];
    const buffer = Buffer.alloc(size - offset);
    readSync(fd, buffer, 0, buffer.length, offset);
    text = buffer.toString("utf8");
  } finally { closeSync(fd); }
  const end = text.lastIndexOf("\n") + 1;
  offset += Buffer.byteLength(text.slice(0, end));
  const events = text.slice(0, end).split("\n").filter(Boolean).map((line): TranscriptEvent => JSON.parse(line)).filter((event) => event.seq > seq);
  if (!events.length) return [];
  const gap = events[0].seq > seq + 1 && { from: seq + 1, to: events[0].seq - 1 };
  seq = events.at(-1)!.seq;
  return gap ? [{ gap }, ...events] : events;
}

const update = (fields: unknown) => write({ method: "session/update", params: { sessionId: session, update: fields } });
const optionUpdate = ({ direction, message }: Shown) => {
  const fields = (message?.params as SessionUpdate | undefined)?.update;
  if (direction === "in" && message?.method === "session/update" && fields?.sessionUpdate === "config_option_update") return fields.configOptions;
};
const latestOptions = () => {
  const snapshot = readJson<ConfigSnapshot>(configSnapshot(location));
  if (snapshot && snapshot.sessionId === session) return snapshot.configOptions;
};

// One transcript event as the native view shows it: agent updates as they came, and prompts that
// reached the agent from another connection (the launch prompt, the CLI, the ticker) as user input.
function show({ direction, message, gap }: Shown) {
  if (gap) return update({ sessionUpdate: "agent_message_chunk", content: { type: "text",
    text: `\n[tp] Events ${gap.from}-${gap.to} of launch ${launchId} are no longer retained; showing from event ${gap.to + 1}.\n` } });
  if (direction === "in" && message!.method === "session/update") {
    const fields = (message!.params as SessionUpdate).update;
    if (fields?.sessionUpdate === "config_option_update") return;
    if (!paseo || fields?.sessionUpdate === "tool_call" || fields?.sessionUpdate === "tool_call_update" ||
        (fields?.content?.type === "text" && ["agent_message_chunk", "agent_thought_chunk", "user_message_chunk"].includes(fields.sessionUpdate ?? ""))) {
      update(fields);
    }
  }
  if (direction === "out" && ["session/prompt", "_session/steering"].includes(message!.method!)) {
    const key = /^tp-(?:prompt|steer)-([0-9a-f]{16})$/.exec((message!.id ?? "") as string)?.[1];
    if (key && visiblePrompts.has(key)) return;
    if (key && !paseo) visiblePrompts.add(key);
    const prompt = (message!.params as Partial<PromptParams> | undefined)?.prompt ?? [];
    if (paseo) {
      const text = promptText(prompt);
      if (text) update({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
    } else {
      for (const content of prompt) update({ sessionUpdate: "user_message_chunk", content });
    }
  }
}

// Pending requests are shown natively; one decided elsewhere is withdrawn from the native view.
function syncRequests() {
  // Paseo makes Auto Accept decisions inside the client. Its ACP replies cannot prove user
  // intent, so approvals and forms stay in TP Projects, the terminal view and the CLI.
  if (paseo) return;
  const pending = new Set<string>();
  for (const record of interactions.list(location)) {
    if (record.state !== "pending") continue;
    pending.add(record.id);
    if (shown.has(record.id)) continue;
    shown.add(record.id);
    write({ id: `tp-interaction-${record.id}`, method: record.method, params: { ...record.params, sessionId: session } });
  }
  for (const id of shown) {
    if (pending.has(id)) continue;
    shown.delete(id);
    write({ method: "$/cancel_request", params: { requestId: `tp-interaction-${id}` } });
  }
}

// The native reply competes with every other connection; only the first decision reaches the agent.
// A view that cancels or dismisses a request (or acknowledges its withdrawal) only stops showing
// it: the request stays pending for the other connections and for a later view.
function answer({ id, result, error }: AcpMessage & { result?: interactions.ReplyResult }) {
  if (paseo) return;
  const interaction = /^tp-interaction-(.+)$/.exec(String(id))?.[1];
  const record = interaction && interactions.read(location, interaction);
  if (!record) return;
  if (error || result?.outcome?.outcome === "cancelled" || result?.action === "cancel") return;
  shown.delete(record.id);
  try { locked(() => threads.answer(project!, record.id, { expectedLaunchId: launchId, reply: { result, error } })); }
  catch (failure) { console.error(`tp attach: ignored the answer to ${record.id}: ${(failure as Error).message}`); }
}

// Queues input through the launch owner's prompt command.
function enqueue({ text, prompt }: PromptInput, key: string, steer: boolean) {
  const owner = config!.binding;
  const options = { steer, prompt, expectedLaunchId: launchId };
  locked(() => {
    if (owner?.thread) return threads.prompt(project!, owner.thread, text, key, options);
    if (owner?.dispatcher) dispatcher.prompt(project!, text, key, options);
    else coordinator.prompt(project!, text, key, options);
  });
}

// Follows a delivery this view queued until `settle` returns true or the launch ends.
function follow(id: AcpMessage["id"], key: string, settle: (record: Delivery) => boolean) {
  const wait = setInterval(() => {
    const record = delivery(location, key, undefined, { write: false });
    if (record && settle(record)) clearInterval(wait);
    else if (["failed", "uncertain"].includes(record?.state as string) || runtime().ended) {
      clearInterval(wait);
      write({ id, error: { code: -32000, message: record?.error || "the launch stopped before this input was delivered" } });
    }
  }, poll);
}

function promptInput(id: AcpMessage["id"], params: Partial<PromptParams> | undefined): PromptInput | undefined {
  const blocks = params?.prompt;
  const textOnly = "only text input reaches an attached launch";
  const refuse = (message: string, code = -32602): undefined => {
    write({ id, error: { code, message } });
  };
  if (!Array.isArray(blocks) || (paseo ? blocks.some((block) => block?.type !== "text" || typeof block.text !== "string") : !isPrompt(blocks))) {
    return refuse(paseo ? textOnly : "prompt must contain valid ACP content blocks");
  }
  const state = runtime();
  if (state.ended) return refuse("this launch has ended; restart the thread with tp", -32000);
  const text = promptText(blocks).trim();
  if (blocks.every(({ type }) => type === "text")) {
    if (!text) return refuse(paseo ? textOnly : "prompt must be nonempty");
  } else {
    if (!state.agent_capabilities) return refuse("restart the launch with tp to enable attachments");
    const unsupported = blocks.find(({ type }) => {
      const flag = requiredCapability.get(type);
      return flag && state.agent_capabilities?.promptCapabilities?.[flag] !== true;
    });
    if (unsupported) return refuse(`this agent does not support ACP prompt blocks of type ${unsupported.type}`);
  }
  return { text, prompt: !paseo && state.agent_capabilities ? blocks : undefined };
}

// Queues input under a new key this view remembers, so its own input is not echoed back.
function submit(id: AcpMessage["id"], input: PromptInput, steer: boolean, requestKey?: string) {
  // Existing Tern delivery lookups use the tern- prefix.
  const prefix = paseo ? "tp-view-" : "tern-";
  const key = prefix + (requestKey === undefined ? randomUUID() : sha256(JSON.stringify([launchId, requestKey])));
  try {
    enqueue(input, key, steer);
    visiblePrompts.add(sha256(key).slice(0, 16));
  } catch (failure) {
    write({ id, error: { code: -32000, message: (failure as Error).message } });
    return;
  }
  return key;
}

// Native input goes through the launch's queue; the prompt request is answered when the turn that
// carried it ends.
function prompt(id: AcpMessage["id"], params: Partial<PromptParams> | undefined) {
  const input = promptInput(id, params);
  const requestKey = params?.requestKey ?? params?.messageId;
  const key = input && submit(id, input, false, paseo && typeof requestKey === "string" && requestKey ? requestKey : undefined);
  if (!key) return;
  follow(id, key, (record) => {
    if (!record.completed) return false;
    if (record.completed.error) write({ id, error: { code: -32000, message: record.completed.error } });
    else write({ id, result: { stopReason: record.completed.stopReason ?? "end_turn" } });
    return true;
  });
}

// Native steering of the active turn goes through the queue as a steer. Without an active turn the
// frontend is told to send a prompt instead; otherwise it gets the agent's own outcome once the
// runner delivered it (or startedNewTurn when the turn ended first and it went out as a prompt).
function steer(id: AcpMessage["id"], params: Partial<PromptParams> | undefined) {
  const input = promptInput(id, params);
  if (!input) return;
  const { turn, state } = runtime();
  if (!turn || !["working", "blocked"].includes(state!)) return write({ id, result: { outcome: "promptRequired", reason: "noRunningTurn" } });
  const key = submit(id, input, true);
  if (!key) return;
  const rpc = `tp-steer-${sha256(key).slice(0, 16)}`;
  follow(id, key, (record) => {
    if (record.state !== "accepted") return false;
    const events = readEvents(transcript);
    const reply = events.find(({ direction, message }) => direction === "in" && message.id === rpc && !message.method);
    // The runner records the delivery before the client logs the agent's reply to the steer it sent.
    if (!reply && events.some(({ direction, message }) => direction === "out" && message.id === rpc)) return false;
    write({ id, result: (reply?.message.result as TurnResult | undefined)?.outcome === "injected" ? reply!.message.result : { outcome: "startedNewTurn" } });
    return true;
  });
}

async function changeConfig(id: AcpMessage["id"], input: Partial<ConfigChange> | undefined) {
  const { sessionId, configId, value, type } = input ?? {};
  if (!session || sessionId !== session) return write({ id, error: { code: -32602, message: "session does not match this launch" } });
  if (typeof configId !== "string" || !configId || (typeof value !== "string" && typeof value !== "boolean") || (type === "boolean") !== (typeof value === "boolean")) {
    return write({ id, error: { code: -32602, message: "expected a configId and an ACP option value" } });
  }
  try {
    const reply = locked((launch) => queueConfigChange(project!, launch, { sessionId, expectedLaunchId: launchId, configId, value,
      ...(type === "boolean" && { type }) }, poll));
    write({ id, ...await reply() });
  } catch (failure) {
    write({ id, error: { code: -32000, message: (failure as Error).message } });
  }
}

// Waits for the runner to open its session, then shows the history and follows the launch.
async function open(id: AcpMessage["id"], method: string, requested: unknown) {
  const state = await waitSession();
  if (!state.session || (!paseo && state.state === "starting")) return write({ id, error: { code: -32000, message: state.error || "the launch has no session yet; retry attaching with tp" } });
  const viewSession = paseo ? `tp-launch-${launchId}` : state.session;
  if (paseo) {
    locked(() => {});
    if (method !== "session/new" && requested !== viewSession) {
      return write({ id, error: { code: -32602, message: "session does not match this launch" } });
    }
  }
  session = viewSession;
  const history = newEvents();
  const historyOptions = (event: Shown) => optionUpdate(event) ?? (event.direction === "in" ? (event.message?.result as SessionResult | undefined)?.configOptions : undefined);
  const options = !paseo && (latestOptions() ?? historyOptions(history.findLast(historyOptions) ?? {}));
  const result = { sessionId: session, ...(options && { configOptions: options }) };
  // session/load replays history before its reply; session/new opens first.
  if (method === "session/new") write({ id, result });
  for (const event of history) show(event);
  if (method !== "session/new") write({ id, result });
  if (paseo) update({ sessionUpdate: "available_commands_update", availableCommands: [] });
  syncRequests();
  timer = setInterval(() => {
    const batch = newEvents();
    for (const event of batch) show(event);
    // The open reply already contains the latest choices. During follow, publish the current
    // snapshot once per batch, including when retention may have removed a configuration update.
    if (!paseo) {
      const changed = batch.findLast(optionUpdate);
      if (changed || batch[0]?.gap) {
        const options = latestOptions() ?? (changed && optionUpdate(changed));
        if (options) update({ sessionUpdate: "config_option_update", configOptions: options });
      }
    }
    syncRequests();
  }, poll);
}

async function waitSession() {
  let state = runtime();
  for (const until = Date.now() + 30_000; (!state.session || (!paseo && state.state === "starting")) && !state.ended && Date.now() < until; state = runtime()) {
    await new Promise((resolve) => setTimeout(resolve, poll));
  }
  return state;
}

async function initialize(id: AcpMessage["id"]) {
  // Paseo displays this view's capabilities rather than those of the underlying Worker.
  if (paseo) return write({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: {} }, authMethods: [] } });
  const state = await waitSession();
  const agent = state.agent_capabilities ?? (readEvents(transcript).find(({ direction, message }) =>
    direction === "in" && (message.result as InitializeResult | undefined)?.protocolVersion !== undefined)?.message.result as InitializeResult | undefined)?.agentCapabilities;
  const { _meta, promptCapabilities: _prompt, ...capabilities } = agent ?? {};
  // Only runners that recorded their capabilities can deliver the complete prompt.
  const { image, audio, embeddedContext } = state.agent_capabilities?.promptCapabilities ?? {};
  write({ id, result: { protocolVersion: 1, agentCapabilities: { ...capabilities, loadSession: true, promptCapabilities: { image, audio, embeddedContext } }, authMethods: [],
    ...(state.steering === true && { _meta: { steering: { supported: true } } }) } });
}

createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  if (!line.trim()) return;
  let message: AcpMessage;
  try { message = JSON.parse(line); } catch { return; }
  trace("in", message);
  const { id, method, params } = message;
  if (!method) return answer(message as AcpMessage & { result?: interactions.ReplyResult });
  if (method === "initialize") return void initialize(id);
  if (["session/new", "session/load", "session/resume"].includes(method)) {
    if (opening || session) return write({ id, error: { code: -32000, message: "this view already shows the launch" } });
    opening = true;
    return void open(id, method, (params as Partial<PromptParams> | undefined)?.sessionId)
      .catch((error) => write({ id, error: { code: -32000, message: (error as Error).message } }))
      .finally(() => { opening = false; });
  }
  if (method === "session/prompt") {
    const input = params as Partial<PromptParams> | undefined;
    if (paseo && (!session || input?.sessionId !== session)) return write({ id, error: { code: -32602, message: "session does not match this launch" } });
    return prompt(id, input);
  }
  if (!paseo && method === "_session/steering") return steer(id, params as Partial<PromptParams> | undefined);
  if (!paseo && method === setConfigMethod && id !== undefined) return void changeConfig(id, params as Partial<ConfigChange> | undefined);
  // Paseo sends identical cancel notifications for interrupt and lifecycle close. Only an
  // explicit TP stop carrying the observed launch and turn may interrupt a runner from Paseo.
  if (paseo && method === "session/cancel" && id === undefined) return;
  if (!paseo && method === "session/cancel") {
    try {
      locked((launch) => {
        const { turn, state } = live(project!, launch);
        if (turn && ["working", "blocked"].includes(state)) interrupt(project!, launch, turn);
      });
    } catch (failure) { console.error(`tp attach: could not cancel: ${(failure as Error).message}`); }
    return;
  }
  if (id !== undefined) write({ id, error: { code: -32601, message: `${method} is not available in an attached view; use tp` } });
}).on("close", () => {
  // Only the view ends; the launch keeps running.
  clearInterval(timer);
  process.exit(0);
});
