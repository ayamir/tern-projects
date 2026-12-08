import { connect, ui, type Children, type Key, type PropsOf, type Surface } from "@stencil-hq/tern";
import type { AgentRequest } from "./types.ts";

// The chat's view of a pane agent's state (bin/agent.ts status()).
export type ChatState = "starting" | "idle" | "working" | "blocked" | "exited" | "error";
export type ChatOutcome = "once" | "denied" | "cancelled";

// The fields of a Tern event this chat reads; edit events carry the Draft.edit fields.
interface ChatEvent {
  ev: string;
  id?: string;
  act?: string;
  item?: string;
  value?: unknown;
  text?: string;
  msg?: string;
  from?: number;
  to?: number;
  cursor?: number;
  len?: number;
}
interface EditFields { len: number; from: number; to: number; text: string; cursor: number }

interface QuestionItem {
  id: string;
  question: string;
  header?: unknown;
  options?: { label?: unknown; description?: unknown }[];
  multiSelect?: unknown;
  isOther?: unknown;
}
interface QuestionField {
  key: string;
  id: string;
  prompt: string;
  description: string;
  choices: { value: string; label: string; detail: string }[];
  multi: boolean;
  other: boolean;
  draft: Draft;
}
interface Card {
  request: AgentRequest;
  key: string;
  fields: QuestionField[];
  step: number;
  answers: Record<string, unknown>;
  draft: Draft;
  outcome?: ChatOutcome;
}

export interface ChatOptions {
  title: string;
  agent: string;
  submit(text: string): void;
  reply(handle: string, allow: boolean, content?: unknown): void;
  stop(): void;
}

// A Tern chat surface for a legacy pane agent (bin/agent.ts).
export interface Chat {
  output(text: string | undefined): void;
  command(text: string): void;
  prompt(text: string): void;
  notice(text: string, tone?: string): void;
  turnEnded(): void;
  ask(handle: string, request: AgentRequest): void;
  settle(handle: string, outcome: ChatOutcome): void;
  status(next: ChatState, interruptible: boolean): void;
  listen(): Promise<void>;
  close(keep?: boolean): Promise<void>;
}

export const clean = (value: unknown): string => String(value ?? "").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");

const composerId = "dock.composer.draft";
const segments = new Intl.Segmenter();
const states: Record<ChatState, string> = {
  starting: "Starting",
  idle: "Ready",
  working: "Working",
  blocked: "Waiting for your response",
  exited: "Session ended",
  error: "Session ended with an error",
};

class Draft {
  text = "";
  cursor = 0;

  replace(from: number, to: number, text: string): void {
    this.text = this.text.slice(0, from) + text + this.text.slice(to);
    this.cursor = from + text.length;
  }

  edit({ len, from, to, text, cursor }: EditFields): void {
    if (len !== this.text.length || from < 0 || to < from || to > len) return;
    this.replace(from, to, clean(text));
    this.cursor = Math.max(0, Math.min(this.text.length, cursor));
  }

  key({ name, text, shift, ctrl, alt, meta }: Key): void {
    if (ctrl || alt || meta) return;
    const { cursor, text: draft } = this;
    const glyphs = segments.segment(draft);
    const previous = glyphs.containing(cursor - 1)?.index ?? 0;
    const next = glyphs.containing(cursor);
    const after = next ? next.index + next.segment.length : draft.length;
    switch (name) {
      case "left": this.cursor = previous; break;
      case "right": this.cursor = after; break;
      case "backspace": this.replace(previous, cursor, ""); break;
      case "delete": this.replace(cursor, after, ""); break;
      case "home": this.cursor = cursor ? draft.lastIndexOf("\n", cursor - 1) + 1 : 0; break;
      case "end": {
        const lineEnd = draft.indexOf("\n", cursor);
        this.cursor = lineEnd === -1 ? draft.length : lineEnd;
        break;
      }
      default:
        if (text || (shift && name === "enter")) this.replace(cursor, cursor, clean(text ?? "\n"));
    }
  }
}

function questionFields(questions: unknown): QuestionField[] {
  if (!Array.isArray(questions) || !questions.length ||
      questions.some((item) => typeof item?.id !== "string" || typeof item.question !== "string")) return [];
  return (questions as QuestionItem[]).map((item, index) => ({
    key: item.id, id: `q${index}`, prompt: clean(item.question), description: clean(item.header),
    choices: (Array.isArray(item.options) ? item.options : []).filter((option) => typeof option?.label === "string")
      .map(({ label, description }) => ({ value: label as string, label: clean(label), detail: clean(description) })),
    multi: Boolean(item.multiSelect),
    other: item.isOther !== false || !item.options?.length,
    draft: new Draft(),
  }));
}

function approvalCard(card: Card): Children {
  const { request, key, outcome, fields, step, answers, draft } = card;
  if (fields.length) {
    if (outcome) {
      const summary = outcome === "once" ? fields.map(({ id, prompt }) => {
        const answer = answers[id];
        return `${prompt}\n${Array.isArray(answer) ? answer.join(", ") : answer}`;
      }).join("\n\n") : "";
      return ui.col({ key, gap: "xs" },
        ui.text({ key: "result", tone: "muted", text: `Question ${outcome === "once" ? "answered" : outcome}` }),
        summary && ui.text({ key: "answers", text: summary }));
    }
    return ui.col({ key, gap: "sm" },
      ui.questions({ key: "questions", step, answers: answers as Record<string, string | string[]>, submit: "Send answer", items: fields.map((item) => ({
        id: item.id, prompt: item.prompt, description: item.description, choices: item.choices,
        multi: item.multi, other: item.other, required: true,
      })) }, ...fields.filter((item) => item.other).map((item) => ui.input({
        key: `${item.id}.other`, aria: `Answer to ${item.prompt}`, placeholder: "Type an answer",
        text: item.draft.text, cursor: item.draft.cursor,
      }))),
      ui.button({ key: "decline", text: "Decline question", variant: "quiet", size: "sm" }));
  }
  const { details, tool, label, input } = request;
  const command = (details?.input as { command?: unknown } | undefined)?.command ?? details?.command;
  return ui.tool({
    key, name: tool?.toLowerCase(), title: clean(tool ?? label),
    ...(typeof command === "string" ? { target: clean(command), targetKind: "command" } : {}),
    status: !outcome ? "ask" : outcome === "once" ? "done" : "cancelled",
    approved: outcome === "cancelled" ? undefined : outcome as "once" | "denied" | undefined,
    confirm: "card", collapsible: true, collapsed: Boolean(outcome),
    ask: { always: false, allow: input === "required" ? "Send answer" : "Allow once" },
  },
  ui.code({ key: "details", lang: "json", text: clean(JSON.stringify(details ?? {}, null, 2)) }),
  !outcome && input && ui.editor({ key: "answer", variant: "field", maxLines: 4, lang: "json",
    placeholder: input === "optional" ? "JSON response (optional)" : "JSON response",
    aria: "JSON response", text: draft.text, cursor: draft.cursor,
  }));
}

export async function openChat({ title, agent, submit, reply, stop }: ChatOptions): Promise<Chat | null> {
  const session = await connect({ app: "tp", features: ["edit", "send"], exitHooks: false });
  if (!session) return null;
  const kinds = ["col", "row", "text", "md", "code", "message", "tool", "questions", "input", "editor", "button", "spinner"];
  if (!session.caps.features.includes("dock") || !kinds.every((kind) => session.caps.kinds.includes(kind))) {
    await session.close();
    return null;
  }

  const transcript: (Children | (() => Children))[] = [], cards = new Map<string | undefined, Card>(), draft = new Draft();
  let surface: Surface, repaint: ReturnType<typeof setTimeout> | undefined, response: { key: string; text: string } | undefined, focused = composerId, lastFocus: string | undefined;
  let state: ChatState = "starting", canStop = false, error = "", closing = false;

  const sendable = () => state === "idle" || state === "working";
  const append = (view: Children | (() => Children)): void => {
    response = undefined;
    transcript.push(view);
    schedule();
  };

  function draw(): void {
    surface.render({
      main: transcript.map((view) => typeof view === "function" ? view() : view) as Children,
      dock: [
        // Tern reads composerPart and chatPart; the @stencil-hq/tern 0.2.0 typings omit them.
        ui.col({ key: "composer", composerPart: "composer", gap: "xs" } as PropsOf<"col">,
          ui.row({ key: "state", composerPart: "bar", justify: "between", gap: "sm" } as PropsOf<"row">,
            ui.text({ key: "provider", text: agent, tone: "muted" }),
            ui.row({ key: "activity", gap: "sm" },
              state === "working" && ui.spinner({ key: "spinner", style: "starburst" }),
              ui.text({ key: "status", text: states[state], tone: state === "blocked" ? "warning" : "muted" }))),
          error ? ui.text({ key: "error", text: error, tone: "error" }) : null,
          ui.editor({
            key: "draft", placeholder: "Message " + agent, text: draft.text, cursor: draft.cursor, maxLines: 8,
            sendable: sendable(), readonly: closing,
            buttons: [
              ...(canStop ? [{ act: "stop", icon: "stop", title: "Stop", text: "Stop", variant: "quiet" }] : []),
              { act: "send", icon: "arrow-up", title: "Send", text: "Send", variant: "primary",
                disabled: !sendable() || !draft.text.trim() },
            ],
          })),
      ],
    });
    if (focused !== lastFocus) {
      surface.focus(focused);
      lastFocus = focused;
    }
  }

  function schedule(): void {
    if (closing) return;
    repaint ??= setTimeout(() => {
      repaint = undefined;
      draw();
    }, 16);
  }

  function send(text: string, clear: boolean): void {
    if (!text.trim()) return;
    if (!sendable()) throw new Error(states[state]);
    submit(text);
    if (clear) draft.replace(0, draft.text.length, "");
  }

  function submitAnswers(handle: string, card: Card, values: Record<string, unknown>): void {
    const answers = Object.fromEntries(card.fields.map(({ id, key, prompt }) => {
      const value = values[id];
      const picked = Array.isArray(value) ? value : [value];
      if (!picked.length || picked.some((part) => typeof part !== "string" || !part.trim())) {
        throw new Error(`Answer required for ${prompt}`);
      }
      return [key, value];
    }));
    card.answers = values;
    reply(handle, true, card.request.formatAnswers ? card.request.formatAnswers(answers) : answers);
  }

  function updateField(id: string | undefined, apply: (field: Draft) => void): void {
    if (id === composerId) { apply(draft); return; }
    const match = /^main\.request-(\d+)\.(answer|questions\.(q\d+)\.other)$/.exec(id as string);
    const card = cards.get(match?.[1]);
    if (!card) return;
    const field = card.fields.find((item) => item.id === match![3]);
    if (field) {
      const before = field.draft.text;
      apply(field.draft);
      if (field.draft.text !== before) card.answers[field.id] = field.draft.text;
    } else if (match![2] === "answer") apply(card.draft);
  }

  function handleEvent(event: ChatEvent): void {
    const { id, ev, act, item, value } = event;
    if (id === composerId) {
      if (ev === "send") send(event.text!, false);
      if (ev === "action" && act === "send") send(draft.text, true);
      if (ev === "action" && act === "stop" && canStop) stop();
    }
    if (ev === "focus") updateField(id, () => { focused = id!; });
    if (ev === "edit") updateField(id, (field) => field.edit(event as ChatEvent & EditFields));
    const match = /^main\.request-(\d+)(?:\.(questions|decline))?$/.exec(id!);
    const card = cards.get(match?.[1]);
    if (!card) return;
    const [, handle, part] = match!;
    if (ev === "action" && (part === "decline" || act === "deny")) reply(handle, false);
    if (!part && act === "allow") {
      const text = card.draft.text.trim();
      if (!text && card.request.input === "required") throw new Error("Enter a JSON response");
      reply(handle, true, text ? JSON.parse(text) : undefined);
    }
    if (part !== "questions") return;
    const index = card.fields.findIndex((field) => field.id === item);
    if (ev === "change" && index >= 0) {
      const field = card.fields[index];
      field.draft.replace(0, field.draft.text.length, "");
      card.answers[item!] = value;
    }
    if (ev === "action" && act === "submit") submitAnswers(handle, card, { ...value as Record<string, unknown>, ...card.answers });
    if (index >= 0 && ["back", "next", "skip"].includes(act!)) {
      card.step = index + (act === "back" ? -1 : 1);
      focused = composerId;
    }
  }

  try {
    surface = session.open({ id: "tp-chat", title, role: "omp.session", font: "sans" });
    draw();
  } catch (failure) {
    await session.close();
    throw failure;
  }

  return {
    output(text) {
      if (!text) return;
      if (!response) {
        const message = { key: `reply-${transcript.length}`, text: "" };
        append(() => ui.message({ key: message.key, chatPart: "reply", author: agent } as PropsOf<"message">, ui.md({ text: message.text })));
        response = message;
      }
      response.text += clean(text);
      schedule();
    },
    command(text) { append(ui.code({ key: `command-${transcript.length}`, lang: "sh", text: clean(text) })); },
    prompt(text) {
      append(ui.message({ key: `prompt-${transcript.length}`, chatPart: "prompt", side: "end" } as PropsOf<"message">, ui.md({ text: clean(text) })));
    },
    notice(text, tone = "muted") {
      append(ui.text({ key: `notice-${transcript.length}`, chatPart: "notice", text: clean(text), tone } as PropsOf<"text">));
    },
    turnEnded() { response = undefined; },
    ask(handle, request) {
      const card: Card = { request, key: `request-${handle}`, fields: questionFields(request.questions),
        step: 0, answers: Object.create(null), draft: new Draft() };
      cards.set(handle, card);
      append(() => approvalCard(card));
    },
    settle(handle, outcome) {
      const card = cards.get(handle);
      if (!card) return;
      card.outcome = outcome;
      cards.delete(handle);
      if (focused.startsWith(`main.${card.key}.`)) focused = composerId;
      schedule();
    },
    status(next, interruptible) {
      if (next !== state) {
        const paneState = ({ starting: "working", exited: "idle", error: "idle" } as Partial<Record<ChatState, string>>)[next] ?? next;
        process.stdout.write(`\x1b]7501;state=${paneState}\x1b\\`);
      }
      state = next;
      canStop = interruptible;
      schedule();
    },
    async listen() {
      for await (const input of session) {
        if (closing) break;
        if (surface.closed || (input as { event?: ChatEvent }).event?.ev === "error") throw new Error((input as { event?: ChatEvent }).event?.msg || "Tern closed the chat");
        try {
          error = "";
          if (input.type === "event") handleEvent(input.event);
          else if (input.key.ctrl && input.key.name === "c" && canStop) stop();
          else if (input.key.name === "enter" && !input.key.shift && focused === composerId) send(draft.text, true);
          else updateField(focused, (field) => field.key(input.key));
        } catch (failure) {
          error = clean((failure as Error).message);
        }
        schedule();
      }
    },
    async close(keep = true) {
      closing = true;
      clearTimeout(repaint);
      try {
        if (!surface.closed) {
          if (keep) draw();
          await surface.close({ keep });
        }
      } finally {
        await session.close();
      }
    },
  };
}
