import type { DashboardProject } from "../orchestrator/dashboard.ts";
import type { QuotaSnapshot } from "../orchestrator/quota.ts";
import type { ThreadRole } from "../orchestrator/types.ts";
import { clean, clipLine, displayWidth, graphemes, graphemeWidth, inlineText, lineWidth, paint, span, stateStyle } from "../orchestrator/frontends/tui-format.ts";
import type { Style, StyledLine } from "../orchestrator/frontends/tui-format.ts";
import type { PendingRequest } from "../orchestrator/frontends/tui-interaction.ts";
import { clearScreen, cursorAt } from "../orchestrator/frontends/tui-terminal.ts";
import type { LineEditor } from "../orchestrator/frontends/tui-terminal.ts";

export const sections = ["Threads", "Activity", "Inbox", "Quota", "Frontends"] as const;
export type Section = typeof sections[number];

export interface BoardRow {
  id: string;
  title: string;
  summary: StyledLine;
  detail: string[];
  state?: string;
  requests?: PendingRequest[];
}

const roles: Record<ThreadRole | "coordinator", Style> = { worker: "accent", reviewer: "violet", researcher: "good", triager: "warning", coordinator: "violet" };
const dot = span(" · ", "border");
const field = (value: string, style?: Style) => span(inlineText(value), style);

export function projectRows(project: DashboardProject | undefined, section: Section, quota: QuotaSnapshot | undefined): BoardRow[] {
  if (section === "Quota") return quotaRows(quota);
  if (!project || project.error) return [];
  switch (section) {
    case "Threads": {
      const rows: BoardRow[] = [];
      const owner = (id: string, title: string, state: string, role: ThreadRole | "coordinator", launch: DashboardProject["threads"][number] | NonNullable<DashboardProject["coordinator"]>, facts: string[]) => {
        const requests = launch.interactions ?? [];
        rows.push({
          id, title, state, requests,
          summary: [field(id, "bold"), span("  "), field("[" + state + "]", stateStyle(state)),
            ...(requests.length ? [span("  "), span("! " + requests.length + " pending", "warning")] : []),
            span("  "), field(role, roles[role]), ...facts.flatMap((fact) => [dot, field(fact, "muted")]),
            ...(id === "coordinator" ? [] : [span("  "), field(title)])],
          detail: [
            [id, ...(id === role ? [] : [role]), state, launch.profile, ...facts].filter(Boolean).join(" · "),
            ...("progress" in launch && launch.progress?.activity ? [launch.progress.activity] : []),
            ...("group" in launch && launch.group !== state ? [launch.group] : []),
            ...("pr" in launch && launch.pr ? [launch.pr.url] : []),
            ...("reviewedPr" in launch && launch.reviewedPr ? [launch.reviewedPr.url] : []),
            ...(launch.error ? [launch.error] : []),
            ...(launch.views ?? []).map(({ frontendId, kind, viewId }) => [frontendId, kind, viewId].join(" · ")),
            ...requests.map(({ kind, id, title, message }) => `${kind === "permission" ? "Approval" : "Question"} ${id} · ${title ?? message ?? "Waiting for input"}`),
          ],
        });
      };
      if (project.coordinator) owner("coordinator", "Coordinator", project.coordinator.state, "coordinator", project.coordinator, []);
      for (const thread of [...project.threads, ...project.resolvedThreads ?? []]) {
        const facts: string[] = [];
        if (thread.progress) facts.push(thread.progress.percent + "%");
        const pr = thread.pr ?? thread.reviewedPr;
        if (pr) facts.push([`${thread.pr ? "PR" : "Review"} #${pr.url.split("/").at(-1)}`, pr.state?.toLowerCase(), pr.review?.toLowerCase().replaceAll("_", " ")].filter(Boolean).join(" "));
        owner(thread.id, thread.title, thread.group === "resolved" ? "resolved" : thread.state, thread.role, thread, facts);
      }
      return rows;
    }
    case "Activity": {
      const cards = project.activity.map(({ id, title, role, pinned, question, latest, count, updated }) => ({
        id, title,
        summary: [field(id, "bold"), dot, field(role, roles[role]), dot,
          ...(pinned ? [span("Pinned", "accent"), dot] : []),
          ...(question ? [span("Question", "warning"), dot] : []), field(question ?? latest?.text ?? title)],
        detail: [[count + " entries", updated].filter(Boolean).join(" · "), question ?? latest?.text ?? title],
      }));
      const seen = new Set(cards.map(({ id }) => id));
      for (const { id, title, role } of project.threads) if (!seen.has(id)) cards.push({
        id, title, summary: [field(id, "bold"), dot, field(role, roles[role]), dot, field(title)], detail: ["No activity yet."],
      });
      return cards;
    }
    case "Inbox":
      return project.inbox.map(({ id, summary, body }) => ({
        id, title: summary, summary: [field(summary)], detail: [id, body].filter(Boolean),
      }));
    case "Frontends":
      return [
        ...(project.frontends ?? []).map(({ id, adapter, available, version, operations, reason, nativeChat, nativeChatError }) => ({
          id, title: id,
          summary: [field(id, "bold"), dot, field([adapter, version].filter(Boolean).join(" ")), dot,
            span(available ? "available" : "offline", available ? "good" : "warning"), dot, field(available ? operations.join(", ") : reason ?? "Unavailable", "muted")],
          detail: [available ? operations.join(", ") : reason, nativeChat?.join(", "), nativeChatError].filter((line): line is string => Boolean(line)),
        })),
        ...(project.viewErrors ?? []).map(({ adapter, frontendId, endpointKey, message }, index) => ({
          id: "error-" + index, title: frontendId ?? adapter,
          summary: [span("! ", "warning"), field(frontendId ?? adapter), dot, field(message, "warning")],
          detail: [endpointKey, message].filter((line): line is string => Boolean(line)),
        })),
      ];
  }
}

function compactResetTime(stamp: string): string {
  const date = new Date(stamp), now = new Date();
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  const time = pad(date.getHours()) + ":" + pad(date.getMinutes());
  const sameYear = date.getFullYear() === now.getFullYear();
  if (sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()) return time;
  return (sameYear ? "" : date.getFullYear() + "-") + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) + " " + time;
}

function quotaRows(quota: QuotaSnapshot | undefined): BoardRow[] {
  if (!quota) return [];
  const rows: BoardRow[] = [];
  const add = (id: string, title: string, value: string, style: Style, detail: string[]) => {
    rows.push({ id, title, summary: [field(title, "bold"), dot, field(value, style)], detail });
  };
  for (const source of quota.sources) {
    if (source.error) add(source.id, source.id, source.error, "warning", [source.error]);
    for (const [index, account] of source.subscriptions.entries()) {
      const id = source.id + "-" + index;
      const name = [account.name ?? account.provider, account.plan].filter(Boolean).join(" · ");
      if (!account.windows.length) add(id, name, account.error ?? "No quota windows", account.error ? "warning" : "muted", [source.id]);
      for (const [window, { name: label, remaining, unlimited, resetsAt }] of account.windows.entries()) {
        const reset = resetsAt ? compactResetTime(resetsAt) : "";
        const value = (unlimited ? "Unlimited" : remaining + "% left") + (reset ? " · Resets " + reset : "");
        add(id + "-" + window, name + " · " + label, value,
          unlimited || remaining > 20 ? "good" : "warning", [source.id, resetsAt ? "Resets " + resetsAt : ""].filter(Boolean));
      }
    }
  }
  return rows;
}

export interface Selection { index: number; offset: number; id?: string }
export const selection = (): Selection => ({ index: 0, offset: 0 });

export function select(position: Selection, ids: string[], page: number, step = 0): void {
  const current = position.id === undefined ? -1 : ids.indexOf(position.id);
  position.index = Math.max(0, Math.min((current >= 0 ? current : position.index) + step, ids.length - 1));
  position.id = ids[position.index];
  const offset = Math.abs(step) === page ? position.offset + step : position.offset;
  position.offset = Math.max(0, Math.min(offset, ids.length - page, position.index));
  if (position.index >= position.offset + page) position.offset = position.index - page + 1;
}

const keys: Record<Section, string> = {
  Threads: "Enter Open   a Answer   s Stop   n Prompt   i Details",
  Activity: "n Note   Enter/i Details",
  Inbox: "d Mark read   Enter/i Details",
  Quota: "Enter/i Details",
  Frontends: "Enter/i Details",
};
export const helpLines = [
  "↑↓ or j/k   Select",
  "PgUp/PgDn   Page",
  "Tab/Shift+Tab or 1–5   Change tab",
  "p   Switch project",
  "Enter   Open conversation or details",
  "i   Show details",
  "a   Answer a pending request in Threads",
  "s   Stop the active turn in Threads",
  "n   Send a prompt in Threads or add a note in Activity",
  "d   Mark the selected Inbox item read",
  "r   Refresh now",
  "Esc   Close the dialog or dashboard   q   Quit",
];

export function boardLayout(height: number) {
  const preview = height >= 17 ? Math.min(4, Math.floor(height / 5)) : 0;
  return { preview, page: Math.max(1, height - 9 - (preview ? preview + 1 : 0)) };
}

function border(width: number, left: string, right: string, label = ""): string {
  const title = label ? "─ " + label + " " : "";
  return paint([span(left + title + "─".repeat(Math.max(0, width - displayWidth(title) - 2)) + right, "border")]);
}

function framed(line: StyledLine, width: number, selected = false): string {
  const area = width - 2;
  const fit = clipLine(line, area);
  return paint([span("│", "border")])
    + paint([...fit, span(" ".repeat(area - lineWidth(fit)))], selected)
    + paint([span("│", "border")]);
}

interface BoardFrame {
  project: string;
  status?: string;
  section: Section;
  rows: BoardRow[];
  position: Selection;
  notice?: string;
  empty: string;
}
export function boardFrame(view: BoardFrame, columns: number, height: number): string[] {
  if (columns < 18 || height < 10) return ["TP Projects   Esc/q Close", view.project]
    .slice(0, height).map((line) => paint(clipLine([field(line)], columns)));
  const { preview, page } = boardLayout(height);
  const { section, rows, position } = view;
  select(position, rows.map(({ id }) => id), page);
  const tabs = sections.flatMap((label) => [span(" " + label + " ", section === label ? "tab" : "muted"), span(" ")]);
  const out = [
    border(columns, "╭", "╮", "TP Projects"),
    framed([span(" "), field(view.project, "accent"), ...(view.status ? [dot, field(view.status, stateStyle(view.status))] : []), dot, span("p Project", "muted")], columns),
    framed(lineWidth(tabs) <= columns - 2 ? tabs : [span(" " + section + " ", "tab"), span("  Tab / 1–5", "muted")], columns),
    border(columns, "├", "┤"),
  ];
  const visible = rows.slice(position.offset, position.offset + page);
  for (let index = 0; index < page; index++) {
    const row = visible[index];
    const active = Boolean(row && position.offset + index === position.index);
    out.push(framed(row ? [span(active ? " ▸ " : "   ", "accent"), ...row.summary]
      : index === 0 ? [span(" "), field(view.empty, "muted")] : [], columns, active));
  }
  if (preview) {
    const row = rows[position.index];
    out.push(border(columns, "├", "┤"));
    const lines = row ? [row.title, ...row.detail.flatMap((line) => clean(line).split("\n"))] : [];
    for (let index = 0; index < preview; index++) {
      out.push(framed([span(" "), field(lines[index] ?? "", index === 0 ? "bold" : "muted")], columns));
    }
  }
  out.push(border(columns, "├", "┤"));
  const count = rows.length ? `${position.index + 1}/${rows.length}` : "";
  out.push(framed([span(" "), ...(count ? [span(count, "accent")] : []),
    ...(count && view.notice ? [dot] : []), field(view.notice ?? "", "warning")], columns));
  out.push(framed([span(" " + keys[section], "accent")], columns));
  out.push(framed([span(" ↑↓/jk  PgUp/Dn  Tab/1–5  p Project  r Refresh  ? Help  Esc/q Close", "muted")], columns));
  out.push(border(columns, "╰", "╯"));
  return out;
}

export function dialogLayout(columns: number, height: number) {
  const width = Math.min(76, columns - 4);
  return { width, maxBody: Math.max(1, height - 6) };
}

export function overlay(frame: string[], columns: number, height: number, title: string,
  body: { line: StyledLine; selected?: boolean }[], hints: string): void {
  if (columns < 18 || height < 10) return;
  const { width, maxBody } = dialogLayout(columns, height);
  const panel = [
    border(width, "╭", "╮"),
    framed([span(" "), field(title, "accent")], width),
    ...body.slice(0, maxBody).map(({ line, selected }) => framed([span(" "), ...line], width, selected)),
    framed([span(" "), field(hints, "muted")], width),
    border(width, "╰", "╯"),
  ];
  const top = Math.floor((height - panel.length) / 2);
  const left = " ".repeat(Math.floor((columns - width) / 2));
  for (const [index, line] of panel.entries()) frame[top + index] = left + line;
}

export function inputLine(editor: LineEditor, area: number): StyledLine {
  const after = editor.value.slice(editor.cursor);
  const caret = graphemes(after).containing(0)?.segment ?? " ";
  const lead = [...graphemes(editor.value.slice(0, editor.cursor))];
  let space = Math.max(0, area - 2 - graphemeWidth(caret));
  let before = "";
  for (let index = lead.length - 1; index >= 0; index--) {
    const { segment } = lead[index];
    space -= graphemeWidth(segment);
    if (space < 0) break;
    before = segment + before;
  }
  return [span("> ", "accent"), span(before), span(caret, "caret"), span(after.slice(caret.length))];
}

export const paintFrame = (frame: string[]) => clearScreen + frame.map((line, index) => cursorAt(index) + line).join("");
