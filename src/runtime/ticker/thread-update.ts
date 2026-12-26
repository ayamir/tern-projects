// One thread per tick: syncs its report, reports state changes, and resolves merged or idle work.
import { now, secondsSince } from "../../core/lib.ts";
import type { Project } from "../../core/project.ts";
import type { ProjectSettings } from "../../core/settings.ts";
import { live as liveOf } from "../runs.ts";
import { boardGroup, row as threadRow } from "../../core/thread.ts";
import { threadRole } from "../../core/roles.ts";
import * as threads from "../threads.ts";
import * as inbox from "../../core/inbox.ts";
import * as activity from "../../core/activity.ts";
import type { ThreadRecord } from "../../core/types.ts";
import { followOwnPr, followReviewedPr, followups, otherPrs } from "./pull-requests.ts";

const states = new Set(["starting", "working", "blocked", "uncertain"]);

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
      && !inbox.hasKey(project, "thread-completion", thread.id, `completed:${thread.report_hash}`));
  if (stateChanged || newLaunch) {
    const change = (thread.state_sequence ?? 0) + 1;
    // Any non-quiet worker/reviewer becoming idle or exiting without delivering a new report
    // (including a resumed ready-for-review thread that stopped mid-rework) must wake the dispatcher.
    const stopped = ["idle", "exited"].includes(state) && ["idle", "ready-for-review"].includes(idleGroup);
    const sameStop = state === "exited" && !newLaunch && thread.last_state === "idle"
      && ["idle", "ready-for-review"].includes(thread.last_group ?? "");
    const quietCompleted = Boolean(thread.report_hash && thread.quiet_report_hash === thread.report_hash && row.progress?.percent === 100);
    if (thread.quiet !== true && thread.status === "open" && launchId && stopped && !completed && !quietCompleted
      && threadRole(thread) !== "triager"
      && (newLaunch || sameStop || thread.last_state === "working" || thread.last_state === "starting")) {
      const summary = `${thread.id} ${thread.title}: ${inbox.stoppedWithoutReport}`;
      const recent = row.progress?.activity || activity.detail(project, thread).latest?.text || "not reported";
      const body = [`State: ${state}`, `Progress: ${row.progress ? `${row.progress.percent}%` : "not reported"}`, `Last activity: ${recent}`,
        live.error && `Error: ${live.error}`].filter(Boolean).join("\n");
      const sequence = sameStop ? thread.state_sequence ?? 0 : change;
      inbox.write(project, "thread-state", thread.id, inbox.stoppedWithoutReport, summary, body, `stopped:${sequence}`);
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
  // The idle group holds an unacked report only for a standing Triager, which still announces it.
  if (completed && thread.report_hash) {
    // Keep the report available for review without replaying its reminder when quiet is disabled.
    if (thread.quiet === true) thread = threads.save(project, thread, { quiet_report_hash: thread.report_hash });
    else inbox.write(project, "thread-completion", thread.id, "completed",
      `${thread.id} completed. Review threads/${thread.id}.md.`, "", `completed:${thread.report_hash}`);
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
  if (threadRole(thread) === "triager") return;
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
