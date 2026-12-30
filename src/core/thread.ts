// Read-only thread records and board rows. Execution state is supplied by the caller,
// so project views need no frontend or execution backend.
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { readJson, readText } from "./lib.ts";
import type { Owner } from "./types.ts";
import type { Project } from "./project.ts";
import { threadRole } from "./roles.ts";
import type { LaunchRecord, LiveState, ThreadRecord } from "./types.ts";

export type BoardGroup = "waiting-on-you" | "ready-for-review" | "landing" | "working" | "idle" | "deferred" | "resolved";

// <thread_dir>/progress.json, written by tp report.
export interface Progress {
  percent: number;
  activity: string;
  at: string;
  // tp report --waiting: a background wait, declared for this launch only.
  waiting_until?: string;
  waiting_launch?: string;
}

// A board row: the thread record with its observed state, group and Next lines.
export interface ThreadRow extends ThreadRecord {
  live: LiveState;
  progress?: Progress | null;
  group: BoardGroup;
  next: string[];
}

export type Observe = (launch: LaunchRecord | null | undefined, owner: Owner) => LiveState;

export const idPattern = /^t-\d{4,}$/;
export const pathExists = (path: string) => lstatSync(path, { throwIfNoEntry: false });
export const file = (project: Project, id: string, extension: string): string => project.path("threads", `${id}.${extension}`);
export const homeReportPath = (project: Project, id: string): string => file(project, id, "md");
export const isOpen = (thread: { status?: string }): boolean => thread.status !== "resolved";
export const isDeferred = (thread: { status?: string }): boolean => thread.status === "deferred";
export const isResearchWithoutPr = (thread: ThreadRecord): boolean => !thread.pr && threadRole(thread) === "researcher";

export function list(project: Project): ThreadRecord[] {
  assertDirectory(project.path("threads"));
  return readdirSync(project.path("threads")).filter((name) => idPattern.test(name.replace(/\.json$/, "")) && name.endsWith(".json"))
    .map((name) => readRecord(project, name.slice(0, -5))).sort((first, second) => first.id.localeCompare(second.id, "en", { numeric: true }));
}

export function load(project: Project, id: string | null | undefined): ThreadRecord {
  if (!idPattern.test(id ?? "")) throw new Error("expected a thread ID such as t-0001");
  assertDirectory(project.path("threads"));
  return readRecord(project, id!);
}

function readRecord(project: Project, id: string): ThreadRecord {
  const path = file(project, id, "json"), stat = pathExists(path);
  if (!stat) throw new Error(`no thread ${id}`);
  if (!stat.isFile()) throw new Error(`thread record is not a regular file: ${path}`);
  const thread = readJson<ThreadRecord>(path);
  if (thread?.id !== id) throw new Error(`thread record does not match ${id}`);
  return thread;
}

export function assertDirectory(path: string): void {
  if (!pathExists(path)?.isDirectory() || realpathSync(path) !== path) throw new Error(`directory is missing or replaced: ${path}`);
}

export function metadata(thread: { thread_dir: string }): string {
  assertDirectory(thread.thread_dir);
  return thread.thread_dir;
}

export const GROUPS: Record<BoardGroup, string> = {
  "waiting-on-you": "Waiting on you", "ready-for-review": "Ready for review", landing: "Landing", working: "Working", idle: "Idle",
  deferred: "Deferred", resolved: "Resolved",
};

// Execution state without an observer is unknown, as when the frontend cannot be reached.
export const unobserved = (launch: LaunchRecord | null | undefined): LiveState => (launch ? { state: "unknown" } : { state: "unstarted" });

export function readProgress(thread: ThreadRecord): Progress | null | undefined {
  try { if (thread.directory && isOpen(thread)) return readJson<Progress>(join(metadata(thread), "progress.json")); } catch {}
}

export function boardGroup(thread: ThreadRecord, live: LiveState, progress?: Progress | null): BoardGroup {
  if (isDeferred(thread)) return "deferred";
  if (!isOpen(thread)) return "resolved";
  const current = live.state;
  if (thread.status === "failed" || thread.sync_error || live.turn_error || ["unknown", "uncertain", "error", "blocked"].includes(current)
      || (!["starting", "working", "idle"].includes(current) && !thread.report_hash && thread.status !== "starting")
      || (progress?.activity === "Waiting for you" && current !== "working")) return "waiting-on-you";
  if (thread.pr_state === "OPEN" && thread.pr_review === "APPROVED") return "landing";
  if (["working", "starting"].includes(current) || thread.status === "starting") return "working";
  // A standing Triager's reports need no review; only its own open PR puts it there.
  const unreviewed = thread.report_hash !== thread.acked_report_hash && threadRole(thread) !== "triager";
  if (thread.report_hash && (unreviewed || thread.pr_state === "OPEN")) return "ready-for-review";
  return "idle";
}

export function row(project: Project, thread: ThreadRecord, observe: Observe = unobserved): ThreadRow {
  if (isDeferred(thread)) return { ...thread, live: { state: "deferred" }, group: "deferred", next: [] };
  const live: LiveState = thread.status === "resolved" ? { state: "resolved" } : observe(thread.launch, { kind: "thread", id: thread.id });
  const progress = readProgress(thread);
  return { ...thread, live, progress, group: boardGroup(thread, live, progress), next: nextLines(project, thread.id) };
}

export function reportNextLines(text: string): string[] {
  let inside = false;
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    if (line.startsWith("#")) inside = line.trim() === "## Next";
    else if (inside) lines.push(line);
  }
  return lines;
}

export function nextLines(project: Project, id: string): string[] {
  const lines = reportNextLines(readText(homeReportPath(project, id))).map((line) => line.trim()).filter(Boolean)
    .map((line) => line.replace(/^(?:[-*] |\d+\. )/, ""));
  return lines.concat(readText(file(project, id, "next.md")).split("\n").map((line) => line.trim()).filter(Boolean));
}
