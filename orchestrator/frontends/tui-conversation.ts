import type { TranscriptEvent } from "../acp-client.ts";
import type { EventPage } from "../snapshot.ts";
import type { TerminalSnapshot } from "./terminal-view.ts";
import { clean, TerminalSanitizer } from "./tui-format.ts";
import type { PendingRequest } from "./tui-interaction.ts";

export type Progress = "pending" | "in_progress" | "completed" | "failed";
export const conversationBlockLimit = 1_000;

export interface ToolCall {
  key: string;
  id?: string;
  title: string;
  name?: string;
  category?: string;
  status?: Progress;
  startedAt?: number;
  endedAt?: number;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown[];
  locations?: unknown[];
  summary?: string;
}

export interface PlanEntry { text: string; status: Progress }

type ToolPart = { kind: "tool"; call: ToolCall; inserted: boolean; finished: boolean };

export type Part =
  | { kind: "agent" | "you" | "note" | "report"; text: string }
  | ToolPart
  | { kind: "plan"; key: string; entries: PlanEntry[]; inserted: boolean }
  | { kind: "thought"; key: string; text: string; inserted: boolean }
  | { kind: "title"; snapshot: TerminalSnapshot; reconnected: boolean }
  | { kind: "pending"; request: PendingRequest; quick: boolean }
  | { kind: "thought_end" }
  | { kind: "finish" };

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" ? value : undefined;
const array = (value: unknown): unknown[] | undefined => Array.isArray(value) ? value : undefined;
const progress = (value: unknown): Progress | undefined => {
  if (value === "pending" || value === "in_progress" || value === "completed" || value === "failed") return value;
};

// An EventPage is in transcript order. Build stable block keys from the launch-scoped
// sequence and tool IDs so a replay or later update cannot duplicate an existing block.
export class ConversationEvents {
  #launchId: string | undefined;
  #cursor: string | undefined;
  #sequence = 0;
  #tools = new Map<string, { call: ToolCall; finished: boolean }>();
  #plan: { key: string; entries: PlanEntry[] } | undefined;
  #thought: { key: string; text: string; sanitizer: TerminalSanitizer } | undefined;

  apply(page: EventPage): { parts: Part[]; reset?: "launch" | "stale" } {
    const launch = this.#launchId !== undefined && page.launchId !== this.#launchId;
    const reset = launch ? "launch" : page.cursor !== this.#cursor ? page.reset?.reason : undefined;
    if (reset) {
      this.#plan = undefined;
      this.#thought = undefined;
      this.#tools.clear();
      this.#sequence = 0;
    }
    this.#launchId = page.launchId;
    this.#cursor = page.cursor;
    const parts: Part[] = [];
    for (const event of page.events) {
      if (event.seq <= this.#sequence) continue;
      this.#sequence = event.seq;
      this.#applyEvent(event, parts);
    }
    return { parts, reset };
  }

  finish(): Part[] {
    const parts: Part[] = [];
    this.#plan = undefined;
    this.#endThought(parts);
    parts.push({ kind: "finish" });
    return parts;
  }

  #endThought(parts: Part[]): void {
    if (!this.#thought) return;
    this.#thought = undefined;
    parts.push({ kind: "thought_end" });
  }

  #applyEvent({ direction, message, seq, at }: TranscriptEvent, parts: Part[]): void {
    if (direction === "out" && (message.method === "session/prompt" || message.method === "_session/steering")) {
      const prompt = array(object(message.params).prompt)
        ?.map(object).filter(({ type }) => type === "text").map((block) => text(block.text) ?? "").join("\n");
      this.#endThought(parts);
      if (message.method === "session/prompt") this.#plan = undefined;
      if (prompt) parts.push({ kind: "you", text: prompt });
      return;
    }
    if (direction !== "in") return;
    if (text(object(message.result).stopReason) !== undefined) {
      parts.push(...this.finish());
      return;
    }
    if (message.method !== "session/update") return;
    const update = object(object(message.params).update);
    const content = text(object(update.content).text);
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        this.#endThought(parts);
        if (content !== undefined) parts.push({ kind: "agent", text: content });
        break;
      case "user_message_chunk":
        this.#endThought(parts);
        break;
      case "agent_thought_chunk": {
        if (content === undefined) return;
        const inserted = !this.#thought;
        const thought = this.#thought ??= { key: "thought:" + seq, text: "", sanitizer: new TerminalSanitizer() };
        thought.text += thought.sanitizer.write(content);
        parts.push({ kind: "thought", key: thought.key, text: thought.text, inserted });
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        const tool = this.#tool(update, at, seq);
        if (!tool) return;
        if (tool.inserted) this.#endThought(parts);
        parts.push(tool);
        break;
      }
      case "plan":
        this.#updatePlan(array(update.entries), seq, parts);
        break;
    }
  }

  #updatePlan(entries: unknown[] | undefined, seq: number, parts: Part[]): void {
    if (!entries) return;
    const next = entries.flatMap((value) => {
      const entry = object(value);
      const label = text(entry.content);
      return label === undefined ? [] : [{ text: clean(label), status: progress(entry.status) ?? "pending" }];
    });
    const previous = this.#plan;
    if (previous?.entries.length === next.length && next.every(({ text, status }, index) =>
      text === previous.entries[index].text && status === previous.entries[index].status)) return;
    const key = previous?.key ?? "plan:" + seq;
    this.#plan = { key, entries: next };
    parts.push({ kind: "plan", key, entries: next, inserted: previous === undefined });
  }

  #tool(update: Record<string, unknown>, at: string, seq: number): ToolPart | undefined {
    const id = text(update.toolCallId) || undefined;
    const title = text(update.title);
    // Older transcripts can contain a title-only tool call.
    if (!id && (title === undefined || update.sessionUpdate !== "tool_call")) return;
    const key = id === undefined ? "legacy-tool:" + seq : "tool:" + id;
    const previous = this.#tools.get(key);
    const before = previous?.call;
    const status = progress(update.status) ?? before?.status;
    const stamp = Date.parse(at);
    const time = Number.isFinite(stamp) ? stamp : undefined;
    const done = status === "completed" || status === "failed";
    const call: ToolCall = {
      ...before, key, id, title: title ?? before?.title ?? text(update.name) ?? id ?? "Tool", status,
      name: text(update.name) ?? before?.name,
      category: text(update.kind) ?? before?.category,
      startedAt: before?.startedAt ?? (done ? undefined : time),
      endedAt: done ? before?.endedAt ?? time : undefined,
      rawInput: update.rawInput !== undefined ? update.rawInput : before?.rawInput,
      rawOutput: update.rawOutput !== undefined ? update.rawOutput : before?.rawOutput,
      content: array(update.content) ?? before?.content,
      locations: array(update.locations) ?? before?.locations,
      summary: text(update.resultSummary) ?? before?.summary,
    };
    if (id !== undefined) {
      this.#tools.set(key, { call, finished: done || previous?.finished === true });
      if (this.#tools.size > conversationBlockLimit) this.#tools.delete(this.#tools.keys().next().value!);
    }
    return { kind: "tool", call, inserted: !before, finished: done && !previous?.finished };
  }
}
