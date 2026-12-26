// tp thread defer and recheck: a research thread set aside and verified later.
import { join } from "node:path";
import { git, host, now, readJson, readText, writeJson } from "../../core/lib.ts";
import { prefix, Project } from "../../core/project.ts";
import * as launches from "../launches.ts";
import * as runs from "../runs.ts";
import * as worktree from "../../core/worktree.ts";
import { homeReportPath, isDeferred, isOpen, load, metadata } from "../../core/thread.ts";
import * as inbox from "../../core/inbox.ts";
import type { AfterRunClose } from "../launches.ts";
import type { RuntimeRecord, ThreadRecord } from "../../core/types.ts";
import { launched, readyHints, settle } from "./launch.ts";
import { liveStates, rework, save, verify } from "./record.ts";
import { captureReport, sync } from "./report.ts";
import { reopenLaunch, restartIntent } from "./restart.ts";

// tp thread defer: the research record of a thread set aside for a later recheck.
export interface DeferOptions {
  github?: string;
  base?: string;
  reproduction?: string;
}

export function defer(project: Project, id: string, { github, base, reproduction }: DeferOptions = {}, afterRunClose?: AfterRunClose): ThreadRecord {
  return project.lock(() => {
    let thread = load(project, id);
    if (!isOpen(thread) || !thread.repo || thread.kind === "tab") throw new Error("defer needs an open thread with a Git worktree or checkout");
    const prior: NonNullable<ThreadRecord["research"]> = thread.research ?? {};
    const link = github?.trim() ?? prior.github;
    if (!link || !/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+(?:[/?#]\S*)?$/i.test(link)) {
      throw new Error("defer requires a GitHub repository, issue, or document URL via --github");
    }
    const steps = reproduction?.trim() ?? prior.reproduction;
    if (!steps) throw new Error("defer requires reproduction steps via --text or --text-file");
    if (Buffer.byteLength(steps) > 32 * 1024 || steps.includes("\0")) throw new Error("invalid reproduction steps");
    const baseline = base === undefined && prior.baseline ? prior.baseline : worktree.gitBaseline(host, thread.cwd, base ?? "HEAD");
    thread = sync(project, thread);
    if (!readText(homeReportPath(project, id)).trim()) throw new Error("write the research report before deferring the thread");
    thread = save(project, thread, { status: "deferred", research: { ...prior, github: link, baseline, reproduction: steps } });
    try {
      launches.close(project, thread.launch, { withAttachments: true }, afterRunClose);
      thread = captureReport(project, sync(project, thread));
      const result = save(project, thread, { recheck: undefined, acked_report_hash: thread.report_hash, error: "", sync_error: "" });
      const completions = inbox.unhandled(project).filter((item) => item.kind === "thread-completion" && item.subject === id);
      inbox.done(project, completions.map((item) => item.id));
      return result;
    } catch (error) {
      save(project, load(project, id), { error: (error as Error).message });
      throw error;
    }
  });
}

function checkoutRecheck(thread: ThreadRecord, commit: string): void {
  verify(thread);
  const head = worktree.gitBaseline(host, thread.cwd, "HEAD");
  if (git(thread.cwd, "--no-replace-objects", "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none")) {
    throw new Error("recheck needs a clean checkout; preserve local work before retrying");
  }
  if (head === commit) return;
  if (!thread.working_copy) throw new Error("move the shared checkout to the requested commit before rechecking");
  if (!git(thread.cwd, "--no-replace-objects", "for-each-ref", "--count=1", "--format=%(refname)", "--contains", head)) {
    throw new Error("preserve the current detached commit on a Git ref before rechecking");
  }
  git(thread.cwd, "--no-replace-objects", "switch", "--detach", "--no-overwrite-ignore", "--no-recurse-submodules", commit);
}

export async function recheck(project: Project, id: string, ref: string, fresh?: boolean, afterRunClose?: AfterRunClose): Promise<ThreadRecord> {
  const attempt = project.lock((): { thread: ThreadRecord; resuming?: boolean } => {
    let thread = load(project, id);
    if (!isOpen(thread) || !thread.research || project.status !== "active") throw new Error("recheck needs a deferred thread in an active project");
    const commit = worktree.gitBaseline(host, thread.repo, ref);
    const status = runs.live(project, thread.launch);
    if (!isDeferred(thread) && thread.recheck?.commit === commit && !fresh && liveStates.includes(status.state)) return { thread };
    // The same commit is rechecked again with --fresh, or after its launch failed (e.g. a resume error).
    if (!isDeferred(thread) && !(thread.recheck?.commit === commit && status.ended && (fresh || ["failed", "starting"].includes(thread.status) || status.state === "error"))) {
      throw new Error("defer the thread before starting another recheck");
    }
    if (thread.launch && !status.ended) throw new Error("could not confirm the previous agent stopped; retry thread defer");
    thread = captureReport(project, sync(project, thread));
    checkoutRecheck(thread, commit);
    writeJson(join(metadata(thread), "progress.json"), { percent: 0, activity: "Rechecking", at: now() });
    thread = save(project, thread, { status: "starting", recheck: { commit }, acked_report_hash: thread.report_hash });
    return { thread: rework(project, reopenLaunch(project, thread, status, { fresh, newRound: true, afterRunClose }), "recheck"), resuming: !fresh && Boolean(status.session) };
  });
  attempt.thread = settle(project, attempt.thread);
  const hints = { ...readyHints(project, id), fresh: `${prefix(project.root)} thread recheck ${project.slug} ${id} --ref ${ref} --fresh` };
  try { runs.ready(project, attempt.thread.launch!, hints); }
  catch (error) {
    // Only a session the client no longer knows falls back to a new one; any other failure, or a
    // session still opening when the wait ends, is reported and never replaced.
    const runtime = readJson<RuntimeRecord>(join(launches.location(project, attempt.thread.launch!), "runtime.json"));
    if (!attempt.resuming || (error as { pending?: unknown }).pending || !(runtime?.ended && runtime.resume_failed)) throw error;
    const next = project.lock(() => {
      const current = load(project, id);
      return current.status === "open" && current.launch?.id === attempt.thread.launch!.id ? restartIntent(project, id, true, {}, afterRunClose) : undefined;
    });
    return next ? launched(project, next) : load(project, id);
  }
  return attempt.thread;
}
