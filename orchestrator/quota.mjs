import { sh } from "./lib.mjs";

const durations = { minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 604_800_000 };

function windowScore(window, profile, now) {
  const [name, scope] = String(window.name ?? "").toLowerCase().split(/\s*·\s*/, 2);
  if (scope && !`${profile.quota_model ?? profile.model ?? ""}`.toLowerCase().includes(scope)) return;
  const period = /^(\d+)\s*(minutes?|hours?|days?|weeks?)$/.exec(name);
  const duration = period ? Number(period[1]) * durations[period[2].replace(/s$/, "")] : { daily: durations.day, weekly: durations.week }[name];
  if (!duration) return;
  if (window.unlimited) return { score: Infinity, name: window.name, unlimited: true };
  const { remaining, resetsAt } = window;
  if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100) return;
  const timeLeft = Date.parse(resetsAt) - now;
  const shareLeft = timeLeft > 0 ? Math.min(1, timeLeft / duration) : 1;
  return { score: remaining / shareLeft, name: window.name, remaining, resetsAt };
}

function profileQuota(profile, accounts, now) {
  let best;
  for (const account of accounts) {
    if (account?.provider !== profile.quota_provider || account.error || !Array.isArray(account.windows)) continue;
    let tightest;
    for (const window of account.windows) {
      const rated = window && windowScore(window, profile, now);
      if (rated && (!tightest || rated.score < tightest.score)) tightest = rated;
    }
    if (tightest && (!best || tightest.score > best.score)) best = tightest;
  }
  return best;
}

export function chooseProfile(candidates, defaultName) {
  const fallback = candidates.find(({ name }) => name === defaultName) ?? candidates[0];
  if (candidates.length === 1) return { profile: fallback.name, reason: "single-candidate" };
  const result = sh(["magpie", "quota", "subscription", "--json"], undefined, undefined, { timeout: 15_000 });
  let accounts;
  if (result.ok) {
    try { accounts = JSON.parse(result.stdout); } catch {}
  }
  if (!Array.isArray(accounts)) return { profile: fallback.name, reason: "quota-unavailable" };
  const now = Date.now();
  const rated = candidates.map((profile) => ({ profile, quota: profileQuota(profile, accounts, now) }));
  const available = rated.filter(({ quota }) => quota?.score > 0);
  if (available.length) {
    const selected = available.reduce((best, entry) =>
      entry.quota.score > best.quota.score || (entry.quota.score === best.quota.score && entry.profile.name === fallback.name) ? entry : best);
    const { name, remaining, resetsAt, unlimited } = selected.quota;
    return {
      profile: selected.profile.name, reason: "quota", provider: selected.profile.quota_provider,
      window: { name, remaining, resetsAt, unlimited },
    };
  }
  const unread = rated.filter(({ quota }) => !quota);
  const next = unread.find(({ profile }) => profile.name === fallback.name) ?? unread[0];
  return next ? { profile: next.profile.name, reason: "quota-unavailable" } : { profile: null, reason: "quota-exhausted" };
}
