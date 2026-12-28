// The pull requests a thread opened or reviews, and the follow-ups they trigger.
import { now, readText } from "../../core/lib.ts";
import type { Project } from "../../core/project.ts";
import type { ProjectSettings } from "../../core/settings.ts";
import { live as liveOf } from "../runs.ts";
import * as threads from "../threads.ts";
import * as inbox from "../../core/inbox.ts";
import * as pr from "../../core/pr.ts";
import * as routines from "../routines.ts";
import type { ThreadRecord } from "../../core/types.ts";

export function otherPrs(project: Project, thread: ThreadRecord, ...excluded: (string | undefined)[]): boolean {
  const report = readText(threads.homeReportPath(project, thread.id));
  for (const [repo, numbers] of pr.reportRefs(report, thread.origin, ...excluded)) {
    const opened = pr.openOwnNumbers(repo, pr.hostOf(thread.origin));
    if ([...numbers].some((number) => opened.has(number))) return true;
  }
  return false;
}

export function followOwnPr(project: Project, thread: ThreadRecord, settings: ProjectSettings, active: boolean): ThreadRecord {
  const report = readText(threads.homeReportPath(project, thread.id));
  const declared = pr.prLine(report);
  if (declared.note) inbox.write(project, "pr", thread.id, "bad PR line", declared.note, "", `invalid:${thread.report_hash}`);
  const url = declared.url || thread.pr || (thread.branch && pr.findByBranch(thread.origin, thread.branch));
  if (!url) return thread;
  const reduced = pr.reduce(pr.view(url, thread.origin), thread.branch, thread.origin);
  if (reduced.ignored) {
    inbox.write(project, "pr", thread.id, "PR ignored", reduced.ignored, "", `ignored:${url}:${reduced.ignored}`);
    return thread;
  }
  const summary = pr.withChecks(reduced.summary!, settings.pr_checks);
  const previous = thread.pr === url ? thread.pr_summary : undefined;
  if (JSON.stringify(summary) === JSON.stringify(previous)) return thread;
  const events = pr.prEvents(previous, summary, pr.ownLogin(thread.origin));
  const sequence = (thread.pr_sequence ?? 0) + 1;
  const followups = [...(thread.pr_followups ?? [])];
  if (active && events.length) {
    for (const routine of routines.loadAll(project).routines) {
      if (!routine.enabled || !routine.trigger.pr) continue;
      const fired = events.filter((event) => routine.trigger.pr!.includes(event));
      if (fired.length) followups.push({
        key: `pr:${thread.id}:${sequence}:${routine.name}`, name: routine.name,
        text: pr.prRoutinePrompt(routine.name, routine.prompt, url, fired, summary),
      });
    }
  }
  if (events.some((event) => event !== "opened") || summary.state === "CLOSED") {
    inbox.write(project, "pr", thread.id, pr.prEventPhrase(events, summary), `${url}: ${pr.describeChange(previous, summary)}`, "", `own:${sequence}`);
  }
  return threads.save(project, thread, {
    pr: url, pr_state: summary.state, pr_review: summary.review_decision, pr_summary: summary,
    merged_at: summary.state === "MERGED" ? summary.merged_at || thread.merged_at || now() : "",
    pr_merge_commit: summary.merge_commit,
    pr_sequence: sequence, pr_followups: followups,
  });
}

export function followReviewedPr(project: Project, thread: ThreadRecord): ThreadRecord {
  const declared = pr.reviewedPrLine(readText(threads.homeReportPath(project, thread.id)));
  if (declared.note && !thread.reviews) inbox.write(project, "pr", thread.id, "bad Reviewed-PR line", declared.note, "", `invalid-reviewed:${thread.report_hash}`);
  const url = thread.reviews || declared.url;
  if (!url) return thread;
  const state = pr.reviewedState(url);
  const key = url.toLowerCase().replace(/\/0+(?=\d+$)/, "/");
  if (state === "CLOSED") inbox.write(project, "pr", thread.id, "reviewed PR closed", `${url} closed without merging`, "", `review-closed:${key}`);
  if (thread.reviewed_pr?.url === url && thread.reviewed_pr.state === state) return thread;
  return threads.save(project, thread, { reviewed_pr: { url, state, merged_at: state === "MERGED" ? now() : "" } });
}

export function followups(project: Project, thread: ThreadRecord): ThreadRecord {
  if (!thread.pr_followups?.length || liveOf(project, thread.launch).state !== "idle") return thread;
  for (const entry of thread.pr_followups) {
    threads.prompt(project, thread.id, entry.text, entry.key);
    inbox.write(project, "routine", entry.name, "sent to thread", `${entry.name} queued a follow-up for ${thread.id}`, "", entry.key);
  }
  return threads.save(project, threads.load(project, thread.id), { pr_followups: [] });
}
