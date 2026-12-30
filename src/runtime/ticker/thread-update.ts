// One thread per tick: syncs its report, reports state changes, and resolves merged or idle work.
import { now, secondsSince } from "../../core/lib.ts";
import type { Project } from "../../core/project.ts";
import type { ProjectSettings } from "../../core/settings.ts";
import { live as liveOf, runPath } from "../runs.ts";
import { deliveries } from "../prompt-queue.ts";
import { boardGroup, isResearchWithoutPr, row as threadRow, type Progress } from "../../core/thread.ts";
import { threadRole } from "../../core/roles.ts";
import * as threads from "../threads.ts";
import * as inbox from "../../core/inbox.ts";
import * as activity from "../../core/activity.ts";
import type { LiveState, ThreadRecord } from "../../core/types.ts";
import { followOwnPr, followReviewedPr, followups, otherPrs } from "./pull-requests.ts";

const states = new Set(["starting", "working", "blocked", "uncertain"]);

// Reports a pending stop once nothing is expected to wake the thread, or drops one that no longer holds.
function settleStop(project: Project, thread: ThreadRecord, { unreported, live, state, progress, grace, at }:
  { unreported: boolean; live: LiveState; state: string; progress: Progress | null | undefined; grace: number; at: number }): ThreadRecord {
  const { launch, sequence, since, report } = thread.pending_stop!;
  // Liveness could not be checked: neither report nor forget it.
  if (state === "uncertain") return thread;
  if (!unreported || launch !== thread.launch?.id || report !== thread.report_hash) return threads.save(project, thread, { pending_stop: undefined });
  let timedOut = "";
  // Only a live process can be woken: an exit is reported at once.
  if (state === "idle") {
    const sent = deliveries(runPath(project, launch), { write: false });
    // Input delivered after the declaration supersedes it, even in a turn that no tick saw.
    const waiting = progress?.waiting_launch === launch && !sent.some(({ accepted_at }) => accepted_at! > progress.at)
      ? progress.waiting_until : undefined;
    if (waiting) {
      if (at < Date.parse(waiting)) return thread;
      timedOut = `Waiting: declared until ${waiting}; timed out`;
    } else {
      // A turn that no tick saw restarts the grace period.
      const idleSince = Math.max(Date.parse(since), ...sent.map(({ completed }) => Date.parse(completed?.at ?? "") || 0));
      // With no grace, a turn that ended after this tick began must not be held.
      if (grace && at - idleSince < grace * 1000) return thread;
    }
  }
  const recent = progress?.activity || activity.detail(project, thread).latest?.text || "not reported";
  const body = [`State: ${state}`, `Progress: ${progress ? `${progress.percent}%` : "not reported"}`, `Last activity: ${recent}`,
    timedOut, live.error && `Error: ${live.error}`].filter(Boolean).join("\n");
  inbox.write(project, "thread-state", thread.id, inbox.stoppedWithoutReport, `${thread.id} ${thread.title}: ${inbox.stoppedWithoutReport}`, body, `stopped:${sequence}`);
  return threads.save(project, thread, { pending_stop: undefined });
}

export function updateThread(project: Project, thread: ThreadRecord, { pollPrs, settings, at, started, active }: { pollPrs: boolean; settings: ProjectSettings; at: number; started: string; active: boolean }): void {
  // Observe the end of the turn before syncing a report that may have been written during it.
  const live = liveOf(project, thread.launch);
  if (thread.status === "open") {
    try {
      thread = threads.sync(project, thread);
      if (thread.sync_error) thread = threads.save(project, thread, { sync_error: "" });
    }
    catch (error) {
      inbox.write(project, "thread-state", thread.id, "report sync blocked", (error as Error).message, "", `sync:${(error as Error).message}`);
      if (thread.sync_error !== (error as Error).message) threads.save(project, thread, { sync_error: (error as Error).message });
      return;
    }
  }
  thread = threads.captureReport(project, thread);
  const row = threadRow(project, thread, () => live);
  const state = live.turn_error ? "error" : live.state;
  if (["idle", "exited"].includes(state)) thread = threads.recordVerdict(project, thread);
  const launchId = thread.launch?.id;
  const lastLaunchId = thread.last_state_launch;
  const newLaunch = launchId !== undefined && launchId !== lastLaunchId
    && (lastLaunchId !== undefined || thread.last_state === undefined || thread.last_state === "unstarted");
  const stateChanged = thread.last_state !== state || thread.last_group !== row.group;
  const idleGroup = state === "exited" ? boardGroup(thread, { state: "idle" }, row.progress) : row.group;
  const completed = thread.status === "open" && ["idle", "exited"].includes(state)
    && ["ready-for-review", "landing", "idle"].includes(row.group)
    && Boolean(thread.report_hash && thread.activity_report_hash === thread.report_hash
      && thread.acked_report_hash !== thread.report_hash && thread.quiet_report_hash !== thread.report_hash
      && !inbox.hasKey(project, "thread-completion", thread.id, inbox.completionKey(thread.report_hash)));
  const quietCompleted = Boolean(thread.report_hash && thread.quiet_report_hash === thread.report_hash && row.progress?.percent === 100);
  // Halted with nothing delivered. "gone" is a runner that died without recording an exit.
  const unreported = thread.quiet !== true && thread.status === "open" && threadRole(thread) !== "triager" && !completed && !quietCompleted
    && ["idle", "exited", "gone"].includes(state) && ["idle", "ready-for-review"].includes(idleGroup);
  if (stateChanged || newLaunch) {
    const change = (thread.state_sequence ?? 0) + 1;
    const sameStop = state === "exited" && !newLaunch && thread.last_state === "idle"
      && ["idle", "ready-for-review"].includes(thread.last_group ?? "");
    // Any non-quiet worker/reviewer becoming idle or exiting without delivering a new report
    // (including a resumed ready-for-review thread that stopped mid-rework) must wake the dispatcher.
    const stopped = launchId !== undefined && unreported && state !== "gone"
      && (newLaunch || sameStop || thread.last_state === "working" || thread.last_state === "starting");
    if (stopped) {
      const sequence = sameStop ? thread.pending_stop?.sequence ?? thread.state_sequence ?? 0 : change;
      thread = threads.save(project, thread, { pending_stop: { launch: launchId, sequence, since: new Date(at).toISOString(), report: thread.report_hash } });
    } else if (thread.quiet !== true && (stateChanged || live.turn_error)
      && ["waiting-on-you", "landing"].includes(row.group)) {
      const reason = row.group === "waiting-on-you" && (live.error || thread.error);
      inbox.write(project, "thread-state", thread.id, row.group === "landing" ? "landing" : "waiting on you",
        `${thread.id} ${thread.title}: ${state}${reason ? ` · ${reason}` : ""}`, "", `state:${change}`);
    }
    thread = threads.save(project, thread, { last_state: state, last_group: row.group, last_state_launch: launchId, state_sequence: change, last_state_change: now() });
  } else if (launchId !== thread.last_state_launch) {
    // Seed older records without replaying the notification for their last observed state.
    thread = threads.save(project, thread, { last_state_launch: launchId });
  }
  if (thread.pending_stop) thread = settleStop(project, thread, { unreported, live, state, progress: row.progress, grace: settings.idle_grace_seconds, at });
  // The idle group holds an unacked report only for a standing Triager, which still announces it.
  if (completed && thread.report_hash) {
    // Keep the report available for review without replaying its reminder when quiet is disabled.
    if (thread.quiet === true) thread = threads.save(project, thread, { quiet_report_hash: thread.report_hash });
    else inbox.write(project, "thread-completion", thread.id, "completed",
      `${thread.id} completed. Review threads/${thread.id}.md.`, "", inbox.completionKey(thread.report_hash));
  }
  let prUnknown = false;
  if (pollPrs) {
    for (const update of [
      (record: ThreadRecord) => followOwnPr(project, record, settings, active),
      (record: ThreadRecord) => followReviewedPr(project, record),
    ]) {
      try { thread = update(thread); }
      catch (error) {
        prUnknown = true;
        inbox.write(project, "pr", thread.id, "PR status unavailable", (error as Error).message, "", `pr-fail:${(error as Error).message}`);
      }
    }
    if (Boolean(thread.pr_unknown) !== prUnknown) thread = threads.save(project, thread, { pr_unknown: prUnknown });
  }
  const requested = thread.pr_followups?.length;
  if (active) thread = followups(project, thread);
  if (thread.pr_unknown || states.has(state) || row.group === "waiting-on-you" || requested || thread.status !== "open" || thread.research) return;
  if (threadRole(thread) === "triager" || isResearchWithoutPr(thread)) return;
  const ownMerged = thread.pr_state === "MERGED";
  const reviewedMerged = thread.reviewed_pr?.state === "MERGED" && (!thread.pr || ownMerged);
  const mergedAt = ownMerged ? thread.merged_at : reviewedMerged ? thread.reviewed_pr!.merged_at : "";
  if (mergedAt && thread.report_hash && (row.progress?.percent === 100 || secondsSince(mergedAt, at) >= 600)
      && !otherPrs(project, thread, thread.pr, thread.reviewed_pr?.url)) {
    threads.markResolved(project, thread.id, ownMerged ? "merged" : "reviewed PR merged");
  } else if (settings.auto_resolve_days && row.group === "idle" && thread.report_hash
      && Math.min(threads.idleFor(thread, at), secondsSince(started, at)) >= settings.auto_resolve_days * 86400) {
    threads.markResolved(project, thread.id, "auto");
  }
}
