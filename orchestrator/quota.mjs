import { execFile, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { nativeCodexEnv } from "./config.mjs";
import { now } from "./lib.mjs";

const run = promisify(execFile);
const durations = { minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 604_800_000 };
const nativeWindows = { "5h": "5 hours", weekly: "Weekly" };
const claudePeriods = { session: "5 hours", five_hour: "5 hours", weekly: "7 days", seven_day: "7 days" };
const commandTimeout = 12_000;

function label(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function timestamp(value) {
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return time > 0 ? new Date(time).toISOString() : undefined;
}

function percent(value) {
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined;
}

function commandEnv() {
  const PATH = [process.env.PATH, join(homedir(), ".local", "bin")].filter(Boolean).join(delimiter);
  return { ...process.env, PATH };
}

async function commandText(command, args) {
  const { stdout } = await run(command, args, {
    env: commandEnv(), timeout: commandTimeout, maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
}

async function commandJson(command, args) {
  return JSON.parse(await commandText(command, args));
}

function usageWindow(name, used, reset) {
  if (!name || !Number.isFinite(used) || used < 0) return;
  return { name, remaining: Math.max(0, 100 - used), resetsAt: timestamp(reset) };
}

export function claudeUsageWindows(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new TypeError("expected Claude usage");
  const windows = new Map();
  function add(period, model, used, reset) {
    if (!period) return;
    const name = model ? `${period} · ${model}` : period;
    const window = usageWindow(name, used, reset);
    if (window) windows.set(name.toLowerCase(), window);
  }
  add("5 hours", undefined, data.five_hour?.utilization, data.five_hour?.resets_at);
  add("7 days", undefined, data.seven_day?.utilization, data.seven_day?.resets_at);
  for (const model of ["Opus", "Sonnet", "Fable"]) {
    const entry = data[`seven_day_${model.toLowerCase()}`];
    add("7 days", model, entry?.utilization, entry?.resets_at);
  }
  for (const limit of Array.isArray(data.limits) ? data.limits : []) {
    const model = label(limit?.scope?.model?.display_name) ?? label(limit?.scope?.model?.id);
    if (!limit || limit.scope?.surface || (label(limit.kind)?.endsWith("_scoped") && !model)) continue;
    const period = Object.hasOwn(claudePeriods, limit.group) ? claudePeriods[limit.group] : undefined;
    add(period, model, limit.percent_precise ?? limit.percent, limit.resets_at);
  }
  return [...windows.values()];
}

async function claudeCredential() {
  const directory = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  try {
    const credentials = JSON.parse(await readFile(join(directory, ".credentials.json"), "utf8"));
    if (credentials.claudeAiOauth?.accessToken) return credentials.claudeAiOauth;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (process.platform !== "darwin" || process.env.CLAUDE_CONFIG_DIR) return;
  const credentials = await commandJson("/usr/bin/security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"]);
  return credentials.claudeAiOauth;
}

async function claudeSubscriptions() {
  const credential = await claudeCredential();
  const token = label(credential?.accessToken);
  if (!token) throw new Error("Claude Code is not signed in");
  const response = await fetch("https://api.anthropic.com/api/oauth/usage", {
    headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20", Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(commandTimeout),
  });
  if (!response.ok) throw new Error("Claude quota unavailable");
  const windows = claudeUsageWindows(await response.json());
  return [{ provider: "claude", name: "Claude Code", plan: label(credential.subscriptionType), windows }];
}

function codexRateLimits() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.TP_CODEX || "codex", ["app-server", "-c", 'model_provider="openai"'], {
      env: nativeCodexEnv(commandEnv()), stdio: ["pipe", "pipe", "ignore"],
    });
    const lines = createInterface({ input: child.stdout });
    let settled = false;
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      if (child.pid) {
        child.kill();
        const kill = setTimeout(() => child.kill("SIGKILL"), 1000);
        kill.unref();
        child.once("exit", () => clearTimeout(kill));
      }
      if (error) reject(error);
      else resolve(result);
    }
    const timer = setTimeout(() => finish(Object.assign(new Error("Codex quota timed out"), { code: "ETIMEDOUT" })), commandTimeout);
    const send = (frame) => child.stdin.write(`${JSON.stringify(frame)}\n`);
    child.on("error", finish);
    child.stdin.on("error", finish);
    lines.on("close", () => finish(new Error("Codex app server closed before returning quota")));
    lines.on("line", (line) => {
      let frame;
      try { frame = JSON.parse(line); } catch { return; }
      if (frame?.id !== 1 && frame?.id !== 2) return;
      if (frame.error || !frame.result) return finish(new Error("Codex quota unavailable"));
      if (frame.id === 2) return finish(null, frame.result);
      send({ method: "initialized" });
      send({ id: 2, method: "account/rateLimits/read" });
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "tp-quota", version: "1.0.0" } } });
  });
}

function rollingPeriod(minutes) {
  if (!Number.isSafeInteger(minutes) || minutes <= 0) return;
  if (minutes % 1440 === 0) return `${minutes / 1440} days`;
  if (minutes % 60 === 0) return `${minutes / 60} hours`;
  return `${minutes} minutes`;
}

export function codexUsageWindows(data) {
  const snapshots = data?.rateLimitsByLimitId ?? {};
  const shared = snapshots.codex ?? data?.rateLimits;
  function windows(snapshot, model) {
    return [snapshot?.primary, snapshot?.secondary].flatMap((window) => {
      const period = rollingPeriod(window?.windowDurationMins);
      const reset = window?.resetsAt > 0 ? new Date(window.resetsAt * 1000) : undefined;
      const normalized = usageWindow(period && model ? `${period} · ${model}` : period, window?.usedPercent, reset);
      return normalized ? [normalized] : [];
    });
  }
  return [
    ...windows(shared),
    ...Object.entries(snapshots).flatMap(([id, snapshot]) => {
      const model = id.toLowerCase().replaceAll("_", "-").match(/(?:^|-)(gpt-[a-z0-9.-]+)$/)?.[1];
      return snapshot !== shared && model ? windows(snapshot, model) : [];
    }),
  ];
}

async function codexSubscriptions() {
  const data = await codexRateLimits();
  const plan = label((data.rateLimitsByLimitId?.codex ?? data.rateLimits)?.planType);
  return [{ provider: "codex", name: "ChatGPT", plan, windows: codexUsageWindows(data) }];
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
      : error.killed || error.code === "ETIMEDOUT" || error.name === "TimeoutError" ? "timeout"
      : error instanceof SyntaxError || error instanceof TypeError ? "invalid"
      : "unavailable";
    return { id, subscriptions: [], error: reason };
  }
}

const quotaReaders = { claude: claudeSubscriptions, codex: codexSubscriptions, antigravity: antigravitySubscriptions };

export async function quotaSnapshot({ providers = Object.keys(quotaReaders) } = {}) {
  const reads = [...new Set(providers)].filter((id) => Object.hasOwn(quotaReaders, id)).map((id) => quotaSource(id, quotaReaders[id]));
  return { sources: await Promise.all(reads), updated: now() };
}

function windowScore(window, profile, now) {
  const [name, scope] = String(window.name ?? "").toLowerCase().split(/\s*·\s*/, 2);
  const scopeModel = scope?.replace(/^claude\s+/, "").replace(/[^a-z0-9]+/g, "-");
  const model = String(profile.quota_model ?? profile.model ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-");
  if (scopeModel && !model.includes(scopeModel)) return;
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

export async function chooseProfile(candidates, defaultName, readQuota = quotaSnapshot) {
  const fallback = candidates.find(({ name }) => name === defaultName) ?? candidates[0];
  if (candidates.length === 1) return { profile: fallback.name, reason: "single-candidate" };
  const { sources } = await readQuota({ providers: candidates.map(({ quota_provider }) => quota_provider) });
  const accounts = sources.flatMap(({ subscriptions }) => subscriptions);
  const now = Date.now();
  const rated = candidates.map((profile) => ({
    profile, quota: targetQuota({ quota_provider: profile.quota_provider, quota_model: profile.quota_model ?? profile.model }, accounts, now),
  }));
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
