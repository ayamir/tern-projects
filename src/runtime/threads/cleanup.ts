// tp thread resolve and cleanup: archives a thread and reclaims its resources.
import { now, readText } from "../../core/lib.ts";
import { Project } from "../../core/project.ts";
import * as launches from "../launches.ts";
import { homeReportPath, isOpen, load } from "../../core/thread.ts";
import { normalizeOrigin, prLine, reduce, reviewedPrLine, view } from "../../core/pr.ts";
import * as inbox from "../../core/inbox.ts";
import { worktreeDisposal } from "../../core/worktree/disposal.ts";
import { lifecycleStdio } from "../../core/lock.ts";
import { checkRetention, reclaimScratch, reclamation, worktreeResidue } from "../../core/reclamation.ts";
import { problem } from "../../core/reclamation/directory.ts";
import { assertAgentExited } from "../launch-exit.ts";
import type { AfterRunClose } from "../launches.ts";
import type { CleanupOutcome, ThreadRecord } from "../../core/types.ts";
import { elapsed, record } from "../../core/ledger.ts";
import { threadRole } from "../../core/roles.ts";
import { reportText, save, verify } from "./record.ts";
import { captureReport, sync } from "./report.ts";

function checkClosed(project: Project, thread: ThreadRecord): void {
  if (isOpen(thread)) throw new Error("the thread is open; resolve the thread before cleanup");
  if (!thread.archived_at) throw new Error("report and library archival is unconfirmed");
  if (thread.launch) assertAgentExited(project, thread.launch);
}

// All resources share the closure and retention gates; each reports failures independently.
function once(check: () => void): () => void {
  let result: { error?: string } | undefined;
  return () => {
    if (!result) {
      try { check(); result = {}; }
      catch (error) { result = { error: problem(error) }; }
    }
    if (result.error) throw new Error(result.error);
  };
}

interface CleanupOptions {
  ignoreKeep?: boolean;
  inventory?: ReturnType<typeof reclamation>;
}

export function cleanup(project: Project, id: string, preview = false, { ignoreKeep, inventory }: CleanupOptions = {}): CleanupOutcome {
  return project.lock(() => {
    const thread = load(project, id);
    if (isOpen(thread) && !preview) throw new Error("resolve the thread before cleanup");
    const safety = inventory ?? reclamation(project);
    const present = inventory && worktreeResidue(thread);
    const closed = once(() => checkClosed(project, thread));
    const authorize = once(() => {
      closed();
      checkRetention(thread, ignoreKeep);
    });

    const { scratch: _scratch, ...previousWorktree } = thread.cleanup ?? {};
    let outcome: CleanupOutcome = Object.keys(previousWorktree).length ? previousWorktree : { retained: true, reason: "no managed Git worktree" };
    const copy = thread.working_copy;
    if (copy && !outcome.gone) {
      try {
        closed();
        if (copy.phase !== "ready") throw new Error("Git worktree registration is unconfirmed");
        const stdio = lifecycleStdio();
        outcome = worktreeDisposal({ action: "check-resolved", w: copy, dependencies: [] }, { stdio });
        if (!outcome.gone && !outcome.blocked) {
          verify(thread);
          authorize();
          outcome = worktreeDisposal({ action: preview ? "preview-resolved" : "remove-resolved", w: copy,
            dependencies: safety.worktreeDependencies(id), estimate: Boolean(inventory) }, { stdio });
        }
      } catch (error) { outcome = { blocked: problem(error) }; }
    }
    outcome.scratch = reclaimScratch(project, id, preview, (path) => {
      authorize();
      safety.checkDirectoryReferences(path);
    });

    const { scratch } = outcome;
    const residual = present || scratch.bytes !== undefined || scratch.error || scratch.blocked;
    if (!preview && (!inventory || residual)) {
      if (JSON.stringify(outcome) !== JSON.stringify(thread.cleanup)) save(project, thread, { cleanup: outcome });
      const reasons = new Set([outcome.blocked ?? outcome.error, scratch.blocked ?? scratch.error]);
      for (const reason of reasons) if (reason) inbox.write(project, "cleanup", id, "resource blocked", `${id}: ${reason}`, "", `cleanup:${reason}`);
    }
    return outcome;
  }, { root: true, readOnly: preview });
}

interface LivePr { url: string; state: string }

// A merge is usually followed by resolve before the ticker polls again, so ask GitHub now, outside
// the project lock. Anything that goes wrong leaves the answer unknown and never stops a resolution.
function livePr(project: Project, id: string, gh: typeof view): LivePr | undefined {
  try {
    const thread = load(project, id);
    if (!isOpen(thread) || thread.pr_state === "MERGED" || thread.pr_state === "CLOSED") return;
    const url = thread.pr || prLine(reportText(project, thread)).url;
    if (!url || !thread.branch || !normalizeOrigin(thread.origin)) return;
    // The report is the agent's text, so its PR passes the same ownership check as the ticker's.
    const state = reduce(gh(url, thread.origin, "state,headRefName,headRepository,headRepositoryOwner"), thread.branch, thread.origin).summary?.state;
    if (state && ["OPEN", "CLOSED", "MERGED"].includes(state)) return { url, state };
  } catch { /* Offline, or gh cannot say. */ }
}

// The locked part of resolve. Callers that hold the project lock clean up after releasing it.
export function markResolved(project: Project, id: string, reason = "manual", afterRunClose?: AfterRunClose, live?: LivePr): ThreadRecord {
  return project.lock(() => {
    let thread = load(project, id);
    if (isOpen(thread)) {
      if (thread.directory) thread = sync(project, thread, false, true);
      launches.close(project, thread.launch, { withAttachments: true }, afterRunClose);
      if (thread.directory) thread = sync(project, thread, true, true);
      thread = captureReport(project, thread);
      // A PR the ticker has not followed yet is known only from the report.
      const report = readText(homeReportPath(project, id));
      // MERGED is final, so a cache that says so outranks an answer asked for before the lock.
      const seen = live && thread.pr_state !== "MERGED" && live.url === (thread.pr || prLine(report).url) ? live : undefined;
      thread = save(project, thread, {
        status: "resolved", archived_at: now(), resolved_reason: reason,
        ...(seen && { pr: seen.url, pr_state: seen.state }),
        ...(seen?.state === "MERGED" && { merged_at: thread.merged_at || now() }),
      });
      record(project, "thread.resolved", {
        role: threadRole(thread), profile: thread.profile ?? "codex", model: thread.agent_settings?.model ?? null,
        totalDurationMs: elapsed(thread.created, thread.archived_at), reworkCount: thread.rework_count ?? 0,
        // A cached OPEN with nothing newer cannot say whether the PR has merged since.
        prMerged: thread.pr_state === "MERGED" ? true : seen || thread.pr_state === "CLOSED" ? false : null,
        pr: thread.pr || prLine(report).url, reviews: thread.reviews || thread.reviewed_pr?.url || reviewedPrLine(report).url,
      }, { threadId: id, launchId: thread.launch?.id });
    } else if (thread.launch) {
      // Explicit resolve can retry view cleanup after archival, including when an endpoint was offline.
      afterRunClose?.(project, thread.launch, { withAttachments: true });
    }
    inbox.archivePassive(project, id);
    if (thread.quiet !== true && thread.resolved_reason !== "manual") {
      inbox.write(project, "thread-state", id, "resolved", `${id} ${thread.title} was resolved (${thread.resolved_reason})`,
        "", `resolved:${id}`);
    }
    return thread;
  });
}

export function resolveThread(project: Project, id: string, reason = "manual", afterRunClose?: AfterRunClose, gh = view): ThreadRecord {
  markResolved(project, id, reason, afterRunClose, livePr(project, id, gh));
  cleanup(project, id);
  return load(project, id);
}
