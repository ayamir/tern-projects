import type { Key } from "node:readline";
import type { DashboardProject } from "../orchestrator/dashboard.ts";
import type { QuotaSnapshot } from "../orchestrator/quota.ts";
import { clean, inlineText, span, wrapText } from "../orchestrator/frontends/tui-format.ts";
import { answerChoices, formHint, isForm, requestLabel, requestTitle } from "../orchestrator/frontends/tui-interaction.ts";
import type { AnswerFlags, PendingRequest } from "../orchestrator/frontends/tui-interaction.ts";
import { LineEditor, TerminalSession } from "../orchestrator/frontends/tui-terminal.ts";
import type { TerminalIO } from "../orchestrator/frontends/tui-terminal.ts";
import { dashboardProject, quotaSnapshot } from "./commands.ts";
import type { commands } from "./commands.ts";
import { boardFrame, boardLayout, dialogLayout, helpLines, inputLine, overlay, paintFrame, projectRows, sections, select, selection } from "./dashboard-format.ts";
import type { BoardRow, Selection } from "./dashboard-format.ts";

type TP = Pick<ReturnType<typeof commands>, "projects" | "board" | "quota" | "snapshot" | "activity" | "note" | "open" | "prompt" | "stop" | "done" | "answer">;
interface Choice { id: string; label: string; run: () => void }
interface Refresh { version: number; again: boolean }
type WorkspaceLookup = { slug: string | undefined } | { error: string };

export function workspaceLookup(pending: Promise<string | undefined>): Promise<WorkspaceLookup> {
  return pending.then(
    (slug) => ({ slug }),
    (error: unknown) => ({ error: "Workspace lookup failed. " + (error instanceof Error ? error.message : String(error)) }),
  );
}

type Dialog =
  | { kind: "choices"; title: string; description?: string; choices: Choice[]; position: Selection }
  | { kind: "detail"; title: string; lines: string[]; offset: number }
  | { kind: "input"; title: string; description?: string; editor: LineEditor; submit: (value: string) => Promise<string> };

const emptyRows = {
  Threads: "No threads.",
  Activity: "No activity yet.",
  Inbox: "Inbox is empty.",
  Quota: "No subscription quotas available.",
  Frontends: "No registered frontends.",
};

class Dashboard {
  readonly #tp: TP;
  readonly #terminal: TerminalSession;
  readonly #positions = sections.map(selection);
  #project: string | undefined;
  #projectLocked: boolean;
  #version = 0;
  #workspaceProject: WorkspaceLookup | undefined;
  #workspaceNotice: string | undefined;
  #board: DashboardProject | undefined;
  #quota: QuotaSnapshot | undefined;
  #boardError: string | undefined;
  #quotaError: string | undefined;
  #section = 0;
  #dialog: Dialog | undefined;
  #notice: string | undefined;
  #feedback: string | undefined;
  #lastFrame = "";
  #busy = false;
  #boardRead: Refresh | undefined;
  #quotaRead: Refresh | undefined;

  constructor(tp: TP, project: string | undefined, terminal: TerminalSession) {
    this.#tp = tp;
    this.#project = project;
    this.#projectLocked = project !== undefined;
    this.#terminal = terminal;
  }

  get #tab() { return sections[this.#section]; }
  get #position() { return this.#positions[this.#section]; }
  get #canRefresh() { return !this.#busy && !this.#dialog && !this.#terminal.closed; }

  locateProject(result: WorkspaceLookup): void {
    if (this.#projectLocked || this.#terminal.closed) return;
    this.#workspaceProject = result;
    this.refresh();
  }

  #selectProject(project: string | undefined): void {
    if (project === this.#project) return;
    this.#project = project;
    this.#version++;
    this.#board = undefined;
    this.#boardError = undefined;
    this.#positions.forEach((position) => Object.assign(position, { index: 0, offset: 0, id: undefined }));
  }

  refresh(force = false): void {
    if (!this.#canRefresh) return;
    const opening = this.#workspaceProject;
    if (opening) {
      this.#workspaceProject = undefined;
      if ("error" in opening) this.#workspaceNotice = opening.error;
      else if (opening.slug !== undefined) this.#selectProject(opening.slug);
      else this.#workspaceNotice = "Workspace is unlinked. Press p to switch projects.";
    }
    void this.#refreshBoard(force).catch((error) => this.#terminal.close(error));
    if (this.#tab === "Quota") void this.#refreshQuota(force).catch((error) => this.#terminal.close(error));
    if (opening) this.draw();
  }

  async #refreshBoard(force: boolean): Promise<void> {
    const version = this.#version;
    if (this.#boardRead?.version === version) {
      this.#boardRead.again ||= force;
      return;
    }
    const read = this.#boardRead = { version, again: false };
    const stillCurrent = () => this.#canRefresh && this.#version === version;
    try {
      const project = this.#project ?? (await this.#tp.projects())[0]?.slug;
      if (!stillCurrent()) return;
      const board = project ? dashboardProject(await this.#tp.board(project)) : undefined;
      if (!stillCurrent()) return;
      this.#selectProject(project);
      this.#board = board;
      this.#boardError = board?.error;
    } catch (error) {
      if (stillCurrent()) this.#boardError = (error as Error).message;
    } finally {
      if (this.#boardRead === read) {
        this.#boardRead = undefined;
        if (this.#canRefresh) this.draw();
        if (read.again && stillCurrent()) await this.#refreshBoard(false);
      }
    }
  }

  async #refreshQuota(force: boolean): Promise<void> {
    const version = this.#version;
    if (this.#quotaRead?.version === version) {
      this.#quotaRead.again ||= force;
      return;
    }
    const read = this.#quotaRead = { version, again: false };
    const stillCurrent = () => this.#canRefresh && this.#version === version;
    try {
      const quota = quotaSnapshot(await this.#tp.quota());
      if (stillCurrent()) {
        this.#quota = quota;
        this.#quotaError = undefined;
      }
    } catch (error) {
      if (stillCurrent()) this.#quotaError = (error as Error).message;
    } finally {
      if (this.#quotaRead === read) {
        this.#quotaRead = undefined;
        if (this.#canRefresh && this.#tab === "Quota") {
          this.draw();
          if (read.again && stillCurrent()) await this.#refreshQuota(false);
        }
      }
    }
  }

  draw(): void {
    const { columns, rows: height, closed } = this.#terminal;
    if (closed) return;
    const tab = this.#tab;
    const rows = projectRows(this.#board, tab, this.#quota);
    const empty = tab === "Quota" && !this.#quota && !this.#quotaError ? "Loading quotas…"
      : !this.#board && tab !== "Quota" ? this.#boardRead ? "Loading project…" : "No active TP project."
      : emptyRows[tab];
    const frame = boardFrame({
      project: this.#board?.name ?? this.#project ?? "Projects",
      status: this.#board?.status,
      section: tab, rows, position: this.#position,
      notice: this.#notice ?? this.#feedback ?? (tab === "Quota" ? this.#quotaError : this.#boardError) ?? this.#workspaceNotice
        ?? (tab === "Quota" ? undefined : this.#board?.warning),
      empty,
    }, columns, height);
    if (this.#dialog) this.#drawDialog(frame, columns, height, this.#dialog);
    const next = paintFrame(frame);
    if (next === this.#lastFrame) return;
    this.#lastFrame = next;
    this.#terminal.write(next);
  }

  #drawDialog(frame: string[], columns: number, height: number, dialog: Dialog): void {
    const { width, maxBody } = dialogLayout(columns, height);
    switch (dialog.kind) {
      case "detail": {
        const lines = dialog.lines.flatMap((line) => wrapText(clean(line), width - 3));
        dialog.offset = Math.max(0, Math.min(dialog.offset, lines.length - maxBody));
        overlay(frame, columns, height, dialog.title, lines.slice(dialog.offset, dialog.offset + maxBody).map((line) => ({ line: [span(line)] })),
          lines.length > maxBody ? "↑↓ Scroll   PgUp/Dn Page   Esc Back" : "Esc Back");
        break;
      }
      case "choices": {
        const lead = this.#dialogLead(dialog.description, maxBody - 1);
        const page = maxBody - lead.length;
        select(dialog.position, dialog.choices.map(({ id }) => id), page);
        const rows = dialog.choices.slice(dialog.position.offset, dialog.position.offset + page).map(({ label }, index) => {
          const active = dialog.position.index === dialog.position.offset + index;
          return { line: [span(active ? "▸ " : "  ", "accent"), span(inlineText(label))], selected: active };
        });
        overlay(frame, columns, height, dialog.title, [...lead, ...rows], "↑↓ Select   Enter Confirm   Esc Back");
        break;
      }
      case "input":
        overlay(frame, columns, height, dialog.title, [
          ...this.#dialogLead(dialog.description, maxBody - 1),
          { line: inputLine(dialog.editor, width - 3) },
        ], "Enter Submit   Esc Cancel");
    }
  }

  #dialogLead(description: string | undefined, max: number) {
    if (max <= 0) return [];
    return [description, this.#notice].filter((line): line is string => Boolean(line)).slice(-max)
      .map((line) => ({ line: [span(inlineText(line), "muted")] }));
  }

  key(text: string, key: Key): void {
    if (key.name === "escape") {
      if (!this.#dialog) this.#terminal.close();
      else {
        this.#dialog = undefined;
        this.#notice = undefined;
        this.refresh(true);
        this.draw();
      }
      return;
    }
    if (text === "q" && !key.meta && !key.ctrl && key.name !== "paste" && this.#dialog?.kind !== "input") return this.#terminal.close();
    if (this.#busy) return;
    if (this.#dialog) {
      this.#dialogKey(this.#dialog, text, key);
      this.draw();
      return;
    }
    if (key.ctrl || key.meta || key.name === "paste") return;

    this.#feedback = this.#notice = this.#workspaceNotice = undefined;
    const rows = projectRows(this.#board, this.#tab, this.#quota);
    const { page } = boardLayout(this.#terminal.rows);
    const step = movement(key, text, page);
    select(this.#position, rows.map(({ id }) => id), page, step);
    if (key.name === "tab" || /^[1-5]$/.test(text)) {
      this.#section = key.name === "tab" ? (this.#section + sections.length + (key.shift ? -1 : 1)) % sections.length : Number(text) - 1;
      if (this.#tab === "Quota") this.refresh();
    } else if (text === "p") this.#pickProject();
    else if (text === "r") this.refresh(true);
    else if (text === "?") this.#detail("Keyboard shortcuts", helpLines);
    else {
      const row = rows[this.#position.index];
      if (this.#project && row && !step) this.#rowKey(this.#project, row, text, key);
    }
    this.draw();
  }

  #dialogKey(dialog: Dialog, text: string, key: Key): void {
    const enter = key.name === "return" || key.name === "enter";
    const { maxBody } = dialogLayout(this.#terminal.columns, this.#terminal.rows);
    switch (dialog.kind) {
      case "detail":
        dialog.offset += movement(key, text, maxBody);
        break;
      case "choices": {
        if (key.name === "paste" || key.meta || key.ctrl) return;
        const page = maxBody - this.#dialogLead(dialog.description, maxBody - 1).length;
        select(dialog.position, dialog.choices.map(({ id }) => id), page, movement(key, text, page));
        if (enter) dialog.choices[dialog.position.index]?.run();
        break;
      }
      case "input":
        if (enter) {
          this.#act(async () => {
            const feedback = await dialog.submit(dialog.editor.value);
            if (this.#dialog === dialog) this.#dialog = undefined;
            this.#feedback = feedback;
          });
        } else if (dialog.editor.edit(text, key)) this.#notice = undefined;
    }
  }

  #act(action: () => Promise<void>): void {
    this.#busy = true;
    this.#notice = undefined;
    void (async () => {
      try { await action(); }
      catch (error) { this.#notice = (error as Error).message; }
      finally {
        this.#busy = false;
        this.refresh(true);
        this.draw();
      }
    })().catch((error) => this.#terminal.close(error));
  }

  #pickProject(): void {
    this.#act(async () => {
      const projects = await this.#tp.projects();
      if (!projects.length) throw new Error("No active TP projects.");
      const choices = projects.map(({ slug, name, status }) => ({
        id: slug, label: `${name} · ${slug} · ${status}`,
        run: () => {
          this.#dialog = undefined;
          this.#projectLocked = true;
          this.#workspaceProject = undefined;
          this.#workspaceNotice = undefined;
          this.#selectProject(slug);
          this.refresh(true);
        },
      }));
      this.#choices("Switch project", choices, undefined, this.#project);
    });
  }

  #rowKey(project: string, row: BoardRow, text: string, key: Key): void {
    const tab = this.#tab;
    const enter = key.name === "return" || key.name === "enter";
    if (text === "i" || (enter && tab !== "Threads")) {
      const lines = row.detail;
      if (tab === "Activity") this.#act(async () => {
        const { entries } = await this.#tp.activity(project, row.id);
        this.#detail(row.title, entries?.length ? entries.flatMap(({ at, kind, text }) => [at + " · " + kind, text, ""]) : lines);
      });
      else this.#detail(row.title, lines);
    } else if (tab === "Threads") {
      if (enter) this.#act(async () => {
        const { view } = await this.#tp.open(project, row.id);
        if (!view) throw new Error("This owner has no attachable launch");
        this.#terminal.close();
      });
      else if (text === "a" && row.requests?.length) this.#approve(project, row);
      else if (text === "s" && (row.state === "working" || row.state === "blocked")) this.#act(async () => {
        await this.#tp.stop(project, row.id);
        this.#feedback = "Interrupt requested.";
      });
      else if (text === "n") this.#act(async () => {
        const { launchId } = await this.#tp.snapshot(project, row.id);
        if (!launchId) throw new Error("This owner has no independent launch");
        this.#input("Prompt · " + row.id, async (value) => "Prompt " + (await this.#tp.prompt(project, row.id, value, launchId)).state);
      });
    } else if (tab === "Inbox" && text === "d") this.#act(async () => {
      const { count } = await this.#tp.done(project, row.id);
      if (count && this.#board) this.#board.inbox = this.#board.inbox.filter(({ id }) => id !== row.id);
      this.#feedback = count ? "Inbox item marked read." : "Inbox item is no longer pending.";
    });
    else if (tab === "Activity" && text === "n") this.#input("Note · " + row.id, async (value) => {
      await this.#tp.note(project, row.id, value);
      return "Note saved.";
    });
  }

  #approve(project: string, row: BoardRow): void {
    this.#act(async () => {
      const { launchId, interactions } = await this.#tp.snapshot(project, row.id);
      const ids = new Set(row.requests?.map(({ id }) => id));
      const pending = interactions.filter(({ id }) => ids.has(id));
      if (!launchId || !pending.length) throw new Error("No pending request remains for this owner");
      const choose = (request: PendingRequest) => {
        const submit = async (flags: AnswerFlags) => "Interaction " + (await this.#tp.answer(project, row.id, request.id, flags, launchId)).state;
        const answer = (flags: AnswerFlags) => this.#act(async () => {
          this.#feedback = await submit(flags);
          this.#dialog = undefined;
        });
        const choices = answerChoices(request).map(({ label, flags }, index) => ({
          id: String(index), label: (index + 1) + ". " + label, run: () => answer(flags),
        }));
        if (!choices.length && isForm(request)) choices.push(
          { id: "form", label: "Enter answer…", run: () => this.#input("Answer · " + row.id, (text) => submit({ text }), formHint(request)) },
          { id: "decline", label: "Decline", run: () => answer({ option: "decline" }) },
        );
        if (!choices.length) throw new Error("This approval offers no choices");
        this.#choices(requestLabel(request) + " · " + row.id, choices, requestTitle(request));
      };
      if (pending.length === 1) choose(pending[0]);
      else this.#choices("Pending requests · " + row.id, pending.map((request) => ({
        id: request.id, label: requestLabel(request) + " · " + requestTitle(request), run: () => {
          try { choose(request); }
          catch (error) { this.#notice = (error as Error).message; }
        },
      })));
    });
  }

  #choices(title: string, choices: Choice[], description?: string, selected?: string): void {
    this.#dialog = { kind: "choices", title, choices, description, position: { ...selection(), id: selected } };
  }

  #detail(title: string, lines: string[]): void {
    this.#dialog = { kind: "detail", title, lines, offset: 0 };
  }

  #input(title: string, submit: (value: string) => Promise<string>, description?: string): void {
    this.#dialog = { kind: "input", title, editor: new LineEditor(), submit, description };
  }
}

function movement(key: Key, text: string, page: number): number {
  if (key.name === "up" || text === "k") return -1;
  if (key.name === "down" || text === "j") return 1;
  if (key.name === "pageup") return -page;
  if (key.name === "pagedown") return page;
  return 0;
}

export async function runDashboard(tp: TP, project: string | undefined, io: TerminalIO, workspaceProject?: Promise<string | undefined>): Promise<void> {
  const terminal = new TerminalSession(io, true);
  const board = new Dashboard(tp, project, terminal);
  let timer: NodeJS.Timeout | undefined;
  try {
    terminal.start({ key: (text, key) => board.key(text, key), resize: () => board.draw() });
    if (workspaceProject) {
      void workspaceLookup(workspaceProject).then((result) => board.locateProject(result)).catch((error) => terminal.close(error));
    }
    board.refresh();
    board.draw();
    timer = setInterval(() => board.refresh(), 2_000);
    await terminal.done;
  } finally {
    clearInterval(timer);
    terminal.close();
  }
}
