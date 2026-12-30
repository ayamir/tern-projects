import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { now, readJson, sha256, writeAtomic, writeJson } from "./lib.ts";
import type { Project } from "./project.ts";
import { threadRole } from "./roles.ts";
import type { ThreadRecord, ThreadRole } from "./types.ts";

export type ActivityKind = "report" | "question" | "decision" | "note" | string;

export interface ActivityEntry {
  id: string;
  kind: ActivityKind;
  text: string;
  at: string;
  commit?: string;
  pending_coordinator?: true;
}

// activity/<thread>.json
export interface ActivityRecord {
  entries: ActivityEntry[];
  pinned: boolean;
  focus?: string;
}

// An activity card (list) or a thread's full activity (detail, note, pin).
export interface ActivityCard {
  id: string;
  title: string;
  role: ThreadRole;
  status: string;
  pinned: boolean;
  focus?: string;
  updated?: string;
  count: number;
  latest?: { kind: ActivityKind; text: string; at: string };
  question?: string;
  entries?: (ActivityEntry & { source?: string })[];
}

type ActivityThread = Pick<ThreadRecord, "id" | "title" | "status" | "profile" | "reviews"> & { role?: unknown; reviewed_pr?: { url?: unknown } | null };

const statePath = (project: Project, id: string): string => project.path("activity", `${id}.json`);
const read = (project: Project, id: string): ActivityRecord => readJson<ActivityRecord>(statePath(project, id), { entries: [], pinned: false });

function save(project: Project, id: string, record: ActivityRecord): void {
  mkdirSync(project.path("activity"), { recursive: true });
  writeJson(statePath(project, id), record, true);
}

export function compact(text: string, max: number): string {
  const clean = text.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max).toWellFormed().trimEnd()}…`;
}

function reportExcerpt(text: string): string {
  const sections = new Map<string, string[]>();
  let section = "";
  let fence: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      continue;
    }
    if (fence || /^(?:PR|Reviewed-PR):/i.test(line)) continue;
    const heading = /^#{1,2}\s+(.+?)\s*$/.exec(line);
    if (heading) section = heading[1].toLowerCase();
    else {
      if (!sections.has(section)) sections.set(section, []);
      sections.get(section)!.push(line.trim().replace(/^(?:[-*] |\d+\. )/, ""));
    }
  }
  for (const name of ["summary", "conclusion", "report", ""]) {
    const excerpt = compact(sections.get(name)?.join(" ") ?? "", 420);
    if (excerpt) return excerpt;
  }
  return "Open the source report for details.";
}

function present(project: Project, thread: ActivityThread, record: ActivityRecord, history = false): ActivityCard {
  const { entries, pinned, focus } = record;
  const latest = entries.find(({ kind }) => kind !== "question");
  const decision = entries.find(({ kind }) => kind === "question" || kind === "decision");
  return {
    id: thread.id, title: thread.title, role: threadRole(thread), status: thread.status, pinned, focus,
    updated: entries[0]?.at, count: entries.length,
    latest: latest && { kind: latest.kind, text: compact(latest.text, 220), at: latest.at },
    question: decision?.kind === "question" ? decision.text : undefined,
    ...(history && { entries: entries.map(({ pending_coordinator, ...entry }) => ({
      ...entry, source: entry.kind === "report" ? reportPath(project, thread.id, entry.id) : undefined,
    })) }),
  };
}

export function list(project: Project, threads: ActivityThread[]): ActivityCard[] {
  const cards: ActivityCard[] = [];
  for (const thread of threads) {
    const record = read(project, thread.id);
    if (record.pinned || record.entries.length) cards.push(present(project, thread, record));
  }
  return cards.sort((first, second) => Number(second.pinned) - Number(first.pinned)
    || (second.updated ?? "").localeCompare(first.updated ?? "")
    || first.id.localeCompare(second.id));
}

export const detail = (project: Project, thread: ActivityThread): ActivityCard => present(project, thread, read(project, thread.id), true);

const reportPath = (project: Project, id: string, hash: string): string => project.path("activity", id, `${hash}.md`);

export function capture(project: Project, id: string, hash: string, text: string, at: string = now(), commit?: string): void {
  return project.lock(() => {
    const record = read(project, id);
    if (record.entries.some((entry) => entry.id === hash)) return;
    mkdirSync(project.path("activity", id), { recursive: true });
    writeAtomic(reportPath(project, id, hash), text, true);
    const entry: ActivityEntry = { id: hash, kind: "report", text: reportExcerpt(text), at, commit };
    const entries = [entry, ...record.entries].sort((first, second) => second.at.localeCompare(first.at));
    save(project, id, { ...record, entries });
  });
}

export function fileReports(project: Project, items: { id: string; kind?: unknown; subject?: unknown; event?: unknown }[]): string[] {
  return items.filter(({ id, kind, subject, event }) =>
    kind === "thread-state" && event === "new report" && /^t-\d{4,}$/.test(subject as string)
    && read(project, subject as string).entries.some((entry) =>
      entry.kind === "report" && id.endsWith(`-${sha256(`report:${entry.id}`)}`)))
    .map(({ id }) => id);
}

export function note(project: Project, thread: ActivityThread, kind: ActivityKind, text: string, requestId?: string, { fromCoordinator = false } = {}): ActivityCard {
  const clean = text.trim();
  if (!clean || clean.length > 4000 || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(clean.replace(/\r\n/g, "\n"))) {
    throw new Error("activity text must be nonempty and at most 4000 characters");
  }
  return project.lock(() => {
    const record = read(project, thread.id);
    const id = requestId ? `note-${sha256(requestId)}` : randomUUID();
    const prior = record.entries.find((entry) => entry.id === id);
    if (prior && (prior.kind !== kind || prior.text !== clean)) throw new Error("activity request ID already has different text");
    if (!prior) {
      const entry: ActivityEntry = { id, kind, text: clean, at: now() };
      if (kind === "question" && !fromCoordinator) entry.pending_coordinator = true;
      record.entries.unshift(entry);
      save(project, thread.id, record);
    }
    return present(project, thread, record, true);
  });
}

export function pendingQuestion(project: Project, thread: string): ActivityEntry | undefined {
  return read(project, thread).entries.findLast((entry) => entry.pending_coordinator);
}

export function questionDelivered(project: Project, thread: string, id: string): void {
  project.lock(() => {
    const record = read(project, thread);
    const entry = record.entries.find((item) => item.id === id);
    if (!entry?.pending_coordinator) return;
    delete entry.pending_coordinator;
    save(project, thread, record);
  });
}

export function pin(project: Project, thread: ActivityThread, pinned: boolean, focus?: string): ActivityCard {
  const text = focus === undefined ? undefined : compact(focus, 240);
  if (focus !== undefined && !text) throw new Error("activity focus must be nonempty");
  return project.lock(() => {
    const record = read(project, thread.id);
    const updated = { ...record, pinned, focus: text ?? record.focus };
    if (pinned !== record.pinned || updated.focus !== record.focus) save(project, thread.id, updated);
    return present(project, thread, updated, true);
  });
}
