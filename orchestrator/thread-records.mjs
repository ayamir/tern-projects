// Read-only thread records and board rows. Execution state is supplied by the caller,
// so project views need no frontend or execution backend.
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { readJson, readText } from "./lib.mjs";

export const idPattern = /^t-\d{4,}$/;
export const pathExists = (path) => lstatSync(path, { throwIfNoEntry: false });
export const file = (project, id, extension) => project.path("threads", `${id}.${extension}`);
export const homeReportPath = (project, id) => file(project, id, "md");
export const isOpen = (thread) => thread.status !== "resolved";
export const isDeferred = (thread) => thread.status === "deferred";

export function list(project) {
  return readdirSync(project.path("threads")).filter((name) => idPattern.test(name.replace(/\.json$/, "")) && name.endsWith(".json"))
    .map((name) => readJson(project.path("threads", name))).sort((first, second) => first.id.localeCompare(second.id, "en", { numeric: true }));
}

export function load(project, id) {
  if (!idPattern.test(id ?? "")) throw new Error("expected a thread ID such as t-0001");
  const thread = readJson(file(project, id, "json"));
  if (!thread) throw new Error(`no thread ${id}`);
  return thread;
}

export function assertDirectory(path) {
  if (!pathExists(path)?.isDirectory() || realpathSync(path) !== path) throw new Error(`directory is missing or replaced: ${path}`);
}

export function metadata(thread) {
  assertDirectory(thread.thread_dir);
  return thread.thread_dir;
}

export const GROUPS = {
  "waiting-on-you": "Waiting on you", "ready-for-review": "Ready for review", landing: "Landing", working: "Working", idle: "Idle",
  deferred: "Deferred", resolved: "Resolved",
};

// Execution state without an observer is unknown, as when the frontend cannot be reached.
export const unobserved = (launch) => (launch ? { state: "unknown" } : { state: "unstarted" });

export function row(project, thread, observe = unobserved) {
  if (isDeferred(thread)) return { ...thread, live: { state: "deferred" }, group: "deferred", next: [] };
  const live = thread.status === "resolved" ? { state: "resolved" } : observe(thread.launch);
  let progress;
  try { if (thread.directory && isOpen(thread)) progress = readJson(join(metadata(thread), "progress.json")); } catch {}
  const current = live.state;
  let group = "idle";
  if (!isOpen(thread)) group = "resolved";
  else if (thread.status === "failed" || thread.sync_error || ["unknown", "uncertain", "error", "blocked"].includes(current)
      || (!["starting", "working", "idle"].includes(current) && !thread.report_hash && thread.status !== "starting")
      || (progress?.activity === "Waiting for you" && current !== "working")) group = "waiting-on-you";
  else if (thread.pr_state === "OPEN" && thread.pr_review === "APPROVED") group = "landing";
  else if (["working", "starting"].includes(current) || thread.status === "starting") group = "working";
  else if (thread.report_hash && (thread.report_hash !== thread.acked_report_hash || thread.pr_state === "OPEN")) group = "ready-for-review";
  return { ...thread, live, progress, group, next: nextLines(project, thread.id) };
}

export function nextLines(project, id) {
  let inside = false;
  const lines = [];
  for (const line of readText(homeReportPath(project, id)).split("\n")) {
    if (line.startsWith("#")) inside = line.trim() === "## Next";
    else if (inside && line.trim()) lines.push(line.trim().replace(/^(?:[-*] |\d+\. )/, ""));
  }
  return lines.concat(readText(file(project, id, "next.md")).split("\n").map((line) => line.trim()).filter(Boolean));
}
