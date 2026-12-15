import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { AcpMessage, TranscriptEvent } from "../orchestrator/acp-client.ts";
import type { Interaction } from "../orchestrator/interactions.ts";
import { quickAnswer } from "../orchestrator/frontends/tui-interaction.ts";
import { displayWidth } from "../orchestrator/frontends/tui-format.ts";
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
  const always = approval.options!.at(-1)!;
  assert.deepEqual(quickAnswer("/y", [{ ...approval, options: [always, ...approval.options!.slice(0, -1)] }]),
    { id: approval.id, flags: { option: "allow" } });
  assert.deepEqual(quickAnswer("/y", [{ ...approval, options: [always] }]), { id: approval.id, flags: { option: "forever" } });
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
  const event = (message: AcpMessage, direction: TranscriptEvent["direction"] = "in") => events.push({
    seq: ++seq, at: new Date(seq * 250).toISOString(), direction, message,
  });
  const update = (update: object) => event({ method: "session/update", params: { update } });
  return {
    transport, snapshot, calls, event, update,
    fail(reason: string | undefined) { error = reason; },
    chunk(text: string) { update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }); },
    tool(title: string, toolCallId = title) { update({ sessionUpdate: "tool_call", toolCallId, title }); },
  };
}

test("TTY chat redraws a CJK draft over streaming, resize and history without printing status transitions into the transcript", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const io = terminalIO(12, 16);
  const conn = connection();
  const done = runTtyConversation(conn.transport, {}, io);
  context.after(async () => { io.send("\x03"); await done; });
  const poll = async () => { context.mock.timers.tick(400); await settleTTY(); };
  const screen = () => io.viewport().text;
  io.send("A中文🙂B中文C");
  await settleTTY();
  assert.match(screen(), /TP> A中文🙂\r\nB中文C/);

  conn.snapshot.state = "working";
  conn.snapshot.turn = "turn-1";
  conn.chunk("流式  **文");
  await poll();
  assert.match(io.writes.at(-1)!, /^\x1b\[\?2026h[\s\S]*\x1b\[\?2026l$/);
  assert.doesNotMatch(io.writes.at(-1)!, /TP> A中文/);
  assert.match(screen(), /流式  文[\s\S]*TP> A中文🙂\r\nB中文C/);
  conn.chunk("字**  \n");
  await poll();
  assert.match(screen(), /流式  文字 \r\n \r\n/);
  io.resize(40, 13);
  await settleTTY();
  assert.match(io.writes.at(-1)!, /\x1b\[2J\x1b\[H/);
  assert.match(screen(), /TP> A中文🙂B中文C/);

  io.send("\x1b[D\x7f\r");
  await settleTTY();
  assert.deepEqual(conn.calls, [["prompt", launchId, "A中文🙂B中C"]]);
  io.send("\x1b[A");
  await settleTTY();
  assert.match(screen(), /TP> A中文🙂B中C/);
  io.send("\x15\r");
  await settleTTY();
  assert.equal(conn.calls.length, 1);
  const start = io.writes.length;
  conn.snapshot.state = "idle";
  conn.snapshot.turn = undefined;
  await poll();
  assert.match(screen(), /idle.*launch aaaaaaaa/);
  assert.doesNotMatch(io.writes.slice(start).join(""), /中文任务/);
  io.send("\x03");
  await done;
  assert.deepEqual(io.modes, [true, false]);
  assert.match(io.writes.at(-1)!, /\x1b\[\?25h$/);
});

test("TTY chat merges tools and plans in place, unfolds thoughts, answers cards and keeps replaced launches read-only", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const io = terminalIO(90, 30);
  const conn = connection();
  const done = runTtyConversation(conn.transport, { launchId }, io);
  context.after(async () => { io.send("\x03"); await done; });
  const poll = async () => { context.mock.timers.tick(400); await settleTTY(); };
  const screen = () => io.viewport().text;
  conn.tool("中文工具 🛠️\nPRIVATE SCRIPT", "tool");
  await poll();
  assert.match(screen(), /○ Tool pending · 中文工具 🛠️…/);
  conn.update({ sessionUpdate: "tool_call_update", toolCallId: "tool", title: "中文工具结果", status: "in_progress",
    rawInput: { command: "printf '验证'" } });
  await poll();
  assert.match(screen(), /◐ Tool running · 中文工具结果/);
  const diff = { type: "diff", path: "测试.txt", oldText: "old", newText: "new\x1bPdiscard\x1b\\\u202e" };
  conn.update({ sessionUpdate: "tool_call_update", toolCallId: "tool", status: "completed", content: [diff], rawOutput: { summary: "saved" } });
  conn.update({ sessionUpdate: "tool_call_update", toolCallId: "missing", title: "Missing start", status: "failed" });
  conn.update({ sessionUpdate: "agent_thought_chunk", content: { text: "不能默认显示  " } });
  conn.update({ sessionUpdate: "agent_thought_chunk", content: { text: "思考👩‍💻" } });
  conn.update({ sessionUpdate: "plan", entries: [{ content: "步骤一", status: "pending" }] });
  await poll();
  conn.update({ sessionUpdate: "plan", entries: [{ content: "步骤二", status: "completed" }] });
  conn.snapshot.state = "blocked";
  conn.snapshot.turn = "turn";
  conn.snapshot.interactions = [approval];
  await poll();
  assert.match(screen(), /✓ Tool done · 500 ms · 中文工具结果 · saved/);
  assert.match(screen(), /✗ Tool failed · Missing start/);
  assert.match(screen(), /Plan · 1\/1 done[\s\S]*✓ 步骤二/);
  assert.match(screen(), /▸ Thoughts/);
  assert.match(screen(), /│ Approval approval-1[\s\S]*1\. Allow once[\s\S]*3\. Always allow[\s\S]*1 pending/);
  assert.doesNotMatch(screen(), /PRIVATE SCRIPT|printf|思考|步骤一|Diff ·|Tool pending|Tool running/);
  io.send("/2\r/tools\r/thoughts\r");
  await settleTTY();
  assert.deepEqual(conn.calls, [["answer", launchId, approval.id, { option: "deny" }]]);
  assert.match(screen(), /Input[\s\S]*printf '验证'[\s\S]*Diff · 测试\.txt[\s\S]*- old[\s\S]*\+ new/);
  assert.match(screen(), /不能默认显示  思考👩‍💻/);
  assert.doesNotMatch(io.writes.join(""), /discard|\u202e|\x1bP|\x1b\]0;/);
  io.send("/tools\r/thoughts\r");
  await settleTTY();
  assert.doesNotMatch(screen(), /printf|思考👩‍💻|Diff ·/);
  conn.snapshot.interactions = [form];
  await poll();
  assert.match(screen(), /│ Question form-2[\s\S]*1\. JSON/);
  assert.doesNotMatch(screen(), /Approval approval-1/);
  io.send("/1\r/stop\r");
  await settleTTY();
  assert.deepEqual(conn.calls.slice(1), [["answer", launchId, form.id, { text: "json" }], ["stop", launchId, "turn"]]);

  conn.fail("Offline notice");
  await poll();
  assert.match(screen(), /Offline.*Offline notice/);
  conn.fail(undefined);
  await poll();
  assert.match(screen(), /Reconnected · demo\/t-0001 · 中文任务/);
  conn.snapshot.launchId = "other-launch";
  conn.tool("replacement secret");
  await poll();
  assert.match(screen(), /This view is re\r\nad-only|This view is read-only/);
  assert.doesNotMatch(screen(), /replacement secret/);
  io.send("/answer form-2 yaml\r");
  await settleTTY();
  assert.equal(conn.calls.length, 3);
  io.send("/quit\r");
  await done;
});

test("partial replies are committed before an approval or reconnect title and stay separate from following chunks", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const io = terminalIO(80, 28), conn = connection();
  const done = runTtyConversation(conn.transport, {}, io);
  context.after(async () => { io.send("\x03"); await done; });
  const poll = async () => { context.mock.timers.tick(400); await settleTTY(); };
  conn.chunk("before approval ");
  await poll();
  conn.snapshot.interactions = [approval];
  await poll();
  assert.match(io.viewport().text, /before approval \r\n[\s\S]*│ Approval approval-1/);
  conn.snapshot.interactions = [];
  conn.chunk("after approval\nbefore reconnect ");
  await poll();
  conn.fail("disconnected");
  await poll();
  conn.fail(undefined);
  conn.chunk("after reconnect");
  await poll();
  assert.match(io.viewport().text, /before approval \r\nafter approval\r\nbefore reconnect \r\nReconnected · .*\r\nafter reconnect/);
  io.send("\x04");
  await done;
  assert.deepEqual(io.modes, [true, false]);
  assert.match(io.writes.at(-1)!, /\x1b\[\?2004l[\s\S]*\x1b\[\?1049l\x1b\[\?25h$/);
});

test("thoughts remain in order around new tools, orphan updates and steering", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const io = terminalIO(90, 24), conn = connection();
  const done = runTtyConversation(conn.transport, {}, io);
  context.after(async () => { io.send("\x03"); await done; });
  io.send("/thoughts\r");
  await settleTTY();

  const thought = (text: string) => conn.update({ sessionUpdate: "agent_thought_chunk", content: { text } });
  thought("Before tool");
  conn.tool("Read file", "read");
  thought("Before steering ");
  conn.update({ sessionUpdate: "tool_call_update", toolCallId: "read", status: "in_progress" });
  thought("still same block");
  conn.event({ method: "_session/steering", params: { prompt: [{ type: "text", text: "Use another file" }] } }, "out");
  thought("Before orphan");
  conn.update({ sessionUpdate: "tool_call_update", toolCallId: "orphan", title: "Orphan", status: "failed" });
  thought("After orphan");
  context.mock.timers.tick(400);
  await settleTTY();

  const screen = io.viewport().text;
  assert.equal(screen.match(/▾ Thoughts/g)?.length, 4);
  assert.match(screen, /Before tool\r\n.*Tool running · Read file\r\n.*▾ Thoughts\r\nBefore steering still same block\r\n\r\n─ You\r\nUse another file\r\n.*▾ Thoughts\r\nBefore orphan\r\n.*Tool failed · Orphan\r\n.*▾ Thoughts\r\nAfter orphan/);
});

test("an update to an evicted tool follows the partial reply already on screen", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const io = terminalIO(), conn = connection();
  const done = runTtyConversation(conn.transport, {}, io);
  context.after(async () => { io.send("\x03"); await done; });
  conn.tool("Old tool", "old");
  for (let row = 0; row < 1_001; row++) conn.chunk("line " + row + "\n");
  conn.chunk("Partial reply ");
  context.mock.timers.tick(400);
  await settleTTY();
  assert.doesNotMatch(io.viewport().text, /Old tool/);

  conn.update({ sessionUpdate: "tool_call_update", toolCallId: "old", status: "completed" });
  conn.chunk("Following text");
  context.mock.timers.tick(400);
  await settleTTY();
  assert.match(io.viewport().text, /Partial reply \r\n.*Tool done.*Old tool\r\nFollowing text/);
});

test("resizing keeps the wrapped draft and anchored history without clearing scrollback", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const io = terminalIO(80, 16), conn = connection();
  const done = runTtyConversation(conn.transport, {}, io);
  context.after(async () => { io.send("\x03"); await done; });
  const poll = async () => { context.mock.timers.tick(400); await settleTTY(); };
  conn.chunk(Array.from({ length: 32 }, (_, row) => "history " + String(row).padStart(2, "0")).join("\n") + "\n");
  await poll();
  io.send("\x1b[1;3A");
  await settleTTY();
  const viewed = io.viewport().lines[0];
  assert.match(viewed, /history/);
  assert.doesNotMatch(io.viewport().text, /history 31/);
  conn.chunk("streamed while browsing\n");
  await poll();
  assert.equal(io.viewport().lines[0], viewed);
  assert.doesNotMatch(io.viewport().text, /streamed while browsing/);
  io.send("\x1b[1;3B/history down\r");
  await settleTTY();
  assert.match(io.viewport().text, /streamed while browsing/);
  const draft = "中文👩‍💻".repeat(4) + " 确认";
  io.send("\x1b[200~" + draft.replace(" ", "\r\n") + "\x1b[201~");
  await settleTTY();
  for (const columns of [40, 80, 120]) {
    io.resize(columns, 17);
    await settleTTY();
    const { lines, caret } = io.viewport();
    assert.ok(lines.every((line) => displayWidth(line) < columns));
    assert.match(lines.at(-1)!, new RegExp(draft));
    assert.deepEqual(caret, [16, displayWidth("TP> " + draft)]);
  }
  assert.doesNotMatch(io.writes.join(""), /\x1b\[3J|\x1b\]0;/);
  io.send("\r");
  await settleTTY();
  assert.deepEqual(conn.calls, [["prompt", launchId, draft]]);
  conn.snapshot.report = "## 最新报告\n中文\x1b]0;fake\x07";
  await poll();
  assert.match(io.viewport().text, /最新报告\r\n中文/);
  conn.snapshot.interactions = [{ ...approval, title: ("需要确认\n").repeat(9) + "最后一行" }];
  await poll();
  assert.match(io.viewport().text, /Approval approval-1/);
  io.send("/approvals down\r/approvals down\r/approvals down\r");
  await settleTTY();
  assert.match(io.viewport().text, /最后一行[\s\S]*Allow once/);
  assert.deepEqual(conn.calls, [["prompt", launchId, draft]]);
});

test("terminal is restored if the view fails before its first draw", async () => {
  const io = terminalIO(), conn = connection();
  await assert.rejects(runTtyConversation(conn.transport, { attached() { throw new Error("attachment failed"); } }, io), /attachment failed/);
  assert.deepEqual(io.modes, [true, false]);
  assert.match(io.writes.at(-1)!, /\x1b\[\?2026l\x1b\[\?2004l[\s\S]*\x1b\[\?1049l\x1b\[\?25h$/);
});

test("classic rendering uses main-screen scrollback and retains folded tool history", async () => {
  const io = terminalIO(80, 20), conn = connection();
  conn.tool("Tool title\nexpanded body");
  const done = runTtyConversation(conn.transport, {}, io, true);
  await settleTTY();
  assert.match(io.screen(), /○ Tool pending · Tool title…/);
  assert.doesNotMatch(io.screen(), /expanded body/);
  io.send("/tools\r");
  await settleTTY();
  assert.match(io.screen(), /expanded body/);
  io.send("/quit\r");
  await done;
  assert.doesNotMatch(io.writes.join(""), /\x1b\[\?1049[hl]|\x1b\[3J/);
  assert.deepEqual(io.modes, [true, false]);
});

test("classic appends one tool start and completion, changed plans, and thought text only at its boundary", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const io = terminalIO(96, 28), conn = connection();
  const done = runTtyConversation(conn.transport, {}, io, true);
  context.after(async () => { io.send("\x03"); await done; });
  const poll = async () => { context.mock.timers.tick(400); await settleTTY(); };
  const output = (start = 0) => stripVTControlCharacters(io.writes.slice(start).join(""));
  const thought = (text: string) => conn.update({ sessionUpdate: "agent_thought_chunk", content: { text } });

  for (let index = 0; index < 6; index++) {
    thought("folded thought " + index + " ");
    await poll();
  }
  assert.equal(output().match(/▸ Thoughts/g)?.length, 1);
  assert.doesNotMatch(output(), /folded thought/);

  conn.update({ sessionUpdate: "tool_call", toolCallId: "read", title: "Read file\nSCRIPT LINE", status: "in_progress" });
  await poll();
  for (let index = 0; index < 4; index++) {
    conn.update({ sessionUpdate: "tool_call_update", toolCallId: "read", rawOutput: { lines: index } });
    await poll();
  }
  assert.equal(output().match(/Tool running/g)?.length, 1);
  for (let index = 0; index < 2; index++) {
    conn.update({ sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed", rawOutput: "Saved\nADDITIONAL OUTPUT" });
    await poll();
  }
  assert.equal(output().match(/Tool done.*Read file.*Saved…/g)?.length, 1);
  assert.doesNotMatch(output(), /SCRIPT LINE|ADDITIONAL OUTPUT/);

  for (const status of ["pending", "pending", "completed"]) {
    conn.update({ sessionUpdate: "plan", entries: [{ content: "Verify", status }] });
    await poll();
  }
  assert.equal(output().match(/Plan · \d\/1 done/g)?.length, 2);

  io.send("/thoughts\r");
  await settleTTY();
  const start = io.writes.length;
  for (let index = 0; index < 6; index++) {
    thought("part-" + index + " ");
    await poll();
  }
  assert.equal(output(start).match(/▾ Thoughts/g)?.length, 1);
  assert.doesNotMatch(output(start), /part-/);
  conn.chunk("Visible response\n");
  await poll();
  assert.equal(output(start).match(/part-0 part-1 part-2 part-3 part-4 part-5 \r\n[\s\S]*Visible response/g)?.length, 1);
  assert.equal(output(start).match(/part-0/g)?.length, 1);
});
