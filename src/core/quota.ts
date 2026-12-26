import { execFile, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { nativeCodexEnv } from "./config.ts";
import { now } from "./lib.ts";

// One rate-limit window as the dashboard shows it: percent remaining and when it resets.
export interface QuotaWindow {
  name: string;
  remaining: number;
  resetsAt?: string;
  unlimited?: boolean;
  group?: string;
  pool?: string;
}

// One provider account's subscription and its windows.
export interface QuotaSubscription {
  provider: string;
  name?: string;
  plan?: string;
  windows: QuotaWindow[];
  error?: string;
}

export type QuotaError = "missing" | "timeout" | "invalid" | "unavailable";

export interface QuotaSource {
  id: string;
  subscriptions: QuotaSubscription[];
  error?: QuotaError;
}

export interface QuotaSnapshot {
  sources: QuotaSource[];
  updated: string;
}

export type QuotaReader = (options: { providers: string[] }) => Promise<{ sources: { subscriptions: QuotaSubscription[] }[] }>;

// The profile fields quota selection reads (config.ts Profile satisfies it).
export interface QuotaCandidate {
  name: string;
  model?: string;
  quota_provider: string;
  quota_model?: string;
}

export interface QuotaChoice {
  profile: string | null;
  reason: "single-candidate" | "quota" | "quota-unavailable" | "quota-exhausted";
  provider?: string;
  window?: { name: string; remaining?: number; resetsAt?: string; unlimited?: boolean };
}

export interface RatedWindow { score: number; name: string; remaining?: number; resetsAt?: string; unlimited?: boolean; provider?: string }

// Provider payloads, as far as this module reads them; every field is validated before use.
interface ClaudeUsagePeriod { utilization?: number; resets_at?: string }
interface ClaudeUsage {
  five_hour?: ClaudeUsagePeriod;
  seven_day?: ClaudeUsagePeriod;
  limits?: unknown;
  [key: string]: unknown;
}
interface ClaudeLimit {
  kind?: unknown;
  group?: string;
  percent?: number;
  percent_precise?: number;
  resets_at?: string;
  scope?: { surface?: unknown; model?: { display_name?: unknown; id?: unknown } };
}
interface ClaudeOauth { accessToken?: string; subscriptionType?: unknown }
interface CodexWindow { usedPercent?: number; windowDurationMins?: number; resetsAt?: number }
interface CodexSnapshot { primary?: CodexWindow; secondary?: CodexWindow; planType?: unknown }
interface CodexRateLimits { rateLimits?: CodexSnapshot; rateLimitsByLimitId?: Record<string, CodexSnapshot> }
interface CodexFrame { id?: unknown; error?: unknown; result?: CodexRateLimits }
interface AntigravityBucket { window?: string; name?: unknown; id?: unknown; remaining_fraction?: number; reset_time?: string }
interface AntigravityUsage { status?: unknown; command?: { data?: { groups?: unknown } } }
type CommandError = NodeJS.ErrnoException & { killed?: boolean };

const run = promisify(execFile);
const durations: Record<string, number> = { minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 604_800_000 };
const nativeWindows: Record<string, string> = { "5h": "5 hours", weekly: "Weekly" };
const claudePeriods: Record<string, string> = { session: "5 hours", five_hour: "5 hours", weekly: "7 days", seven_day: "7 days" };
const commandTimeout = 12_000;

function label(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function timestamp(value: unknown): string | undefined {
  const time = value instanceof Date ? value.getTime() : Date.parse(value as string);
  return time > 0 ? new Date(time).toISOString() : undefined;
}

function percent(value: number | undefined): number | undefined {
  return Number.isFinite(value) && value! >= 0 && value! <= 100 ? value : undefined;
}

function commandEnv() {
  const PATH = [process.env.PATH, join(homedir(), ".local", "bin")].filter(Boolean).join(delimiter);
  return { ...process.env, PATH };
}

async function commandText(command: string, args: string[]): Promise<string> {
  const { stdout } = await run(command, args, {
    env: commandEnv(), timeout: commandTimeout, maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
}

async function commandJson(command: string, args: string[]): Promise<unknown> {
  return JSON.parse(await commandText(command, args));
}

function usageWindow(name: string | undefined, used: number | undefined, reset: unknown): QuotaWindow | undefined {
  if (!name || !Number.isFinite(used) || used! < 0) return;
  return { name, remaining: Math.max(0, 100 - used!), resetsAt: timestamp(reset) };
}

export function claudeUsageWindows(input: unknown): QuotaWindow[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("expected Claude usage");
  const data = input as ClaudeUsage;
  const windows = new Map<string, QuotaWindow>();
  function add(period: string | undefined, model: string | undefined, used: number | undefined, reset: unknown): void {
    if (!period) return;
    const name = model ? `${period} · ${model}` : period;
    const window = usageWindow(name, used, reset);
    if (window) windows.set(name.toLowerCase(), window);
  }
  add("5 hours", undefined, data.five_hour?.utilization, data.five_hour?.resets_at);
  add("7 days", undefined, data.seven_day?.utilization, data.seven_day?.resets_at);
  for (const model of ["Opus", "Sonnet", "Fable"]) {
    const entry = data[`seven_day_${model.toLowerCase()}`] as ClaudeUsagePeriod | undefined;
    add("7 days", model, entry?.utilization, entry?.resets_at);
  }
  for (const limit of (Array.isArray(data.limits) ? data.limits : []) as (ClaudeLimit | null | undefined)[]) {
    const model = label(limit?.scope?.model?.display_name) ?? label(limit?.scope?.model?.id);
    if (!limit || limit.scope?.surface || (label(limit.kind)?.endsWith("_scoped") && !model)) continue;
    const period = Object.hasOwn(claudePeriods, limit.group!) ? claudePeriods[limit.group!] : undefined;
    add(period, model, limit.percent_precise ?? limit.percent, limit.resets_at);
  }
  return [...windows.values()];
}

async function claudeCredential(): Promise<ClaudeOauth | undefined> {
  const directory = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  try {
    const credentials = JSON.parse(await readFile(join(directory, ".credentials.json"), "utf8")) as { claudeAiOauth?: ClaudeOauth };
    if (credentials.claudeAiOauth?.accessToken) return credentials.claudeAiOauth;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (process.platform !== "darwin" || process.env.CLAUDE_CONFIG_DIR) return;
  const credentials = await commandJson("/usr/bin/security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"]) as { claudeAiOauth?: ClaudeOauth };
  return credentials.claudeAiOauth;
}

async function claudeSubscriptions(): Promise<QuotaSubscription[]> {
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
  return [{ provider: "claude", name: "Claude Code", plan: label(credential!.subscriptionType), windows }];
}

function codexRateLimits(): Promise<CodexRateLimits> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.TP_CODEX || "codex", ["app-server", "-c", 'model_provider="openai"'], {
      env: nativeCodexEnv(commandEnv()), stdio: ["pipe", "pipe", "ignore"],
    });
    const lines = createInterface({ input: child.stdout });
    let settled = false;
    function finish(error: Error | null, result?: CodexRateLimits): void {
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
      else resolve(result!);
    }
    const timer = setTimeout(() => finish(Object.assign(new Error("Codex quota timed out"), { code: "ETIMEDOUT" })), commandTimeout);
    const send = (frame: unknown): boolean => child.stdin.write(`${JSON.stringify(frame)}\n`);
    child.on("error", finish);
    child.stdin.on("error", finish);
    lines.on("close", () => finish(new Error("Codex app server closed before returning quota")));
    lines.on("line", (line) => {
      let frame: CodexFrame | null;
      try { frame = JSON.parse(line); } catch { return; }
      if (frame?.id !== 1 && frame?.id !== 2) return;
      if (frame!.error || !frame!.result) return finish(new Error("Codex quota unavailable"));
      if (frame!.id === 2) return finish(null, frame!.result);
      send({ method: "initialized" });
      send({ id: 2, method: "account/rateLimits/read" });
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "tp-quota", version: "1.0.0" } } });
  });
}

function rollingPeriod(minutes: number | undefined): string | undefined {
  if (!Number.isSafeInteger(minutes) || minutes! <= 0) return;
  if (minutes! % 1440 === 0) return `${minutes! / 1440} days`;
  if (minutes! % 60 === 0) return `${minutes! / 60} hours`;
  return `${minutes} minutes`;
}

export function codexUsageWindows(data: CodexRateLimits | null | undefined): QuotaWindow[] {
  const snapshots: Record<string, CodexSnapshot> = data?.rateLimitsByLimitId ?? {};
  const shared = snapshots.codex ?? data?.rateLimits;
  function windows(snapshot: CodexSnapshot | undefined, model?: string): QuotaWindow[] {
    return [snapshot?.primary, snapshot?.secondary].flatMap((window) => {
      const period = rollingPeriod(window?.windowDurationMins);
      const reset = window?.resetsAt! > 0 ? new Date(window!.resetsAt! * 1000) : undefined;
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

async function codexSubscriptions(): Promise<QuotaSubscription[]> {
  const data = await codexRateLimits();
  const plan = label((data.rateLimitsByLimitId?.codex ?? data.rateLimits)?.planType);
  return [{ provider: "codex", name: "ChatGPT", plan, windows: codexUsageWindows(data) }];
}

async function antigravitySubscriptions(): Promise<QuotaSubscription[]> {
  const data = await commandJson(process.env.TP_ANTIGRAVITY || "agy", ["usage", "--json"]) as AntigravityUsage | null;
  if (data?.status !== "SUCCESS") throw new Error("Antigravity quota unavailable");
  const groups = data!.command?.data?.groups;
  if (!Array.isArray(groups)) throw new TypeError("expected Antigravity quota groups");
  const windows = (groups as ({ name?: unknown; buckets?: unknown } | null | undefined)[]).flatMap((group): QuotaWindow[] => {
    if (!Array.isArray(group?.buckets)) return [];
    return (group.buckets as (AntigravityBucket | null | undefined)[]).flatMap((bucket) => {
      const name = Object.hasOwn(nativeWindows, bucket?.window!) ? nativeWindows[bucket!.window!] : label(bucket?.name);
      const remaining = percent(Number.isFinite(bucket?.remaining_fraction) ? bucket!.remaining_fraction! * 100 : undefined);
      if (!name || remaining === undefined) return [];
      return [{
        name, remaining, group: label(group.name), resetsAt: timestamp(bucket!.reset_time),
        pool: label(bucket!.id)?.split("-", 1)[0],
      }];
    });
  });
  return [{ provider: "antigravity", name: "Antigravity", windows }];
}

async function quotaSource(id: string, read: () => Promise<QuotaSubscription[]>): Promise<QuotaSource> {
  try {
    return { id, subscriptions: await read() };
  } catch (error) {
    const failure = error as CommandError;
    const reason = failure.code === "ENOENT" ? "missing"
      : failure.killed || failure.code === "ETIMEDOUT" || failure.name === "TimeoutError" ? "timeout"
      : error instanceof SyntaxError || error instanceof TypeError ? "invalid"
      : "unavailable";
    return { id, subscriptions: [], error: reason };
  }
}

const quotaReaders: Record<string, () => Promise<QuotaSubscription[]>> = { claude: claudeSubscriptions, codex: codexSubscriptions, antigravity: antigravitySubscriptions };

export async function quotaSnapshot({ providers = Object.keys(quotaReaders) }: { providers?: string[] } = {}): Promise<QuotaSnapshot> {
  const reads = [...new Set(providers)].filter((id) => Object.hasOwn(quotaReaders, id)).map((id) => quotaSource(id, quotaReaders[id]));
  return { sources: await Promise.all(reads), updated: now() };
}

// A window's period and its model scope ("7 days · Claude Opus" applies only to that model).
export function windowShape(window: Pick<QuotaWindow, "name">): { duration?: number; scopeModel?: string } {
  const [name, scope] = String(window.name ?? "").toLowerCase().split(/\s*·\s*/, 2);
  const scopeModel = scope?.replace(/^claude\s+/, "").replace(/[^a-z0-9]+/g, "-");
  const period = /^(\d+)\s*(minutes?|hours?|days?|weeks?)$/.exec(name);
  const duration = period ? Number(period[1]) * durations[period[2].replace(/s$/, "")] : { daily: durations.day, weekly: durations.week }[name];
  return { duration, scopeModel };
}

// Antigravity meters Gemini models and third-party (Claude, GPT) models in separate pools.
export function quotaPool(model: string): "gemini" | "3p" | undefined {
  return /^gemini(?:-|$)/i.test(model) ? "gemini" : /^(?:claude|gpt)(?:-|$)/i.test(model) ? "3p" : undefined;
}

// Codex and Claude have shared windows. Antigravity additionally requires a model pool.
export function hasQuotaPool({ quota_provider, quota_model, model }: Omit<QuotaCandidate, "name">): boolean {
  return Object.hasOwn(quotaReaders, quota_provider)
    && (quota_provider !== "antigravity" || quotaPool(quota_model ?? model ?? "") !== undefined);
}

function windowScore(window: QuotaWindow, profile: { quota_model?: string; model?: string }, now: number): RatedWindow | undefined {
  const { duration, scopeModel } = windowShape(window);
  const model = String(profile.quota_model ?? profile.model ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-");
  if (scopeModel && !model.includes(scopeModel)) return;
  if (!duration) return;
  if (window.unlimited) return { score: Infinity, name: window.name, unlimited: true };
  const { remaining, resetsAt } = window;
  if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100) return;
  const timeLeft = Date.parse(resetsAt as string) - now;
  const shareLeft = timeLeft > 0 ? Math.min(1, timeLeft / duration) : 1;
  return { score: remaining / shareLeft, name: window.name, remaining, resetsAt };
}

// Each account counts its tightest matching window, and the best account wins.
function targetQuota(target: { quota_provider: string; quota_model?: string }, accounts: QuotaSubscription[], now: number): RatedWindow | undefined {
  let best: RatedWindow | undefined;
  const pool = quotaPool(target.quota_model ?? "");
  for (const account of accounts) {
    if (account.provider !== target.quota_provider || account.error) continue;
    let tightest: RatedWindow | undefined;
    for (const window of account.windows) {
      if (account.provider === "antigravity" && (!pool || window.pool !== pool)) continue;
      const rated = windowScore(window, target, now);
      if (rated && (!tightest || rated.score < tightest.score)) tightest = { ...rated, provider: account.provider };
    }
    if (tightest && (!best || tightest.score > best.score)) best = tightest;
  }
  return best;
}

// A profile's rating, as dispatch rates it. A missing quota model falls back to the profile's model.
export function candidateQuota(profile: QuotaCandidate, accounts: QuotaSubscription[], now: number): RatedWindow | undefined {
  return targetQuota({ quota_provider: profile.quota_provider, quota_model: profile.quota_model ?? profile.model }, accounts, now);
}

export async function chooseProfile(candidates: QuotaCandidate[], defaultName: string, readQuota: QuotaReader = quotaSnapshot): Promise<QuotaChoice> {
  const fallback = candidates.find(({ name }) => name === defaultName) ?? candidates[0];
  if (candidates.length === 1) return { profile: fallback.name, reason: "single-candidate" };
  const { sources } = await readQuota({ providers: candidates.map(({ quota_provider }) => quota_provider) });
  const accounts = sources.flatMap(({ subscriptions }) => subscriptions);
  const now = Date.now();
  const rated = candidates.map((profile) => ({ profile, quota: candidateQuota(profile, accounts, now) }));
  const available = rated.filter((entry): entry is { profile: QuotaCandidate; quota: RatedWindow } => entry.quota?.score! > 0);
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
