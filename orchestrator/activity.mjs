import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { now, readJson, sha256, writeAtomic, writeJson } from "./lib.mjs";
import { threadRole } from "./thread-role.mjs";

const statePath = (project, id) => project.path("activity", `${id}.json`);
const read = (project, id) => readJson(statePath(project, id), { entries: [], pinned: false });

function save(project, id, record) {
  mkdirSync(project.path("activity"), { recursive: true });
  writeJson(statePath(project, id), record, true);
}

function compact(text, max) {
  const clean = text.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max).toWellFormed().trimEnd()}…`;
}

function reportExcerpt(text) {
  const sections = new Map();
  let section = "";
  let fence;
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
      sections.get(section).push(line.trim().replace(/^(?:[-*] |\d+\. )/, ""));
    }
  }
  for (const name of ["summary", "conclusion", "report", ""]) {
    const excerpt = compact(sections.get(name)?.join(" ") ?? "", 420);
    if (excerpt) return excerpt;
  }
  return "Open the source report for details.";
}

function present(project, thread, record, history = false) {
  const { entries, pinned, focus } = record;
  const latest = entries.find(({ kind }) => kind !== "question");
  const decision = entries.find(({ kind }) => kind === "question" || kind === "decision");
  return {
    id: thread.id, title: thread.title, role: threadRole(thread), status: thread.status, pinned, focus,
    updated: entries[0]?.at, count: entries.length,
    latest: latest && { kind: latest.kind, text: compact(latest.text, 220), at: latest.at },
    question: decision?.kind === "question" ? decision.text : undefined,
    ...(history && { entries: entries.map((entry) => ({
      ...entry, source: entry.kind === "report" ? reportPath(project, thread.id, entry.id) : undefined,
    })) }),
  };
}

export function list(project, threads) {
  const cards = [];
  for (const thread of threads) {
    const record = read(project, thread.id);
    if (record.pinned || record.entries.length) cards.push(present(project, thread, record));
  }
  return cards.sort((first, second) => Number(second.pinned) - Number(first.pinned)
    || (second.updated ?? "").localeCompare(first.updated ?? "")
    || first.id.localeCompare(second.id));
}

export const detail = (project, thread) => present(project, thread, read(project, thread.id), true);

const reportPath = (project, id, hash) => project.path("activity", id, `${hash}.md`);

export function capture(project, id, hash, text, at = now(), commit) {
  return project.lock(() => {
    const record = read(project, id);
    if (record.entries.some((entry) => entry.id === hash)) return;
    mkdirSync(project.path("activity", id), { recursive: true });
    writeAtomic(reportPath(project, id, hash), text, true);
    const entry = { id: hash, kind: "report", text: reportExcerpt(text), at, commit };
    const entries = [entry, ...record.entries].sort((first, second) => second.at.localeCompare(first.at));
    save(project, id, { ...record, entries });
  });
}

export function fileReports(project, items) {
  return items.filter(({ id, kind, subject, event }) =>
    kind === "thread-state" && event === "new report" && /^t-\d{4,}$/.test(subject)
    && read(project, subject).entries.some((entry) =>
      entry.kind === "report" && id.endsWith(`-${sha256(`report:${entry.id}`)}`)))
    .map(({ id }) => id);
}

export function note(project, thread, kind, text, requestId) {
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
      record.entries.unshift({ id, kind, text: clean, at: now() });
      save(project, thread.id, record);
    }
    return present(project, thread, record, true);
  });
}

export function pin(project, thread, pinned, focus) {
  const text = focus === undefined ? undefined : compact(focus, 240);
  if (focus !== undefined && !text) throw new Error("activity focus must be nonempty");
  return project.lock(() => {
    const record = read(project, thread.id);
    const updated = { ...record, pinned, focus: text ?? record.focus };
    if (pinned !== record.pinned || updated.focus !== record.focus) save(project, thread.id, updated);
    return present(project, thread, updated, true);
  });
}
