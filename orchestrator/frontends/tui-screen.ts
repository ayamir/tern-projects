import { clearBelow, clearScreen, cursorAt, cursorRight, cursorUp } from "./tui-terminal.ts";
import type { TerminalSession } from "./tui-terminal.ts";

export interface Caret { row: number; column: number }

export class ChatScreen {
  readonly #terminal: TerminalSession;
  #rows: string[] = [];
  #caret: Caret | undefined;

  constructor(terminal: TerminalSession) { this.#terminal = terminal; }

  draw(rows: string[], caret: Caret, resized: boolean): void {
    const previous = resized ? [] : this.#rows;
    const changes = [resized ? clearScreen : ""];
    for (const [row, line] of rows.entries()) {
      if (line !== (previous[row] ?? "")) changes.push(cursorAt(row), line, "\x1b[K");
    }
    const output = changes.join("");
    if (output || this.#caret?.row !== caret.row || this.#caret?.column !== caret.column) {
      this.#terminal.write(output + cursorAt(caret.row, caret.column), true);
    }
    this.#rows = rows;
    this.#caret = caret;
  }
}

// Keep the main-screen renderer for terminals where the alternate screen is unsuitable.
export class ClassicChatScreen {
  readonly #terminal: TerminalSession;
  #footer: { text: string; row: number } | undefined;

  constructor(terminal: TerminalSession) { this.#terminal = terminal; }

  draw(body: string[], footer: string[], caret: Caret, repaint: boolean): void {
    const text = footer.join("\r\n") + "\r" + cursorUp(footer.length - caret.row - 1) + cursorRight(caret.column);
    if (!repaint && !body.length && text === this.#footer?.text) return;
    const begin = repaint ? clearScreen : this.#eraseFooter();
    this.#terminal.write(begin + body.map((line) => line + "\r\n").join("") + text, true);
    this.#footer = { text, row: caret.row };
  }

  #eraseFooter(): string {
    return this.#footer ? "\r" + cursorUp(this.#footer.row) + clearBelow : "";
  }

  close(body: string[]): void {
    if (!this.#footer) return;
    this.#terminal.write(this.#eraseFooter() + body.map((line) => line + "\r\n").join(""), true);
    this.#footer = undefined;
  }
}
