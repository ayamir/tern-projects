import assert from "node:assert/strict";
import { test } from "node:test";
import type { AcpMessage, TranscriptEvent } from "../orchestrator/acp-client.ts";
import type { Interaction } from "../orchestrator/interactions.ts";
import { quickAnswer } from "../orchestrator/frontends/tui-interaction.ts";
import { runTtyConversation } from "../orchestrator/frontends/tui.ts";
import type { TerminalConnection, TerminalSnapshot } from "../orchestrator/frontends/terminal-view.ts";
import { settleTTY, terminalIO } from "./fixtures/tui.ts";

const launchId = "a".repeat(8) + "-1111-4111-9111-" + "a".repeat(12);
const approval: Interaction = {
  id: "approval-1", kind: "permission", state: "pending", at: "", method: "session/request_permission", params: {},
  title: "运行命令", options: [
    { name: "Allow once", optionId: "allow", kind: "allow_once" },
    { name: "Deny", optionId: "deny", kind: "reject_once" },
    { name: "Always allow", optionId: "forever", kind: "allow_always" },
  ],
};
const form: Interaction = {
  id: "form-2", kind: "input", state: "pending", at: "", method: "elicitation/create", params: {},
  message: "Which format?", mode: "form",
  schema: { properties: { format: { type: "string", oneOf: [{ const: "json", title: "JSON" }, { const: "yaml", title: "YAML" }] } } },
};

test("numbered and semantic shortcuts resolve only a single pending request to offered answers", () => {
  assert.deepEqual(quickAnswer("/1", [approval]), { id: approval.id, flags: { option: "allow" } });
  assert.deepEqual(quickAnswer("/3", [approval]), { id: approval.id, flags: { option: "forever" } });
  assert.deepEqual(quickAnswer("/y", [approval]), { id: approval.id, flags: { option: "allow" } });
  assert.deepEqual(quickAnswer("/n", [approval]), { id: approval.id, flags: { option: "deny" } });
  assert.deepEqual(quickAnswer("/2", [form]), { id: form.id, flags: { text: "yaml" } });
  assert.deepEqual(quickAnswer("/n", [form]), { id: form.id, flags: { option: "decline" } });
  const question = { ...form, mode: "url" };
  assert.deepEqual(quickAnswer("/y", [question]), { id: question.id, flags: { option: "accept" } });
  assert.throws(() => quickAnswer("/1", [approval, form]), /one pending/);
  assert.throws(() => quickAnswer("/4", [approval]), /no offered answer/);
  assert.throws(() => quickAnswer("/y", [form]), /no offered answer/);
  assert.throws(() => quickAnswer("/n", [{ ...approval, options: approval.options?.slice(0, 1) }]), /no offered answer/);
  assert.equal(quickAnswer("/answer approval-1 allow", [approval]), undefined);
});

function connection() {
  const calls: unknown[][] = [];
  const snapshot: TerminalSnapshot = { project: "demo", owner: "t-0001", title: "中文任务", launchId, state: "idle", interactions: [] };
  let events: TranscriptEvent[] = [], seq = 0, error: string | undefined;
  const transport: TerminalConnection = {
    read() {
      if (error) throw new Error(error);
      const current = events;
      events = [];
      return { snapshot: { ...snapshot }, events: { launchId: snapshot.launchId, cursor: snapshot.launchId + ":" + seq, events: current } };
    },
    prompt(id, text) { calls.push(["prompt", id, text]); return "queued"; },
    answer(id, request, flags) { calls.push(["answer", id, request, flags]); return "decided"; },
    stop(id, turn) { calls.push(["stop", id, turn]); },
  };
  const event = (message: AcpMessage) => events.push({ seq: ++seq, at: "", direction: "in", message });
  const update = (update: object) => event({ method: "session/update", params: { update } });
  return {
    transport, snapshot, calls, event,
    fail(reason: string | undefined) { error = reason; },
    chunk(text: string) { update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }); },
    tool(title: string) { update({ sessionUpdate: "tool_call", title }); },
  };
}

test("TTY chat redraws a CJK draft over streaming, resize and history without printing status transitions into the transcript", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const io = terminalIO(12, 16);
  const conn = connection();
  const done = runTtyConversation(conn.transport, {}, io);
  context.after(async () => { io.send("\x03"); await done; });
  const poll = () => context.mock.timers.tick(400);
  io.send("A中文🙂B中文C");
  await settleTTY();
  assert.match(io.screen(), /TP> A中文🙂\r\nB中文C/);

  conn.snapshot.state = "working";
  conn.snapshot.turn = "turn-1";
  conn.chunk("流式  **文");
  poll();
  assert.match(io.writes.at(-1)!, /\x1b\[2A\x1b\[J/);
  assert.match(io.screen(), /流式  文[\s\S]*TP> A中文🙂\r\nB中文C/);
  conn.chunk("字**  \n");
  poll();
  assert.match(io.writes.at(-1)!, /\x1b\[3A\x1b\[J/);
  assert.match(io.screen(), /流式  文字 \r\n \r\n/);
  io.resize(40, 13);
  assert.match(io.writes.at(-1)!, /\x1b\[2J\x1b\[H/);
  assert.match(io.screen(), /TP> A中文🙂B中文C/);

  io.send("\x1b[D\x7f\r");
  await settleTTY();
  assert.deepEqual(conn.calls, [["prompt", launchId, "A中文🙂B中C"]]);
  io.send("\x1b[A");
  await settleTTY();
  assert.match(io.screen(), /TP> A中文🙂B中C/);
  io.send("\x15\r");
  await settleTTY();
  assert.equal(conn.calls.length, 1);
  const start = io.writes.length;
  conn.snapshot.state = "idle";
  conn.snapshot.turn = undefined;
  poll();
  assert.match(io.screen(), /idle.*launch aaaaaaaa/);
  assert.doesNotMatch(io.writes.slice(start).join(""), /中文任务/);
  io.send("\x03");
  await done;
  assert.deepEqual(io.modes, [true, false]);
  assert.match(io.writes.at(-1)!, /\x1b\[\?25h$/);
});

test("TTY chat switches tool display, replies from cards and keeps replaced launches read-only", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const io = terminalIO(90, 16);
  const conn = connection();
  const done = runTtyConversation(conn.transport, { launchId }, io);
  context.after(async () => { io.send("\x03"); await done; });
  const poll = () => context.mock.timers.tick(400);
  conn.tool("中文工具 🛠️\nPRIVATE SCRIPT");
  conn.snapshot.state = "blocked";
  conn.snapshot.turn = "turn";
  conn.snapshot.interactions = [approval];
  poll();
  assert.match(io.screen(), /▸ Tool  中文工具 🛠️….*\r\n/);
  assert.match(io.screen(), /│ Approval approval-1[\s\S]*1\. Allow once[\s\S]*3\. Always allow[\s\S]*1 pending/);
  assert.doesNotMatch(io.screen(), /PRIVATE SCRIPT/);
  io.send("/2\r/tools\r");
  await settleTTY();
  assert.deepEqual(conn.calls, [["answer", launchId, approval.id, { option: "deny" }]]);
  conn.snapshot.interactions = [form];
  conn.tool("Expanded\nSECOND LINE");
  poll();
  assert.match(io.screen(), /SECOND LINE/);
  assert.match(io.screen(), /│ Question form-2[\s\S]*1\. JSON/);
  io.send("/1\r/stop\r");
  await settleTTY();
  assert.deepEqual(conn.calls.slice(1), [["answer", launchId, form.id, { text: "json" }], ["stop", launchId, "turn"]]);

  conn.fail("Offline notice");
  poll();
  assert.match(io.screen(), /Offline.*Offline notice/);
  conn.fail(undefined);
  poll();
  assert.match(io.screen(), /Reconnected · demo\/t-0001 · 中文任务/);
  conn.snapshot.launchId = "other-launch";
  conn.tool("replacement secret");
  poll();
  assert.match(io.screen(), /This view is re\r\nad-only|This view is read-only/);
  assert.doesNotMatch(io.screen(), /replacement secret/);
  io.send("/answer form-2 yaml\r");
  await settleTTY();
  assert.equal(conn.calls.length, 3);
  io.send("/quit\r");
  await done;
});
