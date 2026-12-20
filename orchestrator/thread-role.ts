import type { ThreadRole } from "./types.ts";

export const ROLES: ThreadRole[] = ["worker", "reviewer", "researcher", "triager"];

// The task role is recorded when a thread starts and is independent of the client profile.
// Threads started before roles were recorded keep the original profile-based inference.
export function threadRole(thread: { role?: unknown; profile?: string; reviews?: unknown; reviewed_pr?: { url?: unknown } | null }): ThreadRole {
  if (ROLES.includes(thread.role as ThreadRole)) return thread.role as ThreadRole;
  const profile = thread.profile?.split("-", 1)[0];
  if (profile === "reviewer" || thread.reviews || thread.reviewed_pr?.url) return "reviewer";
  if (/^triager?$/i.test(profile ?? "")) return "triager";
  return profile === "research" ? "researcher" : "worker";
}
