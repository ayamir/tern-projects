// Tracks: work split into batches, with optional ordered stages inside a batch.
import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { now, readJson, writeJson } from "./lib.ts";
import { validPrUrl, type PrStatus } from "./pr.ts";
import type { Project } from "./project.ts";
import { idPattern as threadIdPattern, load as loadThread } from "./thread.ts";
import { declareStages, stageIdPattern, validateStages } from "./track-stages.ts";
import type { TrackStage } from "./types.ts";

export interface Batch {
  id: string;
  title: string;
  after?: string[];
  thread?: string;
  pr?: string;
  hold?: string;
  done?: string;
  stages?: TrackStage[];
  // What GitHub last said about this batch's PR; ignored once the batch points at another PR.
  prStatus?: PrStatus;
}

// tracks/<id>.json
export interface Track {
  id: string;
  title: string;
  goal?: string;
  source?: string;
  batches: Batch[];
  shelved?: { reason: string; revisit: string; at: string };
  createdAt?: string;
  updatedAt?: string;
}

// `undefined` leaves a field as it is.
export interface BatchChanges {
  title?: string;
  after?: string[];
  thread?: string;
  pr?: string;
  hold?: string;
  done?: string;
  resume?: boolean;
  prStatus?: PrStatus;
  stages?: unknown;
}

const idPattern = /^k-[0-9]{4,}$/;

function line(value: unknown, name: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || /[\r\n]/.test(text)) throw new Error(`${name} 需要填写单行文字`);
  return text;
}
const optional = (value: unknown, name: string): string | undefined => value === undefined ? undefined : line(value, name);

function assertAcyclic(batches: readonly Batch[]): void {
  const byId = new Map(batches.map((batch) => [batch.id, batch]));
  const settled = new Set<string>();
  const visit = (id: string, path: readonly string[]): void => {
    if (path.includes(id)) throw new Error(`前置批次形成环：${[...path.slice(path.indexOf(id)), id].join(" → ")}`);
    if (settled.has(id)) return;
    for (const before of byId.get(id)!.after ?? []) {
      if (!byId.has(before)) throw new Error(`批次 ${id} 的前置批次 ${before} 不存在`);
      visit(before, [...path, id]);
    }
    settled.add(id);
  };
  for (const { id } of batches) visit(id, []);
}

// Every record passes here after a read and before a write.
function validate(track: Track, id: string): Track {
  if (track?.id !== id) throw new Error(`专题记录与 ${id} 不符`);
  line(track.title, "title");
  optional(track.goal, "goal");
  if (track.source !== undefined && !threadIdPattern.test(track.source)) throw new Error("source 需要线程编号，例如 t-0001");
  if (track.shelved !== undefined) {
    line(track.shelved?.reason, "reason");
    line(track.shelved?.revisit, "revisit");
  }
  if (!Array.isArray(track.batches)) throw new Error("batches 必须是数组");
  for (const batch of track.batches) {
    // Commas separate the batches in --after.
    if (typeof batch?.id !== "string" || !/^[^\s/,]+$/.test(batch.id)) throw new Error("批次编号不能为空，也不能包含空白、/ 或逗号");
    line(batch.title, `批次 ${batch.id} 的 title`);
    optional(batch.hold, `批次 ${batch.id} 的 hold`);
    optional(batch.done, `批次 ${batch.id} 的 done`);
    if (batch.after !== undefined && !Array.isArray(batch.after)) throw new Error(`批次 ${batch.id} 的 after 必须是数组`);
    if (batch.thread !== undefined && !threadIdPattern.test(batch.thread)) throw new Error(`批次 ${batch.id} 的 thread 需要线程编号`);
    if (batch.pr !== undefined && !validPrUrl(batch.pr)) throw new Error(`批次 ${batch.id} 的 pr 需要完整的 GitHub PR 地址`);
    if (batch.stages !== undefined) validateStages(batch.stages);
  }
  if (new Set(track.batches.map((batch) => batch.id)).size !== track.batches.length) throw new Error("批次编号重复");
  assertAcyclic(track.batches);
  return track;
}

export function ids(project: Project): string[] {
  const path = project.path("tracks");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) throw new Error("项目 tracks 路径必须是目录");
  return readdirSync(path).filter((name) => name.endsWith(".json") && idPattern.test(name.slice(0, -5)))
    .map((name) => name.slice(0, -5)).sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

export function load(project: Project, id: string): Track {
  if (!idPattern.test(id)) throw new Error("需要专题编号，例如 k-0001");
  const path = project.path("tracks", `${id}.json`);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) throw new Error(`找不到专题 ${id}`);
  if (!stat.isFile()) throw new Error(`专题 ${id} 的记录必须是普通文件`);
  return validate(readJson<Track>(path)!, id);
}

function save(project: Project, track: Track): Track {
  validate(track, track.id);
  mkdirSync(project.path("tracks"), { recursive: true });
  writeJson(project.path("tracks", `${track.id}.json`), track, true);
  return track;
}

export function parseRef(ref: string | undefined): { id: string; batchId?: string } {
  const [id, batchId, extra] = (ref ?? "").split("/");
  if (!idPattern.test(id) || batchId === "" || extra !== undefined) throw new Error("需要专题编号 k-0001，或批次 k-0001/<批次>");
  return { id, batchId };
}

function parseBatchRef(ref: string | undefined): { id: string; batchId: string } {
  const { id, batchId } = parseRef(ref);
  if (!batchId) throw new Error("需要写明批次，例如 k-0001/A");
  return { id, batchId };
}

export function parseStageRef(ref: string | undefined): { id: string; batchId: string; stageId: string } {
  const [id, batchId, stageId, extra] = (ref ?? "").split("/");
  if (!idPattern.test(id) || !batchId || !stageId || !stageIdPattern.test(stageId) || extra !== undefined) {
    throw new Error("需要写明阶段，例如 k-0001/A/execute");
  }
  return { id, batchId, stageId };
}

export const isStageRef = (ref: string): boolean => ref.split("/").length > 2;

function findBatch(track: Track, batchId: string): Batch {
  const batch = track.batches.find((item) => item.id === batchId);
  if (!batch) throw new Error(`专题 ${track.id} 没有批次 ${batchId}`);
  return batch;
}

export function findStage(track: Track, batchId: string, stageId: string): { batch: Batch & { stages: TrackStage[] }; stage: TrackStage } {
  const batch = findBatch(track, batchId);
  const stage = batch.stages?.find(({ id }) => id === stageId);
  if (!stage) throw new Error(`批次 ${track.id}/${batchId} 没有阶段 ${stageId}`);
  return { batch: batch as Batch & { stages: TrackStage[] }, stage };
}

// A gate can name a whole track, a batch, or a stage.
export function requireRef(project: Project, ref: string): string {
  if (isStageRef(ref)) {
    const { id, batchId, stageId } = parseStageRef(ref);
    findStage(load(project, id), batchId, stageId);
    return ref;
  }
  const { id, batchId } = parseRef(ref);
  const track = load(project, id);
  if (batchId) findBatch(track, batchId);
  return ref;
}

export function requireBatch(project: Project, ref: string | undefined): Batch {
  const { id, batchId } = parseBatchRef(ref);
  return findBatch(load(project, id), batchId);
}

export function add(project: Project, input: { title?: string; goal?: string; source?: string }): Track {
  const title = line(input.title, "--title"), goal = optional(input.goal, "--goal");
  return project.lock(() => {
    const source = input.source === undefined ? undefined : loadThread(project, input.source).id;
    const sequence = Number(ids(project).at(-1)?.slice(2) ?? 0) + 1;
    return save(project, { id: `k-${String(sequence).padStart(4, "0")}`, title, goal, source, batches: [], createdAt: now() });
  });
}

// A new batch needs a title; an existing one keeps every field that is not named.
export function applyBatch(track: Track, batchId: string, changes: BatchChanges): Track {
  const { resume, stages, ...fields } = changes;
  if ([fields.done !== undefined, fields.hold !== undefined, resume].filter(Boolean).length > 1) throw new Error("--done、--hold 和 --resume 只能用一个");
  const named = Object.fromEntries(Object.entries({
    ...fields, title: optional(fields.title, "--title"), hold: optional(fields.hold, "--hold"), done: optional(fields.done, "--done"),
  }).filter(([, value]) => value !== undefined));
  if (!resume && stages === undefined && !Object.keys(named).length) throw new Error("没有要修改的内容");
  const existing = track.batches.find((batch) => batch.id === batchId);
  if (!existing && !named.title) throw new Error(`专题 ${track.id} 没有批次 ${batchId}；新增批次需要 --title`);
  const batch = { ...existing, id: batchId, ...named } as Batch;
  if (stages !== undefined) batch.stages = declareStages(stages, existing?.stages);
  if (!batch.stages?.length) delete batch.stages;
  else if (fields.thread !== undefined || fields.done !== undefined) throw new Error("多阶段批次请用 tp track stage 绑定线程或更新状态");
  if (resume || fields.done !== undefined) delete batch.hold;
  if (resume || fields.hold !== undefined) delete batch.done;
  if (!batch.after?.length) delete batch.after;
  return validate({ ...track, batches: existing ? track.batches.map((item) => item === existing ? batch : item) : [...track.batches, batch] }, track.id);
}

export function updateBatch(project: Project, ref: string | undefined, changes: BatchChanges): Track {
  const { id, batchId } = parseBatchRef(ref);
  return changeTrack(project, id, (track) => {
    if (changes.thread !== undefined) loadThread(project, changes.thread);
    return applyBatch(track, batchId, changes);
  });
}

export function changeTrack(project: Project, id: string, update: (track: Track) => Track): Track {
  return project.lock(() => {
    const track = load(project, id), next = update(track);
    return next === track ? track : save(project, { ...next, updatedAt: now() });
  });
}

// tp thread start --track: the batch follows its new thread and no longer waits.
export function bindThread(project: Project, ref: string, thread: string): Track {
  const { id, batchId } = parseBatchRef(ref);
  return project.lock(() => {
    const track = load(project, id), { hold: _hold, ...batch } = findBatch(track, batchId);
    if (batch.stages?.length) throw new Error("需要写明阶段，例如 k-0001/A/execute");
    return save(project, { ...track, batches: track.batches.map((item) => item.id === batchId ? { ...batch, thread } : item), updatedAt: now() });
  });
}

export function shelve(project: Project, id: string, input: { reason?: string; revisit?: string }): Track {
  const reason = line(input.reason, "--reason"), revisit = line(input.revisit, "--revisit");
  return project.lock(() => {
    const at = now();
    return save(project, { ...load(project, id), shelved: { reason, revisit, at }, updatedAt: at });
  });
}

export function resume(project: Project, id: string): Track {
  return project.lock(() => {
    const { shelved, ...track } = load(project, id);
    return shelved ? save(project, { ...track, updatedAt: now() }) : track;
  });
}
