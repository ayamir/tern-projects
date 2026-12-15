import { clean, clipLine, inlineText, lineWidth, span, TerminalSanitizer, wrapLine } from "./tui-format.ts";
import type { Span, Style, StyledLine } from "./tui-format.ts";

export interface ChatLine {
  body: StyledLine;
  prefix?: StyledLine;
  single?: true;
}

export function layoutChatLine({ body, prefix = [], single }: ChatLine, columns: number): StyledLine[] {
  const rail = clipLine(prefix, columns - 1, "");
  const width = columns - lineWidth(rail);
  const rows = single ? [clipLine(body, width)] : wrapLine(body, width).map((line) => clipLine(line, width));
  return rows.map((line) => [...rail, ...line]);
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

class Markdown {
  #fence: string | undefined;

  line(text: string, complete = true): ChatLine {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if (this.#fence) {
      if (marker && marker[1][0] === this.#fence[0] && marker[1].length >= this.#fence.length && !marker[2].trim()) {
        if (complete) this.#fence = undefined;
        return { body: [span("  ╰─", "border")] };
      }
      return { prefix: [span("  │ ", "border")], body: [span(text, "code")] };
    }
    if (marker) {
      if (complete) this.#fence = marker[1];
      return { body: [span("  ╭─", "border"), span(marker[2].trim() ? " " + inlineText(marker[2]) : "", "muted")] };
    }
    const heading = /^ {0,3}#{1,6}[ \t]+(.+)$/.exec(text);
    if (heading) return { body: inline(heading[1].replace(/[ \t]+#+[ \t]*$/, ""), "accent", true, complete) };
    const quote = /^ {0,3}>[ \t]?(.*)$/.exec(text);
    if (quote) return { prefix: [span("  │ ", "violet")], body: inline(quote[1], undefined, true, complete) };
    const list = /^( *)([-+*]|\d+[.)])[ \t]+(.*)$/.exec(text);
    if (list) {
      const bullet = list[2].length === 1 ? "•" : list[2];
      return { prefix: [span(list[1] + bullet + " ", "muted")], body: inline(list[3], undefined, true, complete) };
    }
    return { body: inline(text, undefined, true, complete) };
  }
}

export function markdownLines(text: string): ChatLine[] {
  const markdown = new Markdown();
  return clean(text).split("\n").map((line) => markdown.line(line));
}

export class MarkdownStream {
  #markdown = new Markdown();
  #sanitize = new TerminalSanitizer();
  #pending = "";

  write(chunk: string): ChatLine[] {
    const lines = (this.#pending + this.#sanitize.write(chunk)).split("\n");
    this.#pending = lines.pop() ?? "";
    return lines.map((line) => this.#markdown.line(line));
  }

  preview(): ChatLine | undefined {
    return this.#pending ? this.#markdown.line(this.#pending, false) : undefined;
  }

  flush(): ChatLine[] {
    const lines = this.#pending ? [this.#markdown.line(this.#pending)] : [];
    this.#pending = "";
    return lines;
  }
}

export function toolLines(title: string, expanded: boolean): ChatLine[] {
  const lines = clean(title).trim().split("\n");
  const label = span("  ▸ Tool", "muted");
  if (expanded) return [
    { body: [label] },
    ...lines.map((line) => ({ prefix: [span("    ")], body: [span(line, "muted")] })),
  ];
  const summary = inlineText(lines[0]);
  return [{
    body: [label, span(summary ? "  " + summary + (lines.length > 1 ? "…" : "") : "", "muted")],
    single: true,
  }];
}
