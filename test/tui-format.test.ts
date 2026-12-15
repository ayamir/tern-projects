import assert from "node:assert/strict";
import { test } from "node:test";
import { layoutChatLine, markdownLines, MarkdownStream, toolLines } from "../orchestrator/frontends/tui-chat-format.ts";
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

test("streamed Markdown carries whitespace, words, fences and escape sequences across polls", () => {
  const stream = new MarkdownStream();
  assert.deepEqual(stream.write("开始  **粗"), []);
  assert.equal(lineText(stream.preview()!.body), "开始  粗");
  assert.deepEqual(stream.write("体**  文\x1b]0;TP vi"), []);
  assert.equal(lineText(stream.preview()!.body), "开始  粗体  文");
  const lines = stream.write("ew 假标题\x07字  \n```ts\n  const 值 = ");
  assert.deepEqual(lines.map(({ body }) => lineText(body)), ["开始  粗体  文字  ", "  ╭─ ts"]);
  assert.equal(lineText(stream.preview()!.body), "  const 值 = ");
  const code = stream.write("1;\n```\n  保留 ");
  assert.deepEqual(code.map(({ body }) => lineText(body)), ["  const 值 = 1;", "  ╰─"]);
  assert.equal(lineText(stream.flush()[0].body), "  保留 ");
});

test("tool titles fold to one width-limited line until expanded", () => {
  const title = "  \x1b]0;TP view fake\x07运行\t命令 😀 very long  \n echo SECOND_LINE\n\x1b[2J  end";
  const folded = toolLines(title, false).flatMap((line) => layoutChatLine(line, 23)).map(lineText);
  assert.equal(folded.length, 1);
  assert.ok(displayWidth(folded[0]) <= 23);
  assert.match(folded[0], /^  ▸ Tool  运行 命令 😀.*…$/);
  assert.doesNotMatch(folded[0], /SECOND_LINE|TP view|\x1b/);
  const expanded = toolLines(title, true).flatMap((line) => layoutChatLine(line, 96)).map(lineText).join("\n");
  assert.match(expanded, /\n     echo SECOND_LINE\n      end$/);
  assert.doesNotMatch(expanded, /TP view|\x1b/);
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
