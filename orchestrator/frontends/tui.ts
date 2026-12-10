import { once } from "node:events";
import { clearScreenDown, createInterface, cursorTo, moveCursor } from "node:readline";
import type { PromptParams, SessionUpdate, TranscriptEvent } from "../acp-client.ts";
import type { Interaction } from "../interactions.ts";
import type { TerminalConnection, TerminalSnapshot } from "./terminal-view.ts";

const commands = "Type a prompt or use /stop, /answer ID VALUE, /decline ID, /cursor, /refresh, /help or /quit.";

// An agent or a report can contain terminal controls. Render its content as text.
const clean = (text: string) => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
const line = (text: string) => clean(text).trimEnd() + "\n";

function transcript({ direction, message }: TranscriptEvent): string {
  if (direction === "out" && (message.method === "session/prompt" || message.method === "_session/steering")) {
    const text = (message.params as Partial<PromptParams> | undefined)?.prompt
      ?.filter((part) => part.type === "text").map((part) => part.text).join("\n");
    return text ? "\nYou: " + text + "\n" : "";
  }
  if (direction !== "in" || message.method !== "session/update") return "";
  const update = (message.params as SessionUpdate | undefined)?.update;
  if (update?.sessionUpdate === "agent_message_chunk" && typeof update.content?.text === "string") return update.content.text;
  if (update?.sessionUpdate === "tool_call" && typeof update.title === "string") return "\nTool: " + update.title + "\n";
  return "";
}

function pending({ id, kind, title, message, options, schema, mode }: Interaction): string {
  const heading = (kind === "permission" ? "Approval " : "Question ") + id + " · " + (title ?? message ?? "Waiting for input");
  if (kind === "permission") return heading + "\n" + (options ?? []).map(({ optionId, name }) => "  " + optionId + " · " + name).join("\n");
  const fields = Object.keys(schema?.properties ?? {});
  if (mode !== "form") return heading + "\n  Use /answer " + id + " accept or /decline " + id;
  if (!fields.length) return heading + "\n  Use /answer " + id + " {}";
  return heading + "\n  " + (fields.length === 1 ? "Enter the value for " + fields[0] : "Enter a JSON object with " + fields.join(", "))
    + "\n  " + JSON.stringify(schema);
}

export async function runTui(connection: TerminalConnection, resume?: string): Promise<void> {
  const output = process.stdout;
  const tty = Boolean(output.isTTY && process.stdin.isTTY);
  const input = createInterface({ input: process.stdin, output, terminal: tty, prompt: "TP> " });
  const closed = once(input, "close");
  let cursor = resume, frame: TerminalSnapshot | undefined, lastError: string | undefined;
  const show = (text: string) => {
    if (tty) {
      moveCursor(output, 0, -input.getCursorPos().rows);
      cursorTo(output, 0);
      clearScreenDown(output);
    }
    if (text) output.write(line(text));
    if (tty) input.prompt(true);
  };
  const status = (snapshot: TerminalSnapshot) =>
    snapshot.project + "/" + snapshot.owner + " · " + snapshot.title + " · " + snapshot.state + " · launch " + (snapshot.launchId || "none")
      + (snapshot.notice ? "\n" + snapshot.notice : "");

  const refresh = (force = false) => {
    try {
      const next = connection.read(cursor);
      const { snapshot, events } = next;
      const parts: string[] = [];
      if (events.reset) {
        if (tty) {
          if (events.reset.reason === "launch" && input.line) {
            input.write(null, { ctrl: true, name: "a" });
            input.write(null, { ctrl: true, name: "k" });
          }
          cursorTo(output, 0, 0);
          clearScreenDown(output);
        }
        parts.push(events.reset.reason === "launch" ? "Launch changed. Replaying the current launch."
          : "Cursor is stale. Replaying retained events.");
      }
      if (lastError) parts.push("Reconnected at " + events.cursor);
      if (!frame || events.reset || force || status(frame) !== status(snapshot)) parts.push(status(snapshot));
      if ((!frame || events.reset) && snapshot.report?.trim()) parts.push(snapshot.report.trim());
      if (!frame) parts.push(commands);
      const text = events.events.map(transcript).join("").trimEnd();
      if (text) parts.push(text);
      if (snapshot.interactions.length && (force || events.reset ||
        JSON.stringify(frame?.interactions.map(({ id }) => id)) !== JSON.stringify(snapshot.interactions.map(({ id }) => id)))) {
        parts.push(...snapshot.interactions.map(pending));
      } else if (frame?.interactions.length && !snapshot.interactions.length && !events.reset) parts.push("No pending interactions.");
      frame = snapshot;
      cursor = events.cursor;
      lastError = undefined;
      if (parts.length) show(parts.join("\n"));
    } catch (error) {
      const message = (error as Error).message;
      if (message !== lastError) show("Waiting for TP snapshot · " + message);
      lastError = message;
    }
  };

  input.on("line", (value) => {
    const text = value.trim();
    try {
      if (!text) return;
      if (text === "/quit") return input.close();
      if (text === "/help") return show(commands);
      if (text === "/cursor") return show("Cursor " + (cursor ?? "unavailable"));
      if (text === "/refresh") return refresh(true);
      if (!frame?.launchId || lastError) throw new Error("Wait for an attached TP launch before sending an action");
      const { launchId, turn, interactions } = frame;
      if (text === "/stop") {
        if (!turn) throw new Error("The displayed launch has no active turn");
        connection.stop(launchId, turn);
        return show("Interrupt requested");
      }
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
      if (text.startsWith("/") && !text.startsWith("/prompt ")) throw new Error(commands);
      const prompt = text.startsWith("/prompt ") ? text.slice("/prompt ".length) : text;
      show("Prompt " + connection.prompt(launchId, prompt));
    } catch (error) {
      show((error as Error).message);
      refresh();
    }
  });
  input.on("SIGINT", () => input.close());
  refresh();
  if (tty) input.prompt(true);
  const timer = setInterval(refresh, 400);
  try { await closed; }
  finally {
    clearInterval(timer);
    process.stdin.destroy();
  }
}
