// What a thread delivers: progress, Next actions, its report and library.
import { mkdirSync, readlinkSync, renameSync, symlinkSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { now, readText, sha256, sh, writeAtomic, writeJson } from "../../core/lib.ts";
import { Project } from "../../core/project.ts";
import { reviewedPrLine } from "../../core/pr.ts";
import { assertDirectory, file, homeReportPath, isOpen, list, load, metadata, pathExists } from "../../core/thread.ts";
import * as activity from "../../core/activity.ts";
import { inside, worktreeDisposal } from "../../core/worktree/disposal.ts";
import { lifecycleStdio } from "../../core/lock.ts";
import { threadRole } from "../../core/roles.ts";
import type { ThreadRecord } from "../../core/types.ts";
import { save, verify } from "./record.ts";

export function progress(project: Project, id: string, percent: string | undefined, activity: string | undefined): void {
  if (!/^\d{1,3}$/.test(percent ?? "") || Number(percent) > 100 || !activity?.trim() || activity.length > 160) {
    throw new Error("report needs --percent 0..100 and --activity");
  }
  // Workers report without the project lock, so check the format here.
  project.assertWritable();
  const thread = load(project, id);
  if (!isOpen(thread)) throw new Error("thread is resolved");
  verify(thread);
  writeJson(join(metadata(thread), "progress.json"), { percent: Number(percent), activity: activity.trim(), at: now() });
}

export function addNext(project: Project, id: string, line: string): void {
  project.lock(() => {
    load(project, id);
    if (!line.trim() || /[\r\n]/.test(line)) throw new Error("add one Next action at a time");
    const path = file(project, id, "next.md");
    writeAtomic(path, `${readText(path)}${line.trim()}\n`);
  });
}

function libraryArchivePath(project: Project, thread: ThreadRecord): string {
  const library = project.path("library");
  assertDirectory(library);
  const role = threadRole(thread);
  const review = role === "reviewer" || reviewedPrLine(readText(homeReportPath(project, thread.id))).url;
  const category = role === "triager" ? "Triage" : review ? "Review" : role === "researcher" ? "Research" : "Work";
  const directory = join(library, category);
  if (!pathExists(directory)) mkdirSync(directory);
  assertDirectory(directory);
  return join(directory, thread.id);
}

function moveLegacyArchive(project: Project, thread: ThreadRecord): string | undefined {
  const legacy = project.path("library", thread.id);
  const pending = project.path("library", `.${thread.id}.archive-link`);
  const entry = pathExists(legacy);
  const staged = pathExists(pending);
  if (!entry?.isDirectory() && !staged) return;

  const target = libraryArchivePath(project, thread);
  const link = relative(dirname(legacy), target);
  if (staged && (!staged.isSymbolicLink() || readlinkSync(pending) !== link)) {
    throw new Error(`pending Library link does not match destination: ${pending}`);
  }
  if (entry) {
    assertDirectory(legacy);
    if (pathExists(target)) throw new Error(`Library archive already exists: ${target}`);
    if (!staged) symlinkSync(link, pending, "dir");
    renameSync(legacy, target);
  }
  assertDirectory(target);
  renameSync(pending, legacy);
  return target;
}

export function organizeLibrary(project: Project): string[] {
  return project.lock(() => {
    const moved: string[] = [];
    for (const thread of list(project)) {
      const target = moveLegacyArchive(project, thread);
      if (target) moved.push(relative(project.dir, target));
    }
    return moved;
  });
}

// A managed worktree whose directory and Git registration are both confirmed absent. Anything
// else, including a different entry at its path, still has to pass verify().
function worktreeGone(thread: ThreadRecord): boolean {
  const copy = thread.working_copy;
  return copy?.phase === "ready" && thread.cwd === copy.path && copy.owner === thread.id
    && worktreeDisposal({ action: "check-resolved", w: copy, dependencies: [] }, { stdio: lifecycleStdio() }).gone === true;
}

// Project-managed thread_dir (<project>/agent/threads/<id>) lives outside thread.cwd, so
// resolving can archive from it even when thread.cwd is orphaned or unverifiable.
function managedThreadDir(project: Project, thread: ThreadRecord): boolean {
  if (!thread.thread_dir || thread.thread_dir !== project.agentPath("threads", thread.id)) return false;
  if (thread.cwd && inside(thread.thread_dir, thread.cwd) && !inside(project.dir, thread.cwd)) return false;
  for (const dir of [project.dir, project.agentPath(), project.agentPath("threads"), thread.thread_dir]) {
    assertDirectory(dir);
  }
  return true;
}

// `resolving` archives from thread_dir even after the managed worktree is gone or orphaned.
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
  if (final) {
    const library = join(location, "library");
    assertDirectory(library);
    const size = sh(["du", "-sk", library], undefined, undefined, { timeout: 5000 });
    if (!size.ok || !(Number(size.stdout.split(/\s+/)[0]) <= 50 * 1024)) throw new Error("library cannot be archived within 50 MiB");
    const unsupported = sh(["find", library, "!", "-type", "d", "!", "-type", "f", "-print", "-quit"], undefined, undefined, { timeout: 5000 });
    if (!unsupported.ok || unsupported.stdout) throw new Error("library contains a symlink or a non-regular file");
    const target = moveLegacyArchive(project, thread) ?? libraryArchivePath(project, thread);
    if (!pathExists(target)) mkdirSync(target);
    assertDirectory(target);
    const result = sh(["rsync", "-rt", "--", `${library}/`, `${target}/`], undefined, undefined, { timeout: 15_000 });
    if (!result.ok) throw new Error(`library copy failed: ${result.out}`);
  }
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
