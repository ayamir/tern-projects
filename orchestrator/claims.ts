import { basename } from "node:path";
import { now, readJson, writeJson } from "./lib.ts";
import { repoPath, type Project } from "./project.ts";

export interface ClaimRecord {
  id: string;
  repo: string;
  branch?: string;
  note: string;
  owner?: string;
  createdAt: string;
}

interface State {
  sequence: number;
  claims: ClaimRecord[];
}

const statePath = (project: Project): string => project.path(".state", "claims.json");
const read = (project: Project): State => readJson(statePath(project), { sequence: 0, claims: [] });

// Writers replace the file atomically. A snapshot can read it without blocking a writer.
export const list = (project: Project): ClaimRecord[] => read(project).claims;

function resolveRepository(project: Project, value: string): string {
  const { settings: { repos } } = project.readSettings();
  const registered = repos.find(({ id, path }) => id === value || path === value);
  if (registered) return registered.path;
  const matches = repos.filter(({ path }) => basename(path) === value);
  if (matches.length > 1) throw new Error(`多个仓库名为「${value}」，请用仓库 ID 或路径`);
  return matches[0]?.path ?? repoPath(value);
}

export function add(project: Project, input: Pick<ClaimRecord, "repo" | "branch" | "note" | "owner">): ClaimRecord {
  const repository = input.repo.trim(), note = input.note.trim();
  if (!repository || !note) throw new Error("--repo 与 --note 需要填写内容");
  return project.lock(() => {
    const repo = resolveRepository(project, repository);
    const state = read(project);
    const sequence = state.sequence + 1;
    if (!Number.isSafeInteger(sequence)) throw new Error("声明编号超出可用范围");
    const claim: ClaimRecord = { id: `c-${String(sequence).padStart(4, "0")}`, repo, branch: input.branch?.trim() || undefined,
      note, owner: input.owner?.trim() || undefined, createdAt: now() };
    writeJson(statePath(project), { sequence, claims: [...state.claims, claim] }, true);
    return claim;
  });
}

export function remove(project: Project, id: string): ClaimRecord {
  if (!/^c-\d{4,}$/.test(id)) throw new Error("需要声明编号，例如 c-0001");
  return project.lock(() => {
    const state = read(project);
    const index = state.claims.findIndex((claim) => claim.id === id);
    if (index === -1) throw new Error(`找不到占用声明 ${id}`);
    const [claim] = state.claims.splice(index, 1);
    writeJson(statePath(project), state, true);
    return claim;
  });
}
