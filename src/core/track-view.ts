// What a track looks like now, derived from its threads, gates, pull requests and activity.
import { existsSync, readdirSync } from "node:fs";
import * as activity from "./activity.ts";
import { list as listGates, type Gate } from "./gate.ts";
import { readText } from "./lib.ts";
import { mentionsPr, prLine, samePr, type PrStatus } from "./pr.ts";
import type { Project } from "./project.ts";
import { threadRole } from "./roles.ts";
import { homeReportPath, isOpen, type ThreadRow } from "./thread.ts";
import { ids, load, type Batch, type Track } from "./track.ts";
import { currentStage, stageAdmitted, stageGate } from "./track-stages.ts";
import type { LiveState, TrackStage, TrackStageStatus } from "./types.ts";

export type BatchState = "done" | "wait" | "queued" | "hold" | "blocked" | "ready" | "stray" | "run" | "review" | "idle";
export type TrackState = "waiting" | "active" | "shelved" | "done";
export const TRACK_LABELS: Readonly<Record<TrackState, string>> = { waiting: "等你拍板", active: "推进中", shelved: "已搁置", done: "已收官" };
export const STAGE_LABELS: Readonly<Record<TrackStageStatus, string>> = {
  pending: "待启动", "waiting-gate": "待审批", running: "运行中", done: "已完成", failed: "失败", skipped: "已跳过",
};

// A board row; `block` is present when a frontend shows the thread.
export type TrackThread = ThreadRow & { live: LiveState & { block?: number } };

type BatchPr = Omit<PrStatus, "state"> & { state?: string };

export interface BatchFacts {
  thread?: Pick<TrackThread, "group"> & { live: Pick<LiveState, "state"> };
  pr?: Pick<BatchPr, "state">;
  gate?: Pick<Gate, "kind">;
  // The latest decided dispatch and merge gates.
  dispatch?: Pick<Gate, "status" | "decisionNote">;
  merge?: Pick<Gate, "status" | "decisionNote">;
  reviewer?: { live: Pick<LiveState, "state"> };
  unmet: readonly string[];
}

export interface BatchView {
  id: string;
  title: string;
  state: BatchState;
  label: string;
  note?: string;
  after?: string[];
  unmet: string[];
  percent?: number;
  activity?: string;
  thread?: string;
  block?: number;
  reviewer?: string;
  pr?: { url: string; number: number; state?: string; sha?: string; mergedAt?: string };
  gate?: Pick<Gate, "id" | "kind" | "title" | "createdAt">;
  stages?: StageView[];
  stageIndex?: number;
}

type StageView = Pick<TrackStage, "id" | "title" | "thread" | "gateId" | "note"> & { status: TrackStageStatus };

export interface TrackView {
  id: string;
  title: string;
  goal?: string;
  source?: string;
  sourceBlock?: number;
  state: TrackState;
  asks: { gate?: string; text: string; at: string }[];
  // Since when the oldest open item has waited for a person.
  waitingSince?: string;
  decision?: { text: string; at: string };
  shelved?: Track["shelved"];
  batches: BatchView[];
  done: number;
  updated: string;
  // Paths relative to the project directory.
  report?: string;
  prototype?: string;
}

export interface BrokenTrack { id: string; state: "broken"; file: string; error: string }

const refused: Partial<Record<Gate["status"], string>> = { deferred: "已暂缓", rejected: "已打回" };
const pendingLabel: Record<Gate["kind"], string> = { dispatch: "待批派工", merge: "待批合并", decision: "待拍板" };
const running = (state: string | undefined): boolean => state === "working" || state === "starting";

// The first rule that applies, from top to bottom.
export function batchState(batch: Pick<Batch, "done" | "hold">, { thread, pr, gate, dispatch, merge, reviewer, unmet }: BatchFacts): [state: BatchState, label: string, note?: string] {
  if (batch.done) return ["done", "已完成", batch.done];
  if (pr?.state === "MERGED") return ["done", "已合入"];
  if (gate) return ["wait", pendingLabel[gate.kind]];
  if (!thread && dispatch?.status === "approved") return ["queued", "已批，待启动"];
  if (batch.hold) return ["hold", "等条件", batch.hold];
  if (thread?.group === "waiting-on-you") return ["wait", "等你处理"];
  if (!thread) {
    const refusal = dispatch && refused[dispatch.status];
    if (refusal) return ["hold", refusal, dispatch.decisionNote];
    // No thread follows this PR, so say what is known about it.
    const note = pr && { OPEN: "PR 未合入", CLOSED: "PR 已关闭" }[pr.state ?? ""] || pr && "合并状态未知";
    return unmet.length ? ["blocked", `等 ${unmet.join("、")}`, note] : ["ready", "可启动", note];
  }
  if (thread.group === "resolved") return pr ? ["stray", pr.state === "CLOSED" ? "PR 已关闭" : "合并状态未知"] : ["done", "已完成"];
  if (running(thread.live.state)) return ["run", "运行中"];
  if (running(reviewer?.live.state)) return ["review", "复审中"];
  if (merge?.status === "approved") return ["queued", "已批，待合并"];
  const refusal = merge && refused[merge.status];
  if (refusal) return ["hold", `合并${refusal}`, merge.decisionNote];
  return pr ? ["review", reviewer ? "复审已交" : "待复审"] : ["idle", "空闲"];
}

function stagedState(batch: Batch, { thread, gate, unmet }: BatchFacts, stage?: StageView, approval?: Gate): ReturnType<typeof batchState> {
  if (!stage) return ["done", "已完成"];
  if (stage.status === "failed") return ["hold", STAGE_LABELS.failed, stage.note ?? approval?.decisionNote];
  if (gate) return ["wait", pendingLabel[gate.kind]];
  if (batch.hold) return ["hold", "等条件", batch.hold];
  if (unmet.length) return ["blocked", `等 ${unmet.join("、")}`];
  if (stage.status === "waiting-gate") return ["hold", STAGE_LABELS[stage.status], approval?.decisionNote];
  if (thread?.group === "waiting-on-you") return ["wait", "等你处理", stage.note];
  if (stage.status === "running") return ["run", STAGE_LABELS.running, stage.note];
  return approval?.status === "approved" ? ["queued", "已批，待启动", stage.note] : ["ready", "可启动", stage.note];
}

export function trackState(track: Pick<Track, "shelved">, batches: readonly Pick<BatchView, "state">[], asks: readonly unknown[]): TrackState {
  if (track.shelved) return "shelved";
  if (asks.length || batches.some(({ state }) => state === "wait")) return "waiting";
  return batches.length && batches.every(({ state }) => state === "done") ? "done" : "active";
}

// The batch's PR and what is known about it: the thread record, and the answer kept when the batch was bound.
function batchPr(batch: Batch, thread: TrackThread | undefined, reportedPr: string | null | undefined): BatchPr | undefined {
  const url = batch.pr ?? (thread?.pr || reportedPr);
  if (!url) return;
  const own = samePr(thread?.pr, url) ? thread : undefined;
  const kept = samePr(batch.prStatus?.url, url) ? batch.prStatus : undefined;
  const merged = own?.pr_state === "MERGED" || kept?.state === "MERGED";
  // An open thread is still polled; a resolved one stopped at its last poll.
  const state = merged ? "MERGED" : own && isOpen(own) ? own.pr_state : kept?.state ?? own?.pr_state;
  return { url, state, ...(merged && { mergeCommit: own?.pr_merge_commit || kept?.mergeCommit, mergedAt: kept?.mergedAt || own?.merged_at || undefined }) };
}

export interface TrackSources {
  threads: readonly TrackThread[];
  gates: readonly Gate[];
  entries?: readonly { kind: string; text: string; at: string }[];
  reportedPr?: (thread: string) => string | null | undefined;
  files?: Pick<TrackView, "report" | "prototype">;
}

export function deriveTrack(track: Track, { threads, gates, entries = [], reportedPr, files }: TrackSources): TrackView {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const bound = (id: string | undefined, owner: string): TrackThread | undefined => {
    const thread = id === undefined ? undefined : byId.get(id);
    if (id !== undefined && !thread) throw new Error(`${owner} 指向的线程 ${id} 不存在`);
    return thread;
  };
  const waits: string[] = [], updates = [track.updatedAt ?? track.createdAt, entries[0]?.at];
  const views = new Map<string, BatchView>();
  // Batches may be listed before the ones they wait for.
  const view = (batch: Batch): BatchView => {
    const known = views.get(batch.id);
    if (known) return known;
    const unmet = (batch.after ?? []).filter((id) => view(track.batches.find((item) => item.id === id)!).state !== "done");
    const order = batch.stages?.length ? batch.stages : undefined;
    const index = order ? currentStage(order) : -1;
    const current = order?.[index], ref = `${track.id}/${batch.id}`;
    const approval = current && stageGate(current, `${ref}/${current.id}`, gates);
    const stages = order?.map(({ id, title, status = "pending", thread, gateId, note }, position): StageView => {
      if (position === index && current && status !== "failed") {
        if (approval?.status === "rejected") status = "failed";
        else if (!stageAdmitted(current, approval)) status = "waiting-gate";
        else if (status === "waiting-gate") status = "pending";
      }
      return { id, title, status, thread, gateId: position === index ? approval?.id ?? gateId : gateId, note };
    });
    const thread = order ? bound(current?.thread, `阶段 ${current?.id}`) : bound(batch.thread, `批次 ${batch.id}`);
    const owner = thread ?? (order ? bound(batch.thread, `批次 ${batch.id}`) : undefined);
    const pr = batchPr(batch, owner, owner && !owner.pr ? reportedPr?.(owner.id) : undefined);
    const own = gates.filter((gate) => gate.track !== undefined ? gate.track === ref : pr && mentionsPr(gate.ref, pr.url));
    const gate = approval?.status === "pending" ? approval : own.find(({ status }) => status === "pending");
    const decided = (kind: Gate["kind"]) => own.findLast((item) => item.kind === kind && item.status !== "pending");
    const reviewers = threads.filter((row) => pr && isOpen(row) && threadRole(row) === "reviewer" && samePr(row.reviewed_pr?.url || row.reviews, pr.url));
    const reviewer = reviewers.find(({ live }) => running(live.state)) ?? reviewers.at(-1);
    const [state, label, note] = stages ? stagedState(batch, { thread, gate, unmet }, stages[index], approval)
      : batchState(batch, { thread, pr, gate, dispatch: decided("dispatch"), merge: decided("merge"), reviewer, unmet });
    const active = state === "run" ? thread : state === "review" && running(reviewer?.live.state) ? reviewer : undefined;
    const failure = state === "wait" && !gate ? thread?.error || thread?.live.error || thread?.sync_error : undefined;
    if (state === "wait") waits.push(gate?.createdAt ?? thread?.last_state_change ?? thread?.created ?? current?.updatedAt ?? track.updatedAt ?? "");
    updates.push(pr?.mergedAt, active?.progress?.at);
    const result: BatchView = {
      id: batch.id, title: batch.title, state, label, note: note ?? failure, after: batch.after, unmet,
      percent: active?.progress?.percent, activity: active?.progress?.activity,
      thread: thread?.id, block: thread?.live.block, reviewer: reviewer?.id,
      pr: pr && { url: pr.url, number: Number(pr.url.split("/").at(-1)), state: pr.state || undefined, sha: pr.mergeCommit?.slice(0, 8), mergedAt: pr.mergedAt },
      gate: gate && { id: gate.id, kind: gate.kind, title: gate.title, createdAt: gate.createdAt },
      ...(stages && { stages, ...(index >= 0 && { stageIndex: index + 1 }) }),
    };
    views.set(batch.id, result);
    return result;
  };
  const batches = track.batches.map(view);
  const asks: TrackView["asks"] = gates.filter((gate) => gate.track === track.id && gate.status === "pending")
    .map((gate) => ({ gate: gate.id, text: gate.title, at: gate.createdAt }));
  const last = entries.find(({ kind }) => kind === "question" || kind === "decision");
  if (last?.kind === "question") asks.push({ text: last.text, at: last.at });
  const decision = entries.find(({ kind }) => kind === "decision");
  return {
    id: track.id, title: track.title, goal: track.goal, source: track.source, sourceBlock: bound(track.source, "来源")?.live.block,
    state: trackState(track, batches, asks), asks, waitingSince: [...waits, ...asks.map(({ at }) => at)].sort()[0],
    decision: decision && { text: decision.text, at: decision.at }, shelved: track.shelved, batches,
    done: batches.filter(({ state }) => state === "done").length,
    updated: updates.filter((at): at is string => Boolean(at)).sort().at(-1) ?? "", ...files,
  };
}

// Waiting tracks first, longest wait first; then the most recently updated.
export function compareTracks(a: TrackView, b: TrackView): number {
  const waiting = Number(b.state === "waiting") - Number(a.state === "waiting");
  if (waiting) return waiting;
  return a.state === "waiting" ? (a.waitingSince ?? "").localeCompare(b.waitingSince ?? "") : b.updated.localeCompare(a.updated);
}

function sourceFiles(project: Project, id: string): Pick<TrackView, "report" | "prototype"> {
  const report = `threads/${id}/report.md`, library = `threads/${id}/library`;
  const page = existsSync(project.path(library)) ? readdirSync(project.path(library)).filter((name) => name.endsWith(".html")).sort()[0] : undefined;
  return { report: existsSync(project.path(report)) ? report : undefined, prototype: page && `${library}/${page}` };
}

// Every track of the project. One that cannot be read becomes an entry of its own, after the others.
export function listTracks(project: Project, threads: readonly TrackThread[], { stagedOnly = false } = {}): (TrackView | BrokenTrack)[] {
  let gates: Gate[] | undefined;
  let known: string[];
  try { known = ids(project); }
  catch (error) { if (stagedOnly) return []; throw error; }
  if (!stagedOnly && known.length) gates = listGates(project, true);
  const views: TrackView[] = [], broken: BrokenTrack[] = [];
  for (const id of known) {
    try {
      const track = load(project, id);
      if (stagedOnly && !track.batches.some((batch) => batch.stages?.length)) continue;
      const source = threads.find((thread) => thread.id === track.source);
      views.push(deriveTrack(track, {
        threads, gates: gates ??= listGates(project, true), entries: source && activity.detail(project, source).entries, files: source && sourceFiles(project, source.id),
        reportedPr: (thread) => prLine(readText(homeReportPath(project, thread))).url,
      }));
    } catch (error) {
      if (!stagedOnly) broken.push({ id, state: "broken", file: `tracks/${id}.json`, error: (error as Error).message });
    }
  }
  return [...views.sort(compareTracks), ...broken];
}
