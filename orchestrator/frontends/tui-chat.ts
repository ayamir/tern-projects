import { layoutChatLine, markdownLines, MarkdownStream, planLines, toolLines } from "./tui-chat-format.ts";
import type { ChatLine } from "./tui-chat-format.ts";
import { conversationBlockLimit } from "./tui-conversation.ts";
import type { Part } from "./tui-conversation.ts";
import { clean, clipLine, inlineText, lineWidth, paint, span, stateStyle, truncate } from "./tui-format.ts";
import type { StyledLine } from "./tui-format.ts";
import { allowChoice, answerChoices, formHint, isForm, rejectChoice, requestLabel, requestTitle } from "./tui-interaction.ts";
import type { PendingRequest } from "./tui-interaction.ts";
import { ChatScreen, ClassicChatScreen } from "./tui-screen.ts";
import { layoutInput } from "./tui-terminal.ts";
import type { LineEditor, MouseEvent, TerminalSession } from "./tui-terminal.ts";
import type { TerminalSnapshot } from "./terminal-view.ts";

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
const thoughtHeading = (expanded: boolean): ChatLine => ({
  body: [span(expanded ? "  ▾ Thoughts" : "  ▸ Thoughts", "violet")],
});
const thoughtLines = (text: string, expanded: boolean): ChatLine[] =>
  [thoughtHeading(expanded), ...(expanded ? markdownLines(text) : [])];

type Fold = "tools" | "thoughts";
interface Block {
  lines: ChatLine[] | ((expanded: boolean) => ChatLine[]);
  key?: string;
  fold?: Fold;
  expanded?: boolean;
  layout?: { width: number; expanded: boolean; rows: string[] };
}
interface HistoryLayout {
  width: number;
  rows: string[];
  positions: Map<Block, { start: number; length: number }>;
}

const paintLines = (lines: ChatLine[], width: number) =>
  lines.flatMap((line) => layoutChatLine(line, width).map((row) => paint(row)));

export class ChatDisplay {
  readonly #terminal: TerminalSession;
  readonly #editor: LineEditor;
  readonly #screen: ChatScreen | ClassicChatScreen;
  #blocks: Block[] = [];
  #keyed = new Map<string, Block>();
  #appended: ChatLine[] = [];
  #classicThought: { key: string; text: string } | undefined;
  #classicThoughtHeading: string | undefined;
  #history: HistoryLayout | undefined;
  #stream = new MarkdownStream();
  #preview: { width: number; rows: string[] } | undefined;
  #agent = false;
  #expanded = { tools: false, thoughts: false };
  #status: ConnectionStatus = {};
  #repaint = true;
  #anchor: { block: Block; row: number; trailing: boolean } | undefined;
  #moves: { delta: number; page: boolean }[] = [];
  #viewport: { history: HistoryLayout; top: number; height: number; cards: number } | undefined;
  #cards: ChatLine[] = [];
  #cardLayout: { width: number; rows: string[] } | undefined;
  #cardOffset = 0;
  #cardPage = 0;

  constructor(terminal: TerminalSession, editor: LineEditor, classic = false) {
    this.#terminal = terminal;
    this.#editor = editor;
    this.#screen = classic ? new ClassicChatScreen(terminal) : new ChatScreen(terminal);
    this.#repaint = !classic;
  }

  toggle(fold: Fold): boolean {
    for (const block of this.#blocks) if (block.fold === fold) block.expanded = undefined;
    this.#history = undefined;
    this.#repaint ||= this.#screen instanceof ClassicChatScreen;
    return this.#expanded[fold] = !this.#expanded[fold];
  }

  update(parts: Part[], status: ConnectionStatus, reset = false): void {
    const classic = this.#screen instanceof ClassicChatScreen;
    if (reset) {
      this.#blocks = [];
      this.#keyed.clear();
      this.#appended = [];
      this.#classicThought = undefined;
      this.#classicThoughtHeading = undefined;
      this.#history = undefined;
      this.#stream = new MarkdownStream();
      this.#preview = undefined;
      this.#agent = false;
      this.#anchor = undefined;
      this.#moves = [];
      this.#viewport = undefined;
      this.#repaint = true;
    }
    const before = this.#status.snapshot?.interactions ?? [];
    const pending = status.snapshot?.interactions ?? [];
    if (reset || pending.length !== before.length || pending.some(({ id }, index) => id !== before[index]?.id)) {
      this.#cards = pending.flatMap((request) => card(request, pending.length === 1));
      this.#cardLayout = undefined;
      this.#cardOffset = 0;
    }
    this.#status = status;
    for (const part of parts) {
      switch (part.kind) {
        case "agent":
          if (!this.#agent) {
            this.#append([{ body: [] }, speaker("Agent")]);
            this.#agent = true;
          }
          this.#preview = undefined;
          this.#append(this.#stream.write(part.text));
          break;
        case "tool":
          this.#place(part.call.key, (expanded) => toolLines(part.call, expanded), "tools");
          if (classic && (part.inserted || part.finished)) {
            this.#appendClassic(toolLines(part.call, this.#expanded.tools));
          }
          break;
        case "plan": {
          const lines = planLines(part.entries);
          this.#place(part.key, lines);
          this.#appendClassic(lines);
          break;
        }
        case "thought":
          if (classic) {
            this.#classicThought = part;
            if (part.inserted) {
              this.#place(part.key, (expanded) => [thoughtHeading(expanded)], "thoughts");
              this.#appendClassic([thoughtHeading(this.#expanded.thoughts)]);
              this.#classicThoughtHeading = part.key;
            }
          } else this.#place(part.key, (expanded) => thoughtLines(part.text, expanded), "thoughts");
          break;
        case "thought_end":
          this.#completeClassicThought();
          break;
        case "you":
          this.#finish();
          this.#append([{ body: [] }, speaker("You"), ...markdownLines(part.text)]);
          break;
        case "pending":
          this.#flush();
          if (classic) this.#append([{ body: [] }, ...card(part.request, part.quick)]);
          break;
        case "report":
          this.#flush();
          this.#append(markdownLines(part.text));
          break;
        case "note":
          this.#append(clean(part.text).split("\n").map((line) => ({ body: [span(line, "muted")] })));
          break;
        case "title":
          this.#flush();
          this.#append([{ body: [
            span(part.reconnected ? "Reconnected · " : "", "good"),
            span(identity(part.snapshot), "accent"), span(" · " + inlineText(part.snapshot.title), "bold"),
          ] }]);
          break;
        case "finish":
          this.#finish();
          break;
      }
    }
    for (const removed of this.#blocks.splice(0, Math.max(0, this.#blocks.length - conversationBlockLimit))) {
      if (removed.key !== undefined) this.#keyed.delete(removed.key);
    }
  }

  #append(lines: ChatLine[]): void {
    if (!lines.length) return;
    this.#place(undefined, lines);
    this.#appendClassic(lines);
  }

  #appendClassic(lines: ChatLine[]): void {
    if (lines.length && this.#screen instanceof ClassicChatScreen) {
      this.#classicThoughtHeading = undefined;
      for (const line of lines) this.#appended.push(line);
    }
  }

  #completeClassicThought(): void {
    const thought = this.#classicThought;
    if (!thought) return;
    this.#classicThought = undefined;
    if (this.#keyed.has(thought.key)) this.#place(thought.key, (expanded) => thoughtLines(thought.text, expanded), "thoughts");
    if (this.#expanded.thoughts) {
      if (this.#classicThoughtHeading !== thought.key) this.#appendClassic([thoughtHeading(true)]);
      this.#appendClassic(markdownLines(thought.text));
    }
  }

  #place(key: string | undefined, lines: Block["lines"], fold?: Fold): void {
    const existing = key === undefined ? undefined : this.#keyed.get(key);
    const block = existing ?? { lines, key, fold };
    if (existing) {
      block.lines = lines;
      block.layout = undefined;
    } else {
      if (key !== undefined) this.#flush();
      this.#blocks.push(block);
      if (key !== undefined) this.#keyed.set(key, block);
    }
    this.#history = undefined;
  }

  #flush(): void {
    this.#preview = undefined;
    this.#append(this.#stream.flush());
  }

  #finish(): void {
    this.#flush();
    this.#stream = new MarkdownStream();
    this.#agent = false;
  }

  #layout(block: Block, width: number): string[] {
    const expanded = block.expanded ?? (block.fold !== undefined && this.#expanded[block.fold]);
    if (block.layout?.width === width && block.layout.expanded === expanded) return block.layout.rows;
    const rows = paintLines(typeof block.lines === "function" ? block.lines(expanded) : block.lines, width);
    block.layout = { width, expanded, rows };
    return rows;
  }

  #layoutHistory(width: number): HistoryLayout {
    if (this.#history?.width === width) return this.#history;
    const rows: string[] = [], positions: HistoryLayout["positions"] = new Map();
    for (const block of this.#blocks) {
      const lines = this.#layout(block, width);
      positions.set(block, { start: rows.length, length: lines.length });
      for (const line of lines) rows.push(line);
    }
    return this.#history = { width, rows, positions };
  }

  page(direction: -1 | 1, approvals: boolean): void {
    if (approvals) {
      this.scroll(direction * Math.max(1, this.#cardPage - 1), true);
    } else this.#moves.push({ delta: direction, page: true });
  }

  scroll(deltaRows: number, approvals = false): void {
    if (approvals) {
      const end = Math.max(0, (this.#cardLayout?.rows.length ?? 0) - this.#cardPage);
      this.#cardOffset = Math.max(0, Math.min(end, this.#cardOffset + deltaRows));
    } else this.#moves.push({ delta: deltaRows, page: false });
  }

  mouse(event: MouseEvent): boolean {
    const view = this.#viewport;
    if (!view || event.col >= this.#terminal.columns || event.row >= this.#terminal.rows) return false;
    if (event.action === "wheel_up" || event.action === "wheel_down") {
      const approvals = view.cards > 0 && (event.shift || (event.row >= view.height && event.row < view.height + view.cards));
      this.scroll(event.action === "wheel_up" ? -3 : 3, approvals);
      return true;
    }
    if (event.action !== "press" || event.button !== "left" || event.shift || event.meta || event.ctrl || event.row >= view.height) return false;
    const row = view.top + event.row;
    for (const [block, { start, length }] of view.history.positions) {
      if (row < start || row >= start + length || !block.fold || !this.#blocks.includes(block)) continue;
      this.#anchorAt(view.history, view.top);
      block.expanded = !(block.expanded ?? this.#expanded[block.fold]);
      this.#history = undefined;
      return true;
    }
    return false;
  }

  #anchorAt(history: HistoryLayout, row: number): void {
    this.#anchor = undefined;
    for (const [block, { start, length }] of history.positions) {
      if (!length || row < start) continue;
      // Preview rows stay relative to the last committed block as streaming text is appended.
      this.#anchor = { block, row: row - start, trailing: row >= start + length };
      if (row < start + length) break;
    }
  }

  #historyTop(history: HistoryLayout, height: number, end: number): number {
    const anchor = this.#anchor && history.positions.get(this.#anchor.block);
    const start = this.#anchor ? Math.min(end, anchor ? anchor.start
      + (this.#anchor.trailing ? this.#anchor.row : Math.min(this.#anchor.row, anchor.length - 1)) : 0) : end;
    if (!this.#moves.length) {
      if (start >= end) this.#anchor = undefined;
      return start;
    }
    let next = start;
    for (const { delta, page } of this.#moves) next = Math.min(end, Math.max(0, next + delta * (page ? Math.max(1, height - 1) : 1)));
    this.#moves = [];
    this.#anchor = undefined;
    if (next < end) this.#anchorAt(history, next);
    return next;
  }

  redraw(resized = false): void {
    const { columns, rows } = this.#terminal;
    const width = Math.max(1, columns - 1);
    const classic = this.#screen instanceof ClassicChatScreen;
    const input = layoutInput(this.#editor, width);
    const draftHeight = Math.max(1, classic ? rows - 2 : Math.floor(rows / 3));
    const start = Math.max(0, input.row - draftHeight + 1);
    const inputLines = input.lines.slice(start, start + draftHeight).map((line) => paint(clipLine(line, width)));
    const inputRow = input.row - start;
    const statusText = statusLine(this.#status, width);
    const hint = span(" · Ctrl+O tools · Ctrl+T thoughts", "muted");
    const status = rows > 1 ? [paint(!classic && lineWidth([...statusText, hint]) <= width ? [...statusText, hint] : statusText)] : [];
    if (this.#preview?.width !== width) this.#preview = { width, rows: paintLines(this.#stream.preview(), width) };
    const preview = this.#preview.rows;
    const column = Math.min(input.column, columns - 1);
    const repaint = resized || this.#repaint;
    this.#repaint = false;
    if (this.#screen instanceof ClassicChatScreen) {
      const capacity = Math.max(0, rows - inputLines.length - 2);
      const footer = [...(capacity ? preview.slice(-capacity) : []), ...status, ...inputLines];
      const room = Math.max(0, rows - footer.length);
      const body = repaint ? (room ? this.#layoutHistory(width).rows.slice(-room) : [])
        : paintLines(this.#appended, width);
      this.#appended.length = 0;
      this.#screen.draw(body, footer, { row: footer.length - inputLines.length + inputRow, column }, repaint);
      return;
    }
    const cards = this.#approvalRows(width, Math.max(0, Math.floor((rows - inputLines.length - status.length) / 2)));
    const height = Math.max(0, rows - inputLines.length - status.length - cards.length);
    const history = this.#layoutHistory(width);
    const end = Math.max(0, history.rows.length + preview.length - height);
    const top = this.#historyTop(history, height, end);
    this.#viewport = { history, top, height, cards: cards.length };
    const body = history.rows.slice(top, top + height);
    if (body.length < height) {
      const offset = Math.max(0, top - history.rows.length);
      body.push(...preview.slice(offset, offset + height - body.length));
    }
    while (body.length < height) body.push("");
    this.#screen.draw([...body, ...cards, ...status, ...inputLines], { row: rows - inputLines.length + inputRow, column }, repaint);
  }

  #approvalRows(width: number, capacity: number): string[] {
    if (this.#cardLayout?.width !== width) this.#cardLayout = { width, rows: paintLines(this.#cards, width) };
    const { rows } = this.#cardLayout;
    const overflow = capacity > 1 && rows.length > capacity;
    this.#cardPage = Math.max(0, capacity - Number(overflow));
    this.#cardOffset = Math.min(Math.max(0, this.#cardOffset), Math.max(0, rows.length - this.#cardPage));
    const visible = rows.slice(this.#cardOffset, this.#cardOffset + this.#cardPage);
    if (overflow) {
      visible.push(paint(clipLine([span("  │ " + (this.#cardOffset + 1) + "–" + (this.#cardOffset + visible.length) +
        "/" + rows.length + " · /approvals up|down", "muted")], width)));
    }
    return visible;
  }

  close(): void {
    if (this.#screen instanceof ClassicChatScreen) {
      this.#completeClassicThought();
      this.#screen.close(paintLines([...this.#appended, ...this.#stream.flush()], Math.max(1, this.#terminal.columns - 1)));
    }
  }
}
