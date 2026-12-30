import * as gates from "../../core/gate.ts";
import * as inbox from "../../core/inbox.ts";
import { now, readText, sha256 } from "../../core/lib.ts";
import { prLine } from "../../core/pr.ts";
import type { Project } from "../../core/project.ts";
import * as records from "../../core/thread.ts";
import * as tracks from "../../core/track.ts";
import { advanceStages, currentStage, manualStatuses, stageAdmitted, stageFailure, stageGate } from "../../core/track-stages.ts";
import { deriveTrack } from "../../core/track-view.ts";
import type { ThreadRecord, TrackStage } from "../../core/types.ts";
import { live } from "../runs.ts";

type Facts = { gates: gates.Gate[]; threads: ThreadRecord[] };
type StageChange = { status?: string; thread?: string; gateId?: string; note?: string; advance?: boolean };

function facts(project: Project): Facts {
  return { gates: gates.list(project, true), threads: records.list(project) };
}

function trackView(project: Project, track: tracks.Track, source: Facts) {
  return deriveTrack(track, { gates: source.gates, threads: source.threads.map((thread) => records.row(project, thread)),
    reportedPr: (id) => prLine(readText(records.homeReportPath(project, id))).url });
}

function paused(project: Project, track: tracks.Track, batch: tracks.Batch, source: Facts): string | undefined {
  if (project.status !== "active") return "项目未启用";
  if (track.shelved) return "专题已搁置";
  if (batch.hold) return batch.hold;
  if (!batch.after?.length) return;
  const unmet = trackView(project, track, source).batches.find(({ id }) => id === batch.id)!.unmet;
  if (unmet.length) return `前置批次尚未完成：${unmet.join("、")}`;
}

function replaceBatch(track: tracks.Track, batch: tracks.Batch, stages: TrackStage[]): tracks.Track {
  return { ...track, batches: track.batches.map((item) => item === batch ? { ...batch, stages } : item) };
}

function threadFacts(project: Project, thread: ThreadRecord) {
  return { ...thread, live: thread.launch ? live(project, thread.launch) : undefined };
}

function advanceBatch(project: Project, track: tracks.Track, batch: tracks.Batch, source: Facts): tracks.Track {
  const stages = batch.stages;
  if (!stages?.length || paused(project, track, batch, source)) return track;
  const at = now(), ref = `${track.id}/${batch.id}`;
  const plan = advanceStages(stages, {
    at, gate: (stage) => stageGate(stage, `${ref}/${stage.id}`, source.gates),
    thread: (id) => {
      const thread = source.threads.find((item) => item.id === id);
      return thread && threadFacts(project, thread);
    },
  });
  let next = plan.stages;
  if (plan.effect) {
    const { stage, kind } = plan.effect, subject = `${ref}/${stage.id}`;
    if (kind === "gate") {
      // Scoped gate records survive a failed track write and can be reused on the next tick.
      const title = [...`进入阶段 ${stage.title}`].slice(0, 40).join("");
      const gate = gates.add(project, { kind: stage.gate!.kind, track: subject, title, summary: stage.gate?.summary || `请审批阶段 ${subject} · ${stage.title}` });
      source.gates.push(gate);
      next = next.map((item) => item === stage ? { ...stage, status: "waiting-gate", gateId: gate.id, updatedAt: at } : item);
    } else {
      const { id, title, role, profile, repo, taskFile, prompt } = stage;
      const gateId = stageGate(stage, subject, source.gates)?.id;
      const body = JSON.stringify({ ref: subject, id, title, role, profile, repo, taskFile, prompt, gateId }, null, 2);
      // Write the keyed handoff before marking it sent in the track, so a partial write can retry.
      inbox.write(project, "stage-ready", subject, "stage-ready", `${subject} ${title} 可进入，按项目规则接续`, body,
        sha256(JSON.stringify(stage)));
    }
  }
  return next.some((stage, index) => stage !== stages[index]) ? replaceBatch(track, batch, next) : track;
}

function notifyReadyBatches(project: Project, track: tracks.Track, candidates: readonly tracks.Batch[], source: Facts): void {
  const views = new Map(trackView(project, track, source).batches.map((batch) => [batch.id, batch]));
  for (const batch of candidates) {
    if (views.get(batch.id)?.state !== "ready") continue;
    const after = [...batch.after!].sort().map((id) => {
      const { title, note, pr } = views.get(id)!;
      return { id, title, done: note, merged: pr?.state === "MERGED" ? pr : undefined };
    });
    const subject = `${track.id}/${batch.id}`;
    // The merged PR URL identifies its completion even if GitHub later fills in the SHA.
    const key = JSON.stringify([subject, after.map(({ id, done, merged }) => [id, done, done ? undefined : merged?.url])]);
    const body = JSON.stringify({
      track: { id: track.id, title: track.title }, batch: { id: batch.id, title: batch.title },
      after: after.map(({ id, title, merged }) => ({ id, title, pr: merged?.url })),
    }, null, 2);
    inbox.write(project, "batch-ready", subject, "batch-ready", `${subject} ${batch.title} 可启动，按项目规则接续`, body, key);
  }
}

export function advanceTracks(project: Project): void {
  let source: Facts | undefined;
  let ids: string[];
  try { ids = tracks.ids(project); }
  catch (error) {
    console.error(`${now()} ${project.slug}: ${(error as Error).message}`);
    return;
  }
  for (const id of ids) {
    try {
      const track = tracks.changeTrack(project, id, (track) => {
        if (track.shelved) return track;
        let next = track;
        for (const batch of track.batches) {
          if (batch.stages?.length && currentStage(batch.stages) !== -1) next = advanceBatch(project, next, batch, source ??= facts(project));
        }
        return next;
      });
      if (track.shelved) continue;
      const candidates = track.batches.filter(({ after, stages, done, hold, thread, pr }) =>
        after?.length && !stages?.length && !done && !hold && !thread && !pr);
      if (candidates.length) notifyReadyBatches(project, track, candidates, source ??= facts(project));
    } catch (error) { console.error(`${now()} ${project.slug}/${id}: ${(error as Error).message}`); }
  }
}

function requireCurrent(batch: { stages: TrackStage[] }, stage: TrackStage, ref: string): void {
  if (batch.stages[currentStage(batch.stages)] !== stage) throw new Error(`${ref} 不是当前阶段`);
}

function requireReady(project: Project, track: tracks.Track, batch: tracks.Batch, stage: TrackStage, ref: string, source: Facts, gate: gates.Gate | undefined): void {
  const reason = paused(project, track, batch, source);
  if (reason) throw new Error(`${ref} 暂停：${reason}`);
  if (stage.status === "failed") throw new Error(`${ref} 已失败，请先将阶段重置为 pending`);
  if (!stageAdmitted(stage, gate)) throw new Error(`${ref} 需要先通过审批`);
}

export function requireStageStart(project: Project, ref: string, previous?: ThreadRecord): void {
  const { id, batchId, stageId } = tracks.parseStageRef(ref);
  const track = tracks.load(project, id), { batch, stage } = tracks.findStage(track, batchId, stageId);
  if (previous && (previous.launch || previous.status === "resolved" || records.isDeferred(previous))) {
    if (stage.thread === previous.id) return;
    throw new Error(`${previous.id} 已启动，请使用新的 --request-id 启动阶段 ${ref}`);
  }
  requireCurrent(batch, stage, ref);
  const source = facts(project);
  requireReady(project, track, batch, stage, ref, source, stageGate(stage, ref, source.gates));
  if ((stage.thread || stage.status === "running") && (!previous || stage.thread !== previous.id)) throw new Error(`${ref} 已经启动`);
}

export function updateStage(project: Project, ref: string, { status, thread, gateId, note, advance }: StageChange): tracks.Track {
  const { id, batchId, stageId } = tracks.parseStageRef(ref);
  const nextStatus = manualStatuses.find((value) => value === status);
  if (status !== undefined && !nextStatus) throw new Error(`--status 接受 ${manualStatuses.join("、")}`);
  if (thread !== undefined && nextStatus && nextStatus !== "running") throw new Error("--thread 可与 --status running 一起使用");
  const edits = status !== undefined || thread !== undefined || gateId !== undefined || note !== undefined;
  if (!edits && !advance) throw new Error("没有要修改的内容，可用 --advance 检查流水线");
  return tracks.changeTrack(project, id, (track) => {
    const { batch, stage } = tracks.findStage(track, batchId, stageId), source = facts(project);
    let updated = track;
    if (edits) {
      if (status !== undefined || thread !== undefined || gateId !== undefined) requireCurrent(batch, stage, ref);
      const priorGate = stageGate(stage, ref, source.gates);
      const gate = gateId === undefined ? priorGate : stageGate({ ...stage, gateId }, ref, source.gates);
      if (gateId !== undefined && !gate) throw new Error(`闸门 ${gateId} 需要关联 ${ref} 并匹配阶段的审批类型`);
      if (stage.status === "running" && gate !== priorGate) throw new Error(`${ref} 已进入运行阶段`);
      if (priorGate && gate !== priorGate && ["approved", "pending"].includes(priorGate.status)) {
        throw new Error(`${ref} 已有关联闸门 ${priorGate.id}`);
      }
      const next = { ...stage, gateId: gate?.id ?? stage.gateId, note: note ?? stage.note, updatedAt: now() };
      const target = nextStatus ?? (thread !== undefined ? "running" : undefined);
      if (target && target !== "failed" && target !== "pending") {
        requireReady(project, track, batch, stage, ref, source, gate);
        const bound = thread ?? stage.thread;
        const record = bound ? records.load(project, bound) : undefined;
        if (record && stageFailure(threadFacts(project, record))) throw new Error(`阶段线程 ${bound} 已失败`);
        if (thread !== undefined) {
          if ((stage.thread && stage.thread !== thread) || batch.stages.some((item) => item !== stage && item.thread === thread)) {
            throw new Error(`线程 ${thread} 或阶段 ${ref} 已经绑定`);
          }
          next.thread = thread;
        }
      }
      if (target === "pending") {
        if (stage.status === "running" && stage.thread && source.threads.some((record) => record.id === stage.thread && records.isOpen(record))) {
          throw new Error(`${ref} 正在运行，请先结案阶段线程`);
        }
        next.thread = undefined;
        if (stage.status !== "pending" || gate !== priorGate) next.status = undefined;
      } else if (target) next.status = target;
      else if (gateId !== undefined && stage.status === "pending" && gate !== priorGate) next.status = "waiting-gate";
      updated = replaceBatch(track, batch, batch.stages.map((item) => item === stage ? next : item));
    }
    if (!advance) return updated;
    const edited = updated.batches.find(({ id }) => id === batchId)!;
    return advanceBatch(project, updated, edited, source);
  });
}
