import { writeSync } from "node:fs";
import { emitKeypressEvents } from "node:readline";
import type { Key } from "node:readline";
import { PassThrough } from "node:stream";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { clean, displayWidth, graphemes, lineText, span, wrapLine } from "./tui-format.ts";
import type { StyledLine } from "./tui-format.ts";

export interface TerminalIO {
  input: Readable & { isRaw?: boolean; setRawMode(value: boolean): unknown };
  output: Writable & { columns?: number; rows?: number; fd?: number };
}

const showCursor = "\x1b[?25h";
const hideCursor = "\x1b[?25l";
export const synchronized = (frame: string) => "\x1b[?2026h" + frame + "\x1b[?2026l";
export const cursorAt = (row: number, column = 0) => `\x1b[${row + 1};${column + 1}H`;
export const cursorUp = (rows: number) => rows > 0 ? `\x1b[${rows}A` : "";
export const cursorRight = (columns: number) => columns > 0 ? `\x1b[${columns}C` : "";
export const clearScreen = "\x1b[2J\x1b[H";
export const clearBelow = "\x1b[J";

export interface MouseEvent {
  action: "wheel_up" | "wheel_down" | "press" | "release";
  button: "left" | "middle" | "right" | "none";
  col: number;
  row: number;
  shift: boolean;
  meta: boolean;
  ctrl: boolean;
}

interface Handlers {
  key: (text: string, key: Key) => void;
  mouse?: (event: MouseEvent) => void;
  resize: () => void;
  beforeClose?: () => void;
}

export class TerminalSession {
  readonly #io: TerminalIO;
  readonly #alternate: boolean;
  readonly #completion = Promise.withResolvers<void>();
  readonly #raw: boolean;
  readonly #keys = new PassThrough();
  readonly #decoder = new StringDecoder("utf8");
  #handlers: Handlers | undefined;
  #paste: string[] | undefined;
  #pending = "";
  #mouseFrame: string | undefined;
  #escapeTimer: NodeJS.Timeout | undefined;
  #mouseEnabled = false;
  #lastSize = "";
  #closed = false;

  constructor(io: TerminalIO, alternate = false) {
    this.#io = io;
    this.#alternate = alternate;
    this.#raw = Boolean(io.input.isRaw);
  }

  get columns() { return this.#io.output.columns || 80; }
  get rows() { return this.#io.output.rows || 24; }
  get closed() { return this.#closed; }
  get done() { return this.#completion.promise; }

  write(frame: string, cursor = false): void {
    this.#io.output.write(synchronized(hideCursor + frame + (cursor ? showCursor : "")));
  }

  start(handlers: Handlers): void {
    const { input, output } = this.#io;
    this.#handlers = handlers;
    this.#mouseEnabled = this.#alternate && Boolean(handlers.mouse);
    this.#lastSize = this.columns + "x" + this.rows;
    process.on("exit", this.#restoreOnExit);
    process.on("SIGINT", this.#end);
    process.on("SIGTERM", this.#end);
    process.on("SIGHUP", this.#end);
    process.on("SIGWINCH", this.#resize);
    output.on("resize", this.#resize);
    output.on("error", this.#fail);
    input.on("error", this.#fail);
    input.on("end", this.#end);
    input.on("close", this.#end);
    emitKeypressEvents(this.#keys);
    this.#keys.on("keypress", this.#key);
    input.on("data", this.#data);
    input.setRawMode(true);
    output.write((this.#alternate ? "\x1b[?1049h" : "") + hideCursor + "\x1b[?2004h"
      + (this.#mouseEnabled ? "\x1b[?1000h\x1b[?1006h" : ""));
    input.resume();
  }

  #data = (chunk: Buffer | string) => {
    clearTimeout(this.#escapeTimer);
    this.#pending += typeof chunk === "string" ? chunk : this.#decoder.write(chunk);
    const pasteStart = "\x1b[200~", pasteEnd = "\x1b[201~", mouseStart = "\x1b[<";
    while (this.#pending && !this.#closed) {
      if (this.#paste) {
        const end = this.#pending.indexOf(pasteEnd);
        if (end < 0) {
          let keep = Math.min(pasteEnd.length - 1, this.#pending.length);
          while (keep && !pasteEnd.startsWith(this.#pending.slice(-keep))) keep--;
          this.#paste.push(this.#pending.slice(0, this.#pending.length - keep));
          this.#pending = this.#pending.slice(this.#pending.length - keep);
          return;
        }
        this.#paste.push(this.#pending.slice(0, end));
        this.#pending = this.#pending.slice(end + pasteEnd.length);
        const text = this.#paste.join("");
        this.#paste = undefined;
        this.#key(text, { name: "paste" });
      } else if (this.#mouseFrame !== undefined) {
        const end = this.#pending.search(/[\x00-\x1f\x40-\x7f]/);
        const interrupted = end >= 0 && (this.#pending.charCodeAt(end) < 32 || this.#pending.charCodeAt(end) === 127);
        const length = end < 0 ? this.#pending.length : end + Number(!interrupted);
        // Consume the entire frame even if its parameters exceed the bounded buffer.
        this.#mouseFrame += this.#pending.slice(0, Math.min(length, 128 - this.#mouseFrame.length));
        this.#pending = this.#pending.slice(length);
        if (end < 0) return;
        const frame = this.#mouseFrame;
        this.#mouseFrame = undefined;
        if (!interrupted) this.#mouse(frame);
      } else if (this.#pending.startsWith(pasteStart)) {
        this.#pending = this.#pending.slice(pasteStart.length);
        this.#paste = [];
      } else if (this.#mouseEnabled && this.#pending.startsWith(mouseStart)) {
        this.#pending = this.#pending.slice(mouseStart.length);
        this.#mouseFrame = "";
      } else if (/^\x1b+$/.test(this.#pending)) {
        this.#escapeTimer = setTimeout(() => {
          const sequence = this.#pending;
          this.#pending = "";
          this.#key("", { name: "escape", sequence, meta: sequence.length > 1 });
        }, 500);
        return;
      } else if (pasteStart.startsWith(this.#pending) || (this.#mouseEnabled && mouseStart.startsWith(this.#pending))) {
        return;
      } else {
        const next = this.#pending.indexOf("\x1b", 1);
        const text = next < 0 ? this.#pending : this.#pending.slice(0, next);
        this.#pending = this.#pending.slice(text.length);
        this.#keys.write(text);
      }
    }
  };

  #mouse(frame: string): void {
    const match = /^(\d+);(\d+);(\d+)([Mm])$/.exec(frame);
    if (!match) return;
    const [, code, x, y, end] = match;
    const cb = Number(code), col = Number(x) - 1, row = Number(y) - 1;
    if (![cb, col, row].every(Number.isSafeInteger) || cb < 0 || cb > 127 || col < 0 || row < 0 || (cb & 32)) return;
    const button = cb & 3;
    if ((cb & 64) && (button > 1 || end === "m")) return;
    const event: MouseEvent = {
      action: cb & 64 ? (button ? "wheel_down" : "wheel_up") : end === "m" ? "release" : "press",
      button: cb & 64 ? "none" : (["left", "middle", "right", "none"] as const)[button],
      col, row, shift: Boolean(cb & 4), meta: Boolean(cb & 8), ctrl: Boolean(cb & 16),
    };
    try { this.#handlers?.mouse?.(event); }
    catch (error) { this.close(error); }
  }

  #key = (text: string | undefined, key: Key) => {
    if (this.#closed) return;
    if (key.ctrl && key.name === "c") return this.close();
    try { this.#handlers?.key(text ?? "", key); }
    catch (error) { this.close(error); }
  };

  #resize = () => {
    const size = this.columns + "x" + this.rows;
    if (size === this.#lastSize) return;
    this.#lastSize = size;
    try { this.#handlers?.resize(); }
    catch (error) { this.close(error); }
  };

  #end = () => this.close();
  #fail = (error: Error) => this.close(error);

  #restoreSequence(): string {
    return "\x1b[?2026l\x1b[?2004l" + (this.#mouseEnabled ? "\x1b[?1006l\x1b[?1000l" : "")
      + "\x1b[0m" + (this.#alternate ? "\x1b[?1049l" : "") + showCursor;
  }

  #restore(): void {
    try { this.#io.input.setRawMode(this.#raw); }
    finally { this.#io.output.write(this.#restoreSequence()); }
  }

  #restoreOnExit = () => {
    try { this.#io.input.setRawMode(this.#raw); } catch { /* The TTY may already be closed. */ }
    try {
      const fd = this.#io.output.fd;
      if (fd === undefined) this.#io.output.write(this.#restoreSequence());
      else writeSync(fd, this.#restoreSequence());
    } catch { /* The TTY may already be closed. */ }
  };

  close(error?: unknown): void {
    if (this.#closed) return;
    this.#closed = true;
    const { input, output } = this.#io;
    try { this.#handlers?.beforeClose?.(); }
    catch (failure) { error ??= failure; }
    finally {
      try { this.#restore(); }
      catch (failure) { error ??= failure; }
      clearTimeout(this.#escapeTimer);
      input.off("data", this.#data).off("end", this.#end).off("close", this.#end).off("error", this.#fail);
      this.#keys.off("keypress", this.#key).destroy();
      output.off("resize", this.#resize).off("error", this.#fail);
      process.off("exit", this.#restoreOnExit).off("SIGWINCH", this.#resize)
        .off("SIGINT", this.#end).off("SIGTERM", this.#end).off("SIGHUP", this.#end);
      input.pause();
    }
    if (error === undefined) this.#completion.resolve();
    else this.#completion.reject(error);
  }
}

export class LineEditor {
  value = "";
  cursor = 0;
  #history: string[] = [];
  #historyIndex = 0;
  #draft = "";

  set(value: string): void {
    this.value = value;
    this.cursor = value.length;
  }

  clear(remember = false): void {
    if (remember && this.value.trim() && this.#history.at(-1) !== this.value) {
      this.#history.push(this.value);
      if (this.#history.length > 100) this.#history.shift();
    }
    this.#historyIndex = this.#history.length;
    this.#draft = "";
    this.set("");
  }

  history(direction: -1 | 1): void {
    if (this.#historyIndex === this.#history.length) this.#draft = this.value;
    this.#historyIndex = Math.min(this.#history.length, Math.max(0, this.#historyIndex + direction));
    this.set(this.#history[this.#historyIndex] ?? this.#draft);
  }

  edit(text: string, key: Key): boolean {
    if (key.ctrl && !key.meta) {
      switch (key.name) {
        case "a": this.cursor = 0; return true;
        case "e": this.cursor = this.value.length; return true;
        case "u": this.value = this.value.slice(this.cursor); this.cursor = 0; return true;
        case "k": this.value = this.value.slice(0, this.cursor); return true;
        case "b": key = { name: "left" }; break;
        case "f": key = { name: "right" }; break;
        case "d": key = { name: "delete" }; break;
        case "h": key = { name: "backspace" }; break;
        default: return false;
      }
    }
    switch (key.name) {
      case "home": this.cursor = 0; return true;
      case "end": this.cursor = this.value.length; return true;
      case "left":
        this.cursor = this.#previous();
        return true;
      case "right":
        this.cursor = this.#next(this.cursor);
        return true;
      case "backspace":
        this.#replace(this.#previous(), this.cursor, "");
        return true;
      case "delete":
        this.#replace(this.cursor, this.#next(this.cursor), "");
        return true;
    }
    if (!text || key.meta || key.ctrl || key.name === "tab") return false;
    const value = clean(key.name === "paste" ? text.replace(/\r\n|[\r\n\t]/g, " ") : text).replace(/[\r\n\t]/g, "");
    if (!value) return false;
    this.#replace(this.cursor, this.cursor, value);
    return true;
  }

  #previous() {
    return graphemes(this.value).containing(this.cursor - 1)?.index ?? 0;
  }

  #next(at: number) {
    const part = graphemes(this.value).containing(at);
    return part ? part.index + part.segment.length : this.value.length;
  }

  #replace(from: number, to: number, value: string) {
    this.value = this.value.slice(0, from) + value + this.value.slice(to);
    const at = from + value.length;
    const part = graphemes(this.value).containing(at);
    this.cursor = part && part.index < at ? part.index + part.segment.length : at;
  }
}

export function layoutInput(editor: LineEditor, columns: number): { lines: StyledLine[]; row: number; column: number } {
  const prefix = "TP> ";
  const lines = wrapLine([span(prefix, "accent"), span(editor.value)], columns);
  let offset = prefix.length + editor.cursor;
  for (const [index, line] of lines.entries()) {
    const text = lineText(line);
    if (offset < text.length || index === lines.length - 1) {
      return { lines, row: index, column: Math.min(columns, displayWidth(text.slice(0, offset))) };
    }
    offset -= text.length;
  }
  throw new Error("Input has no display row");
}
