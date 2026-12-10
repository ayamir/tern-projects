// A frontend's attached view of one independent launch: the ACP agent a Tern pane runs. It never
// owns the Worker. It replays and follows the launch transcript, and sends native input, steering,
// answers and cancels through the same project writes the CLI uses (thread prompt, interaction
// answer, thread stop). Closing the pane or quitting Tern ends only this process; the launch's
// runner (bin/acp-agent.ts, executor "run") keeps running, and a new view attaches to it.
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { readEvents, type AcpMessage, type InitializeResult, type PromptParams, type SessionResult, type SessionUpdate, type TranscriptEvent, type TurnResult } from "../orchestrator/acp-client.ts";
import * as coordinator from "../orchestrator/coordinator.ts";
import * as interactions from "../orchestrator/interactions.ts";
import { readJson, sha256 } from "../orchestrator/lib.ts";
import { Project } from "../orchestrator/project.ts";
import { delivery } from "../orchestrator/prompt-queue.ts";
import { assertCurrent, interrupt, live } from "../orchestrator/runs.ts";
import * as threads from "../orchestrator/threads.ts";
import type { Delivery } from "../orchestrator/prompt-queue.ts";
import type { LaunchConfig, LaunchRecord, RuntimeRecord } from "../orchestrator/types.ts";

// A transcript event, or a note that retention dropped events this view never saw.
type Shown = Partial<TranscriptEvent> & { gap?: { from: number; to: number } | false };
type PromptBlock = { type?: string; text?: string };

const config = readJson<LaunchConfig & { binding?: { thread?: string } }>(process.argv[2]);
if (!config || config.executor !== "run" || process.argv[3] !== `tp-launch-${config.id}`) {
  console.error("tp attach: expected an independent launch record and its marker");
  process.exit(2);
}
const location = dirname(process.argv[2]);
const transcript = join(location, "events.jsonl");
// <root>/<slug>/.state/runs/<launchId>
const projectDir = dirname(dirname(dirname(location)));
let project: Project | undefined;
// Every write is a short project commit that first rechecks the project format and that this
// launch is still its owner's current, running one; `fn` gets that launch.
const locked = <T>(fn: (launch: LaunchRecord) => T): T => {
  project ??= Project.open(dirname(projectDir), basename(projectDir));
  return project.lock(() => fn(assertCurrent(project!, config.id as string)));
};
const runtime = () => readJson<RuntimeRecord>(join(location, "runtime.json"), {});
const poll = Number(process.env.TP_ATTACH_POLL_MS) || 150;
// TP_ATTACH_TRACE: test hook, a file that receives every frame this view exchanges with its frontend.
const trace = (direction: "in" | "out", frame: unknown) => process.env.TP_ATTACH_TRACE && appendFileSync(process.env.TP_ATTACH_TRACE!, `${JSON.stringify({ launchId: config.id, direction, frame })}\n`);
const write = (frame: AcpMessage) => {
  trace("out", frame);
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
};

let session: string | undefined, offset = 0, seq = 0, file: string | undefined, timer: NodeJS.Timeout | undefined;
// Prompts this view queued, by delivery file prefix: their text is already in the native view.
const own = new Set<string>();
// Requests shown natively, by interaction ID.
const shown = new Set<string>();

// New transcript events since the last one shown. Retention replaces the file with its newer half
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

const textOf = (prompt: PromptBlock[] = []) => prompt.filter(({ type }) => type === "text").map(({ text }) => text).join("\n");
const update = (fields: unknown) => write({ method: "session/update", params: { sessionId: session, update: fields } });

// One transcript event as the native view shows it: agent updates as they came, and prompts that
// reached the agent from another connection (the launch prompt, the CLI, the ticker) as user text.
function show({ direction, message, gap }: Shown) {
  if (gap) return update({ sessionUpdate: "agent_message_chunk", content: { type: "text",
    text: `\n[tp] Events ${gap.from}-${gap.to} of launch ${config!.id} are no longer retained; showing from event ${gap.to + 1}.\n` } });
  if (direction === "in" && message!.method === "session/update") update((message!.params as SessionUpdate).update);
  if (direction === "out" && ["session/prompt", "_session/steering"].includes(message!.method!)) {
    const key = /^tp-(?:prompt|steer)-([0-9a-f]{16})$/.exec((message!.id ?? "") as string)?.[1];
    if (key && own.has(key)) return;
    const text = textOf((message!.params as Partial<PromptParams> | undefined)?.prompt);
    if (text) update({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
  }
}

// Pending requests are shown natively; one decided elsewhere is withdrawn from the native view.
function syncRequests() {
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
  const interaction = /^tp-interaction-(.+)$/.exec(String(id))?.[1];
  const record = interaction && interactions.read(location, interaction);
  if (!record) return;
  if (error || result?.outcome?.outcome === "cancelled" || result?.action === "cancel") return;
  shown.delete(record.id);
  try { locked(() => threads.answer(project!, record.id, { expectedLaunchId: config!.id, reply: { result, error } })); }
  catch (failure) { console.error(`tp attach: ignored the answer to ${record.id}: ${(failure as Error).message}`); }
}

// Queues input as the thread's or coordinator's own follow-up would be.
function enqueue(text: string, key: string, steer: boolean) {
  const { thread } = config!.binding ?? {};
  const options = { steer, expectedLaunchId: config!.id };
  locked(() => thread ? threads.prompt(project!, thread, text, key, options) : coordinator.prompt(project!, text, key, options));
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

const promptText = (id: AcpMessage["id"], params: { prompt?: PromptBlock[] } | undefined) => {
  const text = textOf(params?.prompt).trim();
  if (runtime().ended) write({ id, error: { code: -32000, message: "this launch has ended; restart the thread with tp" } });
  else if (!text) write({ id, error: { code: -32602, message: "only text input reaches an attached launch" } });
  else return text;
};

// Queues input under a new key this view remembers, so its own text is not echoed back.
function submit(id: AcpMessage["id"], text: string, steer: boolean) {
  const key = `tern-${randomUUID()}`;
  own.add(sha256(key).slice(0, 16));
  try { enqueue(text, key, steer); }
  catch (failure) {
    write({ id, error: { code: -32000, message: (failure as Error).message } });
    return;
  }
  return key;
}

// Native input goes through the launch's queue; the prompt request is answered when the turn that
// carried it ends.
function prompt(id: AcpMessage["id"], params: Partial<PromptParams> | undefined) {
  const text = promptText(id, params);
  const key = text && submit(id, text, false);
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
  const text = promptText(id, params);
  if (!text) return;
  const { turn, state } = runtime();
  if (!turn || !["working", "blocked"].includes(state!)) return write({ id, result: { outcome: "promptRequired", reason: "noRunningTurn" } });
  const key = submit(id, text, true);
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

// Waits for the runner to open its session, then shows the history and follows the launch.
async function open(id: AcpMessage["id"], method: string) {
  let state = runtime();
  for (const until = Date.now() + 30_000; !state.session && !state.ended && Date.now() < until; state = runtime()) {
    await new Promise((resolve) => setTimeout(resolve, poll));
  }
  if (!state.session) return write({ id, error: { code: -32000, message: state.error || "the launch has no session yet; retry tp thread attach" } });
  session = state.session;
  const history = newEvents();
  const options = (history.findLast(({ direction, message }) => direction === "in" && (message!.result as SessionResult | undefined)?.configOptions) as { message: { result: SessionResult } } | undefined)?.message!.result.configOptions;
  const result = { sessionId: session, ...(options && { configOptions: options }) };
  // session/load replays history before its reply; session/new opens first.
  if (method === "session/new") write({ id, result });
  for (const event of history) show(event);
  if (method !== "session/new") write({ id, result });
  syncRequests();
  timer = setInterval(() => {
    for (const event of newEvents()) show(event);
    syncRequests();
  }, poll);
}

// The agent's capabilities once the runner initialized it. Steering is advertised exactly when
// the runner can steer the agent, since native steering goes through it.
async function initialize(id: AcpMessage["id"]) {
  let state = runtime();
  for (const until = Date.now() + 30_000; !state.session && !state.ended && Date.now() < until; state = runtime()) {
    await new Promise((resolve) => setTimeout(resolve, poll));
  }
  const agent = readEvents(transcript).find(({ direction, message }) => direction === "in" && (message.result as InitializeResult | undefined)?.protocolVersion !== undefined)?.message.result as InitializeResult | undefined;
  const { _meta, ...capabilities } = agent?.agentCapabilities ?? {};
  write({ id, result: { protocolVersion: 1, agentCapabilities: { ...capabilities, loadSession: true, promptCapabilities: {} }, authMethods: [],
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
    if (session) return write({ id, error: { code: -32000, message: "this view already shows the launch" } });
    return void open(id, method);
  }
  if (method === "session/prompt") return prompt(id, params as Partial<PromptParams> | undefined);
  if (method === "_session/steering") return steer(id, params as Partial<PromptParams> | undefined);
  if (method === "session/cancel") {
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
