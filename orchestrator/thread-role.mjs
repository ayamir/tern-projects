export function threadRole(thread) {
  const profile = thread.profile?.split("-", 1)[0];
  if (profile === "reviewer" || thread.reviews || thread.reviewed_pr?.url) return "reviewer";
  return profile === "research" ? "researcher" : "worker";
}
