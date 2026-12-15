import { layoutChatLine, markdownLines, MarkdownStream, toolLines } from "./tui-chat-format.ts";
import type { ChatLine } from "./tui-chat-format.ts";
import { clean, clipLine, inlineText, paint, span, stateStyle, truncate } from "./tui-format.ts";
import type { StyledLine } from "./tui-format.ts";
import { allowChoice, answerChoices, formHint, isForm, rejectChoice, requestLabel, requestTitle } from "./tui-interaction.ts";
import type { PendingRequest } from "./tui-interaction.ts";
import { clearBelow, clearScreen, cursorRight, cursorUp, layoutInput } from "./tui-terminal.ts";
import type { LineEditor, TerminalSession } from "./tui-terminal.ts";
import type { TerminalSnapshot } from "./terminal-view.ts";

export type Part =
  | { kind: "agent" | "you" | "tool" | "note" | "report"; text: string }
  | { kind: "title"; snapshot: TerminalSnapshot; reconnected: boolean }
  | { kind: "pending"; request: PendingRequest; quick: boolean }
  | { kind: "finish" };

export interface ConnectionStatus {
  snapshot?: TerminalSnapshot;
  error?: string;
  readOnly?: boolean;
}

const shortLaunch = (id: string) => inlineText(id).slice(0, 8) || "none";
const identity = (snapshot: TerminalSnapshot) => inlineText(snapshot.project + "/" + snapshot.owner);

function statusLine({ snapshot, error, readOnly }: ConnectionStatus, columns: number): StyledLine {
  if (!snapshot) {
    return clipLine([span("─ ", "border"), span("Connecting", "warning"), span(error ? " · " + inlineText(error) : "", "muted")], columns);
  }
  const status = readOnly ? "Read-only" : error ? "Offline" : inlineText(snapshot.state);
  const count = snapshot.interactions.length;
  const notice = error ?? (readOnly ? "Launch changed. Open a new view." : snapshot.notice);
  if (columns < 32) return clipLine([
    span(status, readOnly || error ? "warning" : stateStyle(snapshot.state)),
    ...(count ? [span(" · " + count + " pending", "warning")] : []),
    span(" · " + shortLaunch(snapshot.launchId), "muted"),
  ], columns);
  return clipLine([
    span("─ ", "border"), span(truncate(identity(snapshot), Math.max(8, Math.floor(columns / 3))), "bold"), span(" · ", "border"),
    span(status, readOnly || error ? "warning" : stateStyle(snapshot.state)), span(" · launch " + shortLaunch(snapshot.launchId), "muted"),
    span(" · " + count + " pending", count ? "warning" : "muted"),
    ...(notice ? [span(" · ", "border"), span(inlineText(notice), "muted")] : []),
  ], columns);
}

function card(request: PendingRequest, quick: boolean): ChatLine[] {
  const prefix = [span("  │ ", "warning")];
  const choices = answerChoices(request);
  const lines: ChatLine[] = [
    { prefix, body: [span(requestLabel(request), "warning"), span(" " + inlineText(request.id), "muted")] },
    ...clean(requestTitle(request)).split("\n").map((line) => ({ prefix, body: [span(line)] })),
  ];
  for (const [index, choice] of choices.entries()) {
    lines.push({ prefix, body: [
      span((index + 1) + ". ", "accent"), span(inlineText(choice.label)),
      ...("option" in choice.flags && request.kind === "permission" ? [span(" · " + inlineText(choice.flags.option), "muted")] : []),
    ] });
  }
  if (isForm(request)) {
    lines.push({ prefix, body: [span(inlineText(formHint(request)), "muted")] });
    if (request.schema) lines.push({ prefix, body: [span(clean(JSON.stringify(request.schema)), "muted")] });
  }
  const shortcuts = [
    ...(choices.length ? [choices.length === 1 ? "/1" : "/1–/" + choices.length] : []),
    ...(allowChoice(choices) ? ["/y allow"] : []),
    ...(rejectChoice(request, choices) ? ["/n decline"] : []),
  ];
  if (quick && shortcuts.length) lines.push({ prefix, body: [span(shortcuts.join("  ·  "), "muted")] });
  lines.push({ prefix, body: [span("/answer " + inlineText(request.id) + " VALUE", "muted")] });
  return lines;
}

const speaker = (label: "You" | "Agent"): ChatLine => ({
  body: [span("─ ", "border"), span(label, label === "You" ? "you" : "agent")],
});

export class ChatDisplay {
  readonly #terminal: TerminalSession;
  readonly #editor: LineEditor;
  #conversation: ChatLine[] = [];
  #stream = new MarkdownStream();
  #agent = false;
  #expanded = false;
  #status: ConnectionStatus = {};
  #footer: { text: string; caretRow: number } | undefined;

  constructor(terminal: TerminalSession, editor: LineEditor) {
    this.#terminal = terminal;
    this.#editor = editor;
  }

  toggleTools(): boolean {
    return this.#expanded = !this.#expanded;
  }

  render(parts: Part[], status: ConnectionStatus, reset = false): void {
    if (reset) {
      this.#conversation = [];
      this.#stream = new MarkdownStream();
      this.#agent = false;
    }
    this.#status = status;
    const body: ChatLine[] = [];
    const append = (lines: ChatLine[]) => {
      for (const line of lines) body.push(line);
    };
    for (const part of parts) {
      switch (part.kind) {
        case "agent":
          if (!this.#agent) {
            body.push({ body: [] }, speaker("Agent"));
            this.#agent = true;
          }
          append(this.#stream.write(part.text));
          break;
        case "tool":
          append(this.#stream.flush());
          append(toolLines(part.text, this.#expanded));
          break;
        case "you":
          append(this.#finish());
          body.push({ body: [] }, speaker("You"));
          append(markdownLines(part.text));
          break;
        case "pending":
          body.push({ body: [] });
          append(card(part.request, part.quick));
          break;
        case "report":
          append(this.#finish());
          append(markdownLines(part.text));
          break;
        case "note":
          append(clean(part.text).split("\n").map((line) => ({ body: [span(line, "muted")] })));
          break;
        case "title":
          body.push({ body: [
            span(part.reconnected ? "Reconnected · " : "", "good"),
            span(identity(part.snapshot), "accent"), span(" · " + inlineText(part.snapshot.title), "bold"),
          ] });
          break;
        case "finish":
          append(this.#finish());
          break;
      }
    }
    if (body.length) {
      this.#conversation = [...this.#conversation, ...body].slice(-1000);
    }
    this.#draw(body, reset);
  }

  #finish(): ChatLine[] {
    const lines = this.#stream.flush();
    this.#stream = new MarkdownStream();
    this.#agent = false;
    return lines;
  }

  redraw(resize = false): void {
    this.#draw([], resize);
  }

  #draw(body: ChatLine[], redraw: boolean): void {
    const { columns, rows } = this.#terminal;
    const width = Math.max(1, columns - 1);
    const input = layoutInput(this.#editor, width);
    // Leave room for status and conversation. For a long draft, keep its caret in view.
    const available = Math.max(1, rows - 2);
    const start = Math.max(0, input.row - available + 1);
    const inputLines = input.lines.slice(start, start + available).map((line) => clipLine(line, width));
    const inputRow = input.row - start;
    const preview = this.#stream.preview();
    const capacity = Math.max(0, rows - inputLines.length - 2);
    const live = preview && capacity ? layoutChatLine(preview, width).slice(-capacity) : [];
    const footer = [...live, ...(rows > 1 ? [statusLine(this.#status, width)] : []), ...inputLines];
    const caretRow = footer.length - inputLines.length + inputRow;
    const text = footer.map((line) => paint(line)).join("\r\n") + "\r" + cursorUp(footer.length - caretRow - 1)
      + cursorRight(Math.min(input.column, columns - 1));
    if (!redraw && !body.length && text === this.#footer?.text) return;

    const startFrame = redraw ? clearScreen : this.#eraseFooter();
    const room = rows - footer.length;
    const visible = redraw
      ? room > 0 ? this.#conversation.flatMap((line) => layoutChatLine(line, width)).slice(-room) : []
      : body.flatMap((line) => layoutChatLine(line, width));
    this.#terminal.write(startFrame + visible.map((line) => paint(line) + "\r\n").join("") + text, true);
    this.#footer = { text, caretRow };
  }

  #eraseFooter(): string {
    return "\r" + (this.#footer ? cursorUp(this.#footer.caretRow) + clearBelow : "");
  }

  close(): void {
    if (!this.#footer) return;
    const width = Math.max(1, this.#terminal.columns - 1);
    const content = this.#finish().flatMap((line) => layoutChatLine(line, width));
    this.#terminal.write(this.#eraseFooter() + content.map((line) => paint(line) + "\r\n").join(""), true);
    this.#footer = undefined;
  }
}
