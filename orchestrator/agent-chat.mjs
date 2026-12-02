import { connect, ui } from "@stencil-hq/tern";

export const clean = (value) => String(value ?? "").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");

const composerId = "dock.composer.draft";
const segments = new Intl.Segmenter();
const states = {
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

  replace(from, to, text) {
    this.text = this.text.slice(0, from) + text + this.text.slice(to);
    this.cursor = from + text.length;
  }

  edit({ len, from, to, text, cursor }) {
    if (len !== this.text.length || from < 0 || to < from || to > len) return;
    this.replace(from, to, clean(text));
    this.cursor = Math.max(0, Math.min(this.text.length, cursor));
  }

  key({ name, text, shift, ctrl, alt, meta }) {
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

function questionFields(questions) {
  if (!Array.isArray(questions) || !questions.length ||
      questions.some((item) => typeof item?.id !== "string" || typeof item.question !== "string")) return [];
  return questions.map((item, index) => ({
    key: item.id, id: `q${index}`, prompt: clean(item.question), description: clean(item.header),
    choices: (Array.isArray(item.options) ? item.options : []).filter((option) => typeof option?.label === "string")
      .map(({ label, description }) => ({ value: label, label: clean(label), detail: clean(description) })),
    multi: Boolean(item.multiSelect),
    other: item.isOther !== false || !item.options?.length,
    draft: new Draft(),
  }));
}

function approvalCard(card) {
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
      ui.questions({ key: "questions", step, answers, submit: "Send answer", items: fields.map((item) => ({
        id: item.id, prompt: item.prompt, description: item.description, choices: item.choices,
        multi: item.multi, other: item.other, required: true,
      })) }, ...fields.filter((item) => item.other).map((item) => ui.input({
        key: `${item.id}.other`, aria: `Answer to ${item.prompt}`, placeholder: "Type an answer",
        text: item.draft.text, cursor: item.draft.cursor,
      }))),
      ui.button({ key: "decline", text: "Decline question", variant: "quiet", size: "sm" }));
  }
  const { details, tool, label, input } = request;
  const command = details?.input?.command ?? details?.command;
  return ui.tool({
    key, name: tool?.toLowerCase(), title: clean(tool ?? label),
    ...(typeof command === "string" ? { target: clean(command), targetKind: "command" } : {}),
    status: !outcome ? "ask" : outcome === "once" ? "done" : "cancelled",
    approved: outcome === "cancelled" ? undefined : outcome,
    confirm: "card", collapsible: true, collapsed: Boolean(outcome),
    ask: { always: false, allow: input === "required" ? "Send answer" : "Allow once" },
  },
  ui.code({ key: "details", lang: "json", text: clean(JSON.stringify(details ?? {}, null, 2)) }),
  !outcome && input && ui.editor({ key: "answer", variant: "field", maxLines: 4, lang: "json",
    placeholder: input === "optional" ? "JSON response (optional)" : "JSON response",
    aria: "JSON response", text: draft.text, cursor: draft.cursor,
  }));
}

export async function openChat({ title, agent, submit, reply, stop }) {
  const session = await connect({ app: "tp", features: ["edit", "send"], exitHooks: false });
  if (!session) return null;
  const kinds = ["col", "row", "text", "md", "code", "message", "tool", "questions", "input", "editor", "button", "spinner"];
  if (!session.caps.features.includes("dock") || !kinds.every((kind) => session.caps.kinds.includes(kind))) {
    await session.close();
    return null;
  }

  const transcript = [], cards = new Map(), draft = new Draft();
  let surface, repaint, response, focused = composerId, lastFocus;
  let state = "starting", canStop = false, error = "", closing = false;

  const sendable = () => state === "idle" || state === "working";
  const append = (view) => {
    response = undefined;
    transcript.push(view);
    schedule();
  };

  function draw() {
    surface.render({
      main: transcript.map((view) => typeof view === "function" ? view() : view),
      dock: [
        ui.col({ key: "composer", composerPart: "composer", gap: "xs" },
          ui.row({ key: "state", composerPart: "bar", justify: "between", gap: "sm" },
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

  function schedule() {
    if (closing) return;
    repaint ??= setTimeout(() => {
      repaint = undefined;
      draw();
    }, 16);
  }

  function send(text, clear) {
    if (!text.trim()) return;
    if (!sendable()) throw new Error(states[state]);
    submit(text);
    if (clear) draft.replace(0, draft.text.length, "");
  }

  function submitAnswers(handle, card, values) {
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

  function updateField(id, apply) {
    if (id === composerId) { apply(draft); return; }
    const match = /^main\.request-(\d+)\.(answer|questions\.(q\d+)\.other)$/.exec(id);
    const card = cards.get(match?.[1]);
    if (!card) return;
    const field = card.fields.find((item) => item.id === match[3]);
    if (field) {
      const before = field.draft.text;
      apply(field.draft);
      if (field.draft.text !== before) card.answers[field.id] = field.draft.text;
    } else if (match[2] === "answer") apply(card.draft);
  }

  function handleEvent(event) {
    const { id, ev, act, item, value } = event;
    if (id === composerId) {
      if (ev === "send") send(event.text, false);
      if (ev === "action" && act === "send") send(draft.text, true);
      if (ev === "action" && act === "stop" && canStop) stop();
    }
    if (ev === "focus") updateField(id, () => { focused = id; });
    if (ev === "edit") updateField(id, (field) => field.edit(event));
    const match = /^main\.request-(\d+)(?:\.(questions|decline))?$/.exec(id);
    const card = cards.get(match?.[1]);
    if (!card) return;
    const [, handle, part] = match;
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
      card.answers[item] = value;
    }
    if (ev === "action" && act === "submit") submitAnswers(handle, card, { ...value, ...card.answers });
    if (index >= 0 && ["back", "next", "skip"].includes(act)) {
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
        append(() => ui.message({ key: message.key, chatPart: "reply", author: agent }, ui.md({ text: message.text })));
        response = message;
      }
      response.text += clean(text);
      schedule();
    },
    command(text) { append(ui.code({ key: `command-${transcript.length}`, lang: "sh", text: clean(text) })); },
    prompt(text) {
      append(ui.message({ key: `prompt-${transcript.length}`, chatPart: "prompt", side: "end" }, ui.md({ text: clean(text) })));
    },
    notice(text, tone = "muted") {
      append(ui.text({ key: `notice-${transcript.length}`, chatPart: "notice", text: clean(text), tone }));
    },
    turnEnded() { response = undefined; },
    ask(handle, request) {
      const card = { request, key: `request-${handle}`, fields: questionFields(request.questions),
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
        const paneState = { starting: "working", exited: "idle", error: "idle" }[next] ?? next;
        process.stdout.write(`\x1b]7501;state=${paneState}\x1b\\`);
      }
      state = next;
      canStop = interruptible;
      schedule();
    },
    async listen() {
      for await (const input of session) {
        if (closing) break;
        if (surface.closed || input.event?.ev === "error") throw new Error(input.event?.msg || "Tern closed the chat");
        try {
          error = "";
          if (input.type === "event") handleEvent(input.event);
          else if (input.key.ctrl && input.key.name === "c" && canStop) stop();
          else if (input.key.name === "enter" && !input.key.shift && focused === composerId) send(draft.text, true);
          else updateField(focused, (field) => field.key(input.key));
        } catch (failure) {
          error = clean(failure.message);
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
