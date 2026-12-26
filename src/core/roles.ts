// The single source of truth for roles. The CLI, prompts, dashboard snapshot and Tern plugin all
// read their role metadata from here.
import { join } from "node:path";
import { REPO } from "./lib.ts";
import type { ThreadRole } from "./types.ts";

export type RoleId = "coordinator" | "dispatcher" | ThreadRole;

export interface Role {
  readonly id: RoleId;
  readonly label: { readonly zh: string; readonly en: string };
  // Tern tab color, and which role names a tab that several share (highest wins).
  readonly color: string;
  readonly priority: number;
  readonly tone: string;
  // Where its launches work unless the request says otherwise.
  readonly workspace: "project" | "worktree" | "empty";
  // Finishes without waking the coordinator or dispatcher.
  readonly quiet: boolean;
  // Its instructions: a file under prompts/.
  readonly prompt: string;
}

const role = (id: RoleId, zh: string, en: string, color: string, priority: number, tone: string, workspace: Role["workspace"], quiet = false): Role =>
  ({ id, label: { zh, en }, color, priority, tone, workspace, quiet, prompt: `${id.toUpperCase()}.md` });

export const ROLES: readonly Role[] = [
  role("coordinator", "协调者", "Coordinator", "red", 6, "error", "project"),
  role("dispatcher", "调度员", "Dispatcher", "teal", 5, "info", "project"),
  role("reviewer", "复审者", "Reviewer", "green", 4, "success", "empty"),
  role("researcher", "研究者", "Researcher", "purple", 3, "pending", "worktree"),
  role("triager", "排查员", "Triager", "yellow", 2, "warning", "empty", true),
  role("worker", "执行者", "Worker", "blue", 1, "accent", "worktree"),
];

export const roleOf = (id: RoleId): Role => ROLES.find((entry) => entry.id === id)!;
export const promptFile = (id: RoleId): string => join(REPO, "prompts", roleOf(id).prompt);

export const THREAD_ROLES: readonly ThreadRole[] = ["worker", "reviewer", "researcher", "triager"];
export const isThreadRole = (value: unknown): value is ThreadRole => THREAD_ROLES.includes(value as ThreadRole);

// The role is recorded when a thread starts, independent of its profile. Without one it is
// inferred from what the thread reviews and from its profile's name.
export function threadRole(thread: { role?: unknown; profile?: string; reviews?: unknown; reviewed_pr?: { url?: unknown } | null }): ThreadRole {
  if (isThreadRole(thread.role)) return thread.role;
  const profile = thread.profile?.split("-", 1)[0];
  if (profile === "reviewer" || thread.reviews || thread.reviewed_pr?.url) return "reviewer";
  if (/^triager?$/i.test(profile ?? "")) return "triager";
  return profile === "research" ? "researcher" : "worker";
}
