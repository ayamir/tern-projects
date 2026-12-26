// Thread records as the runtime reads and saves them.
import { join } from "node:path";
import { host, now, readJson, readText, secondsSince, writeJson } from "../../core/lib.ts";
import { record as account } from "../../core/ledger.ts";
import { Project } from "../../core/project.ts";
import * as launches from "../launches.ts";
import * as worktree from "../../core/worktree.ts";
import { assertDirectory, file, homeReportPath, isOpen, metadata } from "../../core/thread.ts";
import type { LaunchConfig, LaunchRecord, ThreadRecord } from "../../core/types.ts";

export { GROUPS, homeReportPath, isDeferred, isOpen, list, load, nextLines } from "../../core/thread.ts";

// The Worker's current report while the thread is open, otherwise the archived copy.
export function reportText(project: Project, thread: ThreadRecord): string {
  let current = "";
  try { if (isOpen(thread) && thread.directory) current = readText(join(metadata(thread), "report.md")); } catch {}
  return current || readText(homeReportPath(project, thread.id));
}

export const liveStates = ["starting", "working", "blocked", "idle"];

export function save(project: Project, thread: ThreadRecord, changes: Partial<ThreadRecord> = {}): ThreadRecord {
  const next: ThreadRecord = { ...thread, ...changes, updated: now() };
  writeJson(file(project, thread.id, "json"), next, true);
  return next;
}

export function verify(thread: ThreadRecord): string {
  if (thread.working_copy) {
    if (thread.cwd !== thread.working_copy.path || thread.working_copy.owner !== thread.id) throw new Error("worktree record does not match its thread");
    worktree.verify(host, thread.working_copy);
  }
  assertDirectory(thread.cwd);
  if (!worktree.sameDirIdentity(thread.directory, worktree.dirIdentity(thread.cwd))) throw new Error(`thread directory changed: ${thread.cwd}`);
  return thread.cwd;
}

export const launchConfig = (project: Project, launch: LaunchRecord | null | undefined): LaunchConfig | null | undefined => launch && readJson<LaunchConfig>(join(launches.location(project, launch), "launch.json"));

export function idleFor(thread: ThreadRecord, at?: number): number {
  const since = [thread.last_state_change, thread.last_report_change, thread.created].filter(Boolean).sort().at(-1);
  return secondsSince(since, at);
}

// Counts one more round of work on a thread that already ran, and enters it in the ledger.
export function rework(project: Project, thread: ThreadRecord, reason: "prompt" | "restart" | "recheck"): ThreadRecord {
  const round = (thread.rework_count ?? 0) + 1;
  account(project, "thread.reworked", { round, profile: thread.profile ?? "codex", model: thread.agent_settings?.model ?? null, reason }, { threadId: thread.id, launchId: thread.launch?.id });
  return save(project, thread, { rework_count: round });
}
