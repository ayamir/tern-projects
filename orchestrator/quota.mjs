import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { now } from "./lib.mjs";

const run = promisify(execFile);
const durations = { minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 604_800_000 };
const nativeWindows = { "5h": "5 hours", weekly: "Weekly" };

function label(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function timestamp(value) {
  const time = Date.parse(value);
  return time > 0 ? new Date(time).toISOString() : undefined;
}

function percent(value) {
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined;
}

async function commandText(command, args) {
  const PATH = [process.env.PATH, join(homedir(), ".local", "bin")].filter(Boolean).join(delimiter);
  const { stdout } = await run(command, args, {
    env: { ...process.env, PATH }, timeout: 15_000, maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
}

async function commandJson(command, args) {
  return JSON.parse(await commandText(command, args));
}

function stripModelSuffix(model) {
  return String(model ?? "").trim().replace(/\[[^\]]+\]$/, "");
}

function groupAlias(ref) {
  const lower = ref.toLowerCase();
  if (!lower.startsWith("auto/")) return undefined;
  return `group/auto-${lower.slice(5).replace(/[^a-z0-9]+/g, "-")}`;
}

export function parseMagpieGroups(stdout) {
  const groups = new Map();
  for (const raw of String(stdout ?? "").split(/\r?\n/)) {
    const line = raw.replace(/\s+←.*$/, "").trimEnd();
    const match = /(?:^|\s{2,})((?:group|auto)\/\S+)\s+\S+\s+(.+)$/i.exec(line);
    if (!match) continue;
    const ref = match[1].toLowerCase();
    const members = match[2].split(/\s*·\s*/).map((part) => part.trim()).filter(Boolean);
    if (!members.length) continue;
    groups.set(ref, members);
    const alias = groupAlias(ref);
    if (alias && !groups.has(alias)) groups.set(alias, members);
  }
  return groups;
}

async function magpieGroups() {
  try {
    return parseMagpieGroups(await commandText("magpie", ["groups"]));
  } catch {
    return new Map();
  }
}

function expandGroupTargets(ref, groups, visited = new Set()) {
  const key = stripModelSuffix(ref).toLowerCase();
  if (visited.has(key)) return [];
  const members = groups.get(key);
  if (!members) return [];
  visited.add(key);
  const targets = [];
  for (const member of members) {
    const cleaned = stripModelSuffix(member);
    if (/^(?:group|auto)\//i.test(cleaned)) {
      targets.push(...expandGroupTargets(cleaned, groups, visited));
      continue;
    }
    const match = /^([^/:]+)\/([^:\s]+)/.exec(cleaned);
    if (match) targets.push({ quota_provider: match[1].toLowerCase(), quota_model: match[2] });
  }
  return targets;
}

function resolveProfileTargets(profile, groups) {
  if (profile.quota_model) {
    return [{ quota_provider: profile.quota_provider, quota_model: profile.quota_model }];
  }
  const baseModel = stripModelSuffix(profile.model);
  if (profile.quota_provider !== "antigravity" && /^(?:group|auto)\//i.test(baseModel) && groups?.size) {
    const expanded = expandGroupTargets(baseModel, groups);
    if (expanded.length) return expanded;
  }
  return [{ quota_provider: profile.quota_provider, quota_model: profile.model }];
}

async function magpieSubscriptions() {
  const accounts = await commandJson("magpie", ["quota", "subscription", "--json"]);
  if (!Array.isArray(accounts)) throw new TypeError("expected Magpie subscription list");
  return accounts.filter((account) => label(account?.provider)).map((account) => ({
    provider: account.provider,
    name: label(account.name) ?? account.provider,
    plan: label(account.plan),
    account: label(account.user)?.replace(/^([^@]{1,2})[^@]*(@[^@]+)$/, "$1…$2"),
    error: account.error ? "unavailable" : undefined,
    windows: Array.isArray(account.windows) ? account.windows.filter((window) => label(window?.name)).map((window) => ({
      name: window.name.trim(),
      remaining: percent(window.remaining),
      resetsAt: timestamp(window.resetsAt),
      unlimited: window.unlimited === true || undefined,
      display: label(window.display),
    })) : [],
  }));
}

async function antigravitySubscriptions() {
  const data = await commandJson(process.env.TP_ANTIGRAVITY || "agy", ["usage", "--json"]);
  if (data?.status !== "SUCCESS") throw new Error("Antigravity quota unavailable");
  const groups = data.command?.data?.groups;
  if (!Array.isArray(groups)) throw new TypeError("expected Antigravity quota groups");
  const windows = groups.flatMap((group) => {
    if (!Array.isArray(group?.buckets)) return [];
    return group.buckets.flatMap((bucket) => {
      const name = Object.hasOwn(nativeWindows, bucket?.window) ? nativeWindows[bucket.window] : label(bucket?.name);
      const remaining = percent(Number.isFinite(bucket?.remaining_fraction) ? bucket.remaining_fraction * 100 : undefined);
      if (!name || remaining === undefined) return [];
      return [{
        name, remaining, group: label(group.name), resetsAt: timestamp(bucket.reset_time),
        pool: label(bucket.id)?.split("-", 1)[0],
      }];
    });
  });
  return [{ provider: "antigravity", name: "Antigravity", windows }];
}

async function quotaSource(id, read) {
  try {
    return { id, subscriptions: await read() };
  } catch (error) {
    const reason = error.code === "ENOENT" ? "missing"
      : error.killed ? "timeout"
      : error instanceof SyntaxError || error instanceof TypeError ? "invalid"
      : "unavailable";
    return { id, subscriptions: [], error: reason };
  }
}

export async function quotaSnapshot({ magpie = true, antigravity = true } = {}) {
  const reads = [];
  if (magpie) reads.push(quotaSource("magpie", magpieSubscriptions));
  if (antigravity) reads.push(quotaSource("antigravity", antigravitySubscriptions));
  return { sources: await Promise.all(reads), updated: now() };
}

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

function targetQuota(target, accounts, now) {
  let best;
  const model = target.quota_model ?? "";
  const pool = /^gemini(?:-|$)/i.test(model) ? "gemini" : /^(?:claude|gpt)(?:-|$)/i.test(model) ? "3p" : undefined;
  for (const account of accounts) {
    if (account.provider !== target.quota_provider || account.error) continue;
    let tightest;
    for (const window of account.windows) {
      if (account.provider === "antigravity" && (!pool || window.pool !== pool)) continue;
      const rated = windowScore(window, target, now);
      if (rated && (!tightest || rated.score < tightest.score)) tightest = { ...rated, provider: account.provider };
    }
    if (tightest && (!best || tightest.score > best.score)) best = tightest;
  }
  return best;
}

function profileQuota(profile, accounts, now, groups) {
  const targets = resolveProfileTargets(profile, groups);
  let best;
  for (const target of targets) {
    const rated = targetQuota(target, accounts, now);
    if (rated && (!best || rated.score > best.score)) best = rated;
  }
  if (!best && profile.quota_provider) {
    for (const target of targets) {
      if (target.quota_provider === profile.quota_provider) continue;
      const rated = targetQuota({ quota_provider: profile.quota_provider, quota_model: target.quota_model }, accounts, now);
      if (rated && (!best || rated.score > best.score)) best = rated;
    }
  }
  return best;
}

export async function chooseProfile(candidates, defaultName) {
  const fallback = candidates.find(({ name }) => name === defaultName) ?? candidates[0];
  if (candidates.length === 1) return { profile: fallback.name, reason: "single-candidate" };
  const needsMagpie = candidates.some(({ quota_provider }) => quota_provider !== "antigravity");
  const needsGroups = candidates.some((profile) =>
    !profile.quota_model && profile.quota_provider !== "antigravity" && /^(?:group|auto)\//i.test(stripModelSuffix(profile.model)));
  const [{ sources }, groups] = await Promise.all([
    quotaSnapshot({
      magpie: needsMagpie,
      antigravity: candidates.some(({ quota_provider }) => quota_provider === "antigravity"),
    }),
    needsGroups ? magpieGroups() : new Map(),
  ]);
  const accounts = sources.flatMap(({ subscriptions }) => subscriptions);
  const now = Date.now();
  const rated = candidates.map((profile) => ({ profile, quota: profileQuota(profile, accounts, now, groups) }));
  const available = rated.filter(({ quota }) => quota?.score > 0);
  if (available.length) {
    const selected = available.reduce((best, entry) =>
      entry.quota.score > best.quota.score || (entry.quota.score === best.quota.score && entry.profile.name === fallback.name) ? entry : best);
    const { name, remaining, resetsAt, unlimited, provider } = selected.quota;
    return {
      profile: selected.profile.name, reason: "quota", provider: provider ?? selected.profile.quota_provider,
      window: { name, remaining, resetsAt, unlimited },
    };
  }
  const unread = rated.filter(({ quota }) => !quota);
  const next = unread.find(({ profile }) => profile.name === fallback.name) ?? unread[0];
  return next ? { profile: next.profile.name, reason: "quota-unavailable" } : { profile: null, reason: "quota-exhausted" };
}
