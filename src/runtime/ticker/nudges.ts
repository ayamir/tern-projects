import { realpathSync } from "node:fs";
import { relative } from "node:path";
import * as activity from "../../core/activity.ts";
import { executable } from "../../core/config.ts";
import * as inbox from "../../core/inbox.ts";
import { now, quote, readText, TP_LAUNCHER, writeJson } from "../../core/lib.ts";
import { prefix, type Project } from "../../core/project.ts";
import { isResearchWithoutPr, reportNextLines } from "../../core/thread.ts";
import type { LaunchRecord, ThreadRecord } from "../../core/types.ts";
import * as launches from "../launches.ts";
import { promptReceipt } from "../prompt-queue.ts";
import { live, runPath } from "../runs.ts";
import * as threads from "../threads.ts";
import { tickerState, type CoordinatorNudge, type NudgeReceipt, type TickerState } from "./routine-runs.ts";

interface ResearchCompletion {
  item: inbox.InboxItem;
  thread: ThreadRecord;
}

function contextCommand(project: Project): string {
  try {
    if (realpathSync(executable("tp")) === realpathSync(TP_LAUNCHER)) return "tp context";
  } catch {}
  const local = relative(project.dir, TP_LAUNCHER);
  const command = local.startsWith(".") ? local : `./${local}`;
  return `${quote(command.length < TP_LAUNCHER.length ? command : TP_LAUNCHER)} context`;
}

function awaitingReceipt(project: Project, nudge: NudgeReceipt, target: LaunchRecord | null | undefined, delivered: () => void): boolean {
  for (const launch of new Set([nudge.launch, target?.id])) {
    if (launch && promptReceipt(runPath(project, launch), nudge.key, { sentOnly: true })) {
      delivered();
      return false;
    }
  }
  return Boolean(target && promptReceipt(runPath(project, target.id), nudge.key));
}

function finishHandoff(project: Project, nudge: CoordinatorNudge): void {
  if ("question" in nudge) {
    activity.questionDelivered(project, nudge.thread, nudge.question);
    return;
  }
  if ("report" in nudge) {
    const thread = threads.load(project, nudge.thread);
    const { hash } = nudge.report;
    if (hash && hash === thread.report_hash && hash !== thread.acked_report_hash) {
      threads.save(project, thread, { acked_report_hash: hash });
    }
  }
  const item = "item" in nudge ? nudge.item : nudge.report.item;
  if (inbox.unhandled(project).some(({ id }) => id === item) && !inbox.done(project, [item])) {
    throw new Error(`could not archive Inbox item ${item}`);
  }
}

function queueHandoff(project: Project, state: TickerState, target: LaunchRecord, text: string, nudge: CoordinatorNudge): void {
  state.coordinator_nudge = nudge;
  writeJson(tickerState(project), state, true);
  if (!promptReceipt(launches.location(project, target), nudge.key)) launches.queue(project, target, text, nudge.key);
}

const handoffThread = (thread: ThreadRecord): string => `${thread.id} · ${thread.title}\nReport: threads/${thread.id}.md`;

function sendCoordinatorNudge(project: Project, state: TickerState, target: LaunchRecord, ready: inbox.InboxItem | undefined,
  research: ResearchCompletion | undefined, records: readonly ThreadRecord[]): void {
  if (ready) {
    const text = `${inbox.nudgeText([ready])}\nRun ${contextCommand(project)} --active and handle this track handoff.\nRead inbox/${ready.id}.md or its archived copy at inbox/done/${ready.id}.md.`;
    queueHandoff(project, state, target, text, { launch: target.id, key: `inbox:${inbox.hashIds([ready.id])}`, item: ready.id });
    return;
  }
  if (research) {
    const { item, thread } = research;
    // The report can change while this item waits. Deliver and acknowledge the version it names.
    const report = activity.detail(project, thread).entries?.find((entry) => entry.kind === "report" && inbox.matchesKey(item, inbox.completionKey(entry.id)));
    const next = report?.source ? reportNextLines(readText(report.source)).join("\n").trimEnd() : "";
    const text = `${inbox.nudgeText([item])}\n${handoffThread(thread)}\nSummary: ${report?.text ?? "Open the source report for details."}\n## Next\n${next || "No Next actions recorded."}`;
    queueHandoff(project, state, target, text, {
      launch: target.id, key: `inbox:${inbox.hashIds([item.id])}`, thread: thread.id, report: { item: item.id, hash: report?.id },
    });
    return;
  }
  for (const thread of records) {
    const question = activity.pendingQuestion(project, thread.id);
    if (!question) continue;
    const text = `[tp activity] Question for the coordinator\n${handoffThread(thread)}\n\n${question.text}`;
    queueHandoff(project, state, target, text, {
      launch: target.id, key: `activity:${thread.id}:${question.id}`, thread: thread.id, question: question.id,
    });
    return;
  }
}

function sendInboxNudge(project: Project, state: TickerState, target: LaunchRecord, messages: inbox.InboxItem[], toDispatcher: boolean): void {
  const ids = messages.map(({ id }) => id);
  const key = `inbox:${inbox.hashIds(ids)}`;
  // The dispatcher owns its Inbox receipts even if the coordinator reads the shared context.
  const receiptIds = toDispatcher ? ids : messages.filter(({ kind }) => inbox.needsDeliveryReceipt(kind)).map(({ id }) => id);
  if (receiptIds.length) {
    state.completion_nudge = { launch: target.id, key, ids: receiptIds };
    writeJson(tickerState(project), state, true);
  }
  if (!promptReceipt(launches.location(project, target), key)) {
    const handoff = toDispatcher ? `\nHandoff to coordinator: ${prefix(project.root)} coordinator prompt ${project.slug} --text …` : "";
    launches.queue(project, target, `${inbox.nudgeText(messages)}\nRun ${contextCommand(project)} --active${handoff}`, key);
  }
}

// Returns whether there is still work addressed to the ordinary Inbox target.
export function nudge(project: Project, state: TickerState, records: readonly ThreadRecord[], enabled: boolean): boolean {
  const dispatcher = project.dispatcher();
  const coordinator = project.coordinator()?.launch;
  const target = dispatcher?.enabled ? dispatcher.launch : coordinator;
  const log = (route: string, error: unknown) => console.error(`${now()} ${project.slug}/${route}: ${(error as Error).message}`);
  try {
    const batch = state.completion_nudge;
    if (batch && !awaitingReceipt(project, batch, target, () => inbox.markSeen(project, batch.ids))) delete state.completion_nudge;
  } catch (error) { log("inbox", error); }
  try {
    const batch = state.coordinator_nudge;
    if (batch && !awaitingReceipt(project, batch, coordinator, () => finishHandoff(project, batch))) delete state.coordinator_nudge;
  } catch (error) { log("coordinator handoff", error); }

  const quietThreads = new Set(records.filter(({ quiet }) => quiet === true).map(({ id }) => id));
  const threadIds = new Set(records.map(({ id }) => id));
  const ordinary: inbox.InboxItem[] = [];
  let research: ResearchCompletion | undefined;
  let ready: inbox.InboxItem | undefined;
  for (const item of inbox.pendingNudges(project, quietThreads)) {
    if (!state.completion_nudge?.ids.includes(item.id)) {
      if (coordinator && inbox.isTrackReadyKind(item.kind)) {
        ready ??= item;
        continue;
      }
      if (item.kind === "thread-completion" && threadIds.has(item.subject)) {
        const thread = threads.load(project, item.subject);
        if (isResearchWithoutPr(thread)) {
          research ??= { item, thread };
          continue;
        }
      }
    }
    ordinary.push(item);
  }
  if (enabled) {
    try {
      if (coordinator && !state.coordinator_nudge && live(project, coordinator).state === "idle") {
        sendCoordinatorNudge(project, state, coordinator, ready, research, records);
      }
    } catch (error) { log("coordinator handoff", error); }
    try {
      if (target && ordinary.length && !state.completion_nudge && live(project, target).state === "idle") {
        sendInboxNudge(project, state, target, ordinary, dispatcher?.enabled === true);
      }
    } catch (error) { log("inbox", error); }
  }
  return Boolean(ordinary.length || state.completion_nudge);
}
