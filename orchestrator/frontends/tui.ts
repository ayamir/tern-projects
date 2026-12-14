import { once } from "node:events";
import { clearScreenDown, createInterface, cursorTo, moveCursor } from "node:readline";
import type { PromptParams, SessionUpdate, TranscriptEvent } from "../acp-client.ts";
import type { Interaction } from "../interactions.ts";
import type { TerminalConnection, TerminalSnapshot } from "./terminal-view.ts";

const commands = "Type a prompt or use /stop, /answer ID VALUE, /decline ID, /cursor, /refresh, /help or /quit.";

// An agent or a report can contain terminal controls. Render its content as text.
const clean = (text: string) => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
type Output = { text: string; chunk?: true };

function transcript({ direction, message }: TranscriptEvent): Output | undefined {
  if (direction === "out" && (message.method === "session/prompt" || message.method === "_session/steering")) {
    const text = (message.params as Partial<PromptParams> | undefined)?.prompt
      ?.filter((part) => part.type === "text").map((part) => part.text).join("\n");
    if (text) return { text: "You: " + text };
  }
  if (direction !== "in" || message.method !== "session/update") return;
  const update = (message.params as SessionUpdate | undefined)?.update;
  if (update?.sessionUpdate === "agent_message_chunk" && typeof update.content?.text === "string") {
    return { text: update.content.text, chunk: true };
  }
  if (update?.sessionUpdate === "tool_call" && typeof update.title === "string") return { text: "Tool: " + update.title };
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

export async function runTui(connection: TerminalConnection, { cursor: resume, launchId, attached }: {
  cursor?: string; launchId?: string; attached?: () => boolean;
} = {}): Promise<void> {
  const output = process.stdout;
  const tty = Boolean(output.isTTY && process.stdin.isTTY);
  const input = createInterface({ input: process.stdin, output, terminal: tty, prompt: "TP> " });
  const closed = once(input, "close");
  let cursor = resume, frame: TerminalSnapshot | undefined, lastError: string | undefined, replaced: string | undefined;
  let midLine = false, promptShown = false;
  const hidePrompt = () => {
    if (!promptShown) return;
    moveCursor(output, 0, -input.getCursorPos().rows);
    cursorTo(output, 0);
    clearScreenDown(output);
    promptShown = false;
  };
  const endLine = () => {
    if (midLine) output.write("\n");
    midLine = false;
  };
  const drawPrompt = () => {
    if (!tty || promptShown) return;
    endLine();
    input.prompt(true);
    promptShown = true;
  };
  const render = (parts: Output[]) => {
    if (!parts.length) return;
    hidePrompt();
    for (const part of parts) {
      const text = clean(part.text);
      if (part.chunk) {
        if (!text) continue;
        output.write(text);
        midLine = !text.endsWith("\n");
      } else {
        endLine();
        output.write(text.trimEnd() + "\n");
      }
    }
    // Leave partial output on its line between polls. A keystroke can bring the prompt
    // back when the user wants to type, without splitting every batch of streamed tokens.
    if (!midLine) drawPrompt();
  };
  const show = (text: string) => render([{ text }]);
  const status = (snapshot: TerminalSnapshot) =>
    snapshot.project + "/" + snapshot.owner + " · " + snapshot.title + " · " + snapshot.state + " · launch " + (snapshot.launchId || "none")
      + (snapshot.notice ? "\n" + snapshot.notice : "");

  const refresh = (force = false) => {
    if (attached && !attached()) return input.close();
    if (replaced) {
      if (force) show(replaced);
      return;
    }
    try {
      const next = connection.read(cursor);
      const { snapshot, events } = next;
      if (launchId !== undefined && snapshot.launchId !== launchId) {
        replaced = "Launch changed from " + launchId + " to " + (snapshot.launchId || "none") + ". This view is read-only. Open a new view for the current launch.";
        show(replaced);
        return;
      }
      const parts: Output[] = [];
      const add = (text: string) => parts.push({ text });
      if (events.reset) {
        if (tty) {
          if (events.reset.reason === "launch" && input.line) {
            input.write(null, { ctrl: true, name: "a" });
            input.write(null, { ctrl: true, name: "k" });
          }
          cursorTo(output, 0, 0);
          clearScreenDown(output);
          midLine = promptShown = false;
        }
        add(events.reset.reason === "launch" ? "Launch changed. Replaying the current launch."
          : "Cursor is stale. Replaying retained events.");
      }
      if (lastError) add("Reconnected at " + events.cursor);
      if (!frame || events.reset) {
        add(status(snapshot));
        if (snapshot.report?.trim()) add(snapshot.report.trim());
      }
      if (!frame) add(commands);
      for (const event of events.events) {
        const part = transcript(event);
        if (part) parts.push(part);
      }
      if (frame && !events.reset && (force || status(frame) !== status(snapshot))) add(status(snapshot));
      if (snapshot.interactions.length && (force || events.reset ||
        JSON.stringify(frame?.interactions.map(({ id }) => id)) !== JSON.stringify(snapshot.interactions.map(({ id }) => id)))) {
        for (const request of snapshot.interactions) add(pending(request));
      } else if (frame?.interactions.length && !snapshot.interactions.length && !events.reset) add("No pending interactions.");
      frame = snapshot;
      cursor = events.cursor;
      lastError = undefined;
      render(parts);
    } catch (error) {
      const message = (error as Error).message;
      if (message !== lastError) show("Waiting for TP snapshot · " + message);
      lastError = message;
    }
  };

  input.on("line", (value) => {
    if (attached && !attached()) return input.close();
    promptShown = false;
    const text = value.trim();
    try {
      if (!text) return drawPrompt();
      if (text === "/quit") return input.close();
      if (text === "/help") return show(commands);
      if (text === "/cursor") return show("Cursor " + (cursor ?? "unavailable"));
      if (text === "/refresh") return refresh(true);
      if (replaced) return show(replaced);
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
  if (tty) process.stdin.prependListener("keypress", drawPrompt);
  refresh();
  const timer = setInterval(refresh, 400);
  try { await closed; }
  finally {
    clearInterval(timer);
    if (tty) process.stdin.off("keypress", drawPrompt);
    process.stdin.destroy();
  }
}
