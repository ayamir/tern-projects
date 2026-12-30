// Inbox items: events the ticker leaves for the coordinator, one file each.
import { readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { readText, readJson, writeJson, writeAtomic, splitFront, now, sha256 } from "./lib.ts";
import { parseToml, tomlLine } from "./toml.ts";
import { validPrUrl } from "./pr.ts";
import type { Project } from "./project.ts";

// An inbox item file (inbox/<id>.md): TOML front matter and an optional body.
export interface InboxItem {
  id: string;
  kind: string;
  subject: string;
  created: string;
  summary: string;
  event: string;
  silent?: boolean;
  body: string;
}

const dir = (project: Project): string => project.path("inbox");

// The fields write() records; an item missing one is skipped like one that does not parse.
const fields = ["id", "kind", "subject", "created", "summary", "event"] as const;
const isFront = (front: Record<string, unknown>): front is Omit<InboxItem, "body"> =>
  fields.every((key) => typeof front[key] === "string") && (front.silent === undefined || typeof front.silent === "boolean");

function parse(text: string): InboxItem | null {
  const split = splitFront(text);
  if (!split) return null;
  let front: Record<string, unknown>;
  try { front = parseToml(split.front, "inbox item"); } catch { return null; }
  return isFront(front) ? { ...front, body: split.body.replace(/^\n+|\n+$/g, "") } : null;
}

/** File-name-safe form of a subject (a thread id, routine name, machine label). */
export function safeSubject(subject: unknown): string {
  const s = [...String(subject)].map((c) => (/[A-Za-z0-9-]/.test(c) ? c.toLowerCase() : "-")).slice(0, 40).join("").replace(/^-+|-+$/g, "");
  return s || "item";
}

export function hasKey(project: Project, kind: string, subject: string, key: string): boolean {
  if (!key) return false;
  const suffix = `-${kind}-${safeSubject(subject)}-${sha256(key)}.md`;
  for (const folder of [dir(project), join(dir(project), "done")]) {
    try {
      if (readdirSync(folder).some((name) => name.endsWith(suffix))) return true;
    } catch {}
  }
  return false;
}

export const completionKey = (reportHash: string): string => `completed:${reportHash}`;
export const matchesKey = (item: InboxItem, key: string): boolean => item.id.endsWith(`-${sha256(key)}`);

/**
 * Writes one item: `<UTC stamp>-<n>-<kind>-<subject>`, `n` from a counter
 * under the project lock. `event` is a fixed phrase from this program (nudges
 * are built from it, never from the summary); `body` holds the handoff details.
 */
export function write(project: Project, kind: string, subject: string, event: string, summary: unknown, body = "", key = "", { silent = false }: { silent?: boolean } = {}): string {
  return project.lock(() => {
    const suffix = `-${kind}-${safeSubject(subject)}${key ? `-${sha256(key)}` : ""}`;
    if (key) {
      for (const folder of [dir(project), join(dir(project), "done")]) {
        const found = readdirSync(folder).find((name) => name.endsWith(`${suffix}.md`));
        if (found) return found.slice(0, -3);
      }
    }
    const counter = project.path(".state", "inbox-counter.json");
    const n = (readJson<number>(counter, 0) ?? 0) + 1;
    writeJson(counter, n);
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    // The counter right after the stamp keeps ids in creation order within one second.
    const id = `${stamp}-${String(n).padStart(6, "0")}${suffix}`;
    const front = [
      tomlLine("id", id), tomlLine("kind", kind), tomlLine("subject", subject), tomlLine("created", now()),
      tomlLine("summary", String(summary).replace(/[\u0000-\u001f\u007f]/g, " ")), tomlLine("event", event),
      ...(silent ? [tomlLine("silent", true)] : []),
    ].join("\n");
    writeAtomic(join(dir(project), `${id}.md`), `+++\n${front}\n+++\n${body ? `\n${body.trimEnd()}\n` : ""}`, Boolean(key));
    return id;
  });
}

export function submitPr(project: Project, input: string, { note, authorFamily }: { note?: string; authorFamily?: string }) {
  const url = input.trim();
  const [, , , owner, repo, , number] = url.split("/");
  if (!validPrUrl(url) || Number(number) < 1) throw new Error("PR 地址格式为 https://github.com/<owner>/<repo>/pull/<num>");
  if (authorFamily !== undefined && !["codex", "claude", "gemini"].includes(authorFamily)) {
    throw new Error("--author-family 接受 codex、claude 或 gemini");
  }
  const kind = "external-pr", subject = `${owner}/${repo}#${Number(number)}`, event = "submitted for review";
  const body = [
    `PR: ${url}`, authorFamily && `author-family: ${authorFamily}`, note?.trim() && `交接说明\n${note.trim()}`,
  ].filter(Boolean).join("\n\n");
  const id = write(project, kind, subject, event, `${subject} ${event}`, body);
  return { id, kind, subject, event };
}

/** Unhandled items, oldest first (ids start with a UTC stamp). */
export function unhandled(project: Project): InboxItem[] {
  let names: string[] = [];
  try { names = readdirSync(dir(project)).filter((n) => n.endsWith(".md")); } catch {}
  return names.map((n) => parse(readText(join(dir(project), n)))).filter((item): item is InboxItem => Boolean(item)).sort((a, b) => a.id.localeCompare(b.id));
}

export const seen = (project: Project): Set<string> => new Set(readJson<string[]>(project.path(".state", "inbox-seen.json"), []) ?? []);

export const isTrackReadyKind = (kind: string): boolean => kind === "batch-ready" || kind === "stage-ready";

// Reading full context cannot consume these reminders before the ticker delivers them.
export const needsDeliveryReceipt = (kind: string): boolean => kind === "thread-completion" || kind === "external-pr" || isTrackReadyKind(kind);
export const stoppedWithoutReport = "stopped without report";

function needsNudge({ kind, event }: { kind: string; event: string }): boolean {
  if (kind === "routine") return ["due", "output", "uncertain", "config error"].includes(event);
  if (kind === "thread-state") return ["waiting on you", "report sync blocked", stoppedWithoutReport].includes(event);
  return needsDeliveryReceipt(kind) || kind === "routine-approval" || (kind === "cleanup" && event === "resource blocked");
}

export function pendingNudges(project: Project, quietThreads?: ReadonlySet<string>): InboxItem[] {
  const read = seen(project);
  return unhandled(project).filter((item) => {
    // Already recorded reminders stay readable after opting in, without waking the coordinator.
    if (quietThreads?.has(item.subject) && (item.kind === "thread-completion" || item.kind === "thread-state"
      && ["waiting on you", stoppedWithoutReport].includes(item.event))) return false;
    return item.silent !== true && !read.has(item.id) && needsNudge(item);
  });
}

/** Records items shown by `context` or a delivered completion reminder. */
export function markSeen(project: Project, ids: string[]): void {
  if (!ids.length) return;
  project.lock(() => {
    const live = new Set(unhandled(project).map((i) => i.id));
    const all = [...new Set([...seen(project), ...ids])].filter((id) => live.has(id));
    writeJson(project.path(".state", "inbox-seen.json"), all.sort());
  });
}

function validateId(id: string): void {
  if (!id || id.startsWith(".") || id.includes("..") || !/^[A-Za-z0-9._-]+$/.test(id)) throw new Error(`\`${id}\` is not an inbox item id`);
}

export function archivePassive(project: Project, subject?: string): number {
  const read = seen(project);
  const ids = unhandled(project)
    .filter((item) => (!subject || item.subject === subject)
      && (item.silent === true || (!needsNudge(item) && (Boolean(subject) || read.has(item.id)))))
    .map((item) => item.id);
  return ids.length ? done(project, ids) : 0;
}

/** Moves items to inbox/done/. Returns how many moved. */
export function done(project: Project, ids: string[], all = false): number {
  const list = all ? unhandled(project).map((i) => i.id) : ids;
  list.forEach(validateId);
  return project.lock(() => {
    let moved = 0;
    for (const id of list) {
      try { renameSync(join(dir(project), `${id}.md`), join(dir(project), "done", `${id}.md`)); moved++; }
      catch { console.error(`no unhandled item \`${id}\``); }
    }
    return moved;
  });
}

/** Deletes handled items older than `days`. */
export function pruneDone(project: Project, days: number): void {
  const d = join(dir(project), "done");
  let names: string[] = [];
  try { names = readdirSync(d); } catch { return; }
  for (const n of names) {
    if (/-(?:cleanup|thread-completion)-t-\d{4,}-[a-f0-9]{64}\.md$/.test(n)) continue;
    // A still-ready batch is discovered every tick, so its archived key must survive pruning.
    if (/^\d{8}T\d{6}Z-\d+-batch-ready-.*-[a-f0-9]{64}\.md$/.test(n)) continue;
    try { if (Date.now() - statSync(join(d, n)).mtimeMs > days * 86_400_000) rmSync(join(d, n)); } catch {}
  }
}

const NUDGE_SUBJECTS = 5;

/**
 * The nudge line, e.g. `[tp inbox] t-0040 PR merged, new report; t-0043
 * blocked on a permission`. Built from kinds, safe subjects and fixed event
 * phrases only, newest first; summaries may quote GitHub and are never used.
 */
export function nudgeText(items: Pick<InboxItem, "id" | "kind" | "subject" | "event">[]): string {
  const priority = (item: Pick<InboxItem, "kind">): number => item.kind === "external-pr" ? 1 : 0;
  const ordered = [...items].sort((a, b) => priority(b) - priority(a) || b.id.localeCompare(a.id));
  const parts: { who: string; events: string[] }[] = [];
  for (const item of ordered) {
    const subject = safeSubject(item.subject);
    const who = ["routine", "routine-approval"].includes(item.kind) ? `routine ${subject}`
      : item.kind === "outage" && subject !== "gh" ? `machine ${subject}`
      : ["session", "space"].includes(item.kind) ? "" : subject;
    const what = item.event || item.kind.replace(/-/g, " ");
    const part = parts.find((p) => p.who === who);
    if (!part) parts.push({ who, events: [what] });
    else if (!part.events.includes(what)) part.events.push(what);
  }
  const named = parts.slice(0, NUDGE_SUBJECTS).map((p) => `${p.who} ${p.events.join(", ")}`.trim());
  if (parts.length > NUDGE_SUBJECTS) named.push(`${parts.length - NUDGE_SUBJECTS} more`);
  return `[tp inbox] ${named.join("; ")}`;
}

export const hashIds = (ids: Iterable<string>): string => sha256([...ids].sort().join("\n"));
