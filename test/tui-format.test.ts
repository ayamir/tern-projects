import assert from "node:assert/strict";
import { test } from "node:test";
import { layoutChatLine, markdownLines, MarkdownStream, toolLines } from "../orchestrator/frontends/tui-chat-format.ts";
import { ConversationEvents } from "../orchestrator/frontends/tui-conversation.ts";
import type { TranscriptEvent } from "../orchestrator/acp-client.ts";
import { clean, displayWidth, lineText, paint, span, truncate, wrapLine, wrapText } from "../orchestrator/frontends/tui-format.ts";
import { LineEditor, TerminalSession, layoutInput } from "../orchestrator/frontends/tui-terminal.ts";
import { terminalIO } from "./fixtures/tui.ts";

test("terminal widths and clipping keep CJK, composed text and emoji in whole cells", () => {
  assert.equal(displayWidth("中Ａ𠀀👍🏽🇸🇬👩‍💻❤️1️⃣é"), 17);
  assert.equal(displayWidth("ｶﾀ·♥"), 4);
  assert.equal(displayWidth("각"), 2);
  assert.equal(truncate("A👩‍💻中", 3), "A…");
  assert.equal(truncate("A👩‍💻中", 3, ""), "A👩‍💻");
  assert.equal(truncate("𠀀abc", 1), "…");
  assert.deepEqual(wrapText("A中🙂B  C\n 尾 ", 4), ["A中", "🙂B ", " C", " 尾 "]);
  const wrapped = wrapLine([span("e", "bold"), span("́中")], 2);
  assert.deepEqual(wrapped.map(lineText), ["é", "中"]);
  assert.equal(wrapped[0][0].style, "bold");
});

test("Markdown applies only TP styles after stripping title, hyperlink, CSI and device controls", () => {
  const input = [
    "### 标题 \x1b]0;TP view bogus\x07",
    "**粗体和 `code`**  &  \x1b[38;5;196m红\x1b[0m",
    "- 项目",
    "2. 次序",
    "> \x9d8;;https://example.test\x9c引用\x1b]8;;\x1b\\",
    "```sh",
    "    echo '**literal**'\t中文\x1bPdiscard\x1b\\",
    "```",
  ].join("\n");
  const rows = markdownLines(input).flatMap((line) => layoutChatLine(line, 60));
  const text = rows.map(lineText);
  assert.deepEqual(text, ["标题 ", "粗体和 code  &  红", "• 项目", "2. 次序", "  │ 引用", "  ╭─ sh", "  │     echo '**literal**'  中文", "  ╰─"]);
  const ansi = rows.map((line) => paint(line)).join("\n");
  assert.match(ansi, /\x1b\[1;38;5;117m标题/);
  assert.match(ansi, /\x1b\[1m粗体和 /);
  assert.match(ansi, /\x1b\[38;5;180mcode/);
  assert.doesNotMatch(ansi, /\x1b\]|\x1bP|TP view bogus|example\.test|196m|discard/);
  assert.equal(clean("先\x1b]0;no title\ncontinued\x1b\\后\x9b2J"), "先后");
});

test("Markdown heading suffixes are trimmed without rescanning long whitespace", () => {
  const gap = " ".repeat(100_000);
  const input = ["## Release" + gap + "notes", "## Release" + gap + "###\t ", "## C#  ", "## A # B\t"].join("\n");
  const start = performance.now();
  assert.deepEqual(markdownLines(input).map(({ body }) => lineText(body)), [
    "Release" + gap + "notes", "Release", "C#  ", "A # B\t",
  ]);
  assert.ok(performance.now() - start < 1_000, "long heading formatting should finish within one second");
});

test("streamed Markdown carries whitespace, words, fences and escape sequences across polls", () => {
  const stream = new MarkdownStream();
  assert.deepEqual(stream.write("开始  **粗"), []);
  assert.equal(lineText(stream.preview()[0].body), "开始  粗");
  assert.deepEqual(stream.write("体**  文\x1b]0;TP vi"), []);
  assert.equal(lineText(stream.preview()[0].body), "开始  粗体  文");
  const lines = stream.write("ew 假标题\x07字  \n```ts\n  const 值 = ");
  assert.deepEqual(lines.map(({ body }) => lineText(body)), ["开始  粗体  文字  ", "  ╭─ ts"]);
  assert.equal(lineText(stream.preview()[0].body), "  const 值 = ");
  const code = stream.write("1;\n```\n  保留 ");
  assert.deepEqual(code.map(({ body }) => lineText(body)), ["  const 值 = 1;", "  ╰─"]);
  assert.equal(lineText(stream.flush()[0].body), "  保留 ");
});

test("tool titles fold to one width-limited line until expanded", () => {
  const title = "  \x1b]0;TP view fake\x07运行\t命令 😀 very long  \n echo SECOND_LINE\n\x1b[2J  end";
  const call = { key: "tool", title, status: "in_progress" as const };
  const folded = toolLines(call, false).flatMap((line) => layoutChatLine(line, 33)).map(lineText);
  assert.equal(folded.length, 1);
  assert.ok(displayWidth(folded[0]) <= 33);
  assert.match(folded[0], /^  ▸ ◐ Tool running · 运行 命令 .*…$/);
  assert.doesNotMatch(folded[0], /SECOND_LINE|TP view|\x1b/);
  const expanded = toolLines(call, true).flatMap((line) => layoutChatLine(line, 96)).map(lineText).join("\n");
  assert.match(expanded, /^  ▾ ◐ Tool running/);
  assert.match(expanded, /\n    │  echo SECOND_LINE\n    │   end$/);
  assert.doesNotMatch(expanded, /TP view|\x1b/);
});

test("Bash and shell details render command and output streams as readable lines", () => {
  const text = (rawInput: unknown, rawOutput: unknown, content?: unknown[]) => toolLines({
    key: "bash", title: "Bash", status: "completed", rawInput, rawOutput, content,
  }, true).flatMap((line) => layoutChatLine(line, 100)).map(lineText).join("\n");
  for (const input of [{ command: "echo one\necho two", cwd: "/tmp" }, { cmd: "echo one\necho two" }, "echo one\necho two"]) {
    const rendered = text(input, { stdout: "one\ntwo", stderr: "warning\nnotice", exitCode: 0 });
    assert.match(rendered, /Input[\s\S]*│ echo one\n    │ echo two/);
    assert.match(rendered, /Output · stdout\n    │ one\n    │ two/);
    assert.match(rendered, /Output · stderr\n    │ warning\n    │ notice/);
    assert.match(rendered, /"exitCode": 0/);
    assert.doesNotMatch(rendered, /one\\ntwo|warning\\nnotice/);
  }
  assert.match(text({ path: "file.txt" }, { output: "line one\nline two" }), /Output · output\n    │ line one\n    │ line two/);
  assert.match(text({}, "raw one\nraw two"), /Output\n    │ raw one\n    │ raw two/);
  assert.match(text({}, undefined, [{ type: "content", content: { type: "text", text: "content one\ncontent two" } }]),
    /Content\n    │ content one\n    │ content two/);
});

test("oversized tool streams, raw JSON and diffs have bounded detail rendering", () => {
  const huge = "line of output\n".repeat(50_000);
  for (const fields of [
    { rawOutput: { stdout: huge, stderr: huge } },
    { rawOutput: huge },
    { rawInput: { values: Array.from({ length: 10_000 }, () => huge) } },
    { content: [{ type: "content", content: { type: "text", text: huge } }] },
    { content: [{ type: "diff", path: "big.txt", oldText: huge, newText: "changed\n" + huge }] },
  ]) {
    const lines = toolLines({ key: "huge", title: "Bash", status: "completed", ...fields }, true);
    const text = lines.map(({ body }) => lineText(body)).join("\n");
    assert.ok(lines.length <= 202);
    assert.ok(text.length < 21_000);
    assert.match(text, /truncated/);
  }
});

test("review Major-3: large-file diffs compare complete files before trimming context", () => {
  const original = Array.from({ length: 400 }, (_, index) => "line " + (index + 1));
  const text = (newLines: string[]) => toolLines({ key: "edit", title: "Edit", status: "completed",
    content: [{ type: "diff", path: "large.txt", oldText: original.join("\n"), newText: newLines.join("\n") }],
  }, true).map(({ body }) => lineText(body));
  const changed = [...original]; changed[300] = "changed line 301";
  const replacement = text(changed);
  assert.deepEqual(replacement.filter((line) => line.startsWith("- ")), ["- line 301"]);
  assert.deepEqual(replacement.filter((line) => line.startsWith("+ ")), ["+ changed line 301"]);
  assert.match(replacement.join("\n"), /truncated|omitted/);
  const insertion = text(["inserted at start", ...original]);
  assert.deepEqual(insertion.filter((line) => line.startsWith("- ")), []);
  assert.deepEqual(insertion.filter((line) => line.startsWith("+ ")), ["+ inserted at start"]);
  assert.match(insertion.join("\n"), /truncated|omitted/);
  assert.ok(replacement.length <= 202 && insertion.length <= 202);
  for (const lines of [replacement, insertion]) {
    const hunk = /^@@ -\d+,(\d+) \+\d+,(\d+) @@$/.exec(lines.find((line) => line.startsWith("@@"))!);
    assert.ok(hunk);
    const context = lines.filter((line) => line.startsWith("  line ")).length;
    assert.equal(Number(hunk[1]), context + lines.filter((line) => line.startsWith("- ")).length);
    assert.equal(Number(hunk[2]), context + lines.filter((line) => line.startsWith("+ ")).length);
  }
});

test("review Minor-3: command display preserves the other command alias in the remaining input", () => {
  const lines = toolLines({ key: "bash", title: "Bash", rawInput: { command: "primary command", cmd: "secondary command", cwd: "/tmp" } }, true);
  const text = lines.map(({ body }) => lineText(body)).join("\n");
  assert.match(text, /Input · Command\nprimary command/);
  assert.match(text, /"cmd": "secondary command"/);
  assert.match(text, /"cwd": "\/tmp"/);
  assert.doesNotMatch(text, /"command":/);
});

test("review Minor-4: argv command aliases have a command label and literal multiline arguments", () => {
  for (const key of ["command", "cmd"]) {
    const lines = toolLines({ key: "bash", title: "Bash", rawInput: { [key]: ["bash", "-lc", "ls\npwd"], cwd: "/tmp" } }, true);
    const text = lines.map(({ body }) => lineText(body)).join("\n");
    assert.match(text, /Input · Command\nbash -lc 'ls\npwd'/);
    assert.match(text, /"cwd": "\/tmp"/);
    assert.doesNotMatch(text, /ls\\npwd/);
  }
});

test("list wraps use hanging indentation, and tables and fenced diffs keep styled cells at 40, 80 and 120 columns", () => {
  const input = [
    "- " + "对话".repeat(65), "12. " + "工具👩‍💻".repeat(24),
    "| 名称 | 结果 |", "| --- | --- |", "| 测试👩‍💻 | " + "中文".repeat(37) + " |",
    "```diff", "@@ -1 +1 @@", "-" + "原来".repeat(70), "+" + "更新".repeat(70), "```",
  ].join("\n");
  for (const width of [40, 80, 120]) {
    const rows = markdownLines(input).flatMap((line) => layoutChatLine(line, width));
    assert.ok(rows.every((line) => displayWidth(lineText(line)) <= width));
    const text = rows.map(lineText);
    assert.equal(text.filter((line) => line.startsWith("• ")).length, 1);
    assert.match(text[1], /^ {2}[对话]/);
    const ordered = text.findIndex((line) => line.startsWith("12. "));
    assert.match(text[ordered + 1], /^ {4}(?:工|具|👩‍💻)/);
    const separator = (label: string) => displayWidth(text.find((line) => line.includes(label))!.split("│")[0]);
    assert.equal(separator("测试👩‍💻"), separator("名称"));
    assert.ok(rows.some((line) => line.some(({ text, style }) => text.startsWith("-原") && style === "bad")));
    assert.ok(rows.some((line) => line.some(({ text, style }) => text.startsWith("+更") && style === "good")));
  }
});

test("launch-scoped event pages deduplicate sequences and replace tool, plan and thought state", () => {
  const events = new ConversationEvents();
  const update = (seq: number, sessionUpdate: string, fields: object, at = "2026-12-15T00:00:01.000Z"): TranscriptEvent => ({
    seq, at, direction: "in", message: { method: "session/update", params: { update: { sessionUpdate, ...fields } } },
  });
  const page = (launchId: string, cursor: number, events: TranscriptEvent[]) => ({ launchId, cursor: launchId + ":" + cursor, events });
  const pending = update(1, "tool_call", { toolCallId: "edit", title: "Open file", status: "pending", rawInput: { path: "测试.ts" } });
  const running = update(2, "tool_call_update", { toolCallId: "edit", status: "in_progress", title: "Update file" });
  const diff = { type: "diff", path: "测试.ts", oldText: "same\nold\ntail", newText: "same\nnew\ntail" };
  const done = update(3, "tool_call_update", { toolCallId: "edit", status: "completed", content: [diff], rawOutput: { summary: "saved" } },
    "2026-12-15T00:00:02.250Z");
  const initial = events.apply(page("aa", 2, [pending, running, running])).parts;
  assert.deepEqual(initial.map((part) => part.kind === "tool" && [part.inserted, part.call.status]), [[true, "pending"], [false, "in_progress"]]);
  const [tool] = events.apply(page("aa", 3, [running, done])).parts;
  assert.ok(tool?.kind === "tool");
  assert.deepEqual([tool.call.title, tool.call.status, tool.call.rawInput, tool.call.rawOutput, tool.call.content],
    ["Update file", "completed", { path: "测试.ts" }, { summary: "saved" }, [diff]]);
  const rendered = toolLines(tool.call, true).flatMap((line) => layoutChatLine(line, 80));
  assert.match(rendered.map(lineText).join("\n"), /1\.3 s · Update file · saved[\s\S]*Diff · 测试\.ts[\s\S]*- old[\s\S]*\+ new/);
  const missing = update(4, "tool_call_update", { toolCallId: "missing", title: "Failed", status: "failed" });
  const [other] = events.apply(page("aa", 4, [missing])).parts;
  assert.ok(other?.kind === "tool" && other.inserted && other.call.status === "failed");
  const [firstPlan, thought, nextPlan, nextThought] = events.apply(page("aa", 8, [
    update(5, "plan", { entries: [{ content: "Run tests", status: "pending" }] }),
    update(6, "agent_thought_chunk", { content: { text: "first  \x1b]0;fake" } }),
    update(7, "plan", { entries: [{ content: "Verify", status: "completed" }] }),
    update(8, "agent_thought_chunk", { content: { text: " title\x07 second" } }),
  ])).parts;
  assert.ok(firstPlan?.kind === "plan" && nextPlan?.kind === "plan");
  assert.equal(firstPlan.key, nextPlan.key);
  assert.deepEqual(nextPlan.entries, [{ text: "Verify", status: "completed" }]);
  assert.ok(thought?.kind === "thought" && nextThought?.kind === "thought");
  assert.equal(thought.key, nextThought.key);
  assert.equal(nextThought.text, "first   second");
  const stale = { ...page("aa", 3, [done]), reset: { reason: "stale" as const, launchId: "aa", retainedFrom: 3 } };
  const staleTool = events.apply(stale).parts[0];
  assert.ok(staleTool?.kind === "tool" && staleTool.inserted);
  assert.equal(staleTool.call.rawInput, undefined);
  assert.deepEqual(events.apply(stale).parts, []);
  const relaunched = events.apply(page("bb", 1, [pending]));
  assert.equal(relaunched.reset, "launch");
  assert.ok(relaunched.parts[0]?.kind === "tool" && relaunched.parts[0].inserted);
});

test("tool state retains the latest thousand insertions without reordering on update", () => {
  const transcript = new ConversationEvents();
  let seq = 0;
  const update = (sessionUpdate: string, fields: object): TranscriptEvent => ({
    seq: ++seq, at: "", direction: "in", message: { method: "session/update", params: { update: { sessionUpdate, ...fields } } },
  });
  const apply = (...events: TranscriptEvent[]) => transcript.apply({ launchId: "aa", cursor: "aa:" + seq, events }).parts;
  apply(...Array.from({ length: 1_000 }, (_, index) => update("tool_call", {
    toolCallId: String(index), title: "Tool " + index, rawInput: { index },
  })));
  const [oldest] = apply(update("tool_call_update", { toolCallId: "0", status: "in_progress" }));
  assert.ok(oldest?.kind === "tool" && !oldest.inserted);
  apply(update("tool_call", { toolCallId: "new", title: "Newest" }));
  const [retained] = apply(update("tool_call_update", { toolCallId: "1", status: "completed" }));
  assert.ok(retained?.kind === "tool" && !retained.inserted);
  assert.equal(retained.finished, true);
  assert.deepEqual(retained.call.rawInput, { index: 1 });
  const reported = apply(
    update("tool_call_update", { toolCallId: "1", status: "in_progress" }),
    update("tool_call_update", { toolCallId: "1", status: "failed" }),
  );
  assert.deepEqual(reported.map((part) => part.kind === "tool" && part.finished), [false, false]);
  const [evicted] = apply(update("tool_call_update", { toolCallId: "0", status: "failed" }));
  assert.ok(evicted?.kind === "tool" && evicted.inserted);
  assert.equal(evicted.finished, true);
  assert.equal(evicted.call.rawInput, undefined);
  assert.equal(evicted.call.title, "0");
});

test("the shared editor moves by grapheme and locates the caret after narrow wraps", () => {
  const editor = new LineEditor();
  editor.set("中👩‍💻文");
  const end = layoutInput(editor, 8);
  assert.deepEqual(end.lines.map(lineText), ["TP> 中👩‍💻", "文"]);
  assert.deepEqual([end.row, end.column], [1, 2]);
  editor.edit("", { name: "left" });
  const between = layoutInput(editor, 8);
  assert.deepEqual([between.row, between.column], [1, 0]);
  editor.edit("", { name: "backspace" });
  assert.equal(editor.value, "中文");
  assert.equal(editor.cursor, 1);
  editor.edit("Ａ\r\n🙂", { name: "paste" });
  assert.equal(editor.value, "中Ａ 🙂文");
});

test("raw and alternate-screen state is restored if a TTY handler fails", async () => {
  const io = terminalIO();
  const terminal = new TerminalSession(io, true);
  terminal.start({ key() { throw new Error("draw failed"); }, resize() {} });
  assert.match(io.writes[0], /\x1b\[\?1049h\x1b\[\?25l/);
  io.send("x");
  await assert.rejects(terminal.done, /draw failed/);
  assert.deepEqual(io.modes, [true, false]);
  assert.match(io.writes.at(-1)!, /\x1b\[\?2026l.*\x1b\[\?2004l.*\x1b\[\?1049l\x1b\[\?25h/);
  assert.equal(io.input.listenerCount("keypress"), 0);
  assert.equal(io.output.listenerCount("resize"), 0);
});
