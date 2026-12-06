export const ROLES = ["worker", "reviewer", "researcher"];

// The task role is recorded when a thread starts and is independent of the client profile.
// Threads started before roles were recorded keep the original profile-based inference.
export function threadRole(thread) {
  if (ROLES.includes(thread.role)) return thread.role;
  const profile = thread.profile?.split("-", 1)[0];
  if (profile === "reviewer" || thread.reviews || thread.reviewed_pr?.url) return "reviewer";
  return profile === "research" ? "researcher" : "worker";
}
