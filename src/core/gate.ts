import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { elapsed, record } from "./ledger.ts";
import { now, readJson, writeJson } from "./lib.ts";
import type { Project } from "./project.ts";
import { requireRef } from "./track.ts";

const idPattern = /^g-[0-9]{4,}$/;
const kinds = ["dispatch", "merge", "decision"] as const;
const actions = { approve: "approved", reject: "rejected", defer: "deferred", close: "closed" } as const;

export interface Gate {
  id: string;
  kind: typeof kinds[number];
  title: string;
  summary: string;
  behavior?: string;
  architecture?: string;
  risks?: string;
  ref?: string;
  // The track (k-0001) or batch (k-0001/A) this gate decides.
  track?: string;
  options: string[];
  status: "pending" | typeof actions[keyof typeof actions];
  createdAt: string;
  resolvedAt?: string;
  choice?: string;
  decisionNote?: string;
}

function ids(project: Project): string[] {
  const path = project.path("gates");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) throw new Error("项目 gates 路径必须是目录");
  return readdirSync(path).filter((name) => name.endsWith(".json") && idPattern.test(name.slice(0, -5)))
    .map((name) => name.slice(0, -5));
}

function load(project: Project, id: string): Gate {
  const path = project.path("gates", `${id}.json`);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) throw new Error(`找不到闸门 ${id}`);
  if (!stat.isFile()) throw new Error(`闸门 ${id} 的记录必须是普通文件`);
  const gate = readJson<Gate>(path);
  if (gate?.id !== id) throw new Error(`闸门记录与 ${id} 不符`);
  return gate;
}

export function list(project: Project, all = false): Gate[] {
  return ids(project).map((id) => load(project, id)).filter((gate) => all || gate.status === "pending")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id, "en", { numeric: true }));
}

type GateInput = Partial<Pick<Gate, "title" | "summary" | "behavior" | "architecture" | "risks" | "ref" | "track" | "options">> & { kind?: string };

function summarize(details: (string | undefined)[]): string {
  return details.filter((detail): detail is string => !!detail).map((detail) => {
    const chars = [...detail.replace(/\s+/g, " ")];
    return chars.length > 28 ? chars.slice(0, 28).join("") + "…" : chars.join("");
  }).join(" · ");
}

export function summaryDerived(gate: Gate): boolean {
  return gate.summary === summarize([gate.behavior, gate.architecture, gate.risks]);
}

export function add(project: Project, input: GateInput): Gate {
  const kind = kinds.find((value) => value === input.kind);
  if (!kind) throw new Error("--kind 接受 dispatch、merge 或 decision");
  const title = input.title?.trim();
  const behavior = input.behavior?.trim() || undefined;
  const architecture = input.architecture?.trim() || undefined;
  const risks = input.risks?.trim() || undefined;
  const summary = input.summary?.trim() || summarize([behavior, architecture, risks]);
  if (!title || [...title].length > 40 || /[\r\n]/.test(title)) throw new Error("--title 需要 1 至 40 个字符的单行标题");
  if (!summary) throw new Error("--summary 需要填写摘要");
  const options = input.options?.map((option) => option.trim()) ?? ["批准", "打回"];
  if (options.some((option) => !option || /[\r\n]/.test(option)) || new Set(options).size !== options.length) {
    throw new Error("每个 --option 需要填写不同的单行选项");
  }
  return project.lock(() => {
    const track = input.track === undefined ? undefined : requireRef(project, input.track);
    const sequence = ids(project).reduce((last, id) => Math.max(last, Number(id.slice(2))), 0) + 1;
    if (!Number.isSafeInteger(sequence)) throw new Error("闸门编号超出可用范围");
    const id = `g-${String(sequence).padStart(4, "0")}`;
    const gate: Gate = { id, kind, title, summary, behavior, architecture, risks, ref: input.ref?.trim() || undefined, track, options, status: "pending", createdAt: now() };
    mkdirSync(project.path("gates"), { recursive: true });
    writeJson(project.path("gates", `${id}.json`), gate, true);
    return gate;
  });
}

export function resolve(project: Project, id: string, action: string, { choice, note }: { choice?: string; note?: string } = {}): Gate {
  if (!idPattern.test(id)) throw new Error("需要闸门编号，例如 g-0001");
  if (!Object.hasOwn(actions, action)) throw new Error("--action 接受 approve、reject、defer 或 close");
  const status = actions[action as keyof typeof actions];
  choice = choice?.trim();
  note = note?.trim();
  return project.lock(() => {
    // Check the directory before opening a record by its validated ID.
    const directory = lstatSync(project.path("gates"), { throwIfNoEntry: false });
    if (directory && !directory.isDirectory()) throw new Error("项目 gates 路径必须是目录");
    const gate = load(project, id);
    if (choice !== undefined && !gate.options.includes(choice)) throw new Error(`${id} 没有选项「${choice}」`);
    if (gate.status === status && (choice === undefined || choice === gate.choice) && (note === undefined || note === gate.decisionNote)) return gate;
    const closing = status === "closed" && gate.status !== "closed" && (choice === undefined || choice === gate.choice);
    if (gate.status !== "pending" && !closing) {
      throw new Error(`${id} 已记录为 ${gate.status}，请刷新查看`);
    }
    const result: Gate = {
      ...gate, status, resolvedAt: gate.resolvedAt ?? now(), choice: choice ?? gate.choice, decisionNote: note ?? gate.decisionNote,
    };
    writeJson(project.path("gates", `${id}.json`), result, true);
    if (gate.status === "pending") {
      record(project, "gate.resolved", { gateId: id, kind: gate.kind, decision: result.choice ?? status, waitMs: elapsed(gate.createdAt, result.resolvedAt) });
    }
    return result;
  });
}
