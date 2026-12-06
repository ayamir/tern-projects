// A frontend's attached view of one independent launch: the ACP agent a Tern pane runs. It never
// owns the Worker. It replays and follows the launch transcript, queues native input with the
// launch's prompt queue, and answers pending requests through the same one-decision records the
// CLI uses. Closing the pane or quitting Tern ends only this process; the launch's runner
// (bin/acp-agent.mjs, executor "run") keeps running, and a new view attaches to the same launch.
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, openSync, readSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { readEvents } from "../orchestrator/acp-client.mjs";
import * as interactions from "../orchestrator/interactions.mjs";
import { readJson, sha256 } from "../orchestrator/lib.mjs";
import { cancelTurn } from "../orchestrator/interactions.mjs";
import { delivery, interruptTurn, queuePrompt } from "../orchestrator/prompt-queue.mjs";

const config = readJson(process.argv[2]);
if (!config || config.executor !== "run" || process.argv[3] !== `tp-launch-${config.id}`) {
  console.error("tp attach: expected an independent launch record and its marker");
  process.exit(2);
}
const location = dirname(process.argv[2]);
const transcript = join(location, "events.jsonl");
const runtime = () => readJson(join(location, "runtime.json"), {});
const poll = Number(process.env.TP_ATTACH_POLL_MS) || 150;
// TP_ATTACH_TRACE: test hook, a file that receives every frame this view exchanges with its frontend.
const trace = (direction, frame) => process.env.TP_ATTACH_TRACE && appendFileSync(process.env.TP_ATTACH_TRACE, `${JSON.stringify({ launchId: config.id, direction, frame })}\n`);
const write = (frame) => {
  trace("out", frame);
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
};

let session, offset = 0, seq = 0, timer;
// Prompts this view queued, by delivery file prefix: their text is already in the native view.
const own = new Set();
// Requests shown natively, by interaction ID.
const shown = new Set();

// New complete transcript lines since the last read. Retention rewrites the file with the newer
// half; sequence numbers keep the reader from showing an event twice.
function newEvents() {
  let size;
  try { size = statSync(transcript).size; } catch { return []; }
  if (size < offset) offset = 0;
  if (size === offset) return [];
  const buffer = Buffer.alloc(size - offset);
  const fd = openSync(transcript, "r");
  try { readSync(fd, buffer, 0, buffer.length, offset); } finally { closeSync(fd); }
  const text = buffer.toString("utf8");
  const end = text.lastIndexOf("\n") + 1;
  offset += Buffer.byteLength(text.slice(0, end));
  return text.slice(0, end).split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((event) => {
    if (event.seq <= seq) return false;
    seq = event.seq;
    return true;
  });
}

const textOf = (prompt = []) => prompt.filter(({ type }) => type === "text").map(({ text }) => text).join("\n");
const update = (fields) => write({ method: "session/update", params: { sessionId: session, update: fields } });

// One transcript event as the native view shows it: agent updates as they came, and prompts that
// reached the agent from another connection (the launch prompt, the CLI, the ticker) as user text.
function show({ direction, message }) {
  if (direction === "in" && message.method === "session/update") update(message.params.update);
  if (direction === "out" && ["session/prompt", "_session/steering"].includes(message.method)) {
    const key = /^tp-(?:prompt|steer)-([0-9a-f]{16})$/.exec(message.id ?? "")?.[1];
    if (key && own.has(key)) return;
    const text = textOf(message.params?.prompt);
    if (text) update({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
  }
}

// Pending requests are shown natively; one decided elsewhere is withdrawn from the native view.
function syncRequests() {
  const pending = new Set();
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
function answer({ id, result, error }) {
  const interaction = /^tp-interaction-(.+)$/.exec(String(id))?.[1];
  const record = interaction && interactions.read(location, interaction);
  if (!record) return;
  if (error || result?.outcome?.outcome === "cancelled" || result?.action === "cancel") return;
  shown.delete(record.id);
  try { interactions.decide(location, record.id, interactions.check(record, interactions.fromReply(record, { result, error }))); }
  catch (failure) { console.error(`tp attach: ignored an invalid answer to ${record.id}: ${failure.message}`); }
}

// Native input goes through the launch's queue, steering an active turn when the agent allows it.
// The prompt request is answered when the turn that carried it ends.
function prompt(id, params) {
  const text = textOf(params.prompt).trim();
  const state = runtime();
  if (state.ended) return write({ id, error: { code: -32000, message: "this launch has ended; restart the thread with tp" } });
  if (!text) return write({ id, error: { code: -32602, message: "only text input reaches an attached launch" } });
  const key = `tern-${randomUUID()}`;
  own.add(sha256(key).slice(0, 16));
  queuePrompt(location, text, key, { steer: true });
  const wait = setInterval(() => {
    const record = delivery(location, key, undefined, { write: false });
    if (record?.completed) {
      clearInterval(wait);
      if (record.completed.error) write({ id, error: { code: -32000, message: record.completed.error } });
      else write({ id, result: { stopReason: record.completed.stopReason ?? "end_turn" } });
    } else if (["failed", "uncertain"].includes(record?.state) || runtime().ended) {
      clearInterval(wait);
      write({ id, error: { code: -32000, message: record?.error || "the launch stopped before this input was delivered" } });
    }
  }, poll);
}

// Waits for the runner to open its session, then shows the history and follows the launch.
async function open(id, method) {
  let state = runtime();
  for (const until = Date.now() + 30_000; !state.session && !state.ended && Date.now() < until; state = runtime()) {
    await new Promise((resolve) => setTimeout(resolve, poll));
  }
  if (!state.session) return write({ id, error: { code: -32000, message: state.error || "the launch has no session yet; retry tp thread attach" } });
  session = state.session;
  const history = newEvents();
  const options = history.findLast(({ direction, message }) => direction === "in" && message.result?.configOptions)?.message.result.configOptions;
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

function initialize(id) {
  const agent = readEvents(transcript).find(({ direction, message }) => direction === "in" && message.result?.protocolVersion !== undefined)?.message.result;
  // Native input is plain text through the queue; steering and session control stay with the runner.
  const { _meta, ...capabilities } = agent?.agentCapabilities ?? {};
  write({ id, result: { protocolVersion: 1, agentCapabilities: { ...capabilities, loadSession: true, promptCapabilities: {} }, authMethods: [] } });
}

createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  trace("in", message);
  const { id, method, params } = message;
  if (!method) return answer(message);
  if (method === "initialize") return initialize(id);
  if (["session/new", "session/load", "session/resume"].includes(method)) {
    if (session) return write({ id, error: { code: -32000, message: "this view already shows the launch" } });
    return void open(id, method);
  }
  if (method === "session/prompt") return prompt(id, params ?? {});
  if (method === "session/cancel") {
    const { turn, state } = runtime();
    if (turn && ["working", "blocked"].includes(state)) {
      cancelTurn(location, turn);
      interruptTurn(location, turn);
    }
    return;
  }
  if (id !== undefined) write({ id, error: { code: -32601, message: `${method} is not available in an attached view; use tp` } });
}).on("close", () => {
  // Only the view ends; the launch keeps running.
  clearInterval(timer);
  process.exit(0);
});
