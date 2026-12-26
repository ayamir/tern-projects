// Prepares a thread's directory and brief, then records and starts its launch.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { host, readText, writeAtomic } from "../../core/lib.ts";
import { type ProfileSettings } from "../../core/config.ts";
import { INSTRUCTIONS_FILE, prefix, Project } from "../../core/project.ts";
import type { RepoEntry } from "../../core/settings.ts";
import * as launches from "../launches.ts";
import * as runs from "../runs.ts";
import * as worktree from "../../core/worktree.ts";
import { assertDirectory, file, isOpen, load, pathExists } from "../../core/thread.ts";
import { scratchPath } from "../../core/reclamation.ts";
import { promptFile, threadRole } from "../../core/roles.ts";
import type { FreshFrom, LaunchRecord, SessionConfig, ThreadRecord } from "../../core/types.ts";
import { save, verify } from "./record.ts";

interface LaunchOptions {
  program?: string;
  agentSettings: ProfileSettings;
  resume?: string;
  original?: SessionConfig | null;
  fresh_from?: FreshFrom;
  previous?: LaunchRecord | null;
  restart?: boolean;
  reconfigure?: boolean;
}

// Saves only what it recovers: the caller's record may carry a profile switch that is recorded
// with the new launch.
export function prepare(project: Project, thread: ThreadRecord, repos: RepoEntry[]): ThreadRecord {
  const recover = (changes: Partial<ThreadRecord>): ThreadRecord => {
    save(project, load(project, thread.id), changes);
    return { ...thread, ...changes };
  };
  let copy = thread.working_copy;
  if (copy?.phase === "planned") {
    if (!pathExists(copy.path) && !worktree.hasGitBranch(copy.source, copy.branch)) {
      const result = worktree.create(host, copy);
      if (!result.ok && !pathExists(copy.path)) throw new Error(`could not create Git worktree: ${result.out}`);
    }
    const identity = worktree.recover(host, copy, repos);
    copy = { ...copy, phase: "ready", identity };
    thread = recover({ working_copy: copy, directory: worktree.dirIdentity(copy.path) });
  }
  if (thread.kind === "tab" && !thread.directory) {
    mkdirSync(thread.cwd, { recursive: true });
    assertDirectory(thread.cwd);
    thread = recover({ directory: worktree.dirIdentity(thread.cwd) });
  }
  verify(thread);
  if (copy) worktree.unlockCreation(host, copy);
  return thread;
}

export function writeBrief(project: Project, thread: ThreadRecord, restart = false): string {
  verify(thread);
  const metadataRoot = dirname(thread.thread_dir);
  const scratch = scratchPath(project, thread.id);
  const library = join(thread.thread_dir, "library");
  for (const directory of [dirname(scratch), scratch, metadataRoot, thread.thread_dir, library]) {
    if (!pathExists(directory)) mkdirSync(directory);
    assertDirectory(directory);
  }
  const brief = join(thread.thread_dir, "brief.md");
  const report = join(thread.thread_dir, "report.md");
  const task = thread.recheck ? [
    `Verify the reported behavior at project commit \`${thread.recheck.commit}\`. Use the submodule revisions recorded by that commit if the reproduction depends on them.`,
    `GitHub research record: ${thread.research!.github}`,
    `Originally reproduced at \`${thread.research!.baseline}\`. Read the existing report for prior results.`,
    "In this round's report, record the tested commit, what you ran, the evidence, and whether the problem is fixed, still reproducible, or inconclusive. Keep this round focused on verification.",
    `### Reproduction\n\n${thread.research!.reproduction}`,
  ].join("\n\n") : readText(file(project, thread.id, "task.md")).trim();
  writeAtomic(brief, [
    `# ${project.displayName()} · ${thread.id}`,
    `## Task\n\n${task}`,
    ...(restart && !thread.recheck ? ["Read the existing report and inspect the branch before continuing."] : []),
    [
      "## Thread workspace",
      "",
      `- Working directory \`${thread.cwd}\``,
      ...(thread.repo && thread.repo !== thread.cwd && !thread.working_copy ? [`- Repository \`${thread.repo}\` (read-only)`] : []),
      ...(thread.branch ? [`- Use \`${thread.branch}\` as the head of this thread's PR.`] : []),
      `- Report \`${report}\``,
      `- Library \`${library}\``,
      `- Scratch \`${scratch}\``,
      ...(thread.working_copy ? [`- Worktree retention \`${join(thread.thread_dir, "cleanup.json")}\``] : []),
      `- Project uploads (read-only input) \`${project.path("uploads")}\``,
      `- Progress \`${prefix(project.root)} report --thread ${project.slug}/${thread.id} --percent N --activity '…'\`. After writing the final report, run this command with \`--percent 100\`.`,
    ].join("\n"),
    `Your role is ${threadRole(thread)}. Follow \`${promptFile(threadRole(thread))}\` and the project instructions in \`${project.path(INSTRUCTIONS_FILE)}\`.`,
    `Look up task-relevant facts through \`${project.path("memory", "MEMORY.md")}\`.`,
  ].join("\n\n") + "\n", true);
  return brief;
}

// Records a launch intent that settle() starts outside the lock. Frontends attach
// their own views afterwards.
export function startLaunch(project: Project, thread: ThreadRecord, { program, agentSettings, resume, original, fresh_from, previous, restart = false, reconfigure }: LaunchOptions): ThreadRecord {
  const record = (launch: LaunchRecord): void => { thread = save(project, thread, { launch, agent_settings: agentSettings }); };
  const brief = writeBrief(project, thread, restart);
  const { agent, ...options } = agentSettings;
  runs.dispatch(project, record, {
    binding: { thread: thread.id, request_id: thread.request_id ?? "", fingerprint: thread.fingerprint ?? "" },
    ...options,
    title: thread.id,
    prompt: thread.interactive
      ? `请阅读 ${JSON.stringify(brief)} 了解项目和测试环境。这是由用户手工驱动的会话，请等待用户发来任务。`
      : `Read ${JSON.stringify(brief)} and ${restart ? "continue" : "perform"} the task. Write your report to the specified location.`,
    cwd: thread.cwd, workingCopy: thread.working_copy, brief, resume, original, fresh_from, previous, profile: agent, profile_name: thread.profile ?? "codex", program,
    ...(reconfigure && { reconfigure }),
    previousLocation: (previous && launches.location(project, previous)) as string | undefined,
    recheckCommit: thread.recheck?.commit,
    additionalDirectories: [thread.thread_dir, scratchPath(project, thread.id)].filter((directory) => directory !== thread.cwd),
  });
  return save(project, thread, { error: "" });
}

export function settle(project: Project, thread: ThreadRecord): ThreadRecord {
  // A replayed request for a resolved thread returns it as recorded.
  if (!isOpen(thread)) return thread;
  runs.settle(project, thread.launch, () => load(project, thread.id), (current, change) => save(project, current, {
    ...change, ...(change.launch && current.status === "starting" && { status: "open" }),
  }), thread.id);
  return thread.launch ? load(project, thread.id) : thread;
}

// Starts a restarted launch outside the lock and waits for its session, so a session that could
// not be resumed (or an adapter that crashed) fails the restart with its reason.
export function launched(project: Project, thread: ThreadRecord): ThreadRecord {
  thread = settle(project, thread);
  if (thread.launch) runs.ready(project, thread.launch, readyHints(project, thread.id));
  return thread;
}

export const readyHints = (project: Project, id: string): { fresh: string; check: string } => ({
  fresh: `${prefix(project.root)} thread restart ${project.slug} ${id} --fresh`,
  check: `${prefix(project.root)} thread show ${project.slug} ${id}`,
});
