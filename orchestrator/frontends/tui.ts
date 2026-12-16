import { once } from "node:events";
import { createInterface } from "node:readline";
import type { Interaction } from "../interactions.ts";
import { ChatDisplay } from "./tui-chat.ts";
import type { ConnectionStatus } from "./tui-chat.ts";
import { firstLine, toolSummary } from "./tui-chat-format.ts";
import { ConversationEvents } from "./tui-conversation.ts";
import type { Part } from "./tui-conversation.ts";
import { clean, inlineText, TerminalSanitizer } from "./tui-format.ts";
import { quickAnswer } from "./tui-interaction.ts";
import { LineEditor, TerminalSession } from "./tui-terminal.ts";
import type { TerminalIO } from "./tui-terminal.ts";
import type { TerminalConnection, TerminalFrame, TerminalSnapshot } from "./terminal-view.ts";

const commands = "Type a prompt or use /stop, /answer ID VALUE, /decline ID, /cursor, /refresh, /help or /quit.";
const ttyHelp = commands + "\n/prompt TEXT sends text literally. /tools and /thoughts toggle details. "
  + "With one pending request, use /1, /2, /y or /n when offered.";
const pageHelp = "\nPgUp/PgDn or Alt+↑/↓ scroll the conversation. Add Shift to scroll approvals. "
  + "Use /history up|down or /approvals up|down when the host captures these keys. "
  + "Mouse wheel scrolls 3 lines; over a card or with Shift it scrolls approvals. "
  + "Click a tool or Thoughts block to expand/collapse it.";
const foldHelp = "\nCtrl+O toggles all tool details; Ctrl+T toggles all thoughts.";
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

function pending({ id, kind, title, message, options, schema, mode }: Pick<Interaction, "id" | "kind" | "title" | "message" | "options" | "schema" | "mode">): string {
  const heading = (kind === "permission" ? "Approval " : "Question ") + id + " · " + (title ?? message ?? "Waiting for input");
  if (kind === "permission") return heading + "\n" + (options ?? []).map(({ optionId, name }) => "  " + optionId + " · " + name).join("\n");
  const fields = Object.keys(schema?.properties ?? {});
  if (mode !== "form") return heading + "\n  Use /answer " + id + " accept or /decline " + id;
  if (!fields.length) return heading + "\n  Use /answer " + id + " {}";
  return heading + "\n  " + (fields.length === 1 ? "Enter the value for " + fields[0] : "Enter a JSON object with " + fields.join(", "))
    + "\n  " + JSON.stringify(schema);
}

function plainStatus(snapshot: TerminalSnapshot): string {
  return snapshot.project + "/" + snapshot.owner + " · " + snapshot.title + " · " + snapshot.state + " · launch " + (snapshot.launchId || "none")
    + (snapshot.notice ? "\n" + snapshot.notice : "");
}

interface TuiOptions { cursor?: string; launchId?: string; attached?: () => boolean }
interface Display {
  close(): void;
  render(parts: Part[], status: ConnectionStatus, reset?: "stale" | "launch"): void;
  toggle?(fold: "tools" | "thoughts"): boolean;
  page?(direction: -1 | 1, approvals: boolean): void;
}

function conversation(connection: TerminalConnection, display: Display, { cursor: resume, launchId, attached }: TuiOptions) {
  let cursor = resume, frame: TerminalSnapshot | undefined, lastError: string | undefined, replaced: string | undefined;
  const transcript = new ConversationEvents();
  const rich = Boolean(display.toggle);
  const help = rich ? ttyHelp + foldHelp + (display.page ? pageHelp : "") : commands;
  const status = (): ConnectionStatus => ({ snapshot: frame, error: lastError, readOnly: Boolean(replaced) });
  const show = (text: string) => display.render([{ kind: "note", text }], status());

  const refresh = (force = false) => {
    if (attached && !attached()) return display.close();
    if (replaced) {
      if (force) show(replaced);
      return;
    }
    let next: TerminalFrame;
    try { next = connection.read(cursor); }
    catch (error) {
      const message = errorText(error);
      if (message === lastError) return;
      lastError = message;
      if (rich) display.render([], status());
      else show("Waiting for TP snapshot · " + message);
      return;
    }
    const { snapshot, events } = next;
    if (launchId !== undefined && snapshot.launchId !== launchId) {
      replaced = "Launch changed from " + launchId + " to " + (snapshot.launchId || "none") + ". This view is read-only. Open a new view for the current launch.";
      frame = { ...snapshot, launchId, interactions: [] };
      display.render([...transcript.finish(), { kind: "note", text: replaced }], status());
      return;
    }
    const parts: Part[] = [];
    const replay = transcript.apply(events);
    const { reset } = replay;
    const add = (text: string) => parts.push({ kind: "note", text });
    if (reset) add(reset === "launch" ? "Launch changed. Replaying the current launch."
      : "Cursor is stale. Replaying retained events.");
    if (lastError && !rich) add("Reconnected at " + events.cursor);
    if (!frame || reset || (rich && lastError)) parts.push({ kind: "title", snapshot, reconnected: lastError !== undefined });
    const report = snapshot.report?.trim();
    if (reset || report !== frame?.report?.trim()) {
      if (report) parts.push({ kind: "report", text: report });
      else if (!reset && frame?.report?.trim()) add("Report cleared.");
    }
    if (!frame) add(rich ? "Type a prompt · /help for commands" + (display.page ? " · /history up to browse" : "") : help);
    for (const part of replay.parts) parts.push(part);
    if (!reset && frame?.turn && !snapshot.turn) parts.push(...transcript.finish());
    if (!rich && frame && !reset && (force || plainStatus(frame) !== plainStatus(snapshot))) add(plainStatus(snapshot));
    const previous = frame?.interactions ?? [];
    const quick = snapshot.interactions.length === 1;
    const changed = previous.length !== snapshot.interactions.length
      || snapshot.interactions.some(({ id }, index) => id !== previous[index]?.id);
    if (force || reset || changed) {
      for (const request of snapshot.interactions) parts.push({ kind: "pending", request, quick });
    }
    if (previous.length && !snapshot.interactions.length && !reset && !rich) add("No pending interactions.");
    frame = snapshot;
    cursor = events.cursor;
    lastError = undefined;
    display.render(parts, status(), reset);
  };

  const submit = (value: string) => {
    if (attached && !attached()) return display.close();
    const text = value.trim();
    try {
      if (!text) return;
      if (text === "/quit") return display.close();
      if (text === "/help") return show(help);
      if (text === "/cursor") return show("Cursor " + (cursor ?? "unavailable"));
      if (text === "/refresh") return refresh(true);
      if (display.page) {
        const page = /^\/(history|approvals) (up|down)$/.exec(text);
        if (page) return display.page(page[2] === "up" ? -1 : 1, page[1] === "approvals");
      }
      if ((text === "/tools" || text === "/thoughts") && display.toggle) {
        const tools = text === "/tools";
        return show((tools ? "Tool calls " : "Thoughts ") + (display.toggle(tools ? "tools" : "thoughts") ? "expanded." : "folded."));
      }
      if (replaced) return show(replaced);
      if (!frame?.launchId || lastError) throw new Error("Wait for an attached TP launch before sending an action");
      const { launchId, turn, interactions } = frame;
      if (text === "/stop") {
        if (!turn) throw new Error("The displayed launch has no active turn");
        connection.stop(launchId, turn);
        return show("Interrupt requested");
      }
      const shortcut = rich ? quickAnswer(text, interactions) : undefined;
      if (shortcut) return show("Interaction " + connection.answer(launchId, shortcut.id, shortcut.flags));
      const response = /^\/(answer|decline)\s+(\S+)(?:\s+(.*))?$/.exec(text);
      if (response) {
        const [, action, id, value] = response;
        const request = interactions.find((item) => item.id === id);
        if (!request) throw new Error("This interaction is no longer pending in the view");
        if (action === "decline" && request.kind === "permission") throw new Error("Choose one of the offered permission options with /answer");
        const flags = action === "decline" ? { option: "decline" }
          : request.kind === "input" && request.mode === "form" ? { text: value ?? "" } : { option: value };
        if (flags.option === undefined && flags.text === undefined) throw new Error("Enter an answer for " + id);
        return show("Interaction " + connection.answer(launchId, id, flags));
      }
      if (text.startsWith("/") && !text.startsWith("/prompt ")) throw new Error(help);
      const prompt = text.startsWith("/prompt ") ? text.slice("/prompt ".length) : text;
      show("Prompt " + connection.prompt(launchId, prompt));
    } catch (error) {
      show(errorText(error));
      refresh();
    }
  };
  return { refresh, submit };
}

export async function runTtyConversation(connection: TerminalConnection, options: TuiOptions, io: TerminalIO, classic = false): Promise<void> {
  const editor = new LineEditor();
  const terminal = new TerminalSession(io, !classic);
  const chat = new ChatDisplay(terminal, editor, classic);
  let scheduled = false, resized = false;
  const redraw = () => {
    if (scheduled || terminal.closed) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (terminal.closed) return;
      try { chat.redraw(resized); }
      catch (error) { terminal.close(error); }
      finally { resized = false; }
    });
  };
  const { refresh, submit } = conversation(connection, {
    close: () => terminal.close(),
    toggle: (fold) => chat.toggle(fold),
    page: classic ? undefined : (direction, approvals) => {
      chat.page(direction, approvals);
      redraw();
    },
    render(parts, state, reset) {
      if (reset === "launch") editor.clear();
      chat.update(parts, state, Boolean(reset));
      redraw();
    },
  }, options);
  let timer: NodeJS.Timeout | undefined;
  try {
    terminal.start({
      resize() { resized = true; redraw(); },
      mouse(event) { if (!classic && chat.mouse(event)) redraw(); },
      beforeClose: () => chat.close(),
      key(text, key) {
        if (key.name === "return" || key.name === "enter") {
          const value = editor.value;
          editor.clear(true);
          submit(value);
        } else if (key.ctrl && !key.meta && (key.name === "o" || key.name === "t")) {
          chat.toggle(key.name === "o" ? "tools" : "thoughts");
        } else if (key.ctrl && key.name === "d" && !editor.value) terminal.close();
        else if (!classic && (key.name === "pageup" || key.name === "pagedown" ||
          (key.meta && (key.name === "up" || key.name === "down")))) {
          chat.page(key.name === "pageup" || key.name === "up" ? -1 : 1, Boolean(key.shift));
        }
        else if (key.name === "up" || key.name === "down" || (key.ctrl && (key.name === "p" || key.name === "n"))) {
          editor.history(key.name === "up" || key.name === "p" ? -1 : 1);
        } else if (!editor.edit(text, key)) return;
        redraw();
      },
    });
    refresh();
    if (!terminal.closed) timer = setInterval(() => {
      try { refresh(); }
      catch (error) { terminal.close(error); }
    }, 400);
  } catch (error) { terminal.close(error); }
  try { await terminal.done; }
  finally {
    clearInterval(timer);
    terminal.close();
  }
}

export async function runTui(connection: TerminalConnection, options: TuiOptions = {}): Promise<void> {
  const { stdin, stdout } = process;
  if (stdin.isTTY && stdout.isTTY) {
    try { await runTtyConversation(connection, options, { input: stdin, output: stdout }, process.env.TP_TUI_RENDERER === "classic"); }
    catch (error) { throw new Error(clean(errorText(error))); }
    return;
  }

  const input = createInterface({ input: stdin, terminal: false });
  const closed = once(input, "close");
  let midLine = false, sanitizer = new TerminalSanitizer();
  const deferred: string[] = [];
  const boundary = (line?: string) => {
    if (midLine) stdout.write("\n");
    midLine = false;
    for (const message of deferred.splice(0)) stdout.write(message + "\n");
    if (line !== undefined) stdout.write(line + "\n");
  };
  const { refresh, submit } = conversation(connection, {
    close: () => input.close(),
    render(parts, _status, reset) {
      if (reset) sanitizer = new TerminalSanitizer();
      for (const part of parts) {
        if (part.kind === "thought" || part.kind === "thought_end") continue;
        if (part.kind === "finish") {
          sanitizer = new TerminalSanitizer();
          if (deferred.length) boundary();
          continue;
        }
        if (part.kind === "agent") {
          const text = sanitizer.write(part.text);
          if (text) {
            stdout.write(text);
            midLine = !text.endsWith("\n");
            if (!midLine && deferred.length) boundary();
          }
          continue;
        }
        if (part.kind === "you") sanitizer = new TerminalSanitizer();
        if (part.kind === "tool" || part.kind === "plan") {
          let line: string;
          if (part.kind === "tool") {
            if (!part.inserted && !part.finished) continue;
            line = "Tool: " + (firstLine(part.call.title) || "Tool call");
            if (part.finished) {
              const { duration, result } = toolSummary(part.call);
              line = [line, part.call.status, duration, result].filter(Boolean).join(" · ");
            }
          } else line = "Plan: " + (part.entries.map(({ status, text }) => "[" + status + "] " + inlineText(text)).join(" · ") || "cleared");
          if (!part.inserted && midLine) deferred.push(line);
          else boundary(line);
          continue;
        }
        const line = part.kind === "title" ? plainStatus(part.snapshot) : part.kind === "pending" ? pending(part.request)
          : (part.kind === "you" ? "You: " : "") + part.text;
        boundary(clean(line).trimEnd());
      }
    },
  }, options);
  input.on("line", submit);
  input.on("SIGINT", () => input.close());
  refresh();
  const timer = setInterval(refresh, 400);
  try { await closed; }
  finally {
    clearInterval(timer);
    if (deferred.length) boundary();
    stdin.destroy();
  }
}
