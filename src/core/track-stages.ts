import { isDeepStrictEqual } from "node:util";
import type { Gate } from "./gate.ts";
import { isThreadRole } from "./roles.ts";
import { idPattern as threadIdPattern } from "./thread.ts";
import type { LiveState, ThreadRecord, TrackStage, TrackStageStatus } from "./types.ts";

export const stageIdPattern = /^[^\s/,]+$/;
export const manualStatuses = ["pending", "running", "done", "failed", "skipped"] as const;
type Definition = Pick<TrackStage, "id" | "title" | "profile" | "role" | "repo" | "taskFile" | "prompt" | "gate">;

function optionalText(value: unknown, field: string): string | undefined {
  if (value === undefined) return;
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} 需要填写文字`);
  return value.trim();
}

function definition(input: unknown): Definition {
  if (!input || typeof input !== "object") throw new Error("每个阶段需要一个 JSON 对象");
  const { id, title: label, profile, role, repo, taskFile, prompt, gate } = input as Record<string, unknown>;
  if (typeof id !== "string" || !stageIdPattern.test(id)) throw new Error("阶段 id 不能为空，也不能包含空白、/ 或逗号");
  const title = optionalText(label, `${id}.title`);
  if (!title || /[\r\n]/.test(title)) throw new Error(`${id}.title 需要填写单行标题`);
  if (role !== undefined && !isThreadRole(role)) throw new Error(`${id}.role 需要填有效的线程角色`);
  let approval: TrackStage["gate"];
  if (gate !== undefined) {
    const { kind, summary } = (gate ?? {}) as Record<string, unknown>;
    if (kind !== "decision" && kind !== "dispatch" && kind !== "merge") throw new Error(`${id}.gate.kind 接受 decision、dispatch 或 merge`);
    approval = { kind, summary: optionalText(summary, `${id}.gate.summary`) };
  }
  return { id, title, role, gate: approval, profile: optionalText(profile, `${id}.profile`), repo: optionalText(repo, `${id}.repo`),
    taskFile: optionalText(taskFile, `${id}.taskFile`), prompt: optionalText(prompt, `${id}.prompt`) };
}

function definitions(input: unknown): Definition[] {
  if (!Array.isArray(input)) throw new Error("stages 需要填写 JSON 数组");
  const stages = input.map(definition);
  if (new Set(stages.map(({ id }) => id)).size !== stages.length) throw new Error("阶段 id 重复");
  return stages;
}

export function validateStages(stages: TrackStage[]): void {
  definitions(stages);
  for (const { id, status, thread, gateId, note, updatedAt } of stages) {
    if (status !== undefined && status !== "waiting-gate" && !manualStatuses.some((name) => name === status)) throw new Error(`${id}.status 无效`);
    if (thread !== undefined && (typeof thread !== "string" || !threadIdPattern.test(thread))) throw new Error(`${id}.thread 需要线程编号`);
    if (gateId !== undefined && (typeof gateId !== "string" || !/^g-\d{4,}$/.test(gateId))) throw new Error(`${id}.gateId 需要闸门编号`);
    if (note !== undefined && typeof note !== "string") throw new Error(`${id}.note 需要填写文字`);
    optionalText(updatedAt, `${id}.updatedAt`);
  }
}

export function declareStages(input: unknown, previous: readonly TrackStage[] = []): TrackStage[] {
  const next = definitions(input);
  const started = previous.findLastIndex(({ status, thread, gateId }) => (status !== undefined && status !== "pending") || thread || gateId);
  for (const [index, stage] of previous.entries()) {
    const unchanged = isDeepStrictEqual(definition(stage), next[index]);
    if (unchanged) next[index] = stage;
    else if (index <= started) throw new Error(`已进入流水线的阶段 ${stage.id} 需要保留原有声明和顺序`);
  }
  return next;
}

export const stageFinished = ({ status }: TrackStage): boolean => status === "done" || status === "skipped";
export const currentStage = (stages: readonly TrackStage[]): number => stages.findIndex((stage) => !stageFinished(stage));

export function stageGate(stage: TrackStage, ref: string, gates: readonly Gate[]): Gate | undefined {
  if (!stage.gate && !stage.gateId) return;
  return gates.find((gate) => gate.track === ref && (!stage.gate || gate.kind === stage.gate.kind) && (!stage.gateId || gate.id === stage.gateId));
}

export function stageAdmitted(stage: TrackStage, gate: Gate | undefined): boolean {
  // A gate can be filed as closed after its approved stage has entered.
  return !(stage.gate || stage.gateId || gate) || gate?.status === "approved" || (stage.status === "running" && gate?.status === "closed");
}

type StageThread = Pick<ThreadRecord, "status" | "error" | "sync_error" | "last_state"> & { live?: Pick<LiveState, "state" | "error" | "turn_error"> };

export function stageFailure(thread: StageThread | undefined): string | undefined {
  if (!thread) return;
  const live = thread.live;
  const failed = thread.status === "failed" || live?.turn_error || ["error", "gone"].includes(live?.state ?? thread.last_state ?? "")
    || (thread.status === "resolved" && thread.sync_error);
  return thread.error || (failed ? live?.error || thread.sync_error || "阶段线程失败" : undefined);
}

type StageEffect = { kind: "gate" | "ready"; stage: TrackStage };

// A missing status is pending before notification. Explicit pending means the Inbox received it.
export function advanceStages(stages: readonly TrackStage[], facts: {
  at: string;
  gate(stage: TrackStage): Gate | undefined;
  thread(id: string): StageThread | undefined;
}): { stages: TrackStage[]; effect?: StageEffect } {
  const next = [...stages];
  for (const [index, stage] of stages.entries()) {
    if (stageFinished(stage)) continue;
    if (stage.status === "failed") break;
    const gate = facts.gate(stage);
    const thread = stage.thread ? facts.thread(stage.thread) : undefined;
    const failure = stageFailure(thread) || (stage.thread && !thread ? `找不到阶段线程 ${stage.thread}` : undefined);
    if (!failure && stage.gate && !stage.gateId && !gate) return { stages: next, effect: { kind: "gate", stage } };
    let status: TrackStageStatus;
    if (gate?.status === "rejected" || failure) status = "failed";
    else if (!stageAdmitted(stage, gate)) status = "waiting-gate";
    else if (thread?.status === "resolved") status = "done";
    else if (thread || stage.status === "running") status = "running";
    else status = "pending";

    const gateId = gate?.id ?? stage.gateId;
    if (stage.status !== status || stage.gateId !== gateId) {
      next[index] = { ...stage, status, gateId, note: stage.note ?? failure, updatedAt: facts.at };
      if (status === "pending") return { stages: next, effect: { kind: "ready", stage } };
    }
    if (status !== "done") break;
  }
  return { stages: next };
}
