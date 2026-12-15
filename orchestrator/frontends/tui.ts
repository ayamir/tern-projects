import { once } from "node:events";
import { createInterface } from "node:readline";
import type { PromptParams, SessionUpdate, TranscriptEvent } from "../acp-client.ts";
import type { Interaction } from "../interactions.ts";
import { ChatDisplay } from "./tui-chat.ts";
import type { ConnectionStatus, Part } from "./tui-chat.ts";
import { clean, TerminalSanitizer } from "./tui-format.ts";
import { quickAnswer } from "./tui-interaction.ts";
import { LineEditor, TerminalSession } from "./tui-terminal.ts";
import type { TerminalIO } from "./tui-terminal.ts";
import type { TerminalConnection, TerminalFrame, TerminalSnapshot } from "./terminal-view.ts";

const commands = "Type a prompt or use /stop, /answer ID VALUE, /decline ID, /cursor, /refresh, /help or /quit.";
const ttyHelp = commands + "\n/prompt TEXT sends text literally. /tools toggles tool details. With one pending request, use /1, /2, /y or /n when offered.";

function transcript({ direction, message }: TranscriptEvent): Part | undefined {
  if (direction === "out" && (message.method === "session/prompt" || message.method === "_session/steering")) {
    const text = (message.params as Partial<PromptParams> | undefined)?.prompt
      ?.filter((part) => part.type === "text").map((part) => part.text).join("\n");
    if (text) return { kind: "you", text };
  }
  if (direction !== "in") return;
  if (message.result && typeof (message.result as { stopReason?: unknown }).stopReason === "string") return { kind: "finish" };
  if (message.method !== "session/update") return;
  const update = (message.params as SessionUpdate | undefined)?.update;
  if (update?.sessionUpdate === "agent_message_chunk" && typeof update.content?.text === "string") {
    return { kind: "agent", text: update.content.text };
  }
  if (update?.sessionUpdate === "tool_call" && typeof update.title === "string") return { kind: "tool", text: update.title };
}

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
  toggleTools?(): boolean;
}

function conversation(connection: TerminalConnection, display: Display, { cursor: resume, launchId, attached }: TuiOptions) {
  let cursor = resume, frame: TerminalSnapshot | undefined, lastError: string | undefined, replaced: string | undefined;
  const rich = Boolean(display.toggleTools);
  const help = rich ? ttyHelp : commands;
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
      const message = (error as Error).message;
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
      display.render([{ kind: "finish" }, { kind: "note", text: replaced }], status());
      return;
    }
    const parts: Part[] = [];
    const add = (text: string) => parts.push({ kind: "note", text });
    if (events.reset) add(events.reset.reason === "launch" ? "Launch changed. Replaying the current launch."
      : "Cursor is stale. Replaying retained events.");
    if (lastError && !rich) add("Reconnected at " + events.cursor);
    if (!frame || events.reset || (rich && lastError)) parts.push({ kind: "title", snapshot, reconnected: lastError !== undefined });
    if ((!frame || events.reset) && snapshot.report?.trim()) parts.push({ kind: "report", text: snapshot.report.trim() });
    if (!frame) add(rich ? "Type a prompt · /help for commands · /tools for tool details." : help);
    for (const event of events.events) {
      const part = transcript(event);
      if (part) parts.push(part);
    }
    if (rich && frame?.turn && !snapshot.turn) parts.push({ kind: "finish" });
    if (!rich && frame && !events.reset && (force || plainStatus(frame) !== plainStatus(snapshot))) add(plainStatus(snapshot));
    const previous = frame?.interactions ?? [];
    const quick = snapshot.interactions.length === 1;
    const changed = previous.length !== snapshot.interactions.length
      || snapshot.interactions.some(({ id }, index) => id !== previous[index]?.id);
    if (force || events.reset || changed) {
      for (const request of snapshot.interactions) parts.push({ kind: "pending", request, quick });
    }
    if (previous.length && !snapshot.interactions.length && !events.reset && !rich) add("No pending interactions.");
    frame = snapshot;
    cursor = events.cursor;
    lastError = undefined;
    display.render(parts, status(), events.reset?.reason);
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
      if (text === "/tools" && display.toggleTools) {
        return show("Tool calls " + (display.toggleTools() ? "expanded" : "summarized") + " for this view.");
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
      show((error as Error).message);
      refresh();
    }
  };
  return { refresh, submit };
}

export async function runTtyConversation(connection: TerminalConnection, options: TuiOptions, io: TerminalIO): Promise<void> {
  const editor = new LineEditor();
  const terminal = new TerminalSession(io);
  const chat = new ChatDisplay(terminal, editor);
  const { refresh, submit } = conversation(connection, {
    close: () => terminal.close(),
    toggleTools: () => chat.toggleTools(),
    render(parts, state, reset) {
      if (reset === "launch") editor.clear();
      chat.render(parts, state, Boolean(reset));
    },
  }, options);
  let scheduled = false;
  const redraw = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!terminal.closed) {
        try { chat.redraw(); }
        catch (error) { terminal.close(error); }
      }
    });
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    terminal.start({
      resize: () => chat.redraw(true),
      beforeClose: () => chat.close(),
      key(text, key) {
        if (key.name === "return" || key.name === "enter") {
          const value = editor.value;
          editor.clear(true);
          submit(value);
        } else if (key.ctrl && key.name === "d" && !editor.value) terminal.close();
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
    await terminal.done;
  } finally {
    clearInterval(timer);
    terminal.close();
  }
}

export async function runTui(connection: TerminalConnection, options: TuiOptions = {}): Promise<void> {
  const { stdin, stdout } = process;
  if (stdin.isTTY && stdout.isTTY) return runTtyConversation(connection, options, { input: stdin, output: stdout });

  const input = createInterface({ input: stdin, terminal: false });
  const closed = once(input, "close");
  let midLine = false, sanitizer = new TerminalSanitizer();
  const { refresh, submit } = conversation(connection, {
    close: () => input.close(),
    render(parts) {
      for (const part of parts) {
        if (part.kind === "finish") continue;
        if (part.kind === "agent") {
          const text = sanitizer.write(part.text);
          if (text) {
            stdout.write(text);
            midLine = !text.endsWith("\n");
          }
          continue;
        }
        if (midLine) stdout.write("\n");
        midLine = false;
        sanitizer = new TerminalSanitizer();
        const text = part.kind === "title" ? plainStatus(part.snapshot)
          : part.kind === "pending" ? pending(part.request)
          : (part.kind === "you" ? "You: " : part.kind === "tool" ? "Tool: " : "") + part.text;
        stdout.write(clean(text).trimEnd() + "\n");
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
    stdin.destroy();
  }
}
