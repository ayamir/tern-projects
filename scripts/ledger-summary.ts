#!/usr/bin/env node
// Read-only summary of a project's ledger.jsonl, for comparing policies, profiles and repositories:
//   node scripts/ledger-summary.ts <slug | project directory> [--root DIR] [--policy ID] [--since ISO] [--json]
// It runs outside the kernel and writes nothing (docs/v2-architecture.md, 账本与外部观察者).
import { existsSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { REWORK_REASONS, type LedgerEntry, type LedgerEvents, type TurnUsage } from "../src/core/ledger.ts";
import { readJson, readText, validateSlug } from "../src/core/lib.ts";
import { validPrUrl } from "../src/core/pr.ts";
import { rootOf, runIdPattern } from "../src/core/project.ts";
import { threadRole } from "../src/core/roles.ts";
import { idPattern } from "../src/core/thread.ts";
import type { ThreadRecord } from "../src/core/types.ts";

type Entry = { [E in keyof LedgerEvents]: LedgerEntry<E> }[keyof LedgerEvents];
type EntryOf<E extends keyof LedgerEvents> = Extract<Entry, { event: E }>;
interface Filter { policy?: string; since?: string }

interface Turn { role: string; profile: string; model: string | null; error: boolean; usage: TurnUsage }
interface Thread {
  id: string; role: string; profile: string; model: string | null; policy: string | null; repo: string | null; title: string;
  startedAt: number; pr: string | null; reviews: string | null; turns: Turn[]; reworkedAt: number[]; reworkCount: number;
  // What a reviewer concluded in round 1, and why the thread was sent back to work.
  firstVerdict: Verdict | null; reworkReasons: string[];
  resolved: { durationMs: number | null; merged: boolean | null } | null; launches: string[];
}
type Verdict = "PASS" | "BLOCK";
// One pull request with the threads that wrote and reviewed it. `firstReviewPassed` is an inference, null while
// unknown; `firstVerdict` is what the first reviewer to conclude round 1 recorded, null without a record.
interface Pair { pr: string; workers: string[]; reviewers: string[]; reviewRounds: number; firstReviewPassed: boolean | null; firstVerdict: Verdict | null }

const count = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;
const known = (values: (number | null)[]): number[] => values.filter((value) => value !== null);
// Null when nothing was reported, which is not the same as zero.
const sum = (values: (number | null)[]): number | null => known(values).length ? known(values).reduce((total, value) => total + value, 0) : null;
const mean = (values: (number | null)[]): number | null => known(values).length ? sum(values)! / known(values).length : null;
const ascending = (values: (number | null)[]): number[] => known(values).sort((a, b) => a - b);
function median(values: (number | null)[]): number | null {
  const sorted = ascending(values), middle = sorted.length >> 1;
  return sorted.length ? mean(sorted.length % 2 ? [sorted[middle]] : sorted.slice(middle - 1, middle + 1)) : null;
}

function parseEntry(line: string): Entry | null {
  try {
    const entry = JSON.parse(line);
    return entry?.v === 1 && typeof entry.event === "string" && entry.data && typeof entry.data === "object" && Number.isFinite(Date.parse(entry.ts)) ? entry : null;
  } catch { return null; }
}

function readRecord<T>(path: string): T | null {
  try { return readJson<T>(path); } catch { return null; }
}

// The input an agent reports excludes what it read from its cache.
const tokens = ({ usage }: Turn): number | null => sum([usage.inputTokens, usage.outputTokens, usage.cachedTokens]);

function turnOf({ data }: EntryOf<"turn.completed">, role: string): Turn {
  const { inputTokens, outputTokens, cachedTokens, costUsd } = data.usage ?? {};
  return { role, profile: data.profile, model: data.model, error: data.error === true,
    usage: { inputTokens: count(inputTokens), outputTokens: count(outputTokens), cachedTokens: count(cachedTokens), costUsd: count(costUsd) } };
}

// Lines written before a field existed lack it; the thread's own record then fills the gap.
function threadOf(id: string, entries: Entry[], record: ThreadRecord | null): Thread {
  const of = <E extends keyof LedgerEvents>(event: E) => entries.filter((entry) => entry.event === event) as unknown as EntryOf<E>[];
  const dispatch = of("thread.started")[0], start = dispatch?.data, end = of("thread.resolved").at(-1)?.data, reworks = of("thread.reworked");
  // A corrected report enters its round again, and the last entry stands.
  const first = of("review.verdict").findLast(({ data }) => data.round === 1 && (data.verdict === "PASS" || data.verdict === "BLOCK"));
  const role = start?.role ?? end?.role ?? (record ? threadRole(record) : "unknown");
  const turns = of("turn.completed").map((entry) => turnOf(entry, role));
  const launches = [record?.launch?.fresh_from?.launch, ...entries.map(({ launchId }) => launchId), record?.launch?.id];
  return {
    id, role, profile: start?.profile ?? turns[0]?.profile ?? end?.profile ?? record?.profile ?? "", model: turns[0]?.model ?? start?.model ?? end?.model ?? null,
    // The policy the work was dispatched under; only a log without that record takes a later label.
    policy: (dispatch ? dispatch.policyId : entries.find(({ policyId }) => policyId)?.policyId) ?? null, repo: start?.repo ?? (record?.repo || null), title: start?.title ?? record?.title ?? "",
    startedAt: Date.parse(dispatch ? dispatch.ts : record?.created ?? entries[0].ts),
    pr: end?.pr ?? (record?.pr || null),
    // A reviewer still open may have named its pull request only in the report its first verdict was read from.
    reviews: end?.reviews ?? start?.reviews ?? (record?.reviews || record?.reviewed_pr?.url || (validPrUrl(first?.data.pr) ? first!.data.pr : null)),
    turns, reworkedAt: reworks.map(({ ts }) => Date.parse(ts)), reworkCount: Math.max(count(end?.reworkCount) ?? 0, reworks.length),
    firstVerdict: first?.data.verdict ?? null, reworkReasons: reworks.map(({ data }) => String(data.reason ?? "prompt")),
    resolved: end ? { durationMs: count(end.totalDurationMs), merged: end.prMerged ?? null } : null,
    launches: [...new Set(launches)].filter((launch) => launch !== undefined && runIdPattern.test(launch)) as string[],
  };
}

const prKey = (url: string): string => url.toLowerCase().replace(/\/0+(?=\d+$)/, "/");

// Older ledgers hold no verdicts, so a first review is also inferred to have passed when the pull
// request was merged and no worker was sent back to it after the first reviewer started.
function pairsOf(threads: Thread[]): Pair[] {
  const reviewersOf = Map.groupBy(threads.filter(({ role, reviews }) => role === "reviewer" && reviews), ({ reviews }) => prKey(reviews!));
  const workersOf = Map.groupBy(threads.filter(({ role, pr }) => role === "worker" && pr), ({ pr }) => prKey(pr!));
  return [...workersOf].filter(([pr]) => reviewersOf.has(pr)).map(([pr, group]): Pair => {
    const workers = group.toSorted((a, b) => a.startedAt - b.startedAt), reviewers = reviewersOf.get(pr)!, [first] = workers;
    const reviewedAt = Math.min(...reviewers.map(({ startedAt }) => startedAt));
    const fixes = workers.flatMap(({ reworkedAt, startedAt }, index) => index ? [startedAt, ...reworkedAt] : reworkedAt);
    const sentBack = fixes.some((time) => time > reviewedAt);
    const merged = workers.some(({ resolved }) => resolved?.merged === true);
    const unknown = !first.resolved || (!sentBack && (workers.some(({ reworkCount, reworkedAt }) => reworkCount > reworkedAt.length)
      || (!merged && first.resolved.merged === null)));
    return {
      pr, workers: workers.map(({ id }) => id), reviewers: reviewers.map(({ id }) => id),
      reviewRounds: reviewers.reduce((total, { reworkCount }) => total + 1 + reworkCount, 0),
      firstReviewPassed: unknown ? null : !sentBack && merged,
      firstVerdict: reviewers.toSorted((a, b) => a.startedAt - b.startedAt).find(({ firstVerdict }) => firstVerdict)?.firstVerdict ?? null,
    };
  });
}

// A thread succeeded when it was resolved with its pull request merged, or without one.
const succeeded = ({ resolved, pr }: Thread): boolean => resolved !== null && (resolved.merged ?? !pr);
const threadTokens = ({ turns }: Thread): number | null => sum(turns.map(tokens));

function efficiency(threads: Thread[]) {
  const done = threads.filter(succeeded);
  return { succeeded: done.length, averageTokens: mean(done.map(threadTokens)), averageDurationMs: mean(done.map(({ resolved }) => resolved!.durationMs)) };
}

const costs = (turns: Turn[]) => ({
  costUsd: sum(turns.map(({ usage }) => usage.costUsd)), costUnknownTurns: turns.filter(({ usage }) => usage.costUsd === null).length,
});

function outcome(key: string, workers: Thread[], pairOf: Map<string, Pair>) {
  const resolved = workers.filter((thread) => thread.resolved), reworks = resolved.map(({ reworkCount }) => reworkCount);
  const pairs = resolved.map(({ id }) => pairOf.get(id)).filter((pair) => pair !== undefined);
  const reviewed = pairs.filter(({ firstReviewPassed }) => firstReviewPassed !== null), concluded = pairs.filter(({ firstVerdict }) => firstVerdict);
  return {
    key, resolved: resolved.length,
    withPr: resolved.filter(({ resolved }) => resolved!.merged !== null).length, merged: resolved.filter(({ resolved }) => resolved!.merged === true).length,
    reviewed: reviewed.length, firstReviewPassed: reviewed.filter(({ firstReviewPassed }) => firstReviewPassed).length,
    firstVerdicts: concluded.length, firstVerdictsPassed: concluded.filter(({ firstVerdict }) => firstVerdict === "PASS").length,
    reworkFree: reworks.filter((rounds) => !rounds).length, reworkRounds: sum(reworks) ?? 0, averageRework: mean(reworks),
    reworkDistribution: Object.fromEntries([...Map.groupBy(reworks, (rounds) => rounds)].map(([rounds, { length }]) => [rounds, length])),
    ...efficiency(workers), ...costs(workers.flatMap(({ turns }) => turns)),
  };
}

// The reasons threads were sent back to work: every named one, then any other the ledger has.
function reworksOf(threads: Thread[]) {
  const all = threads.flatMap(({ role, reworkReasons }) => reworkReasons.map((reason) => ({ role, reason })));
  return [...new Set([...REWORK_REASONS, "prompt", ...all.map(({ reason }) => reason)])].map((reason) => {
    const matching = all.filter((rework) => rework.reason === reason);
    return { reason, count: matching.length, workers: matching.filter(({ role }) => role === "worker").length };
  });
}

function usageOf(turns: Turn[], threads: Thread[]) {
  const keyOf = ({ role, profile, model }: Turn | Thread) => JSON.stringify([role, profile, model]);
  return [...Map.groupBy(turns, keyOf)].map(([key, group]) => {
    const cached = group.map(({ usage }) => usage).filter(({ inputTokens, cachedTokens }) => inputTokens !== null && cachedTokens !== null);
    const hits = sum(cached.map(({ cachedTokens }) => cachedTokens)), misses = sum(cached.map(({ inputTokens }) => inputTokens));
    const { role, profile, model } = group[0], total = (name: keyof TurnUsage) => sum(group.map(({ usage }) => usage[name]));
    return {
      role, profile, model, turns: group.length, errorTurns: group.filter(({ error }) => error).length,
      inputTokens: total("inputTokens"), outputTokens: total("outputTokens"), cachedTokens: total("cachedTokens"),
      cacheHitRate: hits !== null && hits + misses! > 0 ? hits / (hits + misses!) : null, usageUnknownTurns: group.filter((turn) => tokens(turn) === null).length,
      ...costs(group), ...efficiency(threads.filter((thread) => keyOf(thread) === key)),
    };
  });
}

const decisions = new Map([["批准", "approved"], ["打回", "rejected"], ["approved", "approved"], ["rejected", "rejected"], ["deferred", "deferred"]]);

function gatesOf(key: string, entries: EntryOf<"gate.resolved">[], statusOf: (id: string) => string | undefined) {
  // A gate with options of its own records the chosen text; its record says whether that approved it.
  const outcomes = entries.map(({ data }) => decisions.get(data.decision) ?? decisions.get(statusOf(data.gateId) ?? "") ?? "other");
  const waits = entries.map(({ data }) => count(data.waitMs)), total = (name: string) => outcomes.filter((value) => value === name).length;
  return { key, count: entries.length, approved: total("approved"), rejected: total("rejected"), deferred: total("deferred"), other: total("other"),
    medianWaitMs: median(waits), averageWaitMs: mean(waits) };
}

// The 90th percentile, or Infinity when the values are too alike to have a high end.
function highEnd(values: (number | null)[]): number {
  const sorted = ascending(values), high = sorted[Math.ceil(sorted.length * 0.9) - 1];
  return high > sorted[(sorted.length - 1) >> 1] ? high : Infinity;
}

function anomaliesOf(threads: Thread[], dir: string) {
  return [...Map.groupBy(threads, ({ role }) => role).values()].flatMap((peers) => {
    const highTokens = highEnd(peers.map(threadTokens)), highDuration = highEnd(peers.map(({ resolved }) => resolved?.durationMs ?? null));
    return peers.map((thread) => {
      const { id, role, title, reworkCount, turns, launches, resolved } = thread, errorTurns = turns.filter(({ error }) => error).length;
      const total = threadTokens(thread), durationMs = resolved?.durationMs ?? null;
      const reasons = [reworkCount > 0 && "rework", errorTurns > 0 && "error", (total ?? 0) >= highTokens && "tokens", (durationMs ?? 0) >= highDuration && "duration"].filter((reason) => reason !== false);
      const paths = [`threads/${id}/brief.md`, `threads/${id}/report.md`, ...launches.map((launch) => `.state/runs/${launch}/events.jsonl`)];
      return { thread: id, role, title, reasons, reworkCount, errorTurns, tokens: total, durationMs, files: paths.map((path) => ({ path, exists: existsSync(join(dir, path)) })) };
    });
  }).filter(({ reasons }) => reasons.length).sort((a, b) => b.reasons.length - a.reasons.length || a.thread.localeCompare(b.thread, "en", { numeric: true }));
}

export function summarize(dir: string, { policy, since }: Filter = {}) {
  const lines = readText(join(dir, "ledger.jsonl")).split("\n").filter((line) => line.trim());
  const entries = lines.map(parseEntry).filter((entry) => entry !== null);
  const byThread = Map.groupBy(entries.filter(({ threadId }) => idPattern.test(threadId ?? "")), ({ threadId }) => threadId!);
  const all = [...byThread].map(([id, group]) => threadOf(id, group, readRecord(join(dir, "threads", `${id}.json`))));
  // Filters choose whole threads, by their policy and dispatch time, after pairing: a review may run under another policy.
  const selected = (id: string | null, time: number) => (policy === undefined || id === policy) && (since === undefined || time >= Date.parse(since));
  const threads = all.filter(({ policy, startedAt }) => selected(policy, startedAt)), ids = new Set(threads.map(({ id }) => id));
  const loose = entries.filter((entry) => !entry.threadId && selected(entry.policyId ?? null, Date.parse(entry.ts)));
  const pairs = pairsOf(all).filter(({ workers }) => ids.has(workers[0]));
  const pairOf = new Map(pairs.map((pair) => [pair.workers[0], pair]));
  const workers = threads.filter(({ role }) => role === "worker");
  const by = (keyOf: (thread: Thread) => string) => [...Map.groupBy(workers, keyOf)].map(([key, group]) => outcome(key, group, pairOf));
  const control = loose.filter((entry) => entry.event === "turn.completed").map((entry) => turnOf(entry, "control"));
  const gates = loose.filter((entry) => entry.event === "gate.resolved");
  const statusOf = (id: string) => /^g-\d{4,}$/.test(id) ? readRecord<{ status?: string }>(join(dir, "gates", `${id}.json`))?.status : undefined;
  return {
    v: 1, project: basename(dir), dir, filter: { policy: policy ?? null, since: since ?? null },
    entries: entries.length, threads: threads.length, warnings: { badLines: lines.length - entries.length },
    workers: {
      total: outcome("total", workers, pairOf), byPolicy: by(({ policy }) => policy ?? "未标记"),
      byProfile: by(({ profile, model }) => `${profile} / ${model ?? "默认模型"}`), byRepo: by(({ repo }) => repo ?? "无仓库"),
    },
    reworks: reworksOf(threads), pairs, usage: usageOf([...threads.flatMap(({ turns }) => turns), ...control], threads),
    gates: { total: gatesOf("total", gates, statusOf), byKind: [...Map.groupBy(gates, ({ data }) => data.kind)].map(([kind, group]) => gatesOf(kind, group, statusOf)) },
    anomalies: anomaliesOf(threads, dir),
  };
}

type Summary = ReturnType<typeof summarize>;

const cell = (value: unknown): string => String(value).replace(/\s+/g, " ").replaceAll("|", "\\|");
const table = (headers: string[], rows: unknown[][]): string[] => rows.length
  ? [headers, headers.map((_, index) => index ? "---:" : "---"), ...rows].map((row) => `| ${row.map(cell).join(" | ")} |`) : ["无记录。"];
const number = (value: number | null, digits = 0): string => value === null ? "—" : value.toLocaleString("en-US", { maximumFractionDigits: digits });
const percent = (value: number | null): string => value === null ? "—" : `${number(value * 100, 1)}%`;
const share = (part: number, whole: number): string => whole ? `${percent(part / whole)}（${part}/${whole}）` : "—";
const duration = (ms: number | null): string => ms === null ? "—" : ms < 60_000 ? `${number(ms / 1000, 1)} 秒` : ms < 3_600_000 ? `${number(ms / 60_000, 1)} 分` : `${number(ms / 3_600_000, 1)} 小时`;
const money = ({ costUsd, costUnknownTurns }: { costUsd: number | null; costUnknownTurns: number }): string =>
  costUsd === null ? costUnknownTurns ? "未上报" : "—" : `$${costUsd.toFixed(2)}${costUnknownTurns ? `（${costUnknownTurns} 轮未上报）` : ""}`;
const roles: Record<string, string> = { worker: "执行者", reviewer: "复审者", researcher: "研究者", triager: "排查员", control: "协调者与调度员", unknown: "未知" };
const roleLabel = (role: string): string => Object.hasOwn(roles, role) ? roles[role] : role;
const kinds: Record<string, string> = { total: "全部", dispatch: "派工", merge: "合并", decision: "决策" };
const reasonLabels: Record<string, string> = { rework: "返工", error: "报错", tokens: "token 高", duration: "耗时高" };

export function render({ project, filter, entries, threads, warnings, workers, reworks, usage, gates, anomalies }: Summary): string {
  const outcomes = (label: string, rows: Summary["workers"]["byPolicy"]) => table(
    [label, "已结案", "PR 合并率", "首次复审通过率", "真实 R1", "零返工", "平均返工", "平均 token", "平均耗时", "费用"],
    rows.map((row) => [row.key === "total" ? "全部" : row.key, row.resolved, share(row.merged, row.withPr), share(row.firstReviewPassed, row.reviewed), share(row.firstVerdictsPassed, row.firstVerdicts),
      share(row.reworkFree, row.resolved), number(row.averageRework, 2), number(row.averageTokens), duration(row.averageDurationMs), money(row)]));
  const filters = [filter.policy !== null && `策略 \`${filter.policy}\``, filter.since !== null && `${filter.since} 起派工的线程`].filter(Boolean).join("，");
  const distribution = Object.entries(workers.total.reworkDistribution).map(([rounds, threads]) => `${rounds} 轮 ${threads} 个`).join("，");
  const reworked = sum(reworks.map(({ count }) => count)) ?? 0, workersReworked = sum(reworks.map(({ workers }) => workers)) ?? 0;
  return [
    `# 账本汇总 · ${project}`, "", `- 范围：${filters || "全部记录"}，${threads} 个线程`,
    ...(entries ? [] : ["- 没有可汇总的记录。"]),
    ...(warnings.badLines ? [`- 告警：跳过 ${warnings.badLines} 行无法解析的记录`] : []),
    "", "## 执行者结果", "",
    ...outcomes("范围", [workers.total]), "", ...outcomes("策略", workers.byPolicy), "", ...outcomes("档位 / 模型", workers.byProfile), "", ...outcomes("仓库", workers.byRepo), "",
    `- 返工分布：${distribution || "无"}，共 ${workers.total.reworkRounds} 轮。`,
    "- 首次复审通过：PR 已合并，且第一个复审线程启动后没有再续派执行者。同一 PR 只计一次，返工时间或合并状态不明的不计。复审后因其他原因续派也算未通过。",
    "- 真实 R1：取第一位给出第 1 轮判词的复审者，按账本的 `review.verdict` 计。没有判词的空复审不计入，「—」表示账本没有这类记录。",
    "- 平均 token 和平均耗时只算成功结案的线程：PR 已合并，或没有 PR。耗时从派工算到结案，包含等待。",
    "", "## 续派原因分布", "",
    ...table(["原因", "执行者", "占比", "全部角色", "占比"], reworked ? reworks.map(({ reason, count, workers }) =>
      [reason, workers, share(workers, workersReworked), count, share(count, reworked)]) : []),
    "", "## 用量与费用", "",
    ...table(["角色", "档位 / 模型", "轮次", "报错", "输入", "输出", "缓存读取", "缓存命中率", "平均 token", "平均耗时", "费用"], usage.map((row) => [
      roleLabel(row.role), `${row.profile} / ${row.model ?? "默认模型"}`, row.turns, row.errorTurns, number(row.inputTokens), number(row.outputTokens), number(row.cachedTokens),
      percent(row.cacheHitRate), number(row.averageTokens), duration(row.averageDurationMs), money(row)])),
    "", "- 输入不含缓存读取，命中率 = 缓存读取 ÷（输入 + 缓存读取）。「—」表示没有上报，或没有可计算的线程。",
    "", "## 闸门", "",
    ...table(["类型", "已决定", "批准", "打回", "暂缓", "其他", "等待中位数", "平均等待"], (gates.total.count ? [gates.total, ...gates.byKind] : []).map((row) =>
      [Object.hasOwn(kinds, row.key) ? kinds[row.key] : row.key, row.count, row.approved, row.rejected, row.deferred, row.other, duration(row.medianWaitMs), duration(row.averageWaitMs)])),
    "", "## 值得查看的线程", "",
    ...(anomalies.length ? ["有返工或报错，或者 token、耗时达到同角色的 P90。路径相对项目目录，划掉的文件已不存在。", ""] : ["无。"]),
    ...anomalies.flatMap((item) => [
      `- **${item.thread}** ${cell(item.title)}（${roleLabel(item.role)}）：${item.reasons.map((reason) => reasonLabels[reason]).join("、")}`
        + ` · 返工 ${item.reworkCount} 轮 · 报错 ${item.errorTurns} 轮 · token ${number(item.tokens)} · 耗时 ${duration(item.durationMs)}`,
      ...item.files.map(({ path, exists }) => exists ? `  - \`${path}\`` : `  - ~~${path}~~`),
    ]), "",
  ].join("\n");
}

if (import.meta.main) {
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: {
      root: { type: "string" }, policy: { type: "string" }, since: { type: "string" }, json: { type: "boolean" },
    } });
    const [target] = positionals;
    if (positionals.length !== 1) throw new Error("use node scripts/ledger-summary.ts <slug | project directory> [--root DIR] [--policy ID] [--since ISO] [--json]");
    if (values.since !== undefined && !Number.isFinite(Date.parse(values.since))) throw new Error("--since takes an ISO date or time");
    const path = /[/\\]|^\.+$/.test(target);
    if (!path) validateSlug(target);
    const dir = path ? resolve(target) : join(rootOf(values.root), target);
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`no project directory ${dir}`);
    const summary = summarize(dir, values);
    console.log(values.json ? JSON.stringify(summary, null, 2) : render(summary));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
