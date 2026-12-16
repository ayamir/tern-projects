import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import type { AcpMessage, TranscriptEvent } from "../orchestrator/acp-client.ts";
import type { Interaction } from "../orchestrator/interactions.ts";
import { quickAnswer } from "../orchestrator/frontends/tui-interaction.ts";
import { displayWidth } from "../orchestrator/frontends/tui-format.ts";
import { runTtyConversation } from "../orchestrator/frontends/tui.ts";
import { runDashboard } from "../herdr-plugin/dashboard.ts";
import { LineEditor, TerminalSession } from "../orchestrator/frontends/tui-terminal.ts";
import type { MouseEvent } from "../orchestrator/frontends/tui-terminal.ts";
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

test("SGR mouse frames never enter the line editor", async (context) => {
  const io = terminalIO(), editor = new LineEditor();
  const terminal = new TerminalSession(io, true);
  context.after(() => terminal.close());
  terminal.start({ key(text, key) { editor.edit(text, key); }, mouse() {}, resize() {} });
  io.send("\x1b[<64;10;5M");
  await settleTTY();
  assert.equal(editor.value, "");
});

test("SGR parser handles bursts, every split boundary, modifiers and release without leaking keys", async (context) => {
  const io = terminalIO(), editor = new LineEditor(), mouse: MouseEvent[] = [];
  const terminal = new TerminalSession(io, true);
  context.after(() => terminal.close());
  terminal.start({ key(text, key) { editor.edit(text, key); }, mouse: (event) => mouse.push(event), resize() {} });
  assert.match(io.writes[0], /\x1b\[\?1000h\x1b\[\?1006h/);
  assert.doesNotMatch(io.writes.join(""), /\x1b\[\?100[23]h/);
  io.send("前\x1b[<64;10;5M\x1b[<65;11;6M\x1b[<28;3;4M\x1b[<28;3;4m后");
  await settleTTY();
  assert.deepEqual(mouse, [
    { action: "wheel_up", button: "none", col: 9, row: 4, shift: false, meta: false, ctrl: false },
    { action: "wheel_down", button: "none", col: 10, row: 5, shift: false, meta: false, ctrl: false },
    { action: "press", button: "left", col: 2, row: 3, shift: true, meta: true, ctrl: true },
    { action: "release", button: "left", col: 2, row: 3, shift: true, meta: true, ctrl: true },
  ]);
  assert.equal(editor.value, "前后");
  const frame = "\x1b[<92;120;35M";
  for (let split = 1; split < frame.length; split++) {
    io.send(frame.slice(0, split));
    await settleTTY();
    io.send(frame.slice(split));
    await settleTTY();
    assert.deepEqual(mouse.at(-1), { action: "wheel_up", button: "none", col: 119, row: 34, shift: true, meta: true, ctrl: true });
  }
  assert.equal(mouse.length, 4 + frame.length - 1);
  const count = mouse.length;
  for (const char of "\x1b[<1;2;3M\x1b[<2;2;3m") { io.send(char); await settleTTY(); }
  assert.deepEqual(mouse.slice(count).map(({ action, button }) => [action, button]), [["press", "middle"], ["release", "right"]]);
  io.send("\x1b[<32;1;1M\x1b[<64;0;1M\x1b[<" + "9".repeat(200) + ";1;1M");
  await settleTTY();
  assert.equal(mouse.length, count + 2);
  assert.equal(editor.value, "前后");
  terminal.close();
  await terminal.done;
  assert.match(io.writes.at(-1)!, /\x1b\[\?1006l\x1b\[\?1000l[\s\S]*\x1b\[\?1049l/);
  assert.equal(io.input.listenerCount("data"), 0);
});

test("fragmented bracketed paste preserves literal mouse and control bytes and split UTF-8 stays intact", async (context) => {
  const io = terminalIO(), editor = new LineEditor(), mouse: MouseEvent[] = [], pastes: string[] = [];
  const terminal = new TerminalSession(io, true);
  context.after(() => terminal.close());
  terminal.start({ key(text, key) { if (key.name === "paste") pastes.push(text); editor.edit(text, key); },
    mouse: (event) => mouse.push(event), resize() {} });
  const text = "中文👩‍💻é";
  for (const byte of Buffer.from(text)) { io.input.write(Buffer.from([byte])); await settleTTY(); }
  assert.equal(editor.value, text);
  const pasted = "粘贴\x1b[<64;10;5M\x0f\x14\x03\n尾";
  for (const char of "\x1b[200~" + pasted + "\x1b[201~") { io.send(char); await settleTTY(); }
  assert.deepEqual(pastes, [pasted]);
  assert.deepEqual(mouse, []);
  assert.equal(terminal.closed, false);
  assert.equal(editor.value, text + "粘贴 尾");
  io.send("\x1b[<64;1;1M");
  await settleTTY();
  assert.equal(mouse.length, 1);
  assert.equal(editor.value, text + "粘贴 尾");
});

test("delayed CSI and recognized SGR frames stay out of the editor across the Escape timeout", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const io = terminalIO(), editor = new LineEditor(), mouse: MouseEvent[] = [];
  const terminal = new TerminalSession(io, true);
  context.after(() => terminal.close());
  terminal.start({ key(text, key) { editor.edit(text, key); }, mouse: (event) => mouse.push(event), resize() {} });
  const frame = "\x1b[<64;10;5M";
  for (const split of [2, 3, 7]) {
    io.send(frame.slice(0, split));
    context.mock.timers.tick(1_001);
    io.send(frame.slice(split));
    await settleTTY();
  }
  assert.equal(mouse.length, 3);
  assert.equal(editor.value, "");
  io.send("\x1b");
  context.mock.timers.tick(1_001);
  io.send("中文");
  await settleTTY();
  assert.equal(editor.value, "中文");
});

test("review Major-1: interrupted mouse frames reroute controls, arrows, paste and subsequent frames", async (context) => {
  const cases = [
    { tail: "\x03", value: "", closed: true, mouse: 0, key: undefined },
    { tail: "\r中文\x03", value: "中文", closed: true, mouse: 0, key: "return" },
    { tail: "\x1b[<65;10;5M", value: "", closed: false, mouse: 1, key: undefined },
    { tail: "\x1b[A", value: "remembered", closed: false, mouse: 0, key: "up" },
    { tail: "\x1b[200~hello 中文\x1b[201~", value: "hello 中文", closed: false, mouse: 0, key: "paste" },
    { tail: "\x7f\x1b[<65;10;5M", value: "", closed: false, mouse: 1, key: "backspace" },
  ];
  for (const [index, sample] of cases.entries()) for (const split of [false, true]) {
    const io = terminalIO(), editor = new LineEditor(), mouse: MouseEvent[] = [], keys: (string | undefined)[] = [];
    const terminal = new TerminalSession(io, true);
    context.after(() => terminal.close());
    editor.set("remembered"); editor.clear(true);
    terminal.start({ key(text, key) {
      keys.push(key.name);
      if (key.name === "up") editor.history(-1);
      else editor.edit(text, key);
    }, mouse: (event) => mouse.push(event), resize() {} });
    if (split) {
      io.send("\x1b[<64;10");
      await settleTTY();
      io.send(sample.tail);
    } else io.send("\x1b[<64;10" + sample.tail);
    await settleTTY();
    const label = `case ${index}, split ${split}`;
    assert.equal(terminal.closed, sample.closed, label);
    assert.equal(editor.value, sample.value, label);
    assert.equal(mouse.length, sample.mouse, label);
    if (sample.mouse) assert.equal(mouse[0].action, "wheel_down", label);
    if (sample.key) assert.ok(keys.includes(sample.key), label);
    terminal.close();
    await terminal.done;
  }
});

test("review Major-4: alternate-screen sessions without a mouse callback leave mouse modes alone", async () => {
  const io = terminalIO(), terminal = new TerminalSession(io, true);
  terminal.start({ key() {}, resize() {} });
  terminal.close();
  await terminal.done;
  assert.match(io.writes[0], /\x1b\[\?1049h/);
  assert.doesNotMatch(io.writes.join(""), /\x1b\[\?100[06][hl]/);
});

test("review Minor-1: rapid double Escape only closes a dashboard help dialog", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const tp: Parameters<typeof runDashboard>[0] = {
    async projects() { return []; },
    async board() { throw new Error("No projects"); },
    async quota() { return { sources: [] }; },
    async snapshot() { throw new Error("No launch"); },
    async activity() { throw new Error("No thread"); },
    async open() { throw new Error("No thread"); },
    async prompt() { throw new Error("No launch"); },
    async stop() { throw new Error("No launch"); },
    async done() { return { count: 0 }; },
    async note() { throw new Error("No thread"); },
    async answer() { throw new Error("No request"); },
  };
  for (const split of [false, true]) {
    const io = terminalIO(), done = runDashboard(tp, undefined, io);
    context.after(async () => { io.send("\x03"); await done; });
    await settleTTY();
    io.send("?");
    await settleTTY();
    assert.match(io.screen(), /Keyboard shortcuts/);
    if (split) { io.send("\x1b"); await sleep(100); io.send("\x1b"); }
    else io.send("\x1b\x1b");
    await sleep(650);
    await settleTTY();
    assert.doesNotMatch(io.screen(), /Keyboard shortcuts/);
    assert.deepEqual(io.modes, [true]);
    assert.doesNotMatch(io.writes.join(""), /\x1b\[\?100[06][hl]/);
    io.send("q");
    await done;
  }
});

test("review Minor-2: an expired Escape leaves subsequent brackets and Chinese as ordinary text", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const io = terminalIO(), editor = new LineEditor(), mouse: MouseEvent[] = [], keys: (string | undefined)[] = [];
  const terminal = new TerminalSession(io, true);
  context.after(() => terminal.close());
  terminal.start({ key(text, key) { keys.push(key.name); editor.edit(text, key); }, mouse: (event) => mouse.push(event), resize() {} });
  io.send("\x1b");
  context.mock.timers.tick(501);
  assert.equal(keys.filter((key) => key === "escape").length, 1);
  io.send("[");
  await settleTTY();
  assert.equal(editor.value, "[");
  io.send("<中文");
  await settleTTY();
  assert.equal(editor.value, "[<中文");
  assert.deepEqual(mouse, []);
});

test("mouse handler failures and input shutdown restore terminal state, while classic leaves mouse modes alone", async () => {
  for (const cause of ["mouse", "error", "end", "close", "classic"]) {
    const io = terminalIO(), terminal = new TerminalSession(io, cause !== "classic");
    terminal.start({ key() {}, resize() {}, mouse() { throw new Error("mouse failed"); } });
    const finished = cause === "mouse" || cause === "error" ? assert.rejects(terminal.done, /failed/) : terminal.done;
    if (cause === "mouse") io.send("\x1b[<0;1;1M");
    else if (cause === "error") io.input.emit("error", new Error("input failed"));
    else if (cause === "end") io.input.end();
    else if (cause === "close") io.input.destroy();
    else terminal.close();
    await finished;
    assert.deepEqual(io.modes, [true, false]);
    if (cause === "classic") assert.doesNotMatch(io.writes.join(""), /\x1b\[\?100[06][hl]/);
    else assert.match(io.writes.at(-1)!, /\x1b\[\?1006l\x1b\[\?1000l/);
  }
});

test("process signals and exit synchronously restore SGR and alternate-screen modes", async (context) => {
  const module = new URL("../orchestrator/frontends/tui-terminal.ts", import.meta.url).href;
  const source = `
    import { PassThrough } from 'node:stream';
    import { TerminalSession } from ${JSON.stringify(module)};
    const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode(raw) { process.stdout.write('RAW=' + raw + '\\n'); } });
    const terminal = new TerminalSession({ input, output: process.stdout }, true);
    terminal.start({ key() {}, mouse() {}, resize() {} });
    const timer = setInterval(() => {}, 1000);
    terminal.done.then(() => clearInterval(timer));
    process.stdout.write('READY\\n');
    if (process.argv[1] === 'exit') process.exit(0);
  `;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "exit"] as const) {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source, signal]);
    const closed = once(child, "close"), ready = Promise.withResolvers<void>();
    let output = "", errors = "";
    child.stdout.on("data", (data: Buffer) => { output += data; if (output.includes("READY")) ready.resolve(); });
    child.stderr.on("data", (data: Buffer) => { errors += data; });
    context.after(async () => { if (child.exitCode === null) child.kill(); await closed; });
    await Promise.race([ready.promise, closed.then(() => assert.fail("terminal exited before ready: " + errors))]);
    if (signal !== "exit") child.kill(signal);
    assert.deepEqual(await closed, [0, null], errors);
    assert.match(output, /\x1b\[\?1000h\x1b\[\?1006h/);
    assert.match(output, /RAW=false\n\x1b\[\?2026l\x1b\[\?2004l\x1b\[\?1006l\x1b\[\?1000l[\s\S]*\x1b\[\?1049l\x1b\[\?25h$/);
  }
});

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

test("review Major-2: clicking a short tool or thought block keeps following subsequent replies", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  for (const fold of ["tool", "thought"] as const) for (const clicks of [1, 2]) {
    const io = terminalIO(100, 16), conn = connection();
    if (fold === "tool") conn.update({ sessionUpdate: "tool_call", toolCallId: "short", title: "Short Bash",
      rawInput: { command: "pwd" }, status: "completed" });
    else conn.update({ sessionUpdate: "agent_thought_chunk", content: { text: "Brief reasoning" } });
    const done = runTtyConversation(conn.transport, {}, io);
    context.after(async () => { io.send("\x03"); await done; });
    await settleTTY();
    for (let click = 0; click < clicks; click++) {
      const row = io.viewport().lines.findIndex((line) => line.includes(fold === "tool" ? "Tool done" : "Thoughts"));
      assert.ok(row >= 0);
      io.send(`\x1b[<0;4;${row + 1}M`);
      await settleTTY();
    }
    conn.chunk(Array.from({ length: 40 }, (_, row) => "new reply " + row).join("\n") + "\n");
    context.mock.timers.tick(400);
    await settleTTY();
    assert.match(io.viewport().text, /new reply 39/, `${fold}, ${clicks} clicks`);
    io.send("\x03");
    await done;
  }
});

test("wheel scrolls three rows, anchors during streaming and resumes following at the bottom without recalling prompts", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const io = terminalIO(80, 14), conn = connection();
  const done = runTtyConversation(conn.transport, {}, io);
  context.after(async () => { io.send("\x03"); await done; });
  const poll = async () => { context.mock.timers.tick(400); await settleTTY(); };
  const top = () => Number(/history (\d+)/.exec(io.viewport().lines[0])?.[1]);
  io.send("remembered prompt\r草稿");
  await settleTTY();
  conn.chunk(Array.from({ length: 40 }, (_, row) => "history " + row).join("\n") + "\n");
  await poll();
  const bottom = top();
  assert.ok(Number.isFinite(bottom));
  io.send("\x1b[<65;5;2M\x1b[<64;5;2M");
  await settleTTY();
  assert.equal(top(), bottom - 3);
  io.send("\x1b[<65;5;2M");
  await settleTTY();
  assert.equal(top(), bottom);
  io.send("\x1b[<64;5;2M");
  await settleTTY();
  assert.equal(top(), bottom - 3);
  io.send("\x1b[<64;5;2M\x1b[<64;5;2M");
  await settleTTY();
  assert.equal(top(), bottom - 9);
  assert.match(io.viewport().text, /TP> 草稿/);
  conn.chunk("history 40\n");
  await poll();
  assert.equal(top(), bottom - 9);
  assert.doesNotMatch(io.viewport().text, /history 40/);
  io.send("\x1b[<65;5;2M".repeat(4));
  await settleTTY();
  assert.match(io.viewport().text, /history 40/);
  const following = top();
  conn.chunk("history 41\n");
  await poll();
  assert.equal(top(), following + 1);
  assert.match(io.viewport().text, /history 41/);
  io.send("\x1b[A");
  await settleTTY();
  assert.match(io.viewport().text, /TP> remembered prompt/);
  io.send("\x1b[B");
  await settleTTY();
  assert.match(io.viewport().text, /TP> 草稿/);
  const beforeShift = top();
  io.send("\x1b[<68;5;2M");
  await settleTTY();
  assert.equal(top(), beforeShift - 3);
  io.send("\x1b[6~");
  await settleTTY();
  assert.match(io.viewport().text, /history 41/);
  io.send("\x1b[5~");
  await settleTTY();
  assert.doesNotMatch(io.viewport().text, /history 41/);
  assert.deepEqual(conn.calls, [["prompt", launchId, "remembered prompt"]]);
});

test("wheel over approval cards or with Shift scrolls only the cards", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const io = terminalIO(100, 20), conn = connection();
  const done = runTtyConversation(conn.transport, {}, io);
  context.after(async () => { io.send("\x03"); await done; });
  conn.chunk(Array.from({ length: 40 }, (_, row) => "history " + row).join("\n") + "\n");
  conn.snapshot.interactions = [{ ...approval, title: Array.from({ length: 24 }, (_, row) => "card " + String(row).padStart(2, "0")).join("\n") }];
  context.mock.timers.tick(400);
  await settleTTY();
  const cardRow = io.viewport().lines.findIndex((line) => line.includes("Approval approval-1"));
  assert.ok(cardRow > 0);
  const historyTop = io.viewport().lines[0];
  io.send(`\x1b[<64;5;${cardRow + 1}M\x1b[<65;5;${cardRow + 1}M`);
  await settleTTY();
  assert.match(io.viewport().lines[cardRow], /card 02/);
  io.send(`\x1b[<64;5;${cardRow + 1}M`);
  await settleTTY();
  io.send(`\x1b[<65;5;${cardRow + 1}M`);
  await settleTTY();
  assert.match(io.viewport().lines[cardRow], /card 02/);
  assert.equal(io.viewport().lines[0], historyTop);
  io.send(`\x1b[<64;5;${cardRow + 1}M`);
  await settleTTY();
  assert.match(io.viewport().lines[cardRow], /Approval approval-1/);
  io.send("\x1b[<69;5;1M");
  await settleTTY();
  assert.match(io.viewport().lines[cardRow], /card 02/);
  assert.equal(io.viewport().lines[0], historyTop);
  io.send("\x1b[<68;5;1M");
  await settleTTY();
  assert.match(io.viewport().lines[cardRow], /Approval approval-1/);
  io.send("\x1b[<64;5;1M");
  await settleTTY();
  assert.notEqual(io.viewport().lines[0], historyTop);
  assert.match(io.viewport().lines[cardRow], /Approval approval-1/);
});

test("scrolling a long unfinished reply stays anchored when its preview grows and commits", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const io = terminalIO(40, 12), conn = connection();
  const done = runTtyConversation(conn.transport, {}, io);
  context.after(async () => { io.send("\x03"); await done; });
  const poll = async () => { context.mock.timers.tick(400); await settleTTY(); };
  conn.chunk(Array.from({ length: 120 }, (_, index) => "word" + String(index).padStart(3, "0") + " ").join(""));
  await poll();
  const bottom = io.viewport().lines[0];
  io.send("\x1b[<64;2;2M");
  await settleTTY();
  const top = io.viewport().lines[0];
  assert.notEqual(top, bottom);
  conn.chunk("extra words ".repeat(20));
  await poll();
  assert.equal(io.viewport().lines[0], top);
  conn.chunk("\nfollowing line\n");
  await poll();
  assert.equal(io.viewport().lines[0], top);
  io.send("\x1b[<65;2;2M".repeat(30));
  await settleTTY();
  assert.match(io.viewport().text, /following line/);
});

test("click toggles individual Bash and Thoughts blocks, global shortcuts clear overrides and leave the draft intact", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const io = terminalIO(130, 44), conn = connection();
  const done = runTtyConversation(conn.transport, {}, io);
  context.after(async () => { io.send("\x03"); await done; });
  const screen = () => io.viewport().text;
  const click = async (label: string, button = 0) => {
    const row = io.viewport().lines.findIndex((line) => line.includes(label));
    assert.ok(row >= 0, label + " should be visible");
    io.send(`\x1b[<${button};4;${row + 1}M\x1b[<${button};4;${row + 1}m`);
    await settleTTY();
  };
  conn.update({ sessionUpdate: "agent_thought_chunk", content: { text: "First reasoning" } });
  conn.update({ sessionUpdate: "tool_call", toolCallId: "bash-one", title: "Bash one", status: "completed",
    rawInput: { command: "printf first" }, rawOutput: { stdout: "first\nsecond", stderr: "shell warning" } });
  conn.update({ sessionUpdate: "agent_thought_chunk", content: { text: "Second reasoning" } });
  conn.update({ sessionUpdate: "tool_call", toolCallId: "bash-two", title: "Bash two", status: "completed",
    rawInput: { cmd: "echo other" }, rawOutput: { output: "other output" } });
  context.mock.timers.tick(400);
  io.send("中文 draft");
  await settleTTY();
  assert.equal(screen().match(/▸ Thoughts/g)?.length, 2);
  const first = io.viewport().lines[0];
  await click("Tool done · Bash one");
  assert.equal(io.viewport().lines[0], first);
  assert.match(screen(), /▾ ✓ Tool done · Bash one[\s\S]*Input · Command[\s\S]*printf first[\s\S]*Output · stdout\r\n.*│ first\r\n.*│ second[\s\S]*Output · stderr\r\n.*shell warning/);
  assert.match(screen(), /▸ ✓ Tool done · Bash two/);
  assert.doesNotMatch(screen(), /echo other|First reasoning|Second reasoning/);
  for (const modifier of [4, 8, 16, 1, 2]) await click("Tool done · Bash one", modifier);
  assert.match(screen(), /printf first/);
  io.send("\x0f");
  await settleTTY();
  assert.match(screen(), /▾ ✓ Tool done · Bash two[\s\S]*echo other/);
  await click("Tool done · Bash one");
  assert.match(screen(), /▸ ✓ Tool done · Bash one/);
  assert.doesNotMatch(screen(), /printf first/);
  io.send("\x0f\x0f");
  await settleTTY();
  assert.match(screen(), /▾ ✓ Tool done · Bash one[\s\S]*printf first/);
  assert.match(screen(), /▾ ✓ Tool done · Bash two[\s\S]*echo other/);
  await click("▸ Thoughts");
  assert.match(screen(), /First reasoning/);
  assert.doesNotMatch(screen(), /Second reasoning/);
  io.send("\x14");
  await settleTTY();
  assert.equal(screen().match(/▾ Thoughts/g)?.length, 2);
  assert.match(screen(), /Second reasoning/);
  await click("▾ Thoughts");
  assert.doesNotMatch(screen(), /First reasoning/);
  io.send("\x14");
  await settleTTY();
  assert.doesNotMatch(screen(), /First reasoning|Second reasoning/);
  io.send("\x14");
  await settleTTY();
  assert.match(screen(), /First reasoning/);
  assert.match(screen(), /Second reasoning/);
  assert.match(screen(), /TP> 中文 draft/);
  io.send("\x15/tools\r/thoughts\r");
  await settleTTY();
  assert.doesNotMatch(screen(), /printf first|echo other|First reasoning|Second reasoning/);
  assert.deepEqual(conn.calls, []);
});

test("click maps scrolled and wrapped tool rows to the same block and holds the viewport during updates", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const io = terminalIO(54, 14), conn = connection();
  const done = runTtyConversation(conn.transport, {}, io);
  context.after(async () => { io.send("\x03"); await done; });
  const poll = async () => { context.mock.timers.tick(400); await settleTTY(); };
  conn.chunk(Array.from({ length: 12 }, (_, row) => "before " + row).join("\n") + "\n");
  conn.update({ sessionUpdate: "tool_call", toolCallId: "wrapped", title: "Bash wrapped", status: "completed",
    rawInput: { command: "a-long-command " + "argument ".repeat(20) }, rawOutput: "finished" });
  conn.chunk(Array.from({ length: 35 }, (_, row) => "after " + row).join("\n") + "\n");
  await poll();
  for (let count = 0; count < 20 && !io.viewport().text.includes("Bash wrapped"); count++) {
    io.send("\x1b[<64;3;2M");
    await settleTTY();
  }
  io.send("\x1b[<64;3;2M");
  await settleTTY();
  const row = io.viewport().lines.findIndex((line) => line.includes("Bash wrapped"));
  assert.ok(row >= 0);
  const top = io.viewport().lines[0];
  io.send(`\x1b[<0;4;${row + 1}M`);
  await settleTTY();
  assert.equal(io.viewport().lines[0], top);
  assert.match(io.viewport().text, /▾ ✓ Tool done · Bash wrapped/);
  conn.chunk("background output\n");
  await poll();
  assert.equal(io.viewport().lines[0], top);
  const continuation = io.viewport().lines.findIndex((line) => line.includes("│ argument"));
  assert.ok(continuation >= 0, "a wrapped command continuation should be visible");
  io.send(`\x1b[<0;8;${continuation + 1}M`);
  await settleTTY();
  assert.equal(io.viewport().lines[0], top);
  assert.match(io.viewport().text, /▸ ✓ Tool done · Bash wrapped/);
  assert.doesNotMatch(io.viewport().text, /a-long-command|background output/);
});

test("wide status shows folding shortcuts, narrow status keeps room for input, and help explains mouse controls", async (context) => {
  const io = terminalIO(140, 24), conn = connection();
  const done = runTtyConversation(conn.transport, {}, io);
  context.after(async () => { io.send("\x03"); await done; });
  await settleTTY();
  assert.match(io.viewport().lines.at(-2)!, /Ctrl\+O tools · Ctrl\+T thoughts/);
  io.send("/help\r");
  await settleTTY();
  assert.match(io.viewport().text, /Mouse wheel scrolls 3 lines/);
  assert.match(io.viewport().text, /Click a tool or Thoughts block/);
  assert.match(io.viewport().text, /Ctrl\+O toggles all tool details; Ctrl\+T toggles all thoughts/);
  io.send("草稿");
  io.resize(30, 24);
  await settleTTY();
  assert.doesNotMatch(io.viewport().lines.at(-2)!, /Ctrl\+/);
  assert.match(io.viewport().lines.at(-2)!, /idle/);
  assert.equal(io.viewport().lines.at(-1), "TP> 草稿");
});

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
  assert.doesNotMatch(io.writes.join(""), /\x1b\[\?1049[hl]|\x1b\[3J|\x1b\[\?100[06][hl]/);
  assert.deepEqual(io.modes, [true, false]);
});

test("classic expanded tools print command, output and diff on their first completion", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const io = terminalIO(110, 24), conn = connection();
  const done = runTtyConversation(conn.transport, {}, io, true);
  context.after(async () => { io.send("\x03"); await done; });
  const poll = async () => { context.mock.timers.tick(400); await settleTTY(); };
  io.send("\x0f");
  await settleTTY();
  conn.update({ sessionUpdate: "tool_call", toolCallId: "bash", title: "Bash", status: "in_progress", rawInput: { command: "echo done" } });
  await poll();
  const start = io.writes.length;
  const content = [{ type: "diff", path: "result.txt", oldText: "old", newText: "new" }];
  conn.update({ sessionUpdate: "tool_call_update", toolCallId: "bash", status: "completed",
    rawOutput: { stdout: "done", stderr: "warning" }, content });
  await poll();
  conn.update({ sessionUpdate: "tool_call_update", toolCallId: "bash", status: "completed", rawOutput: "duplicate" });
  await poll();
  const text = stripVTControlCharacters(io.writes.slice(start).join(""));
  assert.match(text, /▾ ✓ Tool done[\s\S]*Input · Command[\s\S]*echo done[\s\S]*Output · stdout[\s\S]*│ done[\s\S]*Output · stderr[\s\S]*│ warning[\s\S]*Diff · result.txt[\s\S]*- old[\s\S]*\+ new/);
  assert.equal(text.match(/Tool done/g)?.length, 1);
  assert.doesNotMatch(text, /duplicate/);
});

test("classic repeats the Thoughts heading before a body interrupted by a plan or tool update", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const io = terminalIO(100, 28), conn = connection();
  const done = runTtyConversation(conn.transport, {}, io, true);
  context.after(async () => { io.send("\x03"); await done; });
  const poll = async () => { context.mock.timers.tick(400); await settleTTY(); };
  io.send("\x14");
  await settleTTY();
  conn.tool("Read", "read");
  await poll();
  for (const change of [
    { sessionUpdate: "plan", entries: [{ content: "Interrupt thoughts", status: "pending" }] },
    { sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed" },
  ]) {
    const start = io.writes.length;
    conn.update({ sessionUpdate: "agent_thought_chunk", content: { text: "Reasoning before " } });
    await poll();
    conn.update(change);
    await poll();
    conn.update({ sessionUpdate: "agent_thought_chunk", content: { text: "and after interruption" } });
    conn.chunk("Visible response\n");
    await poll();
    const text = stripVTControlCharacters(io.writes.slice(start).join(""));
    assert.equal(text.match(/▾ Thoughts/g)?.length, 2);
    assert.match(text, /(?:Plan|Tool done)[\s\S]*▾ Thoughts\r\nReasoning before and after interruption\r\n[\s\S]*Visible response/);
  }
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
