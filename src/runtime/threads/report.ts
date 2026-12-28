// What a thread delivers: progress, Next actions, its report and library.
import { join } from "node:path";
import { now, readText, sha256, writeAtomic, writeJson } from "../../core/lib.ts";
import { Project } from "../../core/project.ts";
import { assertDirectory, file, homeReportPath, isOpen, load, metadata, pathExists } from "../../core/thread.ts";
import * as activity from "../../core/activity.ts";
import { inside, worktreeDisposal } from "../../core/worktree/disposal.ts";
import { lifecycleStdio } from "../../core/lock.ts";
import type { ThreadRecord } from "../../core/types.ts";
import { save, verify } from "./record.ts";

// `waiting` is how long, in seconds, the thread expects to sit idle until a background task wakes it.
export function progress(project: Project, id: string, percent: string | undefined, activity: string | undefined, waiting?: string): void {
  if (!/^\d{1,3}$/.test(percent ?? "") || Number(percent) > 100 || !activity?.trim() || activity.length > 160) {
    throw new Error("report needs --percent 0..100 and --activity");
  }
  if (waiting !== undefined && !(/^\d+$/.test(waiting) && Number(waiting) >= 1 && Number(waiting) <= 3600)) {
    throw new Error("--waiting-seconds takes 1..3600");
  }
  // Workers report without the project lock, so check the format here.
  project.assertWritable();
  const thread = load(project, id);
  if (!isOpen(thread)) throw new Error("thread is resolved");
  verify(thread);
  const at = now();
  writeJson(join(metadata(thread), "progress.json"), {
    percent: Number(percent), activity: activity.trim(), at,
    ...(waiting !== undefined && { waiting_until: new Date(Date.parse(at) + Number(waiting) * 1000).toISOString(), waiting_launch: thread.launch?.id }),
  });
}

export function addNext(project: Project, id: string, line: string): void {
  project.lock(() => {
    load(project, id);
    if (!line.trim() || /[\r\n]/.test(line)) throw new Error("add one Next action at a time");
    const path = file(project, id, "next.md");
    writeAtomic(path, `${readText(path)}${line.trim()}\n`);
  });
}

// A managed worktree whose directory and Git registration are both confirmed absent. Anything
// else, including a different entry at its path, still has to pass verify().
function worktreeGone(thread: ThreadRecord): boolean {
  const copy = thread.working_copy;
  return copy?.phase === "ready" && thread.cwd === copy.path && copy.owner === thread.id
    && worktreeDisposal({ action: "check-resolved", w: copy, dependencies: [] }, { stdio: lifecycleStdio() }).gone === true;
}

// The project's own thread_dir (<project>/threads/<id>) lives outside thread.cwd, so resolving can
// read the report from it even when thread.cwd is orphaned or unverifiable.
function managedThreadDir(project: Project, thread: ThreadRecord): boolean {
  if (!thread.thread_dir || thread.thread_dir !== project.path("threads", thread.id)) return false;
  if (thread.cwd && inside(thread.thread_dir, thread.cwd) && !inside(project.dir, thread.cwd)) return false;
  for (const dir of [project.dir, project.path("threads"), thread.thread_dir]) assertDirectory(dir);
  return true;
}

// `resolving` reads thread_dir even after the managed worktree is gone or orphaned.
export function sync(project: Project, thread: ThreadRecord, final = false, resolving = false): ThreadRecord {
  if (!thread.directory) return thread;
  if (!(resolving && (managedThreadDir(project, thread) || worktreeGone(thread)))) verify(thread);
  const location = metadata(thread);
  const report = join(location, "report.md");
  if (pathExists(report)?.isFile()) {
    const text = readText(report);
    const hash = sha256(text);
    if (hash !== thread.report_hash || !pathExists(homeReportPath(project, thread.id))) {
      writeAtomic(homeReportPath(project, thread.id), text, true);
      thread = save(project, thread, { report_hash: hash, last_report_change: now() });
    }
  } else if (final && pathExists(report)) throw new Error("report is not a regular file");
  return thread;
}

export function captureReport(project: Project, thread: ThreadRecord): ThreadRecord {
  if (!thread.report_hash || thread.activity_report_hash === thread.report_hash) return thread;
  const text = readText(homeReportPath(project, thread.id));
  if (!text || sha256(text) !== thread.report_hash) return thread;
  const commit = thread.recheck?.commit ?? thread.research?.last_checked ?? thread.research?.baseline;
  activity.capture(project, thread.id, thread.report_hash, text, thread.last_report_change || thread.archived_at, commit);
  return save(project, thread, {
    activity_report_hash: thread.report_hash,
    ...(commit && { research: { ...thread.research, last_checked: commit } }),
  });
}
