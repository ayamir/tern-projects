import { clean, clipLine, inlineText, lineWidth, span, TerminalSanitizer, wrapLine } from "./tui-format.ts";
import type { Span, Style, StyledLine } from "./tui-format.ts";
import type { PlanEntry, Progress, ToolCall } from "./tui-conversation.ts";

export interface ChatLine {
  body: StyledLine;
  prefix?: StyledLine;
  hanging?: true;
  single?: true;
  table?: { cells: string[]; role: "heading" | "divider" | "row" };
}

export function layoutChatLine({ body, prefix = [], hanging, single, table }: ChatLine, columns: number): StyledLine[] {
  if (table) return layoutTable(table, columns);
  const rail = clipLine(prefix, columns - 1, "");
  const railWidth = lineWidth(rail);
  const indent = hanging ? [span(" ".repeat(railWidth))] : rail;
  const width = columns - railWidth;
  const rows = single ? [clipLine(body, width)] : wrapLine(body, width).map((line) => clipLine(line, width));
  return rows.map((line, index) => [...(index ? indent : rail), ...line]);
}

function layoutTable({ cells, role }: NonNullable<ChatLine["table"]>, columns: number): StyledLine[] {
  const contentWidth = columns - 3 * (cells.length - 1);
  const style = role === "heading" ? "accent" : undefined;
  if (contentWidth < 2 * cells.length) {
    return role === "divider" ? [[span("─".repeat(columns), "border")]]
      : wrapLine(cells.flatMap((cell, index) => [...(index ? [span(" │ ", "border")] : []), ...inline(cell, style)]), columns)
        .map((line) => clipLine(line, columns));
  }
  const widths = cells.map((_, index) => Math.floor(contentWidth / cells.length) + Number(index < contentWidth % cells.length));
  const contents = cells.map((cell, index) => role === "divider"
    ? [[span("─".repeat(widths[index]), "border")]]
    : wrapLine(inline(cell, style), widths[index]).map((line) => clipLine(line, widths[index])));
  const rows: StyledLine[] = [];
  for (let row = 0; contents.some((cell) => row < cell.length); row++) {
    rows.push(contents.flatMap((cell, index) => {
      const line = cell[row] ?? [];
      const divider = role === "divider" ? "─┼─" : " │ ";
      return index === cells.length - 1 ? line
        : [...line, span(" ".repeat(widths[index] - lineWidth(line))), span(divider, "border")];
    }));
  }
  return rows;
}

function inline(value: string, style?: Style, bold = true, complete = true): Span[] {
  const pattern = bold ? /\\([*\x60\\])|\x60([^\x60]+)\x60|\*\*([^*](?:[^*]|\*(?!\*))*?)\*\*/g : /\\([*\x60\\])|\x60([^\x60]+)\x60/g;
  const result: Span[] = [];
  const literal = (text: string) => span(complete ? text : text.replace(/\*\*|\x60/g, ""), style);
  let offset = 0;
  for (const match of value.matchAll(pattern)) {
    const [raw, escaped, code, emphasis] = match;
    const start = match.index;
    if (start > offset) result.push(literal(value.slice(offset, start)));
    if (escaped) result.push(span(escaped, style));
    else if (code !== undefined) result.push(span(code, "code"));
    else result.push(...inline(emphasis, style === "accent" ? style : "bold", false));
    offset = start + raw.length;
  }
  if (offset < value.length) result.push(literal(value.slice(offset)));
  return result;
}

const horizontalSpace = (char: string | undefined) => char === " " || char === "\t";

function withoutClosingHashes(text: string): string {
  let end = text.length;
  while (horizontalSpace(text[end - 1])) end--;
  const hashEnd = end;
  while (text[end - 1] === "#") end--;
  if (end === hashEnd || !horizontalSpace(text[end - 1])) return text;
  while (horizontalSpace(text[end - 1])) end--;
  return text.slice(0, end);
}

class Markdown {
  #fence: string | undefined;
  #language = "";

  get inFence() { return this.#fence !== undefined; }

  line(text: string, complete = true): ChatLine {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if (this.#fence) {
      if (marker && marker[1][0] === this.#fence[0] && marker[1].length >= this.#fence.length && !marker[2].trim()) {
        if (complete) this.#fence = undefined;
        return { body: [span("  ╰─", "border")] };
      }
      return { prefix: [span("  │ ", "border")], body: [span(text, /^(diff|patch)$/.test(this.#language) ? diffStyle(text) : "code")] };
    }
    if (marker) {
      if (complete) {
        this.#fence = marker[1];
        this.#language = marker[2].trim().split(/\s+/u)[0].toLowerCase();
      }
      return { body: [span("  ╭─", "border"), span(marker[2].trim() ? " " + inlineText(marker[2]) : "", "muted")] };
    }
    const heading = /^ {0,3}#{1,6}[ \t]+(.+)$/.exec(text);
    if (heading) return { body: inline(withoutClosingHashes(heading[1]), "accent", true, complete) };
    const quote = /^ {0,3}>[ \t]?(.*)$/.exec(text);
    if (quote) return { prefix: [span("  │ ", "violet")], body: inline(quote[1], undefined, true, complete) };
    const list = /^( *)([-+*•]|\d+[.)])[ \t]+(.*)$/.exec(text);
    if (list) {
      const bullet = list[2].length === 1 ? "•" : list[2];
      return { prefix: [span(list[1] + bullet + " ", "muted")], hanging: true, body: inline(list[3], undefined, true, complete) };
    }
    return { body: inline(text, undefined, true, complete) };
  }
}

export function markdownLines(text: string): ChatLine[] {
  const stream = new MarkdownStream();
  return [...stream.write(text), ...stream.flush()];
}

function tableCells(text: string): string[] {
  if (!text.includes("|") || /^ {0,3}(?:`{3,}|~{3,})/.test(text)) return [];
  return text.trim().replace(/^\||(?<!\\)\|$/g, "").split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, "|").trim());
}

const tableLine = (cells: string[], role: NonNullable<ChatLine["table"]>["role"]): ChatLine => ({ body: [], table: { cells, role } });

export class MarkdownStream {
  #markdown = new Markdown();
  #sanitize = new TerminalSanitizer();
  #pending = "";
  #heading: { text: string; cells: string[] } | undefined;
  #tableColumns = 0;

  write(chunk: string): ChatLine[] {
    const lines = (this.#pending + this.#sanitize.write(chunk)).split("\n");
    this.#pending = lines.pop() ?? "";
    return lines.flatMap((line) => this.#line(line));
  }

  #line(text: string): ChatLine[] {
    const cells = this.#markdown.inFence ? [] : tableCells(text);
    if (this.#tableColumns && cells.length === this.#tableColumns) return [tableLine(cells, "row")];
    this.#tableColumns = 0;
    const heading = this.#heading;
    this.#heading = undefined;
    if (heading && cells.length === heading.cells.length && cells.every((cell) => /^:?-{3,}:?$/.test(cell))) {
      this.#tableColumns = cells.length;
      return [tableLine(heading.cells, "heading"), tableLine(cells, "divider")];
    }
    const lines = heading ? [this.#markdown.line(heading.text)] : [];
    if (cells.length > 1) this.#heading = { text, cells };
    else lines.push(this.#markdown.line(text));
    return lines;
  }

  preview(): ChatLine[] {
    const lines = this.#heading ? [this.#markdown.line(this.#heading.text, false)] : [];
    if (this.#pending) {
      const cells = this.#tableColumns ? tableCells(this.#pending) : [];
      lines.push(cells.length && cells.length === this.#tableColumns
        ? tableLine(cells, "row") : this.#markdown.line(this.#pending, false));
    }
    return lines;
  }

  flush(): ChatLine[] {
    const lines = this.#pending ? this.#line(this.#pending) : [];
    if (this.#heading) lines.push(this.#markdown.line(this.#heading.text));
    this.#heading = undefined;
    this.#pending = "";
    return lines;
  }
}

const states: Record<Progress, { symbol: string; label: string; style: Style }> = {
  pending: { symbol: "○", label: "pending", style: "muted" },
  in_progress: { symbol: "◐", label: "running", style: "accent" },
  completed: { symbol: "✓", label: "done", style: "good" },
  failed: { symbol: "✗", label: "failed", style: "bad" },
};

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? value as Record<string, unknown> : {};

export function firstLine(text: string): string {
  const value = clean(text).trim();
  const newline = value.indexOf("\n");
  return newline === -1 ? inlineText(value) : inlineText(value.slice(0, newline)) + "…";
}

export function toolSummary(call: ToolCall): { duration: string; result: string } {
  const raw = object(call.rawOutput);
  const content = call.content?.map(object) ?? [];
  const result = [call.summary, raw.summary, raw.message, call.rawOutput, raw.stderr, raw.stdout, raw.output,
    ...content.map((entry) => object(entry.content).text)].find((value) => typeof value === "string" && inlineText(value));
  const diffs = content.filter(({ type }) => type === "diff").length;
  const duration = call.startedAt !== undefined && call.endedAt !== undefined && call.endedAt >= call.startedAt
    ? call.endedAt - call.startedAt : undefined;
  return {
    duration: duration === undefined ? "" : duration < 1_000 ? duration + " ms" : (duration / 1_000).toFixed(1) + " s",
    result: typeof result === "string" ? firstLine(result) : diffs ? diffs + (diffs === 1 ? " file diff" : " file diffs") : "",
  };
}

const toolDetail = (text: string, style: Style = "code"): ChatLine => ({
  prefix: [span("    │ ", "border")], body: [span(text, style)],
});
const detailLabel = (text: string): ChatLine => ({ body: [span("    " + text, "muted")] });
const toolDetailCharacters = 20_000;
const toolDetailRows = 200;
const jsonText = (value: unknown) => {
  let remaining = toolDetailCharacters, objects = 0;
  return clean(JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === "string") {
      const clipped = item.length > remaining;
      const text = clean(item.slice(0, remaining));
      remaining = Math.max(0, remaining - text.length);
      return clipped ? text + "… [truncated]" : text;
    }
    if (item && typeof item === "object") {
      if (++objects > toolDetailRows) return "… [truncated]";
      if (Array.isArray(item)) return item.length > toolDetailRows ? [...item.slice(0, toolDetailRows), "… [truncated]"] : item;
      const entries = Object.entries(item);
      if (entries.length > toolDetailRows) return { ...Object.fromEntries(entries.slice(0, toolDetailRows)), "…": "truncated" };
    }
    return item;
  }, 2) ?? "");
};
const diffStyle = (line: string): Style => line.startsWith("+") ? "good" : line.startsWith("-") ? "bad"
  : line.startsWith("@@") ? "violet" : "code";

function* diffLines(path: string, before: string | undefined, after: string, availableRows: number, availableChars: number): Generator<ChatLine> {
  const oldLines = before === undefined ? [] : clean(before).split("\n");
  const newLines = clean(after).split("\n");
  let start = 0, oldEnd = oldLines.length, newEnd = newLines.length;
  while (start < oldEnd && start < newEnd && oldLines[start] === newLines[start]) start++;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) { oldEnd--; newEnd--; }
  const oldCount = oldEnd - start, newCount = newEnd - start;
  const heading = "Diff · " + inlineText(path);
  const changedCharacters = (lines: string[], end: number) => {
    let length = 0;
    for (let row = start; row < end && length <= availableChars; row++) length += lines[row].length + 2;
    return length;
  };
  let spareRows = Math.max(0, availableRows - oldCount - newCount - 3);
  let spareChars = Math.max(0, availableChars - changedCharacters(oldLines, oldEnd) - changedCharacters(newLines, newEnd)
    - heading.length - 120);
  const preceding: string[] = [], following: string[] = [];
  // Reserve the detail budget for changed lines before selecting nearby context.
  for (let row = start - 1; row >= Math.max(0, start - 3) && spareRows; row--) {
    const line = oldLines[row];
    if (line.length + 2 > spareChars) break;
    preceding.unshift(line); spareRows--; spareChars -= line.length + 2;
  }
  for (let row = newEnd; row < Math.min(newLines.length, newEnd + 3) && spareRows; row++) {
    const line = newLines[row];
    if (line.length + 2 > spareChars) break;
    following.push(line); spareRows--; spareChars -= line.length + 2;
  }
  const context = preceding.length + following.length;
  const oldShown = oldCount + context, newShown = newCount + context;
  const hunk = `@@ -${oldShown ? start - preceding.length + 1 : start},${oldShown} +${newShown ? start - preceding.length + 1 : start},${newShown} @@`;
  yield detailLabel(heading);
  yield toolDetail(hunk, "violet");
  for (const line of preceding) yield toolDetail("  " + line);
  for (let row = start; row < oldEnd; row++) yield toolDetail("- " + oldLines[row], "bad");
  for (let row = start; row < newEnd; row++) yield toolDetail("+ " + newLines[row], "good");
  for (const line of following) yield toolDetail("  " + line);
  const omitted = start + newLines.length - newEnd - preceding.length - following.length;
  if (omitted) yield detailLabel(`… Context truncated: ${omitted} unchanged lines omitted`);
}

function commandText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value) || !value.every((argument: unknown): argument is string => typeof argument === "string")) return undefined;
  const arguments_ = value.slice(0, toolDetailRows);
  const text = arguments_.map((argument) => {
    const clipped = argument.slice(0, toolDetailCharacters);
    return /^[\w./:@%+=,-]+$/.test(clipped) ? clipped : "'" + clipped.replaceAll("'", "'\\''") + "'";
  }).join(" ");
  return value.length > arguments_.length || arguments_.some((argument) => argument.length > toolDetailCharacters)
    ? text + "\n… Command truncated" : text;
}

export function toolLines(call: ToolCall, expanded: boolean): ChatLine[] {
  const { symbol, label, style } = states[call.status ?? "pending"];
  const { duration, result } = toolSummary(call);
  const heading: ChatLine = {
    body: [span(expanded ? "  ▾ " : "  ▸ ", "muted"), span(symbol + " Tool " + label, style),
      span(duration ? " · " + duration : "", "muted"),
      span(" · " + (firstLine(call.title) || "Tool call"), "bold"),
      span(result ? " · " + result : "", "muted")],
    single: true,
  };
  if (!expanded) return [heading];
  const lines = [heading];
  let remainingChars = toolDetailCharacters, remainingRows = toolDetailRows, truncated = false;
  const append = (line: ChatLine) => {
    if (remainingRows <= 0 || remainingChars <= 0) { truncated = true; return; }
    const length = line.body.reduce((sum, { text }) => sum + text.length, 0);
    if (length > remainingChars) {
      line = { ...line, body: [span(line.body.map(({ text }) => text).join("").slice(0, remainingChars), line.body[0]?.style)] };
      truncated = true;
    }
    lines.push(line);
    remainingChars = Math.max(0, remainingChars - length);
    remainingRows--;
  };
  const show = (label: string, value: unknown) => {
    if (value === undefined) return;
    if (remainingRows <= 0 || remainingChars <= 0) { truncated = true; return; }
    append(detailLabel(label));
    const raw = typeof value === "string" ? value : jsonText(value);
    if (raw.length > remainingChars) truncated = true;
    for (const line of clean(raw.slice(0, remainingChars + 1)).split("\n", remainingRows + 1)) append(toolDetail(line));
  };
  show("Title", call.title);
  if (call.name) show("Name", call.name);
  if (call.category) show("Kind", call.category);
  const input = object(call.rawInput);
  const command = ["command", "cmd"].map((key) => ({ key, text: commandText(input[key]) })).find(({ text }) => text !== undefined);
  if (command) {
    show("Input · Command", command.text);
    const rest = Object.fromEntries(Object.entries(input).filter(([key]) => key !== command.key));
    if (Object.keys(rest).length) show("Input", rest);
  } else show("Input", call.rawInput);
  const output = object(call.rawOutput);
  const streams = ["stdout", "stderr", "output"].filter((key) => typeof output[key] === "string");
  if (streams.length) {
    for (const key of streams) show("Output · " + key, output[key]);
    const rest = Object.fromEntries(Object.entries(output).filter(([key]) => !streams.includes(key)));
    if (Object.keys(rest).length) show("Output", rest);
  } else show("Output", call.rawOutput);
  show("Locations", call.locations?.length ? call.locations : undefined);
  for (const value of call.content ?? []) {
    if (remainingRows <= 0 || remainingChars <= 0) { truncated = true; break; }
    const entry = object(value), content = object(entry.content);
    if (entry.type === "diff" && typeof entry.path === "string" && typeof entry.newText === "string") {
      if (entry.newText.length > toolDetailCharacters || (typeof entry.oldText === "string" && entry.oldText.length > toolDetailCharacters)) truncated = true;
      for (const line of diffLines(entry.path, typeof entry.oldText === "string" ? entry.oldText : undefined, entry.newText, remainingRows, remainingChars)) {
        if (remainingRows <= 0 || remainingChars <= 0) { truncated = true; break; }
        append(line);
      }
    } else if (entry.type === "content" && typeof content.text === "string") {
      show("Content", content.text);
    } else {
      show("Content", value);
    }
  }
  if (truncated) lines.push(detailLabel("… Tool details truncated"));
  return lines;
}

export function planLines(entries: PlanEntry[]): ChatLine[] {
  return [
    { body: [span("─ ", "border"), span("Plan", "accent"), span(entries.length
      ? " · " + entries.filter(({ status }) => status === "completed").length + "/" + entries.length + " done"
      : " · cleared", "muted")] },
    ...entries.flatMap(({ text, status }) => clean(text).split("\n").map((line, index) => ({
      prefix: [span(index ? "    " : "  " + states[status].symbol + " ", states[status].style)],
      hanging: true as const, body: [span(line)],
    }))),
  ];
}
