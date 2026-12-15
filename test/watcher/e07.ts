import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readJson, writeJson } from "../../orchestrator/lib.ts";
import { collect, observeGc, type GcReport } from "../../orchestrator/gc.ts";
import { Project } from "../../orchestrator/project.ts";
import { chooseProfile, type QuotaCandidate, type QuotaSnapshot, type QuotaWindow } from "../../orchestrator/quota.ts";
import { parseEventLine, serializeEventLine, type TelemetryEvent } from "../../orchestrator/telemetry/codec.ts";
import type { ThreadRecord } from "../../orchestrator/types.ts";
import {
  detectHotspots, hashChanges, listActiveChanges, MAX_FILES, projectChanges, type ChangeSet, type HotspotState, type ObservedChange,
} from "../../orchestrator/watcher/hotspots.ts";
import {
  inventoryResidue, observeQuota, projectGc, stepAlert, timings, type QuotaOptions, type QuotaSampler, type QuotaState,
  type AlertState, type ResidueOptions, type ResidueState,
} from "../../orchestrator/watcher/resources.ts";
import { fixture } from "../fixtures/runs.ts";

const KEY = "e07-private-observation-key-0123456789";
const SECRET = "synthetic-secret-e07-marker";
const MIN = 60_000, GiB = 1024 ** 3;
const slug = "alpha";
const iso = (ms: number) => new Date(ms).toISOString();
const T0 = Math.floor(Date.now() / 1000) * 1000;
const base = fileURLToPath(new URL("../..", import.meta.url));

type Alert = TelemetryEvent<"watcher.alert">;
type Cleanup = TelemetryEvent<"cleanup.completed">;
const alerts = (events: TelemetryEvent[]) => events.filter((e): e is Alert => e.event === "watcher.alert");
const transitions = (events: TelemetryEvent[]) => alerts(events).map(e => [e.payload.transition, e.payload.severity, e.payload.channels.join("+")]);
const cleaned = (events: TelemetryEvent[]) => events.filter((e): e is Cleanup => e.event === "cleanup.completed");
const released = (events: TelemetryEvent[]) => cleaned(events).reduce((sum, e) => sum + (e.payload.released_bytes ?? 0), 0);

// Every projection survives the v1 codec unchanged and carries no synthetic marker or private path.
function checked(events: TelemetryEvent[], ...forbidden: string[]): TelemetryEvent[] {
  for (const event of events) {
    const line = serializeEventLine(event);
    assert.deepEqual(parseEventLine(line), event);
    for (const marker of [SECRET, ...forbidden]) assert.ok(!line.includes(marker), `${event.event} leaks ${marker}`);
  }
  return events;
}

function clean(value: unknown, ...forbidden: string[]) {
  const text = JSON.stringify(value);
  for (const marker of [SECRET, ...forbidden]) assert.ok(!text.includes(marker), `output leaks ${marker}`);
}

// Paths, sizes and mtimes under a directory: an observation must leave them unchanged.
function tree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name), stat = lstatSync(path);
      out.push(`${path} ${stat.size} ${stat.mtimeMs} ${stat.ino}`);
      if (stat.isDirectory()) walk(path);
    }
  };
  walk(root);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Shared alert steps
// ---------------------------------------------------------------------------------------------

test("告警状态机：每个级别单独计连续样本，首次严重样本既不直接开单也不直接升级，缺样冻结", () => {
  const timing = timings.W08;
  const run = (levels: (string | null)[]) => {
    let state: AlertState | undefined;
    return levels.map((level, i) => {
      const { next, transition } = stepAlert(state, level === "lost" ? null : { level: level as never, sample: String(i), at: i * MIN }, timing);
      state = next;
      return transition ? `${transition.transition}:${transition.severity}` : "";
    });
  };
  assert.deepEqual(run(["warning", "critical"]), ["", "open:warning"]);
  assert.deepEqual(run(["critical", "critical"]), ["", "open:critical"]);
  assert.deepEqual(run(["warning", "warning", "critical", "critical"]), ["", "open:warning", "", "escalate:critical"]);
  assert.deepEqual(run(["warning", "warning", null, "lost", "lost", null]), ["", "open:warning", "", "", "", "recover:warning"]);
  assert.deepEqual(run(["warning", "warning", null, "hold", null, null]), ["", "open:warning", "", "", "", "recover:warning"]);
  // The same sample identity never counts twice.
  let state: AlertState | undefined;
  for (const at of [0, 1]) state = stepAlert(state, { level: "warning", sample: "same", at }, timing).next;
  assert.equal(state!.phase, "candidate");
  // A recurrence within the cooldown waits; it does not slip through at a lower level.
  assert.deepEqual(run(["critical", "critical", null, null, "critical", "critical"]), ["", "open:critical", "", "recover:critical", "", ""]);
});

// ---------------------------------------------------------------------------------------------
// W08 quota
// ---------------------------------------------------------------------------------------------

const sol: QuotaCandidate = { name: "sol", model: "gpt-6.2-sol", quota_provider: "codex" };
const astra: QuotaCandidate = { name: "astra", model: "gpt-6.2-astra", quota_provider: "codex" };
const neon: QuotaCandidate = { name: "neon", model: "gemini-4-neon", quota_provider: "antigravity" };
const sonnet: QuotaCandidate = { name: "native-claude", model: "claude-sonnet", quota_provider: "antigravity" };
const win = (name: string, remaining: number, resetsAt: number | undefined, extra: Partial<QuotaWindow> = {}): QuotaWindow =>
  ({ name, remaining, ...(resetsAt !== undefined && { resetsAt: iso(resetsAt) }), ...extra });
const snapshot = (updated: number, sources: QuotaSnapshot["sources"]): QuotaSnapshot => ({ updated: iso(updated), sources });
const RESET = T0 + 3 * 86_400_000;
const codexOnly = (updated: number, remaining: number, reset = RESET) =>
  snapshot(updated, [{ id: "codex", subscriptions: [{ provider: "codex", windows: [win("7 days", remaining, reset)] }] }]);

type Step = [number, QuotaSnapshot | null | QuotaSampler];
async function quotaRun(steps: Step[], options: Partial<QuotaOptions> = {}) {
  let state: QuotaState | undefined, previous: TelemetryEvent[] = [];
  const results = [];
  for (const [at, source] of steps) {
    const input = typeof source === "function" ? { sample: source } : { snapshot: source };
    const result = await observeQuota(slug, { candidates: [sol, astra], ...options, ...input, observedAt: iso(at), state, previous });
    checked(result.events);
    state = result.state;
    previous = [...previous, ...result.events];
    results.push(result);
  }
  return { results, previous, steps: results.map(r => transitions(r.events)) };
}

test("W08 复用选档规则：共享额度、多账户、模型范围与 Antigravity 池，剩余量取原始百分比", async () => {
  const reset5h = T0 + 2 * 3_600_000, reset7d = T0 + 6 * 86_400_000;
  const snap = snapshot(T0 - MIN, [
    { id: "codex", subscriptions: [
      // Account 1: its tightest window is 7 days (40% with most of the week left). Account 2 is tighter.
      { provider: "codex", windows: [win("5 hours", 80, reset5h), win("7 days", 40, reset7d), win("7 days · gpt-6-2-astra", 0, reset7d)] },
      { provider: "codex", windows: [win("7 days", 20, reset7d)] },
    ] },
    { id: "antigravity", subscriptions: [{ provider: "antigravity", windows: [
      win("Weekly", 70, reset7d, { pool: "gemini" }), win("Weekly", 5, reset7d, { pool: "3p" }),
    ] }] },
  ]);
  const candidates = [sol, astra, neon, sonnet];
  const { readings, events, group } = await observeQuota(slug, { candidates, observedAt: iso(T0), snapshot: snap });
  checked(events);
  const by = Object.fromEntries(readings.map(r => [r.profile, r]));
  assert.deepEqual([by.sol.availability, by.sol.pool, by.sol.window, by.sol.remaining_pct], ["available", "shared", "7 days", 40]);
  // Account 1 has no astra quota left, but each account counts its tightest window and the best account wins.
  assert.deepEqual([by.astra.availability, by.astra.pool, by.astra.remaining_pct], ["available", "shared", 20]);
  assert.deepEqual([by.neon.availability, by.neon.pool, by.neon.remaining_pct], ["available", "gemini", 70]);
  assert.deepEqual([by["native-claude"].availability, by["native-claude"].pool, by["native-claude"].remaining_pct], ["available", "3p", 5]);
  assert.equal(group, "available");
  const sampled = events.filter((e): e is TelemetryEvent<"quota.sampled"> => e.event === "quota.sampled");
  assert.deepEqual(sampled.map(e => [e.profile, e.payload.window_min, e.ts, e.time_quality]), candidates.map(c => [c.name, 10080, iso(T0 - MIN), "source"]));
  // Dispatch on the same snapshot picks from the same ratings and keeps its own return value.
  const choice = await chooseProfile(candidates, "sol", async () => snap);
  assert.equal(choice.reason, "quota");
  assert.equal(choice.window?.remaining, by[choice.profile!].remaining_pct);
  assert.deepEqual(await chooseProfile([astra], "astra", async () => { throw new Error("must not read"); }),
    { profile: "astra", reason: "single-candidate" });
  const scoped = await observeQuota(slug, { candidates: [sol, astra], observedAt: iso(T0),
    snapshot: snapshot(T0, [{ id: "codex", subscriptions: [snap.sources[0].subscriptions[0]] }]) });
  assert.deepEqual(scoped.readings.map(r => [r.profile, r.availability, r.pool, r.remaining_pct]),
    [["sol", "available", "shared", 40], ["astra", "exhausted", "model", 0]]);
});

test("W08 单候选与空候选不读额度；无限窗口、不可读、超时、过期快照与已重置窗口分开", async () => {
  const never = async () => { throw new Error("single candidate must not read quota"); };
  const single = await observeQuota(slug, { candidates: [sol], observedAt: iso(T0), sample: never });
  checked(single.events);
  assert.deepEqual(single.readings.map(r => r.availability), ["single_candidate"]);
  assert.equal(single.group, "single_candidate");
  assert.equal(alerts(single.events).length, 0);
  // The observation follows dispatch's input contract: no candidates, no sample and no alert.
  const none = await quotaRun([[T0, codexOnly(T0, 0)], [T0 + 5 * MIN, codexOnly(T0 + 5 * MIN, 0)]], { candidates: [] });
  assert.deepEqual(none.results.map(r => [r.skipped, r.events.length]), [["no_candidates", 0], ["no_candidates", 0]]);

  const unlimited = await observeQuota(slug, { candidates: [sol, astra], observedAt: iso(T0), snapshot: snapshot(T0, [
    { id: "codex", subscriptions: [{ provider: "codex", windows: [win("7 days", 0, undefined, { unlimited: true })] }] }]) });
  assert.deepEqual(unlimited.readings.map(r => [r.availability, r.remaining_pct]), [["unlimited", null], ["unlimited", null]]);
  assert.equal(unlimited.group, "available");

  // A stale snapshot without explicit extra sampling yields no sample at all.
  const stale = await observeQuota(slug, { candidates: [sol, astra], observedAt: iso(T0), snapshot: codexOnly(T0 - 11 * MIN, 50) });
  assert.deepEqual([stale.skipped, stale.events.length, stale.state.sampled_at], ["no_snapshot", 0, null]);
  // Explicit sampling merges one request per provider and passes an abort signal.
  const asked: string[][] = [];
  const merged = await observeQuota(slug, { candidates: [sol, astra, neon], observedAt: iso(T0), snapshot: codexOnly(T0 - 11 * MIN, 50),
    sample: async ({ providers, signal }) => { assert.ok(signal instanceof AbortSignal); asked.push(providers); return codexOnly(T0, 50); } });
  assert.deepEqual(asked, [["antigravity", "codex"]]);
  assert.deepEqual(merged.readings.map(r => [r.profile, r.availability, r.failure]),
    [["sol", "available", null], ["astra", "available", null], ["neon", "unavailable", "missing"]]);
  // A sampled snapshot obeys the same 10-minute rule as a cached one.
  const old = await observeQuota(slug, { candidates: [sol, astra], observedAt: iso(T0), sample: async () => codexOnly(T0 - 11 * MIN, 0) });
  assert.deepEqual(old.readings.map(r => [r.availability, r.failure]), [["unavailable", "unavailable"], ["unavailable", "unavailable"]]);
  assert.equal(old.group, "undetermined");

  const timeout = await observeQuota(slug, { candidates: [sol, astra], observedAt: iso(T0), deadlineMs: 20, sample: () => new Promise(() => {}) });
  assert.deepEqual(timeout.readings.map(r => [r.availability, r.failure]), [["unavailable", "timeout"], ["unavailable", "timeout"]]);
  assert.equal(timeout.group, "undetermined");

  // A window whose reset has passed no longer describes the cached remaining amount.
  const reset = await observeQuota(slug, { candidates: [sol, astra], observedAt: iso(T0), snapshot: codexOnly(T0 - MIN, 0, T0 - 1000) });
  assert.deepEqual(reset.readings.map(r => r.availability), ["unavailable", "unavailable"]);
  assert.equal(reset.group, "undetermined");

  // Three unreadable samples in a row raise only a local notice, from a source or only from accounts.
  const invalid = (at: number) => snapshot(at, [{ id: "codex", subscriptions: [], error: "invalid" }]);
  const sourceErrors = await quotaRun([[T0, invalid(T0)], [T0 + 5 * MIN, invalid(T0 + 5 * MIN)], [T0 + 10 * MIN, invalid(T0 + 10 * MIN)]]);
  assert.deepEqual(sourceErrors.results.map(r => r.readings[0].failure), ["invalid", "invalid", "invalid"]);
  assert.deepEqual(sourceErrors.steps, [[], [], [["open", "info", "local"]]]);
  const account = (at: number) => snapshot(at, [{ id: "codex", subscriptions: [{ provider: "codex", windows: [], error: "unavailable" }] }]);
  const accountErrors = await quotaRun([[T0, account(T0)], [T0 + 5 * MIN, account(T0 + 5 * MIN)], [T0 + 10 * MIN, account(T0 + 10 * MIN)]]);
  assert.deepEqual(accountErrors.results.map(r => r.readings[0].failure), ["unavailable", "unavailable", "unavailable"]);
  assert.deepEqual(accountErrors.steps, [[], [], [["open", "info", "local"]]]);
});

test("W08 阈值、同快照不重复计数、5 分钟限频、>15% 两次恢复与新窗口确证恢复", async () => {
  const run = await quotaRun([
    [T0, codexOnly(T0, 9)],
    [T0 + 5 * MIN, codexOnly(T0, 9)], // the same snapshot again: no second sample
    [T0 + 10 * MIN, codexOnly(T0 + 10 * MIN, 8)],
    [T0 + 12 * MIN, codexOnly(T0 + 12 * MIN, 1)], // within 5 minutes: skipped
    [T0 + 15 * MIN, codexOnly(T0 + 15 * MIN, 2)], // one critical sample does not escalate
    [T0 + 20 * MIN, codexOnly(T0 + 20 * MIN, 1)],
    [T0 + 25 * MIN, codexOnly(T0 + 25 * MIN, 12)],
    [T0 + 30 * MIN, codexOnly(T0 + 30 * MIN, 16)],
    [T0 + 35 * MIN, codexOnly(T0 + 35 * MIN, 14)],
    [T0 + 40 * MIN, codexOnly(T0 + 40 * MIN, 16)],
    [T0 + 45 * MIN, codexOnly(T0 + 45 * MIN, 17)],
  ]);
  assert.equal(run.results[1].events.filter(e => e.event === "quota.sampled").length, 0);
  assert.equal(run.results[3].skipped, "rate");
  assert.deepEqual(run.steps, [[], [], [["open", "warning", "local+inbox"]], [], [], [["escalate", "critical", "local+lark"]], [], [], [], [],
    [["recover", "critical", "local+lark"]]]);

  // A later window confirmed available recovers the older window at once.
  const renewed = await quotaRun([
    [T0, codexOnly(T0, 5)], [T0 + 5 * MIN, codexOnly(T0 + 5 * MIN, 5)],
    [T0 + 10 * MIN, codexOnly(T0 + 10 * MIN, 60, T0 + 10 * 86_400_000)],
  ]);
  assert.deepEqual(renewed.steps, [[], [["open", "warning", "local+inbox"]], [["recover", "warning", "local+inbox"]]]);
});

test("W08 补采快照以自身版本计数：完成晚于观测起点、随后复用同一对象也只算一次", async () => {
  const late = codexOnly(T0 + 1000, 8); // finished one second after the observation started
  const run = await quotaRun([[T0, async () => late], [T0 + 5 * MIN, late]]);
  assert.deepEqual(run.results.map(r => r.events.filter(e => e.event === "quota.sampled").length), [2, 0]);
  assert.deepEqual(run.steps, [[], []]);
  // The version ignores the order of sources and any the candidates do not use.
  const both = (order: string[]) => ({ ...codexOnly(T0 + 1000, 8), sources: order.map(id => ({ id, subscriptions: [{ provider: id, windows: [win("7 days", 8, RESET)] }] })) });
  const shuffled = await quotaRun([[T0, async () => both(["codex", "claude", "antigravity"])], [T0 + 5 * MIN, both(["antigravity", "codex"])]], { candidates: [sol, neon] });
  assert.deepEqual(shuffled.results.map(r => r.events.filter(e => e.event === "quota.sampled").length), [2, 0]);
  // Two projects sampling the same provider at the same time share one request.
  let calls = 0;
  const sample: QuotaSampler = async () => { calls++; await new Promise(done => setTimeout(done, 5)); return codexOnly(T0, 50); };
  await Promise.all(["alpha", "beta"].map(project => observeQuota(project, { observedAt: iso(T0), candidates: [sol, astra], sample })));
  assert.equal(calls, 1);
  // A reader that ignores the abort signal times out once and does not hold up the next request.
  let attempts = 0;
  const hung: QuotaSampler = () => ++attempts === 1 ? new Promise(() => {}) : Promise.resolve(codexOnly(T0 + 5 * MIN, 50));
  const retried = await quotaRun([[T0, hung], [T0 + 5 * MIN, hung]], { deadlineMs: 20 });
  assert.deepEqual(retried.results.map(r => [r.readings[0].availability, r.readings[0].failure]), [["unavailable", "timeout"], ["available", null]]);
});

test("W08 按真实重置窗口聚合，与候选顺序无关；新旧窗口各自计数，全组恢复同样遵守迟滞", async () => {
  // Two accounts: sol's best window keeps 40%, astra's best window (a different reset) keeps 2%.
  const multi = (at: number) => snapshot(at, [{ id: "codex", subscriptions: [
    { provider: "codex", windows: [win("7 days", 40, RESET), win("7 days · gpt-6-2-astra", 0, RESET)] },
    { provider: "codex", windows: [win("7 days", 2, RESET + 86_400_000)] },
  ] }]);
  const forward = await quotaRun([[T0, multi(T0)], [T0 + 5 * MIN, multi(T0 + 5 * MIN)]], { candidates: [sol, astra] });
  const backward = await quotaRun([[T0, multi(T0)], [T0 + 5 * MIN, multi(T0 + 5 * MIN)]], { candidates: [astra, sol] });
  assert.deepEqual(forward.steps, [[], [["open", "critical", "local+lark"]]]);
  assert.deepEqual(backward.steps, forward.steps);
  // The last 8% of one window and the first 8% of the next are two different objects.
  const twoResets = await quotaRun([[T0, codexOnly(T0, 8, T0 + 2 * MIN)], [T0 + 5 * MIN, codexOnly(T0 + 5 * MIN, 8, RESET)]]);
  assert.deepEqual(twoResets.steps, [[], []]);

  // Providers report one reset a moment earlier or later on each read. That is still one window.
  const jitter = await quotaRun([[T0, codexOnly(T0, 8, RESET - 230)], [T0 + 5 * MIN, codexOnly(T0 + 5 * MIN, 8, RESET + 410)],
    [T0 + 10 * MIN, codexOnly(T0 + 10 * MIN, 12, RESET + 900)]]);
  assert.deepEqual(jitter.steps, [[], [["open", "warning", "local+inbox"]], []]);
  // After a reset another window is the tightest. The renewed window still ends the old alert.
  const switched = (at: number, hours: number, reset: number) => snapshot(at, [{ id: "codex", subscriptions: [{ provider: "codex", windows: [
    win("5 hours", hours, reset), win("7 days", 40, RESET)] }] }]);
  const unselected = await quotaRun([[T0, switched(T0, 5, T0 + 240 * MIN)], [T0 + 5 * MIN, switched(T0 + 5 * MIN, 5, T0 + 240 * MIN)],
    [T0 + 10 * MIN, switched(T0 + 10 * MIN, 100, T0 + 310 * MIN)]]);
  assert.deepEqual(unselected.results.map(r => r.readings[0].window), ["5 hours", "5 hours", "7 days"]);
  assert.deepEqual(unselected.steps, [[], [["open", "warning", "local+inbox"]], [["recover", "warning", "local+inbox"]]]);

  // The whole group recovers only after two samples above 15%, or a new window confirmed available.
  const lowAgain = await quotaRun([0, 0, 1, 1].map((remaining, i) => [T0 + i * 5 * MIN, codexOnly(T0 + i * 5 * MIN, remaining)] as Step));
  assert.deepEqual(lowAgain.steps, [[], [["open", "critical", "local+lark"], ["open", "critical", "local+lark"]], [], []]);
  const healthy = await quotaRun([0, 0, 20, 30].map((remaining, i) => [T0 + i * 5 * MIN, codexOnly(T0 + i * 5 * MIN, remaining)] as Step));
  assert.deepEqual(healthy.steps.map(step => step.map(([transition]) => transition)), [[], ["open", "open"], [], ["recover", "recover"]]);
  const renewed = await quotaRun([[T0, codexOnly(T0, 0, T0 + 9 * MIN)], [T0 + 5 * MIN, codexOnly(T0 + 5 * MIN, 0, T0 + 9 * MIN)],
    [T0 + 10 * MIN, codexOnly(T0 + 10 * MIN, 80, RESET)]]);
  assert.deepEqual(renewed.steps.map(step => step.map(([transition]) => transition)), [[], ["open", "open"], ["recover", "recover"]]);
  // An undeterminable group freezes rather than recovers.
  const unknown = (at: number) => snapshot(at, [{ id: "codex", subscriptions: [], error: "timeout" }]);
  const frozen = await quotaRun([[T0, codexOnly(T0, 0)], [T0 + 5 * MIN, codexOnly(T0 + 5 * MIN, 0)],
    [T0 + 10 * MIN, unknown(T0 + 10 * MIN)], [T0 + 15 * MIN, unknown(T0 + 15 * MIN)]]);
  assert.equal(alerts(frozen.previous).filter(e => e.payload.transition === "recover").length, 0);
});

// One codex snapshot per 5 minutes: each step lists the accounts, as windows or an error.
const codexAccounts = (...steps: (QuotaWindow[] | "lost")[][]): Step[] => steps.map((accounts, i) => [T0 + i * 5 * MIN, snapshot(T0 + i * 5 * MIN, [{
  id: "codex", subscriptions: accounts.map(windows => windows === "lost" ? { provider: "codex", windows: [], error: "unavailable" } : { provider: "codex", windows }),
}])]);
const briefly = (steps: string[][][]) => steps.map(step => step.map(([transition, severity]) => `${transition}-${severity}`));

test("W08 重置时间按相对距离认定同一窗口：400 ms 抖动跨 5 分钟边界不拆分计数，也不误判为新窗口", async () => {
  // 200 ms either side of every possible 5-minute grid boundary, rounded or truncated.
  const edges = [0, 2.5 * MIN].map(offset => Math.ceil(RESET / (5 * MIN)) * 5 * MIN + offset);
  for (const edge of edges) {
    const counted = await quotaRun(codexAccounts([[win("7 days", 8, edge - 200)]], [[win("7 days", 8, edge + 200)]]));
    assert.deepEqual(briefly(counted.steps), [[], ["open-warning"]]);
    const held = await quotaRun(codexAccounts([[win("7 days", 8, edge - 300)]], [[win("7 days", 8, edge - 200)]], [[win("7 days", 12, edge + 200)]], [[win("7 days", 16, edge - 200)]], [[win("7 days", 17, edge + 200)]]));
    assert.deepEqual(briefly(held.steps), [[], ["open-warning"], [], [], ["recover-warning"]], "only two samples above 15% recover an unchanged window");
  }
  // The anchor outlives a recovery, so the cooldown still applies to the jittered window.
  const [edge] = edges;
  const again = await quotaRun(codexAccounts(...[8, 8, 20, 20, 8, 8].map((remaining, i) => [[win("7 days", remaining, edge + (i % 2 ? 200 : -200))]])));
  assert.deepEqual(briefly(again.steps), [[], ["open-warning"], [], ["recover-warning"], [], []]);
  // A window that resets and then reports no reset time until it is used is a new one.
  const idle = await quotaRun(codexAccounts([[win("5 hours", 2, T0 + 8 * MIN)]], [[win("5 hours", 2, T0 + 8 * MIN)]], [[win("5 hours", 100, undefined)]]));
  assert.deepEqual(briefly(idle.steps), [[], ["open-critical"], ["recover-critical"]]);
});

test("W08 新窗口确证只认原阻断账户：其他账户的窗口不触发恢复，原账户丢失时冻结", async () => {
  const other = [win("7 days", 40, RESET + 100 * MIN), win("7 days · gpt-6-2-astra", 0, RESET + 100 * MIN)];
  const low = [win("7 days", 2, RESET)];
  // astra is limited by the second account. Losing it, as an error or altogether, is no recovery:
  // its alert freezes, and the first account's own exhausted window becomes a second alert.
  for (const lost of [[other, "lost" as const], [other]]) {
    const run = await quotaRun(codexAccounts([other, low], [other, low], lost, lost, [other, low], [other, [win("7 days", 90, RESET + 7 * 24 * 60 * MIN)]]));
    assert.deepEqual(briefly(run.steps), [[], ["open-critical"], [], ["open-critical"], [], ["recover-critical"]]);
    assert.equal(alerts(run.results[5].events)[0].payload.alert_key, alerts(run.results[1].events)[0].payload.alert_key);
  }
  // Both accounts keep their reset times while the group goes 0, 0, 12: a later window of the other
  // account, or one in an account that is still limited, is no renewal.
  const week = (remaining: number) => win("7 days", remaining, RESET);
  const first = [win("5 hours", 0, T0 + 200 * MIN), week(40)], second = (weekly: number) => [win("5 hours", 80, T0 + 290 * MIN), week(weekly)];
  const unchanged = await quotaRun(codexAccounts([first, second(0)], [first, second(0)], [first, second(12)]));
  assert.deepEqual(unchanged.results.map(r => r.group), ["exhausted", "exhausted", "available"]);
  assert.deepEqual(briefly(unchanged.steps), [[], ["open-critical", "open-critical"], []]);
  const limited = [win("5 hours", 40, T0 + 290 * MIN), week(0)];
  const constrained = await quotaRun(codexAccounts(...[0, 0, 12].map(remaining => [[win("5 hours", remaining, T0 + 200 * MIN)], limited])));
  assert.deepEqual(briefly(constrained.steps), [[], ["open-critical", "open-critical"], []]);
  const stuck = (hours: number, reset: number) => [win("5 hours", hours, reset), week(0)];
  const partly = await quotaRun(codexAccounts(...[0, 0, 12].map((remaining, i) =>
    [[win("5 hours", remaining, T0 + 200 * MIN)], i < 2 ? stuck(0, T0 + 200 * MIN) : stuck(100, T0 + 500 * MIN)])));
  assert.deepEqual(briefly(partly.steps)[2], [], "the renewed account is still limited by its week");
  // Accounts without names that only swap places are not renewed either.
  const swapped = await quotaRun(codexAccounts([first, second(0)], [first, second(0)], [second(12), first]));
  assert.deepEqual(briefly(swapped.steps)[2], []);
  // The blocking account's own reset recovers its window and the group at once. Twice above 15%
  // still recovers the group, while the first account's exhausted window keeps its own alert.
  const reset = await quotaRun(codexAccounts([first, second(0)], [first, second(0)], [[win("5 hours", 90, T0 + 500 * MIN), week(40)], second(0)]));
  assert.deepEqual(briefly(reset.steps)[2], ["recover-critical", "recover-critical"]);
  const usual = await quotaRun(codexAccounts([first, second(0)], [first, second(0)], [first, second(16)], [first, second(17)]));
  assert.deepEqual(briefly(usual.steps).slice(2), [[], ["recover-critical"]]);
});

// Rows of one weekly Gemini window, or of several, in one Antigravity account.
const group = (name: string | undefined, remaining: number, reset: number | null = RESET) => win("Weekly", remaining, reset ?? undefined, { pool: "gemini", ...(name && { group: name }) });
const geminiRun = (...steps: QuotaWindow[][]) => quotaRun(steps.map((windows, i): Step =>
  [T0 + i * 5 * MIN, snapshot(T0 + i * 5 * MIN, [{ id: "antigravity", subscriptions: [{ provider: "antigravity", name: "Antigravity", windows }] }])]),
  { candidates: [neon, { ...neon, name: "neon-2" }] });

test("W08 所选窗口以自身余量计级：同池同名的多组额度与组顺序无关，重置时间不同的仍是不同窗口", async () => {
  for (const label of [true, false]) {
    const [a, b] = label ? ["a", "b"] : [undefined, undefined];
    const rows = [group(a, 80), group(b, 2)];
    for (const steps of [[rows, rows], [[...rows].reverse(), [...rows].reverse()], [rows, [...rows].reverse()]]) {
      const run = await geminiRun(...steps);
      assert.deepEqual(run.results.map(r => r.readings[0].remaining_pct), [2, 2]);
      assert.deepEqual(briefly(run.steps), [[], ["open-critical"]]);
    }
  }
  // Two equally tight groups are one choice in any order. A group that is no longer reported freezes.
  const tied = [group("a", 2), group("b", 2)];
  assert.deepEqual(briefly((await geminiRun(tied, [...tied].reverse())).steps), [[], ["open-critical"]]);
  const low = [group("a", 80, RESET + 60 * MIN), group("b", 2)];
  const missing = await geminiRun(low, low, [low[0]], [low[0]], [low[0], group("b", 70)], [low[0], group("b", 70)]);
  assert.deepEqual(briefly(missing.steps), [[], ["open-critical"], [], [], [], ["recover-critical"]]);
});

test("W08 同账户同池同窗的多行按最低余量归并：最紧的组切换不拆分计数，偏低的行消失只冻结", async () => {
  // Different groups, one group twice and no group at all, in either order.
  for (const [a, b] of [["b", "a"], ["base", "base"], [undefined, undefined]]) for (const flip of [false, true]) {
    const rows = (left: number, right: number) => flip ? [group(b, right), group(a, left)] : [group(a, left), group(b, right)];
    for (const next of [rows(2, 1), rows(1, 2), rows(2, 2), rows(80, 2)]) {
      for (const first of [rows(2, 3), rows(2, 80)]) {
        const run = await geminiRun(first, next, rows(80, 80), rows(80, 80));
        assert.deepEqual(briefly(run.steps), [[], ["open-critical"], [], ["recover-critical"]], JSON.stringify([a, b, flip, first, next]));
        assert.equal(new Set(alerts(run.previous).map(e => e.payload.alert_key)).size, 1);
      }
    }
    // One healthy row is no recovery while another is low, or while the low one is gone.
    const mixed = await geminiRun(rows(80, 2), rows(80, 2), rows(80, 2), rows(80, 2));
    assert.deepEqual(briefly(mixed.steps), [[], ["open-critical"], [], []]);
    const lost = await geminiRun(rows(80, 2), rows(80, 2), [group(a, 80)], [group(a, 80)], rows(80, 70), rows(80, 70));
    assert.deepEqual(briefly(lost.steps), [[], ["open-critical"], [], [], [], ["recover-critical"]]);
  }
});

test("W08 新窗口确证用同一归并结果：新窗仍有一行耗尽就不恢复，全部可用才立即恢复", async () => {
  const before = T0 + 9 * MIN, after = T0 + 10089 * MIN;
  for (const [a, b] of [["a", "b"], ["base", "base"], [undefined, undefined]]) for (const flip of [false, true]) {
    const rows = (left: number, right: number, reset: number, other = reset) => flip ? [group(b, right, other), group(a, left, reset)] : [group(a, left, reset), group(b, right, other)];
    const old = rows(80, 0, before), label = JSON.stringify([a, b, flip]);
    // The new window is still exhausted: it opens its own alert, and the old one stays open. Once
    // every row is usable the old one is over, while the new one and the group, which it now blocks,
    // take two samples.
    const stuck = await geminiRun(old, old, rows(80, 0, after), rows(80, 0, after), rows(80, 70, after), rows(80, 70, after));
    assert.deepEqual(stuck.results.map(r => r.group), ["exhausted", "exhausted", "exhausted", "exhausted", "available", "available"]);
    assert.deepEqual(briefly(stuck.steps), [[], ["open-critical", "open-critical"], [], ["open-critical"], ["recover-critical"], ["recover-critical", "recover-critical"]], label);
    const keys = stuck.results.map(r => alerts(r.events).map(e => e.payload.alert_key));
    assert.ok(keys[1].includes(keys[4][0]) && keys[5].includes(keys[3][0]), label);
    // Usable in every row: the window and the group recover at once.
    assert.deepEqual(briefly((await geminiRun(old, old, rows(80, 70, after))).steps), [[], ["open-critical", "open-critical"], ["recover-critical", "recover-critical"]], label);
    // The rows reset at different times, or the exhausted one is not reported: not confirmed yet.
    assert.deepEqual(briefly((await geminiRun(old, old, rows(0, 80, after, after + 60 * MIN))).steps)[2], [], label);
    const gone = await geminiRun(old, old, [group(a, 80, after)]);
    assert.deepEqual(briefly(gone.steps)[2], [], label);
  }
  // Another account's renewed window is no evidence for this one.
  const account = (name: string, ...windows: QuotaWindow[]) => ({ provider: "antigravity", name, windows });
  const steps = [[account("A", group("a", 0, before)), account("B", group("a", 0, before))], [account("A", group("a", 0, before)), account("B", group("a", 0, before))],
    [account("A", group("a", 0, after)), account("B", group("a", 90, after))]];
  const crossed = await quotaRun(steps.map((subscriptions, i): Step => [T0 + i * 5 * MIN, snapshot(T0 + i * 5 * MIN, [{ id: "antigravity", subscriptions }])]), { candidates: [neon, { ...neon, name: "neon-2" }] });
  const [window, whole] = alerts(crossed.results[1].events).map(e => e.payload.alert_key);
  assert.deepEqual(alerts(crossed.results[2].events).map(e => [e.payload.transition, e.payload.alert_key]), [["recover", whole]], "B serves the group again, A's window stays open");
  assert.notEqual(window, whole);
});

// Two rows of different groups, of one group and without a group, in either order.
const pairs = [["a", "b"], ["base", "base"], [undefined, undefined]].flatMap(([a, b]) => [false, true].map(flip => ({
  label: JSON.stringify([a, b, flip]), a, b,
  rows: (left: number, right: number, reset: number | null, other = reset) => flip ? [group(b, right, other), group(a, left, reset)] : [group(a, left, reset), group(b, right, other)],
})));

test("W08 重置时间不同的行不共用缺时间的旧锚点：选档读数健康就不开紧急告警", async () => {
  const soon = T0 + 9 * MIN, late = T0 + 10089 * MIN;
  const critical = [[], ["open-critical"], []];
  for (const { label, a, b, rows } of pairs) {
    const twice = (first: QuotaWindow[], next: QuotaWindow[]) => geminiRun(first, next, next);
    // 2% for the last minutes of one window outlasts 80% of a whole week, so dispatch rates the 80%.
    for (const first of [rows(2, 80, null), rows(2, 80, soon, null), rows(2, 80, soon, late)]) {
      const next = first.some(row => row.resetsAt === iso(soon)) ? first : rows(2, 80, soon, late);
      const run = await twice(first, next);
      assert.deepEqual(run.results.slice(1).map(r => r.readings[0].remaining_pct), [80, 80], label);
      assert.deepEqual(briefly(run.steps), [[], [], []], label);
    }
    // The window whose low row dispatch rates keeps its count when its reset time shows up.
    assert.deepEqual(briefly((await twice(rows(2, 80, null), rows(2, 80, late))).steps), critical, label);
    assert.deepEqual(briefly((await twice(rows(2, 80, null), rows(2, 80, T0 + 1000 * MIN, late))).steps), critical, label);
    // A row that loses its reset time for a while still belongs to its window: no second alert. It
    // never raises one for another row of that window either, while dispatch rates 60%.
    const blink = await geminiRun(rows(2, 80, late), rows(2, 80, late), rows(2, 80, null, late), rows(2, 80, null, late), rows(80, 80, late), rows(80, 80, late));
    assert.deepEqual(briefly(blink.steps), [[], ["open-critical"], [], [], [], ["recover-critical"]], label);
    // Another group never takes over the count, or the cooldown, of a window it was not seen in.
    if (a !== b) {
      const both = [group(a, 80, T0 + 900 * MIN), group(b, 2, late)];
      const other = await geminiRun(...[2, 2, 80, 80].map(remaining => [group(a, remaining, null)]), both, both);
      assert.deepEqual(briefly(other.steps), [[], ["open-critical"], [], ["recover-critical"], [], ["open-critical"]], label);
    }
    const early = T0 + 300 * MIN, healthy = await geminiRun(rows(0, 80, early), rows(60, 2, null, early), rows(60, 2, null, early));
    assert.deepEqual(healthy.results.map(r => r.readings[0].remaining_pct), [0, 60, 60], label);
    assert.deepEqual(briefly(healthy.steps), [[], [], []], label);
  }
});

test("W08 原窗口的行分到不同新窗口：各行都在且可用就立即恢复，缺行或仍耗尽则冻结", async () => {
  // The old window is over, or the provider moved its rows on before it was due.
  for (const before of [T0 + 9 * MIN, T0 + 5000 * MIN]) for (const { label, a, rows } of pairs) {
    const after = T0 + 10089 * MIN, other = after + 60 * MIN, old = rows(80, 0, before);
    const opened = [[], ["open-critical", "open-critical"]], both = ["recover-critical", "recover-critical"];
    const then = async (...steps: QuotaWindow[][]) => briefly((await geminiRun(old, old, ...steps)).steps).slice(2);
    assert.deepEqual(briefly((await geminiRun(old, old)).steps), opened, label);
    for (const [left, right] of [[80, 70], [12, 70], [70, 12]]) assert.deepEqual(await then(rows(left, right, after, other)), [both], label);
    for (const [left, right] of [[80, 0], [0, 80]]) assert.deepEqual((await then(rows(left, right, after, other)))[0], [], label);
    // The same when only the low row moved on, whichever row the old window still holds.
    const partly = rows(80, 0, before, after), healed = rows(80, 70, before, after);
    if (before > T0 + 60 * MIN) assert.deepEqual((await then(partly, partly, healed, healed)).map(step => step.filter(entry => entry === "recover-critical").length), [0, 0, 0, 3], label);
    // The row that was at zero is gone. Neither the window nor the group it blocked recovers until
    // it is back, however healthy the other row is.
    for (const reset of [before, after]) {
      if (reset === before && before < T0 + 25 * MIN) continue;
      const gone = [group(a, 80, reset)];
      assert.deepEqual(await then(gone, gone, gone), [[], [], []], label);
      assert.deepEqual(await then(gone, gone, rows(80, 70, after), rows(80, 70, after)).then(steps => steps.flat()), both, label);
    }
    // A row without a reset time does not tell which of the two windows it came from.
    const apart = rows(80, 0, T0 + 9 * MIN, after), unknown = [group(a, 80, null)];
    assert.deepEqual(briefly((await geminiRun(apart, apart, unknown, unknown, unknown)).steps), [...opened, [], [], []], label);
    // Rows first seen without a reset time may all turn up in a window that is known already.
    const merged = await geminiRun(rows(80, 2, null), rows(80, 0, null), rows(80, 0, null, after), rows(80, 2, after), rows(80, 80, after), rows(80, 80, after));
    assert.deepEqual(Object.values(merged.results.at(-1)!.state.alerts).filter(({ phase }) => phase !== "normal"), [], label);
  }
});

test("W08 原阻断行消失时群组告警冻结，另一账户、另一候选池可用则照常恢复", async () => {
  const account = (name: string, ...windows: QuotaWindow[]) => ({ provider: "antigravity", name, windows });
  const run = async (candidates: QuotaCandidate[], ...steps: ReturnType<typeof account>[][]) => {
    const { results } = await quotaRun(steps.map((subscriptions, i): Step => [T0 + i * 5 * MIN, snapshot(T0 + i * 5 * MIN, [{ id: "antigravity", subscriptions }])]), { candidates });
    const opened = alerts(results[1].events).filter(e => e.payload.transition === "open").map(e => e.payload.alert_key);
    return { opened, recovered: results.map(r => alerts(r.events).filter(e => e.payload.transition === "recover").length), open: Object.values(results.at(-1)!.state.alerts).filter(({ phase }) => phase === "open").length };
  };
  const twins = [neon, { ...neon, name: "neon-2" }], full = [group("a", 0), group("b", 80)], rest = [group("b", 80)];
  const alone = await run(twins, [account("A", ...full)], [account("A", ...full)], [account("A", ...rest)], [account("A", ...rest)], [account("A", ...rest)]);
  assert.deepEqual([alone.opened.length, alone.recovered, alone.open], [2, [0, 0, 0, 0, 0], 2]);
  // B serves the group again. A's own window still waits for its row.
  const helped = (remaining: number) => [account("A", ...(remaining ? rest : full)), account("B", group("a", remaining))];
  const second = await run(twins, helped(0), helped(0), helped(90), helped(90));
  assert.deepEqual(second.recovered.reduce((sum, n) => sum + n), second.opened.length - 1);
  assert.equal(second.open, 1);
  // So does the other pool, which never lost a row.
  const claude = (remaining: number) => win("Weekly", remaining, RESET, { pool: "3p" });
  const pools = await run([neon, sonnet], ...[0, 0, 90, 90].map(remaining => [account("A", ...(remaining ? rest : full), claude(remaining))]));
  assert.deepEqual([pools.opened.length, pools.recovered, pools.open], [3, [0, 0, 0, 2], 1]);
  // Another window that is exhausted in between does not make the group forget the missing row.
  const hours = (remaining: number) => win("5 hours", remaining, T0 + 200 * MIN, { pool: "gemini" });
  const steps = [...[full, full].map(rows => [account("A", ...rows, hours(80))]), ...[0, 0, 80, 80, 80].map(remaining => [account("A", ...rest, hours(remaining))])];
  const between = await run(twins, ...steps);
  assert.deepEqual([between.recovered, between.open], [[0, 0, 0, 0, 0, 1, 0], 2], "only the 5 hour window recovers");
  // That window has recovered, so it is not waited for when only the missing row comes back.
  const back = [account("A", group("a", 80), group("b", 80))], returned = await run(twins, ...steps, back, back);
  assert.deepEqual([returned.recovered.slice(7), returned.open], [[0, 2], 0]);
});

test("W08 低值行按告警周期收集：首轮恢复后离开的组不阻止下一轮恢复", async () => {
  const run = async (second: (remaining: number) => QuotaWindow[]) => {
    const steps: [number, QuotaWindow[]][] = [[0, [group("a", 2), group("b", 80)]], [5, [group("a", 2), group("b", 80)]], [10, [group("a", 80), group("b", 80)]], [15, [group("a", 80), group("b", 80)]],
      [70, second(2)], [75, second(2)], [80, second(80)], [85, second(80)]];
    const { previous } = await quotaRun(steps.map(([minute, windows]): Step => [T0 + minute * MIN, snapshot(T0 + minute * MIN, [{ id: "antigravity", subscriptions: [{ provider: "antigravity", name: "Antigravity", windows }] }])]),
      { candidates: [neon, { ...neon, name: "neon-2" }] });
    assert.equal(new Set(alerts(previous).map(e => e.payload.alert_key)).size, 1);
    return alerts(previous).map(e => [e.payload.transition, e.payload.episode]);
  };
  const twice = [["open", 1], ["recover", 1], ["open", 2], ["recover", 2]];
  assert.deepEqual(await run(remaining => [group("b", remaining)]), twice);
  assert.deepEqual(await run(remaining => [group("a", 80), group("b", remaining)]), twice);
  // Within one episode the missing row still counts.
  assert.deepEqual(await run(remaining => remaining === 2 ? [group("a", 2), group("b", 80)] : [group("b", 80)]), twice.slice(0, 3));
});

const active = (run: Awaited<ReturnType<typeof geminiRun>>, at = -1) => Object.values(run.results.at(at)!.state.alerts).filter(({ phase }) => phase === "open" || phase === "escalated").length;
const opens = (run: Awaited<ReturnType<typeof geminiRun>>) => briefly(run.steps).map(step => step.map(entry => entry.split("-")[0]));

test("W08 健康的选档读数打断开警与升级的连续计数，同窗仍有低值行时也不推进恢复", async () => {
  const at = T0 + 90 * MIN;
  for (const { label, b, rows } of pairs) {
    const low = rows(80, 2, at), blink = rows(80, 2, null, at), good = rows(80, 80, at);
    // Dispatch rates the 80% row while it has no reset time, so the next 2% is the first one again.
    for (const between of [[blink], [blink, blink], [good], [good, good], [[group(b, 80, null)]]]) {
      const run = await geminiRun(low, ...between, low, low);
      assert.deepEqual(opens(run), [[], ...between.map(() => []), [], ["open"]], label);
    }
    // An open alert neither recovers nor forgets its recovery when that row is rated.
    assert.deepEqual(opens(await geminiRun(low, low, good, blink, good, good)), [[], ["open"], [], [], [], ["recover"]], label);
  }
  // The same when another window is rated instead, or the low row is not reported for a moment.
  const week = win("7 days", 40, T0 + 7 * 24 * 60 * MIN), hours = (remaining: number) => win("5 hours", remaining, T0 + 45 * MIN);
  const codex = async (...steps: QuotaWindow[][]) => briefly((await quotaRun(codexAccounts(...steps.map(windows => [windows])))).steps);
  for (const between of [[hours(8), week], [week]]) {
    assert.deepEqual(await codex([hours(2), week], between, [hours(2), week], [hours(2), week]), [[], [], [], ["open-critical"]]);
    const warned = [hours(4), win("7 days", 80, RESET)], worse = [hours(1), win("7 days", 80, RESET)];
    const escalated = await codex(warned, warned, worse, between, worse, worse);
    assert.deepEqual(escalated, [[], ["open-warning"], [], [], [], ["escalate-critical"]]);
  }
  // While dispatch still reads too little, a window that takes turns with another keeps its count.
  const turns = (hour: number, seven: number) => [win("5 hours", hour, T0 + 240 * MIN), win("7 days", seven, T0 + 7 * 24 * 60 * MIN)];
  assert.deepEqual(await codex(turns(1, 3), turns(3, 1), turns(1, 3)), [[], [], ["open-critical"]]);
  // The group counts consecutive exhausted samples only, also when its blocking row is missing.
  const zero = [group("a", 80), group("b", 0)];
  const whole = await geminiRun(zero, [group("a", 80)], zero, zero);
  assert.deepEqual(whole.results.map(r => r.group), ["exhausted", "available", "exhausted", "exhausted"]);
  assert.deepEqual(opens(whole), [[], [], [], ["open", "open"]]);
  const good = [group("a", 80), group("b", 80)], paused = await geminiRun(zero, zero, good, [group("a", 80)], good);
  assert.deepEqual(opens(paused).slice(2), [[], [], ["recover", "recover"]], "a missing row does not undo the first good sample");
});

test("W08 连续计数按级别中断：样本最多到警告级就结束紧急计数，警告计数与缺证冻结不变", async () => {
  for (const { label, a, rows } of pairs) {
    const first = [group(a, 4)], split = (right: number) => rows(4, right, RESET, null), low = rows(4, 2, RESET), good = rows(80, 80, RESET);
    const run = async (...next: QuotaWindow[][]) => briefly((await geminiRun(first, split(2), split(9), low, ...next)).steps).slice(2);
    assert.deepEqual(await run(good, good), [["open-warning"], [], [], ["recover-warning"]], label);
    assert.deepEqual(await run(low, good, good), [["open-warning"], [], ["escalate-critical"], [], ["recover-critical"]], label);
  }
  const codex = async (...steps: Parameters<typeof codexAccounts>) => briefly((await quotaRun(codexAccounts(...steps))).steps);
  const turns = (hour: number, seven: number) => [win("5 hours", hour, T0 + 240 * MIN), win("7 days", seven, T0 + 7 * 24 * 60 * MIN)], low = turns(2, 80);
  // Between two critical samples the window itself reads 9%, or is not reported while dispatch reads 4%.
  for (const between of [turns(9, 1), [turns(2, 4)[1]]]) {
    assert.deepEqual(await codex([low], [between], [low], [low]), [[], [], ["open-warning"], ["escalate-critical"]]);
  }
  assert.deepEqual(await codex([low], [[win("7 days", 0, undefined, { unlimited: true })]], [low], [low]), [[], [], [], ["open-critical"]]);
  // What was not read ends no run: a lost account, one of two without names, an old read, a row.
  const other = turns(9, 1), open = [[], [], ["open-critical"]];
  assert.deepEqual(await codex([low], ["lost"], [low]), open);
  assert.deepEqual(await codex([low, other], [other], [low, other]), open);
  assert.deepEqual(briefly((await quotaRun([[T0, codexOnly(T0, 2)], [T0 + 5 * MIN, codexOnly(T0 - MIN, 80)], [T0 + 10 * MIN, codexOnly(T0 + 10 * MIN, 2)]])).steps), open);
  const hidden = [group("b", 80), win("5 hours", 1, T0 + 200 * MIN, { pool: "gemini" })], shown = [group("a", 2), group("b", 80)];
  assert.deepEqual(briefly((await geminiRun(shown, hidden, shown)).steps), open);
});

test("W08 原低值行的重置点提前或仍低时旧窗口冻结，完整性与余量看同一批行", async () => {
  const R = T0 + 5000 * MIN, later = R + 1000 * MIN, earlier = R - 1000 * MIN;
  for (const { label, a, b, rows } of pairs) {
    const old = rows(80, 0, R);
    const run = (...next: QuotaWindow[][]) => geminiRun(old, old, ...next);
    const recovered = (result: Awaited<ReturnType<typeof run>>) => opens(result).map(step => step.filter(entry => entry === "recover").length).slice(2);
    for (const left of [0, 2]) for (const [x, y] of [[later, earlier], [R, earlier], [later, R - 2 * MIN], [later, R + 2 * MIN]]) {
      assert.deepEqual(recovered(await run(...Array(3).fill(rows(80, left, x, y)))), [0, 0, 0], `${label} ${left} ${x - R} ${y - R}`);
    }
    // Renewed and usable: both recover at once. Moved earlier but usable: the group is served again
    // after two samples, while nothing shows that the old window is over until the row rolls over.
    assert.deepEqual(recovered(await run(rows(80, 70, later, later + 60 * MIN))), [2], label);
    const early = rows(80, 70, later, earlier), over = rows(80, 70, later, earlier + 10080 * MIN);
    assert.deepEqual(recovered(await run(early, early, early, over)), [0, 1, 0, 1], label);
    const blink = await run(rows(80, 0, R, null), early, early);
    assert.deepEqual([recovered(blink), active(blink)], [[0, 0, 1], 1], label);
    // The rows of a window first seen without reset times are held to the first ones reported.
    if (a !== b) {
      const first = await geminiRun(rows(2, 2, null), rows(2, 12, R, later), ...Array(3).fill(rows(80, 80, R, earlier)));
      assert.deepEqual(opens(first), [[], ["open"], [], [], []], label);
    }
    // Losing its reset time as well proves nothing more, wherever the other row is.
    for (const x of [later, R]) {
      const vague = await run(rows(80, 70, x, earlier), ...Array(3).fill(rows(80, 70, x, null)));
      assert.deepEqual([recovered(vague).reduce((sum, n) => sum + n), active(vague)], [1, 1], label);
    }
  }
});

test("W08 缺时间的低值行确认属于已知窗口后归并告警、计数与冷却，只留一个活跃告警", async () => {
  const keys = (run: Awaited<ReturnType<typeof geminiRun>>, transition: string) => alerts(run.previous).filter(e => e.payload.transition === transition).map(e => e.payload.alert_key).sort();
  for (const { label, a, b, rows } of pairs) {
    const first = [group(a, 2)], split = rows(2, 1, RESET, null), known = rows(80, 1, RESET), good = rows(80, 80, RESET);
    const merged = await geminiRun(first, split, split, known, known, good, good);
    assert.deepEqual(opens(merged), [[], [], ["open"], [], [], [], ["recover"]], label);
    assert.deepEqual([keys(merged, "recover"), active(merged, 4)], [keys(merged, "open"), 1], label);
    // The known window already had its own alert: one goes on, and both are closed when it recovers.
    const twice = await geminiRun(first, first, split, split, known, known, good, good);
    assert.deepEqual(opens(twice), [[], ["open"], [], ["open"], [], [], [], ["recover", "recover"]], label);
    assert.deepEqual([keys(twice, "recover"), active(twice, 3), active(twice, 4)], [keys(twice, "open"), 2, 1], label);
    // The more severe one goes on, so the same level is not sent again as an escalation.
    const warned = await geminiRun([group(a, 9)], [group(a, 9)], rows(9, 1, RESET, null), rows(9, 1, RESET, null), known, known);
    assert.deepEqual(briefly(warned.steps), [[], ["open-warning"], [], ["open-critical"], [], []], label);
    // The counts go on with the known window, and so does the cooldown.
    const counted = await geminiRun(first, split, known);
    assert.deepEqual(opens(counted), [[], [], ["open"]], label);
    const again = await geminiRun([group(a, 9)], [group(a, 9)], [group(a, 80)], [group(a, 80)], rows(80, 1, RESET, null), known);
    assert.deepEqual(briefly(again.steps).slice(4), [[], ["open-critical"]], label);
    const alone = (remaining: number) => [group(b, remaining, null)];
    // A row that still has no reset time keeps its own window when another one turns up.
    assert.deepEqual(opens(await geminiRun(alone(1), rows(80, 1, RESET, null))), [[], ["open"]], label);
    const cooled = await geminiRun(alone(1), alone(1), alone(80), alone(80), rows(2, 80, RESET, null), known, known);
    assert.deepEqual(opens(cooled), [[], ["open"], [], ["recover"], [], [], []], label);
    // So it does when both rows are healthy as the windows prove to be one, until it has run out.
    const healthy = await geminiRun(alone(1), alone(1), alone(80), alone(80), rows(2, 80, RESET, null), good, ...Array(9).fill(known));
    assert.deepEqual(opens(healthy).flatMap((step, i) => step.map(transition => [i, transition])), [[1, "open"], [3, "recover"], [13, "open"]], label);
    const expired = await geminiRun(alone(1), alone(1), alone(80), alone(80), rows(2, 80, RESET, null), ...Array(9).fill(good));
    assert.deepEqual([12, 13].map(step => Object.keys(expired.results[step].state.alerts).length), [1, 0], label);
    // A blocked group follows the merged window.
    const zero = await geminiRun(first, rows(0, 0, RESET, null), rows(0, 0, RESET, null), rows(0, 0, RESET), good, good);
    assert.deepEqual([zero.results.map(r => r.group).slice(1, 4), opens(zero).slice(3), active(zero)], [["exhausted", "exhausted", "exhausted"], [[], [], ["recover", "recover"]], 0], label);
    // Once that window recovered, only the other blocking window is still waited for.
    const hours = (remaining: number) => win("5 hours", remaining, T0 + 200 * MIN, { pool: "gemini" }), both = rows(0, 0, RESET, null);
    const held = await geminiRun(first, both, both, [...both, hours(0)], good, good, [group(a, 80), hours(80)], [group(a, 80), hours(80)]);
    assert.deepEqual([2, 3, 5, 7].map(step => active(held, step)), [2, 2, 1, 0], label);
  }
});

test("W08 健康期确认的行归属独立保留：暂缺重置时间不绕过冷却，也不增加恢复要求", async () => {
  for (const { label, a, b, rows } of pairs) {
    const only = (remaining: number) => [group(a, remaining)];
    const good = rows(80, 80, RESET), low = rows(80, 2, RESET), blink = rows(80, 2, RESET, null);
    for (const next of [low, blink]) {
      const run = await geminiRun(only(2), only(2), good, good, next, next, next);
      assert.deepEqual(opens(run), [[], ["open"], [], ["recover"], [], [], []], label);
    }
    // Being gone for one reading changes nothing.
    assert.deepEqual(opens(await geminiRun(only(2), only(2), good, good, only(80), blink, blink)).slice(4), [[], [], []], label);
    // A row that was only ever healthy is not waited for.
    if (a !== b) assert.deepEqual(opens(await geminiRun(only(2), only(2), good, only(80))), [[], ["open"], [], ["recover"]], label);
  }
});

test("W08 并列耗尽时群组记住所有仍阻断的窗口，缺失的一个不因另一个恢复而放行", async () => {
  const b = (remaining: number) => group("b", remaining, RESET + 1000 * MIN), a = (remaining: number) => group("a", remaining);
  const groups = async (...steps: QuotaWindow[][]) => {
    const run = await geminiRun(...steps);
    // The group's alert is about no window.
    const windows = run.results.flatMap(r => Object.values(r.state.windows).flat().map(({ subject }) => subject));
    const own = alerts(run.previous).filter(e => !windows.includes(e.payload.subject_id!)).map(e => e.payload.transition);
    assert.equal(own[0], "open");
    return own;
  };
  const rest = [[a(80)], [a(80)], [a(80)]];
  // B blocks first or is tied from the start. Either way it is never rated again before it is gone.
  assert.deepEqual(await groups([a(80), b(0)], [a(80), b(0)], [a(0), b(0)], ...rest), ["open"]);
  assert.deepEqual(await groups([a(80), b(0)], [a(80), b(0)], [a(0), b(2)], ...rest), ["open"], "still low, not at zero");
  assert.deepEqual(await groups([a(0), b(0)], [a(0), b(0)], ...rest), ["open"]);
  // It read usable in between, or comes back usable: nothing is held back.
  assert.deepEqual(await groups([a(80), b(0)], [a(80), b(0)], [a(0), b(80)], ...rest), ["open", "recover"]);
  assert.deepEqual(await groups([a(0), b(0)], [a(0), b(0)], ...rest, [a(80), b(80)], [a(80), b(80)]), ["open", "recover"]);
  // Another account that really serves the group again is enough.
  const account = (name: string, ...windows: QuotaWindow[]) => ({ provider: "antigravity", name, windows });
  const both = [account("A", a(0), b(0)), account("B", a(0))], helped = [account("A", a(80)), account("B", a(90))];
  const other = await quotaRun([both, both, helped, helped].map((subscriptions, i): Step => [T0 + i * 5 * MIN, snapshot(T0 + i * 5 * MIN, [{ id: "antigravity", subscriptions }])]), { candidates: [neon, { ...neon, name: "neon-2" }] });
  assert.ok(Object.values(other.results.at(-1)!.state.windows).every(meters => meters.length === 1), "the group alert is closed");
});

test("W08 已开告警按窗口自身读数恢复，不受其他窗口成为最紧影响；旧窗口是否仍在只看同一账户", async () => {
  const codex = (...steps: [string | undefined, ...QuotaWindow[]][][]): Step[] => steps.map((accounts, i) => [T0 + i * 5 * MIN, snapshot(T0 + i * 5 * MIN, [{
    id: "codex", subscriptions: accounts.map(([name, ...windows]) => ({ provider: "codex", ...(name && { name }), windows })),
  }])]);
  const hours = (remaining: number, minute: number) => win("5 hours", remaining, T0 + minute * MIN), week = win("7 days", 40, T0 + 7 * 24 * 60 * MIN);
  // The 5 hour window stays the same one while the week becomes the tightest.
  const own = await quotaRun(codex(...[2, 2, 70, 70].map(remaining => [["A", hours(remaining, 240), week]] as [string, ...QuotaWindow[]][])));
  assert.deepEqual(own.results.map(r => r.readings[0].window), ["5 hours", "5 hours", "7 days", "7 days"]);
  assert.deepEqual(briefly(own.steps), [[], ["open-critical"], [], ["recover-critical"]]);
  // A low reading in between starts the recovery again, also when that window limits nobody: 8% with
  // 20 minutes left outlasts 40% of a week. Such a reading never opens or escalates an alert.
  const interrupted = await quotaRun(codex(...[2, 2, 70, 8, 70, 70].map(remaining => [["A", hours(remaining, 45), week]] as [string, ...QuotaWindow[]][])));
  assert.equal(interrupted.results[3].readings[0].window, "7 days");
  assert.deepEqual(briefly(interrupted.steps), [[], ["open-critical"], [], [], [], ["recover-critical"]]);
  const unlimiting = await quotaRun(codex(...[9, 9, 2, 2, 2].map((remaining, i) => [["A", hours(remaining, 240), win("7 days", i < 2 ? 40 : 1, RESET)]] as [string, ...QuotaWindow[]][])));
  assert.deepEqual(briefly(unlimiting.steps), [[], ["open-warning"], [], ["open-critical"], []], "the week opens its own alert and the hours do not escalate");

  // A resets while B's old window ends moments later: named accounts are told apart.
  for (const peer of [10.5, 30, 200]) {
    const run = await quotaRun(codex(...[0, 0, 90].map(remaining => [["A", hours(remaining, remaining ? 310 : 9.9)], ["B", hours(0, peer)]] as [string, ...QuotaWindow[]][])));
    assert.deepEqual(briefly(run.steps), [[], ["open-critical", "open-critical"], ["recover-critical", "recover-critical"]], `peer resets at ${peer}`);
  }
  // B's readings never stand in for A: A gone from the list freezes its window alert, with or
  // without names, even when both reset at the same time.
  for (const [a, b] of [["A", "B"], [undefined, undefined]]) {
    const both = [[a, win("7 days", 2, RESET)], [b, win("7 days", 40, RESET), win("7 days · gpt-6-2-astra", 0, RESET)]] as [string, ...QuotaWindow[]][];
    const run = await quotaRun(codex(both, both, [both[1]], [both[1]], [both[1]]), { candidates: [astra, { ...astra, name: "astra-2" }] });
    assert.equal(run.steps.flat().filter(([transition]) => transition === "recover").length, 0);
  }
});

test("W08 首次缺重置时间的窗口，取得重置时间后补齐原锚点并保留计数", async () => {
  const codex = (...steps: QuotaWindow[]) => quotaRun(codexAccounts(...steps.map(window => [[window]])));
  const reset = T0 + 9 * MIN, next = T0 + 309 * MIN;
  assert.deepEqual(briefly((await codex(win("5 hours", 2, undefined), win("5 hours", 2, reset), win("5 hours", 90, next))).steps), [[], ["open-critical"], ["recover-critical"]]);
  const group = await codex(win("5 hours", 0, undefined), win("5 hours", 0, undefined), win("5 hours", 12, T0 + 14 * MIN), win("5 hours", 90, next));
  assert.deepEqual(briefly(group.steps), [[], ["open-critical", "open-critical"], [], ["recover-critical", "recover-critical"]], "the group's blocking window is completed too");
  // A new idle window without a reset time is not the old one that also started without it.
  for (const [remaining, alerts] of [[2, 1], [0, 2]]) {
    const idle = await codex(win("5 hours", remaining, undefined), win("5 hours", remaining, reset), win("5 hours", 100, undefined), win("5 hours", 100, undefined));
    assert.deepEqual(briefly(idle.steps), [[], Array(alerts).fill("open-critical"), Array(alerts).fill("recover-critical"), []]);
  }
  // Before the known reset, or when none was ever known, it may still be the same window.
  const early = await codex(win("5 hours", 2, undefined), win("5 hours", 2, T0 + 60 * MIN), win("5 hours", 100, undefined), win("5 hours", 100, undefined));
  const never = await codex(win("5 hours", 2, undefined), win("5 hours", 2, undefined), win("5 hours", 100, undefined), win("5 hours", 100, undefined));
  for (const run of [early, never]) assert.deepEqual(briefly(run.steps), [[], ["open-critical"], [], ["recover-critical"]]);
});

test("W08 旧快照乱序重放不产生事件，也不计入告警", async () => {
  const replay = await quotaRun([[T0, codexOnly(T0, 8)], [T0 + 5 * MIN, codexOnly(T0 + 5 * MIN, 30)], [T0 + 10 * MIN, codexOnly(T0, 8)], [T0 + 15 * MIN, codexOnly(T0 + 15 * MIN, 8)]]);
  assert.deepEqual(replay.results.map(r => r.events.length), [2, 2, 0, 2]);
  // Late reads the project never saw are replays as well, for a window, the group and a recovery.
  const late = await quotaRun([[T0, codexOnly(T0, 0)], [T0 + 5 * MIN, codexOnly(T0 + 5 * MIN, 0)], [T0 + 10 * MIN, codexOnly(T0 + 10 * MIN, 30)],
    [T0 + 15 * MIN, codexOnly(T0 + 7 * MIN, 30)], [T0 + 20 * MIN, codexOnly(T0 + 20 * MIN, 30)]]);
  assert.deepEqual(briefly(late.steps), [[], ["open-critical", "open-critical"], [], [], ["recover-critical", "recover-critical"]]);
  assert.equal(late.results[3].events.length, 0);
  // Only the source that went back is ignored.
  const gemini = (at: number, remaining: number) => ({ id: "antigravity", subscriptions: [{ provider: "antigravity", windows: [win("Weekly", remaining, RESET, { pool: "gemini" })] }] });
  const codex = (at: number, remaining: number) => codexOnly(at, remaining).sources[0];
  const first = await observeQuota(slug, { candidates: [sol, neon], observedAt: iso(T0), snapshot: snapshot(T0, [codex(T0, 50), gemini(T0, 50)]) });
  const state = { ...first.state, reads: { ...first.state.reads, codex: { updated: T0 + 3 * MIN, version: "later" } } };
  const mixed = await observeQuota(slug, { candidates: [sol, neon], observedAt: iso(T0 + 5 * MIN), snapshot: snapshot(T0 + 2 * MIN, [codex(T0, 2), gemini(T0, 2)]), state });
  assert.deepEqual(mixed.events.map(e => e.profile), ["neon"]);
});

test("W08 快照版本按来源规范化：候选来源增减、字段与数组换序都不重复计样", async () => {
  const codex = { id: "codex", subscriptions: [{ provider: "codex", name: "main", windows: [win("5 hours", 60, T0 + 200 * MIN), win("7 days", 8, RESET)] }] };
  const gemini = { id: "antigravity", subscriptions: [{ provider: "antigravity", windows: [win("Weekly", 80, RESET, { pool: "gemini" })] }] };
  const reverse = (value: unknown): unknown => Array.isArray(value) ? value.map(reverse).reverse()
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).reverse().map(([key, entry]) => [key, reverse(entry)])) : value;
  const read = snapshot(T0, [codex, gemini]);
  let state: QuotaState | undefined, previous: TelemetryEvent[] = [];
  const observe = async (minute: number, candidates: QuotaCandidate[], source: QuotaSnapshot) => {
    const result = await observeQuota(slug, { candidates, snapshot: source, observedAt: iso(T0 + minute * MIN), state, previous });
    state = result.state;
    previous = [...previous, ...result.events];
    return result.events.map(e => e.profile ?? e.event);
  };
  assert.deepEqual(await observe(0, [sol, astra], read), ["sol", "astra"]);
  assert.deepEqual(await observe(5, [sol, neon], reverse(read) as QuotaSnapshot), ["neon"], "only the added provider is a new sample");
  assert.deepEqual(await observe(10, [astra, neon], read), []);
  assert.deepEqual(await observe(15, [sol, astra], snapshot(T0 + 15 * MIN, [codex])), ["sol", "astra", "watcher.alert"]);
});

test("W08 缓存窗口都已重置时，显式补采按来源补读；没有补采则照旧判为无法确定", async () => {
  const expired = codexOnly(T0 - 2 * MIN, 0, T0 - MIN);
  const asked: string[][] = [];
  const sample = (answer: QuotaSnapshot): QuotaSampler => async ({ providers }) => { asked.push(providers); return answer; };
  const observe = (options: Partial<QuotaOptions>) => observeQuota(slug, { candidates: [sol, astra], observedAt: iso(T0), snapshot: expired, ...options });
  const sampled = await observe({ sample: sample(codexOnly(T0, 60)) });
  assert.deepEqual([asked, sampled.group, sampled.readings[0].remaining_pct], [[["codex"]], "available", 60]);
  assert.equal((await observe({})).group, "undetermined");
  assert.equal((await observe({ sample: sample(codexOnly(T0, 60)), state: { ...sampled.state, sampled_at: T0 - MIN } })).skipped, "rate");
  assert.equal(asked.length, 1);
  // Only the provider that reset is read again, and its failure leaves the cached one usable.
  const gemini = { id: "antigravity", subscriptions: [{ provider: "antigravity", windows: [win("Weekly", 80, RESET, { pool: "gemini" })] }] };
  const both = { candidates: [sol, neon], snapshot: { ...expired, sources: [...expired.sources, gemini] } };
  const merged = await observe({ ...both, sample: sample(codexOnly(T0, 60)) });
  assert.deepEqual([asked[1], merged.readings.map(r => r.remaining_pct)], [["codex"], [60, 80]]);
  assert.deepEqual(merged.events.map(e => e.ts), [iso(T0), iso(T0 - 2 * MIN)], "each reading keeps the time of its own source");
  const failed = await observe({ ...both, sample: async () => { throw new Error("offline"); } });
  assert.deepEqual(failed.readings.map(r => [r.availability, r.failure]), [["unavailable", "unavailable"], ["available", null]]);
  // A source missing from the cache is read on its own. Without a sampler it stays missing.
  const partial = { candidates: [sol, neon], snapshot: codexOnly(T0, 0) };
  const completed = await observe({ ...partial, sample: sample(snapshot(T0, [gemini])) });
  assert.deepEqual([asked[2], completed.group, completed.readings.map(r => r.availability)], [["antigravity"], "available", ["exhausted", "available"]]);
  assert.deepEqual((await observe(partial)).readings.map(r => r.failure), [null, "missing"]);
  // A cache that still rates every candidate, or says why a source failed, is enough.
  await observe({ ...partial, snapshot: { ...partial.snapshot, sources: [...partial.snapshot.sources, { id: "antigravity", subscriptions: [], error: "timeout" }] }, sample: sample(codexOnly(T0, 60)) });
  await observe({ snapshot: codexOnly(T0, 50), sample: sample(codexOnly(T0, 60)) });
  assert.equal(asked.length, 3);
});

test("W08 仅当全部允许候选均可判断且为 0 才判全组耗尽", async () => {
  const empty = (at: number) => codexOnly(at, 0);
  const exhausted = await quotaRun([[T0, empty(T0)], [T0 + 5 * MIN, empty(T0 + 5 * MIN)]]);
  assert.deepEqual(exhausted.results.map(r => r.group), ["exhausted", "exhausted"]);
  const opened = alerts(exhausted.results[1].events).map(e => [e.payload.transition, e.payload.severity]);
  assert.deepEqual(opened, [["open", "critical"], ["open", "critical"]]); // the window and the whole group
  // An unreadable member leaves the group undetermined, never exhausted.
  const partial = (at: number) => snapshot(at, [
    { id: "codex", subscriptions: [{ provider: "codex", windows: [win("7 days", 0, T0 + 86_400_000)] }] },
    { id: "antigravity", subscriptions: [], error: "timeout" },
  ]);
  const mixed = await quotaRun([[T0, partial(T0)], [T0 + 5 * MIN, partial(T0 + 5 * MIN)]], { candidates: [sol, neon] });
  assert.deepEqual(mixed.results.map(r => r.group), ["undetermined", "undetermined"]);
  assert.deepEqual(mixed.results[1].readings.map(r => [r.availability, r.failure]), [["exhausted", null], ["unavailable", "timeout"]]);
  assert.equal(alerts(mixed.previous).filter(e => e.payload.severity === "critical").length, 1); // the codex window only
});

// ---------------------------------------------------------------------------------------------
// W07 residue and cleanup.completed
// ---------------------------------------------------------------------------------------------

function residueFixture(context: TestContext, project = slug) {
  const f = fixture(context);
  f.tp(["new", project]);
  const opened = Project.open(f.root, project);
  const scratch = (id: string) => opened.agentPath("scratch", "threads", id);
  const put = (path: string, content: string | Buffer = "test data") => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    return path;
  };
  const record = (id: string, change: Partial<ThreadRecord> = {}) => {
    const metadata = opened.agentPath("threads", id);
    mkdirSync(metadata, { recursive: true });
    const path = opened.path("threads", `${id}.json`);
    writeJson(path, {
      id, title: id, status: "resolved", kind: "tab", cwd: scratch(id), thread_dir: metadata, working_copy: null, launch: null,
      created: iso(T0 - 5 * 3_600_000), archived_at: iso(T0 - 2 * 3_600_000), ...readJson<ThreadRecord>(path), ...change,
    });
    return metadata;
  };
  const keep = (id: string) => writeJson(join(opened.agentPath("threads", id), "cleanup.json"), { keep: [{ path: ".", why: `${SECRET} evidence` }] });
  return { ...f, project: opened, scratch, put, record, keep };
}

type InventoryStep = [number, Partial<ResidueOptions>?, (() => void)?];
async function inventories(project: Project, steps: InventoryStep[], from: { state?: ResidueState; previous?: TelemetryEvent[] } = {}) {
  let { state, previous = [] } = from;
  const results = [];
  for (const [at, extra, before] of steps) {
    before?.();
    const result = await inventoryResidue(project, { key: KEY, observedAt: iso(at), state, previous, ...extra });
    checked(result.events, project.root);
    clean(result, project.root);
    state = result.state;
    previous = [...previous, ...result.events];
    results.push(result);
  }
  return { results, previous, state: state!, steps: results.map(r => transitions(r.events)) };
}

test("W07 keep 单列「申请保留」且超 10 GiB 仍预警；阈值需两次间隔 15 分钟的清点确认，>20 GiB 再经两次确认才升级", async (context) => {
  const { project, scratch, put, record, keep } = residueFixture(context);
  const residue = (id: string, bytes: number, blocked?: string, archived = T0 - 2 * 3_600_000) => {
    put(join(scratch(id), `${SECRET}.log`));
    record(id, { archived_at: iso(archived), cleanup: { scratch: { path: scratch(id), bytes, ...(blocked && { blocked }) } } });
  };
  residue("t-0001", 11 * GiB, "thread requested retention in cleanup.json");
  keep("t-0001");
  residue("t-0002", 6 * GiB, `dependency uses this directory: /private/${SECRET}/lock`);
  residue("t-0003", 30 * GiB, undefined, T0); // closed for less than 60 minutes throughout
  residue("t-0004", 40 * GiB);
  record("t-0004", { status: "open" });

  const before = tree(project.root);
  const run = await inventories(project, [[T0], [T0 + 5 * MIN], [T0 + 15 * MIN]]);
  assert.deepEqual(tree(project.root), before, "the inventory writes nothing");
  const [first] = run.results;
  assert.deepEqual(first.items.map(i => [i.thread_id, i.keep, i.bytes, i.reason, i.measured_at]).sort(),
    [["t-0001", true, 11 * GiB, "keep", T0], ["t-0002", false, 6 * GiB, "referenced", T0]]);
  assert.deepEqual([first.total_bytes, first.largest_bytes, first.unknown, first.gaps, first.level], [6 * GiB, 6 * GiB, 0, 0, "warning"]);
  // Persisted outcomes project as partial cleanup.completed events without released bytes.
  assert.deepEqual(cleaned(first.events).map(e => [e.thread_id, e.outcome, e.payload.reason, e.payload.released_bytes, e.quality]).sort(),
    [["t-0001", "retained", "keep", null, "partial"], ["t-0002", "blocked", "referenced", null, "partial"]]);
  assert.deepEqual(run.steps.map(step => step.sort()), [[], [], [["open", "warning", "local"], ["open", "warning", "local+inbox"]]]);

  // Over 20 GiB escalates only on its own second inventory. Kept bytes never add to the total.
  residue("t-0005", 15 * GiB);
  const later = await inventories(project, [[T0 + 20 * MIN], [T0 + 30 * MIN], [T0 + 35 * MIN]], run);
  assert.deepEqual(later.results.map(r => r.total_bytes), [21 * GiB, 21 * GiB, 21 * GiB]);
  assert.deepEqual(later.steps, [[], [], [["escalate", "critical", "local+lark"]]]);
});

test("W07 已释放量不继承给同路径重建目录；授权测量按时效轮转复测，旧值不充当新确认；参数只接受正整数", async (context) => {
  const { project, scratch, put, record } = residueFixture(context);
  // The released 6 GiB of an earlier removal is not the size of a directory recreated at that path.
  put(join(scratch("t-0001"), "data.txt"), Buffer.alloc(8192, 1));
  record("t-0001", { cleanup: { scratch: { path: scratch("t-0001"), gone: true, bytes: 6 * GiB } } });
  const reborn = await inventoryResidue(project, { key: KEY, observedAt: iso(T0) });
  assert.deepEqual(reborn.items.map(i => [i.thread_id, i.bytes]), [["t-0001", null]]);
  assert.equal(reborn.level, "unknown");
  assert.equal(released(reborn.events), 6 * GiB, "the earlier removal still counts once as released");

  // Measured at T0, grown by 1 MiB, measured again in turn 15 minutes later.
  const run = await inventories(project, [
    [T0, { estimate: { enabled: true } }],
    [T0 + 5 * MIN, { estimate: { enabled: true } }, () => appendFileSync(join(scratch("t-0001"), "data.txt"), Buffer.alloc(1024 * 1024, 2))],
    [T0 + 15 * MIN, { estimate: { enabled: true } }],
  ]);
  const sizes = run.results.map(r => r.items[0].bytes!);
  assert.equal(sizes[1], sizes[0], "no new batch within 15 minutes");
  assert.ok(sizes[2] >= sizes[0] + 1024 * 1024, `remeasured ${sizes[2]} after ${sizes[0]}`);
  assert.deepEqual(run.results.map(r => r.items[0].measured_at), [T0, T0, T0 + 15 * MIN]);

  // One 6 GiB estimate never confirms itself at later times. Only a new estimate counts again.
  const estimated = (at: number) => {
    const state = structuredClone(run.state);
    for (const entry of Object.values(state.estimates)) Object.assign(entry, { bytes: 6 * GiB, at });
    return state;
  };
  const cached = await inventories(project, [[T0], [T0 + 16 * MIN], [T0 + 40 * MIN]], { state: estimated(T0) });
  assert.deepEqual(cached.results.map(r => r.level), ["warning", "warning", "warning"]);
  assert.deepEqual(cached.steps, [[], [], []]);
  const renewed = { ...cached.state, estimates: estimated(T0 + 45 * MIN).estimates };
  const confirmed = await inventories(project, [[T0 + 45 * MIN]], { state: renewed });
  assert.deepEqual(confirmed.steps, [[["open", "warning", "local+inbox"]]]);
  // Likewise one small estimate is one all-clear. The second one takes another measurement.
  const cleared = await inventories(project, [[T0 + 60 * MIN, { estimate: { enabled: true } }], [T0 + 61 * MIN], [T0 + 75 * MIN, { estimate: { enabled: true } }]],
    { state: confirmed.state });
  assert.deepEqual(cleared.results.map(r => r.level), [null, null, null]);
  assert.deepEqual(cleared.steps, [[], [], [["recover", "warning", "local+inbox"]]]);

  // A positive integer up to the cap, or the default: batch -1 measures 5, timeout 0 keeps 2 seconds.
  for (let i = 2; i <= 9; i++) {
    const id = `t-000${i}`;
    put(join(scratch(id), "data.txt"));
    record(id);
  }
  for (const estimate of [{ enabled: true, batch: -1 }, { enabled: true, batch: 1.5 }, { enabled: true, batch: 99 }]) {
    const result = await inventoryResidue(project, { key: KEY, observedAt: iso(T0), estimate });
    assert.equal(result.items.filter(i => i.bytes !== null).length, 5, JSON.stringify(estimate));
  }
  const zero = await inventoryResidue(project, { key: KEY, observedAt: iso(T0), estimate: { enabled: true, batch: 1, timeoutMs: 0 } });
  assert.equal(zero.items.filter(i => i.bytes !== null).length, 1);

  // Nine objects take two batches. An open alert still recovers once each was measured twice.
  const rotation = [0, 15, 30, 45, 60, 75].map(minute => [T0 + (minute + 60) * MIN, { estimate: { enabled: true } }] as InventoryStep);
  const rotated = await inventories(project, rotation, { state: confirmed.state });
  assert.deepEqual(rotated.results.map(r => r.unknown), [3, 0, 0, 0, 0, 0]);
  assert.deepEqual(rotated.steps.flat(), [["recover", "warning", "local+inbox"]]);
});

test("W07 只测可确认归属的资源：发布错误占位与身份不符的工作树只记缺口；缺口冻结告警，keep 目录消失后正常恢复", async (context) => {
  const { project, scratch, put, record, keep, temp } = residueFixture(context);
  // A malformed release grant makes GC persist the project directory as a placeholder entry.
  writeFileSync(project.path(`${SECRET}-data`), Buffer.alloc(1024 * 1024, 1));
  record("t-0001", { grant: { resources: "invalid" } as never });
  collect(project);
  const stored = readJson<ThreadRecord>(project.path("threads", "t-0001.json"))!.cleanup!.release_work!.directories;
  assert.ok(stored.some(entry => entry.path === project.dir && entry.blocked), JSON.stringify(stored.map(e => e.blocked)));
  // A registered worktree whose identity does not match the record.
  const worktree = project.path("worktree-copy");
  put(join(worktree, "other"), Buffer.alloc(16384, 1));
  record("t-0002", { working_copy: { owner: "t-0002", phase: "ready", path: worktree, identity: { directory: "1:2", git_dir: worktree, registration: "1:2" } } as never,
    cleanup: { blocked: "thread requested retention in cleanup.json" } });
  const placeholders = await inventoryResidue(project, { key: KEY, observedAt: iso(T0), estimate: { enabled: true } });
  assert.deepEqual(placeholders.items, []);
  assert.equal(placeholders.gaps, 2);
  assert.equal(placeholders.level, "unknown");
  // A release root, another thread's directory and a linked root are not this thread's. Its own child is.
  const releases = join(temp, "releases");
  put(join(releases, "t-0001-build", "data"), Buffer.alloc(8192, 1));
  put(join(releases, "t-00010-build", "data"));
  symlinkSync(releases, join(temp, "linked"));
  const grant = { resources: [{ kind: "colima-release", path: releases }, { kind: "colima-release", path: join(temp, "linked") }] } as never;
  const release = async (path: string) => {
    record("t-0001", { grant, cleanup: { release_work: { directories: [{ path, blocked: "x" }], removed: [] } } });
    const result = await inventoryResidue(project, { key: KEY, observedAt: iso(T0), estimate: { enabled: true } });
    return [result.items.length, result.gaps];
  };
  assert.deepEqual(await release(join(releases, "t-0001-build")), [1, 1]);
  for (const path of [releases, join(releases, "t-00010-build"), join(temp, "linked", "t-0001-build"), project.root]) assert.deepEqual(await release(path), [0, 2], path);
  // A damaged record is a gap of its own thread and does not stop the inventory.
  record("t-0001", { cleanup: { release_work: { directories: 1 } } as never });
  const damaged = await inventoryResidue(project, { key: KEY, observedAt: iso(T0) });
  assert.deepEqual([damaged.items.length, damaged.gaps], [0, 2]);
  rmSync(project.path("threads", "t-0001.json"));
  rmSync(project.path("threads", "t-0002.json"));

  // An open alert freezes while a record cannot be read, instead of recovering.
  put(join(scratch("t-0003"), "data"));
  record("t-0003", { cleanup: { scratch: { path: scratch("t-0003"), blocked: "dependency uses this directory: /x", bytes: 6 * GiB } } });
  const metadata = project.agentPath("threads", "t-0003");
  const gaps = await inventories(project, [
    [T0], [T0 + 15 * MIN],
    [T0 + 16 * MIN, {}, () => { renameSync(metadata, metadata + "-old"); symlinkSync(metadata + "-old", metadata); }],
    [T0 + 32 * MIN],
  ]);
  assert.deepEqual(gaps.results.map(r => [r.gaps, r.level]), [[0, "warning"], [0, "warning"], [1, "unknown"], [1, "unknown"]]);
  assert.deepEqual(gaps.steps, [[], [["open", "warning", "local+inbox"]], [], []]);
  rmSync(metadata);
  renameSync(metadata + "-old", metadata);
  rmSync(project.path("threads", "t-0003.json"));

  // A kept directory that is gone recovers its capacity notice on two complete inventories.
  put(join(scratch("t-0004"), "data"));
  record("t-0004", { cleanup: { scratch: { path: scratch("t-0004"), blocked: "thread requested retention in cleanup.json", bytes: 11 * GiB } } });
  keep("t-0004");
  const kept = await inventories(project, [
    [T0], [T0 + 15 * MIN],
    [T0 + 30 * MIN, {}, () => renameSync(scratch("t-0004"), scratch("t-0004") + "-gone")],
    [T0 + 45 * MIN],
  ]);
  assert.deepEqual(kept.results.map(r => r.items.length), [1, 1, 0, 0]);
  assert.deepEqual(kept.steps.map(step => step.filter(([, , channels]) => channels === "local")), [[], [["open", "warning", "local"]], [], [["recover", "warning", "local"]]]);
});

test("W07 发布目录归属与 GC 同源：共用发布根、正式线程档案、未登记的根都只记缺口，独占目录照常清点", async (context) => {
  const { project, record, put, temp, tp, root } = residueFixture(context);
  tp(["new", "beta"]);
  const beta = Project.open(root, "beta");
  const entry = (current: Project, workspace: string, change: Partial<ThreadRecord> = {}) => {
    const thread_dir = current.agentPath("threads", "t-0001");
    mkdirSync(thread_dir, { recursive: true });
    writeJson(current.path("threads", "t-0001.json"), {
      id: "t-0001", title: "pack", status: "resolved", kind: "tab", cwd: thread_dir, thread_dir, working_copy: null, launch: null,
      created: iso(T0 - 5 * 3_600_000), archived_at: iso(T0 - 2 * 3_600_000), grant: { resources: [{ kind: "colima-release", path: workspace }] }, ...change,
    } as never);
  };
  // GC itself reports each directory first, so the inventory reads the outcome that GC stored.
  const inspect = async (current: Project) => {
    const directories = collect(current).categories.release_work!.items.map(item => item.path);
    const before = tree(current.dir);
    const { items, gaps, total_bytes } = await inventoryResidue(current, { key: KEY, observedAt: iso(T0), estimate: { enabled: true } });
    assert.deepEqual(tree(current.dir), before, "the inventory writes nothing");
    return { directories, items: items.map(item => item.resource), gaps, measured: total_bytes > 0 };
  };
  const shared = join(temp, "shared"), child = join(shared, "t-0001-pack");
  put(join(child, "data"), Buffer.alloc(1024 * 1024, 1));
  entry(project, shared);
  entry(beta, shared, { status: "open" });
  assert.deepEqual(await inspect(project), { directories: [child], items: [], gaps: 1, measured: false });
  entry(beta, shared);
  for (const current of [project, beta]) assert.deepEqual(await inspect(current), { directories: [child], items: [], gaps: 1, measured: false });
  // The formal archive is never residue, even when the release root points at it.
  const archive = project.agentPath("threads");
  put(join(archive, "t-0001", "report.md"), Buffer.alloc(32768, 1));
  entry(project, archive);
  assert.deepEqual(await inspect(project), { directories: [join(archive, "t-0001")], items: [], gaps: 1, measured: false });
  // Once the other project uses its own root, the same directory has one owner.
  entry(beta, join(temp, "beta-releases"));
  entry(project, shared);
  const stored = { release_work: { directories: [{ path: child, blocked: "dependency uses this directory: /x" }], removed: [] } };
  record("t-0001", { cleanup: stored });
  const owned = () => inventoryResidue(project, { key: KEY, observedAt: iso(T0), estimate: { enabled: true } });
  const alone = await owned();
  assert.deepEqual([alone.items.map(item => [item.resource, item.reason]), alone.gaps, alone.total_bytes >= 1024 * 1024], [[["release_work", "referenced"]], 0, true]);
  // A stored path under a root nobody recorded for the thread is not evidence of ownership.
  entry(project, join(temp, "elsewhere"), { cleanup: stored });
  const unrecorded = await owned();
  assert.deepEqual([unrecorded.items, unrecorded.gaps], [[], 1]);
});

test("W07 测量途中目录被整体替换时丢弃结果：不沿用旧估算或登记大小，只记未知与缺口，下次按新目录测量", async (context) => {
  const { project, scratch, put, record, temp } = residueFixture(context);
  const path = scratch("t-0001");
  put(join(path, "before"), Buffer.alloc(1024 * 1024, 1));
  record("t-0001", { cleanup: { scratch: { path, bytes: 6 * GiB, blocked: "dependency uses this directory: /x" } } });
  // Runs inside the measuring child: it swaps the directory at the first listing.
  const preload = put(join(temp, "preload", "swap.mjs"), `import fs from "node:fs";
const target = ${JSON.stringify(path)}, list = fs.readdirSync;
let swapped = process.argv[1] !== target;
fs.readdirSync = (...args) => {
  if (!swapped) { swapped = true; fs.renameSync(target, target + ".old"); fs.mkdirSync(target); }
  return list(...args);
};
`);
  const options = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--import=${pathToFileURL(preload).href}`;
  let swapped;
  try { swapped = await inventories(project, [[T0, { estimate: { enabled: true } }]]); }
  finally { if (options === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = options; }
  assert.deepEqual(readdirSync(path + ".old"), ["before"], "the directory was swapped while it was measured");
  const [result] = swapped.results;
  assert.deepEqual([result.items[0].bytes, result.items[0].measured_at, result.total_bytes, result.unknown, result.gaps, result.level], [null, null, 0, 1, 1, "unknown"]);
  assert.deepEqual(result.state.estimates, {});
  record("t-0001", { cleanup: {} });
  const next = await inventories(project, [[T0 + 15 * MIN, { estimate: { enabled: true } }]], swapped);
  assert.deepEqual([next.results[0].gaps, next.results[0].unknown, next.results[0].total_bytes < 1024 * 1024], [0, 0, true]);
});

test("W07 测量途中子目录被替换、移走或在测其兄弟时被换：返回后按名称复核，丢弃结果并记缺口", async (context) => {
  const { project, scratch, put, record, temp } = residueFixture(context);
  const path = scratch("t-0001");
  const measure = async (swap: string) => {
    rmSync(path, { recursive: true, force: true });
    for (const name of ["a/b/data", "c/data"]) put(join(path, name), Buffer.alloc(1024 * 1024, 1));
    record("t-0001", { cleanup: { scratch: { path, bytes: 6 * GiB, blocked: "dependency uses this directory: /x" } } });
    // Runs inside the measuring child, at the first listing of the directory named by the swap.
    const preload = put(join(temp, "preload", "inner.mjs"), `import fs from "node:fs";
const target = ${JSON.stringify(path)}, list = fs.readdirSync;
let swapped = process.argv[1] !== target;
const replace = (name) => { fs.renameSync(target + name, target + name + ".old"); fs.mkdirSync(target + name); fs.writeFileSync(target + name + "/new", Buffer.alloc(2 << 20, 1)); };
const at = (name) => !swapped && process.cwd() === target + name && (swapped = true);
fs.readdirSync = (...args) => { ${swap}; return list(...args); };
`);
    const options = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = `--import=${pathToFileURL(preload).href}`;
    try { return await inventoryResidue(project, { key: KEY, observedAt: iso(T0), estimate: { enabled: true } }); }
    finally { if (options === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = options; }
  };
  const summary = ({ items, total_bytes, unknown, gaps, level }: Awaited<ReturnType<typeof measure>>) => [items[0].bytes, items[0].measured_at, total_bytes, unknown, gaps, level];
  for (const swap of [
    'if (at("/a")) replace("/a")', 'if (at("/a/b")) replace("/a/b")', 'if (at("/a/b")) fs.renameSync(target + "/a/b", target + "/moved")',
    'if (at("/c")) replace("/a")', // a was already measured
  ]) assert.deepEqual(summary(await measure(swap)), [null, null, 0, 1, 1, "unknown"], swap);
  const still = await measure("");
  assert.deepEqual([still.unknown, still.gaps, still.total_bytes >= 2 * 1024 * 1024, still.total_bytes < 3 * 1024 * 1024], [0, 0, true, true]);
  // The next batch measures it again, and the failed attempt keeps its turn in the rotation.
  const failed = await measure('if (at("/a")) replace("/a")');
  const next = await inventoryResidue(project, { key: KEY, observedAt: iso(T0 + 15 * MIN), estimate: { enabled: true }, state: failed.state });
  assert.deepEqual([next.unknown, next.gaps, next.total_bytes >= 4 * 1024 * 1024], [0, 0, true]);
});

test("W07 损坏的 keep 声明是未知状态：保留预警与漏回收告警都冻结且不换渠道，声明恢复有效后继续", async (context) => {
  const { project, scratch, put, record, keep } = residueFixture(context);
  const hold = join(project.agentPath("threads", "t-0001"), "cleanup.json");
  put(join(scratch("t-0001"), "data"));
  record("t-0001", { cleanup: { scratch: { path: scratch("t-0001"), bytes: 11 * GiB, blocked: "thread requested retention in cleanup.json" } } });
  keep("t-0001");
  const run = await inventories(project, [
    [T0], [T0 + 15 * MIN],
    [T0 + 30 * MIN, {}, () => writeFileSync(hold, '{"keep":[{"path":".","why":"trunc')], [T0 + 45 * MIN], [T0 + 60 * MIN, {}, () => writeFileSync(hold, '{"keep":true}')],
    [T0 + 75 * MIN, {}, () => keep("t-0001")], [T0 + 90 * MIN],
    [T0 + 105 * MIN, {}, () => writeFileSync(hold, "{}")], [T0 + 120 * MIN],
  ]);
  assert.deepEqual(run.results.map(r => [r.items[0].keep, r.items[0].reason, r.gaps, r.total_bytes / GiB]), [
    [true, "keep", 0, 0], [true, "keep", 0, 0], ...Array(3).fill([null, "invalid_keep", 1, 0]), [true, "keep", 0, 0], [true, "keep", 0, 0],
    [false, "keep", 0, 11], [false, "keep", 0, 11],
  ]);
  assert.deepEqual(run.steps.slice(0, 7), [[], [["open", "warning", "local"]], [], [], [], [], []]);
  assert.deepEqual(run.steps.slice(7), [[], [["open", "warning", "local+inbox"], ["recover", "warning", "local"]]]);
  // An open leak alert freezes as well while the declaration is damaged.
  const leak = await inventories(project, [
    [T0 + 135 * MIN, {}, () => writeFileSync(hold, "{")], [T0 + 150 * MIN], [T0 + 165 * MIN, {}, () => keep("t-0001")], [T0 + 180 * MIN],
  ], run);
  assert.deepEqual(leak.results.map(r => r.level), ["unknown", "unknown", null, null]);
  assert.deepEqual(leak.steps.slice(0, 3), [[], [], []]);
  assert.ok(leak.steps[3].some(step => step.join() === "recover,warning,local+inbox"));
});

test("W07 未知大小不按零计；授权清点每批 5 项、2 秒上限，不跟随软链，逐层核对目录，超时、路径替换与身份变更计为未知", async (context) => {
  const { project, scratch, put, record, temp } = residueFixture(context);
  const outside = put(join(temp, "outside", `${SECRET}.bin`), Buffer.alloc(1024 * 1024, 1));
  for (let i = 1; i <= 7; i++) {
    const id = `t-000${i}`;
    put(join(scratch(id), "nested", "data.txt"), Buffer.alloc(8192, 2));
    record(id);
  }
  symlinkSync(outside, join(scratch("t-0001"), "external"));
  symlinkSync(".", join(scratch("t-0001"), "loop"));
  linkSync(join(scratch("t-0002"), "nested", "data.txt"), join(scratch("t-0002"), "twin.txt"));
  // A residue path replaced by a link to a large directory is a gap and is never measured.
  record("t-0008");
  symlinkSync(dirname(outside), scratch("t-0008"));

  const before = tree(project.root);
  const { results, state } = await inventories(project, [
    [T0],
    [T0 + MIN, { estimate: { enabled: true } }],
    [T0 + 5 * MIN, { estimate: { enabled: true } }],
    [T0 + 16 * MIN, { estimate: { enabled: true } }],
  ]);
  assert.deepEqual(tree(project.root), before);
  assert.deepEqual(results.map(r => [r.unknown, r.gaps, r.level]), [[7, 1, "unknown"], [2, 1, "unknown"], [2, 1, "unknown"], [0, 1, "unknown"]]);
  const sizes = Object.fromEntries(results[3].items.map(i => [i.thread_id, i.bytes]));
  assert.equal("t-0008" in sizes, false);
  for (let i = 1; i <= 7; i++) assert.ok(sizes[`t-000${i}`]! > 0 && sizes[`t-000${i}`]! < 1024 * 1024, `t-000${i}: ${sizes[`t-000${i}`]}`);
  // The hard link counts once, so both files in t-0002 cost about one file.
  assert.ok(sizes["t-0002"]! < sizes["t-0003"]! + 4096);
  assert.equal(alerts(results.flatMap(r => r.events)).length, 0, "unknown sizes never confirm an all-clear or a breach");

  // A replaced directory does not inherit the old measurement.
  renameSync(scratch("t-0003"), scratch("t-0003") + ".old");
  put(join(scratch("t-0003"), "data.txt"));
  const replaced = await inventoryResidue(project, { key: KEY, observedAt: iso(T0 + 20 * MIN), state });
  assert.equal(replaced.items.find(i => i.thread_id === "t-0003")?.bytes, null);
  // Timeouts count as unknown rather than zero.
  const slow = await inventoryResidue(project, { key: KEY, observedAt: iso(T0), estimate: { enabled: true, timeoutMs: 1 } });
  assert.equal(slow.items.filter(i => i.bytes !== null).length, 0);
  assert.equal(slow.unknown, 7);
});

test("GC 只读观测钩子：同步抛错与异步拒绝都不影响返回值和进程退出码，dry-run 零写入且释放 0 项，嵌套清理不重复计入", async (context) => {
  const { project, scratch, put, record, keep, root } = residueFixture(context);
  put(join(scratch("t-0001"), "cache", `${SECRET}.bin`), Buffer.alloc(16384, 3));
  record("t-0001");
  put(join(scratch("t-0002"), "evidence"));
  record("t-0002");
  keep("t-0002");
  put(join(scratch("t-0099"), "orphan"), Buffer.alloc(8192, 4));

  // In a separate process, an observer that rejects later must not change the exit status.
  const script = join(root, "observer.mjs");
  writeFileSync(script, `import { collect, observeGc } from ${JSON.stringify(join(base, "orchestrator/gc.ts"))};
import { Project } from ${JSON.stringify(join(base, "orchestrator/project.ts"))};
observeGc(report => { report.project = "changed"; throw new Error("sync"); });
observeGc(async () => { await Promise.resolve(); throw new Error("synthetic async rejection"); });
observeGc(() => ({ then: (_ok, fail) => fail(new Error("thenable rejection")) }));
const report = collect(Project.open(${JSON.stringify(root)}, ${JSON.stringify(slug)}), { preview: true });
await new Promise(done => setTimeout(done, 20));
console.log(report.project);
`);
  const child = spawnSync(process.execPath, [script], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), slug);
  assert.doesNotMatch(child.stderr, /rejection/);

  const reports: GcReport[] = [];
  const stop = observeGc(report => { reports.push(report); });
  const stopFaulty = observeGc(() => { throw new Error("observer failure"); });
  const stopAsync = observeGc(async () => { throw new Error("async observer failure"); });
  context.after(() => { stop(); stopFaulty(); stopAsync(); });
  const observedAt = iso(T0);

  const before = tree(project.root);
  const preview = collect(project, { preview: true });
  assert.deepEqual(tree(project.root), before, "dry-run writes nothing");
  assert.equal(preview.categories.scratch.counts["would-remove"], 1);
  assert.deepEqual(reports.map(r => r.dryRun), [true]);
  assert.deepEqual(await projectGc(reports[0], { key: KEY, observedAt }), []);

  const report = collect(project);
  assert.deepEqual(reports[1], report, "the observer sees the same report GC returns");
  const gc = checked(await projectGc(report, { key: KEY, observedAt }), project.root);
  assert.deepEqual(cleaned(gc).map(e => [e.thread_id, e.payload.resource, e.outcome, e.payload.reason, e.payload.measurement, e.quality]).sort(), [
    ["t-0001", "scratch", "removed", "none", "blocks", "derived"], ["t-0002", "scratch", "retained", "keep", "unavailable", "derived"],
    ["t-0099", "orphan_scratch", "removed", "none", "blocks", "derived"],
  ]);
  const freed = released(gc);
  assert.ok(freed >= 16384 + 8192, String(freed));

  // The nested thread cleanup persisted the same attempt, so the inventory adds no released bytes.
  const inventory = await inventoryResidue(project, { key: KEY, observedAt: iso(T0 + MIN), previous: gc });
  assert.equal(released(inventory.events), 0);
  assert.equal(cleaned(inventory.events).filter(e => e.outcome === "removed").length, 0);
  // Projecting the report twice, or a second GC, never counts the bytes again.
  assert.deepEqual(await projectGc(report, { key: KEY, observedAt: iso(T0 + 2 * MIN), previous: gc }), []);
  const again = collect(project);
  const second = await projectGc(again, { key: KEY, observedAt: iso(T0 + 3 * MIN), previous: [...gc, ...inventory.events] });
  assert.equal(released([...gc, ...inventory.events, ...second]), freed);
  stop();
  collect(project, { preview: true });
  assert.equal(reports.length, 3);
});

test("cleanup.completed 证据质量：工作树按 du、目录按块计；只看快照时标 partial；原因按受控前缀归类，路径中的词不影响", async () => {
  const report = (items: Record<string, unknown[]>): GcReport => ({ project: slug, dryRun: false, categories: Object.fromEntries(
    ["worktree", "scratch", "release_work", "orphan_scratch", "runs", "views"].map(name => [name, { items: items[name] ?? [], counts: {}, bytes: 0 }])) as never });
  const events = await projectGc(report({
    worktree: [{ path: "/w/t-0001", thread: "t-0001", status: "removed", bytes: 4096 }, { path: "/w/t-0002", thread: "t-0002", status: "removed" }],
    scratch: [
      { path: "/s/t-0003", thread: "t-0003", status: "blocked", reason: "dependency uses this directory: /locks/pending/lock" },
      { path: "/s/t-0004", thread: "t-0004", status: "blocked", reason: "the runner or Agent still holds the launch lock" },
      { path: "/s/t-0005", thread: "t-0005", status: "error", reason: "EACCES: permission denied, rmdir '/s/references'" },
      { path: "/s/t-0006", thread: "t-0006", status: "blocked", reason: "something new with references and a lock" },
    ],
  }), { key: KEY, observedAt: iso(T0) });
  checked(events);
  assert.deepEqual(cleaned(events).map(e => [e.thread_id, e.outcome, e.payload.measurement, e.payload.reason]), [
    ["t-0001", "removed", "du", "none"], ["t-0002", "removed", "unavailable", "none"],
    ["t-0003", "blocked", "unavailable", "referenced"], ["t-0004", "blocked", "unavailable", "locked"],
    ["t-0005", "error", "unavailable", "filesystem"], ["t-0006", "blocked", "unavailable", "unknown"],
  ]);
});

// ---------------------------------------------------------------------------------------------
// W05 hotspots and change.observed
// ---------------------------------------------------------------------------------------------

const launchA = "11111111-1111-4111-8111-111111111111", launchA2 = "22222222-2222-4222-8222-222222222222";
const launchB = "33333333-3333-4333-8333-333333333333", launchR = "44444444-4444-4444-8444-444444444444";
const repo = `/private/repos/${SECRET}`;
const set = (thread_id: string, launch_id: string, files: string[], extra: Partial<ChangeSet> = {}): ChangeSet =>
  ({ thread_id, launch_id, repo, files, method: "measured", origin: "inventory", role: "worker", role_source: "explicit", ...extra });

test("W05 授权清单按仓与路径做私域 HMAC，排除生成物与依赖锁，超 256 项分块并标覆盖率，5 分钟无刷新过期，投影保留真实角色", async () => {
  const a = hashChanges(KEY, set("t-0001", launchA,
    ["src/a.ts", "package-lock.json", "dist/x.js", "src/view.generated.ts", "node_modules/m/index.js", "../escape.ts", "/abs.ts", `src/${SECRET}.ts`]), T0);
  const b = hashChanges(KEY, set("t-0002", launchB, ["src/a.ts"]), T0);
  const other = hashChanges(KEY, set("t-0003", launchR, ["src/a.ts"], { repo: repo + "-fork" }), T0);
  assert.equal(a.file_ids.length, 2);
  assert.ok(a.file_ids.includes(b.file_ids[0]), "the same repository yields comparable IDs");
  assert.notEqual(other.file_ids[0], b.file_ids[0]);
  assert.notEqual(hashChanges("another-private-observation-key", set("t-0002", launchB, ["src/a.ts"]), T0).file_ids[0], b.file_ids[0]);

  const files = Array.from({ length: 300 }, (_, i) => `src/file-${i}.ts`);
  const large = hashChanges(KEY, set("t-0001", launchA, files), T0);
  assert.equal(large.file_ids.length, MAX_FILES);
  assert.equal(large.coverage, MAX_FILES / 300);
  const first = checked(await projectChanges(slug, [large], { observedAt: iso(T0) }), repo);
  assert.deepEqual(first.map(e => (e as TelemetryEvent<"change.observed">).payload).map(p => [p.chunk, p.chunks, p.file_ids.length]),
    [[0, 4, 64], [1, 4, 64], [2, 4, 64], [3, 4, 64]]);
  assert.ok(first.every(e => e.quality === "partial" && (e as TelemetryEvent<"change.observed">).payload.expires_at === iso(T0 + 5 * MIN)));
  assert.equal(new Set(first.map(e => (e as TelemetryEvent<"change.observed">).payload.batch_id)).size, 1);
  // The unchanged set is not resent until it nearly expires. An emptied set is reported once.
  assert.deepEqual(await projectChanges(slug, [{ ...large, observed_at: T0 + MIN }], { observedAt: iso(T0 + MIN), previous: first }), []);
  const refresh = await projectChanges(slug, [{ ...large, observed_at: T0 + 4.5 * MIN, expires_at: T0 + 9.5 * MIN }], { observedAt: iso(T0 + 4.5 * MIN), previous: first });
  assert.equal(refresh.length, 4);
  const cleared = await projectChanges(slug, [{ ...large, file_ids: [], expires_at: T0 + 10 * MIN }], { observedAt: iso(T0 + 5 * MIN), previous: [...first, ...refresh] });
  assert.deepEqual(cleared.map(e => (e as TelemetryEvent<"change.observed">).payload.file_ids), [[]]);
  assert.deepEqual(await projectChanges(slug, [{ ...large, file_ids: [], expires_at: T0 + 11 * MIN }], { observedAt: iso(T0 + 6 * MIN), previous: [...first, ...refresh, ...cleared] }), []);
  // An observation that has already expired is never projected.
  assert.deepEqual(await projectChanges(slug, [{ ...large, file_ids: [b.file_ids[0]] }], { observedAt: iso(T0 + 6 * MIN) }), []);
  // A planned scope keeps the role it was verified with; it never becomes an explicit worker.
  const review = hashChanges(KEY, set("t-0004", launchR, ["src/a.ts"], { method: "planned", origin: "assignment", role: "reviewer", role_source: "explicit" }), T0);
  const projected = await projectChanges(slug, [review], { observedAt: iso(T0) });
  assert.deepEqual(projected.map(e => [e.role, e.role_source]), [["reviewer", "explicit"]]);
  const unverified = hashChanges(KEY, set("t-0005", launchR, ["src/a.ts"], { method: "planned", origin: "ci", role: null, role_source: "unknown" }), T0);
  assert.deepEqual((await projectChanges(slug, [unverified], { observedAt: iso(T0) })).map(e => [e.role, e.role_source]), [[null, "unknown"]]);
});

function hotspotHarness(initial: ThreadRecord[]) {
  let threads = initial, state: HotspotState | undefined, previous: TelemetryEvent[] = [];
  const steps: string[][][] = [];
  const run = async (at: number, changes: ObservedChange[]) => {
    const result = await detectHotspots(slug, { observedAt: iso(at), changes, threads, state, previous });
    checked(result.events, repo);
    clean(result, repo, "src/hot.ts");
    state = result.state;
    previous = [...previous, ...result.events];
    steps.push(alerts(result.events).map(e => [e.payload.transition, e.payload.severity, e.payload.channels.join("+")]));
    return result;
  };
  return { run, steps, update: (next: (threads: ThreadRecord[]) => ThreadRecord[]) => { threads = next(threads); } };
}
const worker = (id: string, launch: string, change: Partial<ThreadRecord> = {}) =>
  ({ id, status: "open", role: "worker", last_group: "working", launch: { id: launch }, ...change }) as ThreadRecord;
const measured = (id: string, launch: string, files: string[], at: number) => hashChanges(KEY, set(id, launch, files), at);
const planned = (id: string, launch: string, files: string[], at: number) =>
  hashChanges(KEY, set(id, launch, files, { method: "planned", origin: "assignment" }), at);

test("W05 两名在工作的 worker 同一手写文件持续活动 ≥3 分钟才警告；复审、调研、挂起、同线程视图与仅范围交集不报警", async () => {
  const { run, steps, update } = hotspotHarness([
    worker("t-0001", launchA), worker("t-0002", launchB), worker("t-0003", launchR, { role: "reviewer" }),
    worker("t-0004", launchR, { role: "researcher" }), worker("t-0005", launchR, { status: "deferred" }), worker("t-0006", launchR, { last_group: "idle" }),
  ]);
  const changesAt = (at: number, withB = true): ObservedChange[] => [
    measured("t-0001", launchA, ["src/hot.ts", "src/views.ts", "src/review.ts", "package-lock.json"], at),
    measured("t-0001", launchA2, ["src/views.ts"], at),
    ...(withB ? [measured("t-0002", launchB, ["src/hot.ts", "package-lock.json"], at)] : []),
    ...["t-0003", "t-0004", "t-0005", "t-0006"].map(id => measured(id, launchR, ["src/review.ts", "src/hot.ts"], at)),
    planned("t-0001", launchA, ["src/scope.ts"], at), planned("t-0002", launchB, ["src/scope.ts"], at),
  ];
  const first = await run(T0, changesAt(T0));
  assert.deepEqual(first.hotspots.map(h => [h.kind, h.threads.join("+")]).sort(), [["activity", "t-0001+t-0002"], ["scope", "t-0001+t-0002"]]);
  for (let minute = 1; minute <= 5; minute++) await run(T0 + minute * MIN, changesAt(T0 + minute * MIN));
  // Scope overlap: a local notice after three samples. Activity: warns only once sustained for 3 minutes and seen 3 times.
  assert.deepEqual(steps, [[], [], [["open", "info", "local"]], [], [], [["open", "warning", "local+inbox"]]]);

  // An expired observation for a worker still working freezes the alert. Valid absence clears it twice.
  await run(T0 + 12 * MIN, changesAt(T0 + 12 * MIN, false).filter(c => c.method === "measured"));
  assert.deepEqual(steps.at(-1), []);
  update(threads => threads.map(t => t.id === "t-0002" ? { ...t, last_group: "idle" } : t));
  await run(T0 + 13 * MIN, changesAt(T0 + 13 * MIN, false).filter(c => c.method === "measured"));
  await run(T0 + 14 * MIN, changesAt(T0 + 14 * MIN, false).filter(c => c.method === "measured"));
  assert.deepEqual(steps.slice(-2).flat().map(([transition, severity]) => transition + ":" + severity).sort(), ["recover:info", "recover:warning"]);
});

test("W05 有效空样本立即重新计时，缺样只冻结；旧启动或已替换启动的清单不计入", async () => {
  const threads = [worker("t-0001", launchA), worker("t-0002", launchB)];
  const tick = (at: number, files: string[], launches = [launchA, launchB]) =>
    [measured("t-0001", launches[0], files, at), measured("t-0002", launches[1], files, at)];
  // Both empty at 2 minutes, active again at 2.5: by 4 minutes the run is only 1.5 minutes long.
  const interrupted = hotspotHarness(threads);
  for (let step = 0; step <= 8; step++) {
    const at = T0 + step * 30_000;
    const result = await interrupted.run(at, tick(at, step === 4 ? [] : ["src/hot.ts"]));
    if (step === 8) assert.deepEqual(result.hotspots.map(h => h.sustained_ms), [90_000]);
  }
  assert.deepEqual(interrupted.steps.flat(), []);
  // A missing sample only freezes: the run continues when the data returns within 90 seconds.
  const lost = hotspotHarness(threads);
  for (let step = 0; step <= 8; step++) {
    const at = T0 + step * 30_000;
    await lost.run(at, step === 4 ? [] : tick(at, ["src/hot.ts"]));
  }
  assert.deepEqual(lost.steps.flat(), [["open", "warning", "local+inbox"]]);
  // Earlier lists that have not expired yet do not outlive a newer empty one.
  const kept = hotspotHarness(threads);
  const history: ObservedChange[] = [];
  for (let step = 0; step <= 8; step++) {
    const at = T0 + step * 30_000;
    history.push(...tick(at, step >= 4 ? [] : ["src/hot.ts"]));
    const result = await kept.run(at, history);
    assert.equal(result.hotspots.length, step >= 4 ? 0 : 1);
  }
  assert.deepEqual(kept.steps.flat(), []);
  // Lists from a launch that is no longer current never count.
  const stale = hotspotHarness(threads);
  for (let step = 0; step <= 8; step++) {
    const at = T0 + step * 30_000;
    await stale.run(at, tick(at, ["src/hot.ts"], [launchA2, launchB]));
  }
  assert.deepEqual(stale.steps.flat(), []);
});

test("W05 任一侧换新启动或扫描间隔超过 90 秒都重新计连续样本与时长，冷却仍按同一对线程延续", async () => {
  const at = (second: number) => T0 + second * 1000;
  const both = (second: number, launches: string[]) => ["t-0001", "t-0002"].map((id, i) => measured(id, launches[i], ["src/hot.ts"], at(second)));
  const observe = async (seconds: number[], launchesAt: (second: number) => string[] = () => [launchA, launchB]) => {
    const h = hotspotHarness([]);
    const sustained: number[] = [], opened: number[] = [];
    for (const second of seconds) {
      const launches = launchesAt(second);
      h.update(() => [worker("t-0001", launches[0]), worker("t-0002", launches[1])]);
      const result = await h.run(at(second), both(second, launches));
      sustained.push(result.hotspots[0].sustained_ms / 1000);
      if (h.steps.at(-1)!.some(([transition]) => transition === "open")) opened.push(second);
    }
    return { h, sustained, opened };
  };
  const every30 = (from: number, to: number) => Array.from({ length: (to - from) / 30 + 1 }, (_, i) => from + i * 30);
  assert.deepEqual((await observe(every30(0, 240))).opened, [240]);
  // A new launch on either side at 240 seconds starts the run and its counts again.
  for (const side of [0, 1]) {
    const launches = (second: number) => second < 240 ? [launchA, launchB] : side ? [launchA, launchA2] : [launchA2, launchB];
    const { sustained, opened } = await observe(every30(0, 480), launches);
    assert.equal(sustained[8], 0);
    assert.deepEqual(opened, [480]);
  }
  // A 100 second gap does too, while 90 seconds is still continuous.
  const slept = await observe([...every30(0, 210), ...every30(310, 550)]);
  assert.deepEqual([slept.sustained[8], slept.opened], [0, [550]]);
  const scanned = await observe([0, 90, 180, 270, 360]);
  assert.deepEqual([scanned.sustained, scanned.opened], [[0, 90, 180, 270, 360], [360]]);
  // Each side needs its own new list: one unexpired list read again beside a refreshed one is one
  // sample, and a side missing for 100 seconds restarts the run even while scans go on.
  const oneSided = async (refreshed: (second: number) => boolean) => {
    const h = hotspotHarness([worker("t-0001", launchA), worker("t-0002", launchB)]);
    const history: ObservedChange[] = [], opened: number[] = [];
    for (const second of every30(0, 480)) {
      history.push(...both(second, [launchA, launchB]).slice(refreshed(second) ? 0 : 1));
      await h.run(at(second), history);
      if (h.steps.at(-1)!.length) opened.push(second);
    }
    return opened;
  };
  assert.deepEqual(await oneSided(() => true), [240]);
  assert.deepEqual(await oneSided(second => second === 0), []);
  assert.deepEqual(await oneSided(second => second <= 120 || second >= 240), [480], "the run starts again at 240 seconds");
  // Two samples either side of a sleep are no recovery, and a new launch does not reset the cooldown.
  const { h } = await observe(every30(0, 240));
  const empty = (second: number, launches: string[]) => ["t-0001", "t-0002"].map((id, i) => measured(id, launches[i], [], at(second)));
  await h.run(at(270), empty(270, [launchA, launchB]));
  await h.run(at(370), empty(370, [launchA, launchB]));
  assert.deepEqual(h.steps.slice(-2), [[], []]);
  await h.run(at(400), empty(400, [launchA, launchB]));
  assert.deepEqual(h.steps.at(-1), [["recover", "warning", "local+inbox"]]);
  h.update(() => [worker("t-0001", launchA2), worker("t-0002", launchB)]);
  const reopened: number[] = [];
  for (const second of every30(420, 3930)) {
    await h.run(at(second), both(second, [launchA2, launchB]));
    if (h.steps.at(-1)!.length) reopened.push(second);
  }
  assert.deepEqual(reopened, [3840], "60 minutes after the first warning at 240 seconds");
});

test("W05 任一侧明确清空即打断时长与候选计数，另一侧未刷新也一样；已开告警仍须双侧新样本才恢复", async () => {
  const at = (second: number) => T0 + second * 1000;
  // Each thread reports at the seconds its function allows, with the hot file or without it.
  type Report = (second: number) => "hot" | "empty" | "none";
  const observe = async (a: Report, b: Report, options: { until?: number; step?: number; latest?: boolean; stopped?: number[] } = {}) => {
    const { until = 600, step = 30, latest, stopped = [] } = options;
    const h = hotspotHarness([]);
    let history: ObservedChange[] = [];
    const events: string[] = [], sustained: Record<number, number | null> = {};
    for (let second = 0; second <= until; second += 10) {
      for (const [id, launch, report] of [["t-0001", launchA, a], ["t-0002", launchB, b]] as const) {
        const kind = second % 30 && step === 30 ? "none" : report(second);
        if (kind === "none") continue;
        if (latest) history = history.filter(change => change.thread_id !== id);
        history.push(measured(id, launch, kind === "hot" ? ["src/hot.ts"] : ["src/other.ts"], at(second)));
      }
      if (second % 30) continue;
      h.update(() => [worker("t-0001", launchA, stopped.includes(second) ? { last_group: "idle" } : {}), worker("t-0002", launchB)]);
      const result = await h.run(at(second), history);
      sustained[second] = result.hotspots.length ? result.hotspots[0].sustained_ms / 1000 : null;
      events.push(...h.steps.at(-1)!.map(([transition]) => `${transition}@${second}`));
    }
    return { events, sustained };
  };
  const hot: Report = () => "hot";
  const except = (kind: "empty" | "none", ...seconds: number[]): Report => second => seconds.includes(second) ? kind : "hot";
  assert.deepEqual((await observe(hot, hot)).events, ["open@240"]);
  // A lost sample freezes. An explicit empty list ends the run, whether or not B reported too, and
  // whether the caller passes every list or only the latest of each thread.
  assert.deepEqual((await observe(except("none", 240), except("none", 240))).events, ["open@270"]);
  for (const latest of [false, true]) for (const [a, b] of [[except("empty", 240), except("none", 240)], [except("none", 240), except("empty", 240)], [except("empty", 240), hot]]) {
    const { events, sustained } = await observe(a, b, { latest });
    assert.deepEqual([events, sustained[240], sustained[270], sustained[300]], [["open@510"], null, 0, 30]);
  }
  // So does one that came and went between two scans, or a side that stopped working for one scan.
  const between = await observe(second => second === 220 ? "empty" : second % 30 ? "none" : "hot", second => second % 30 ? "none" : "hot", { step: 10 });
  assert.deepEqual([between.events, between.sustained[240]], [["open@480"], 0]);
  assert.deepEqual((await observe(hot, except("none", 240), { stopped: [240] })).events, ["open@510"]);
  // An open alert: A empty from 270 on, B silent until 360. Recovery waits for both, twice.
  const recovering = await observe(second => second >= 270 ? "empty" : "hot", second => second > 240 && second < 330 ? "none" : "hot");
  assert.deepEqual(recovering.events, ["open@240", "recover@360"]);
});

test("W05 超过 256 项的截断清单：未列出的文件按覆盖不全冻结，列出的照常算活动，完整清单才证明清空", async () => {
  const at = (second: number) => T0 + second * 1000;
  const files = Array.from({ length: MAX_FILES + 1 }, (_, i) => `src/file-${i}.ts`);
  const listed = new Set(measured("t-0001", launchA, files, T0).file_ids);
  const cut = files.find(file => !listed.has(measured("t-0001", launchA, [file], T0).file_ids[0]))!;
  const kept = files.find(file => file !== cut)!;
  const observe = async (hot: string, lists: (second: number) => string[], options: { silent?: number[]; until?: number } = {}) => {
    const h = hotspotHarness([worker("t-0001", launchA), worker("t-0002", launchB)]);
    const history: ObservedChange[] = [], events: string[] = [], sustained: Record<number, number | undefined> = {};
    for (let second = 0; second <= (options.until ?? 540); second += 30) {
      history.push(measured("t-0001", launchA, lists(second), at(second)));
      if (!options.silent?.includes(second)) history.push(measured("t-0002", launchB, [hot], at(second)));
      const result = await h.run(at(second), history);
      sustained[second] = result.hotspots.find(({ file_id }) => file_id === measured("t-0001", launchA, [hot], T0).file_ids[0])?.sustained_ms;
      events.push(...h.steps.at(-1)!.map(([transition]) => `${transition}@${second}`));
    }
    return { events, sustained };
  };
  // One truncated scan, with B reporting or silent, only freezes. A complete empty list restarts.
  for (const silent of [[], [240]]) {
    const frozen = await observe(cut, second => second === 240 ? files : [cut], { silent });
    assert.deepEqual([frozen.events, frozen.sustained[270]], [["open@270"], 270_000]);
    const emptied = await observe(cut, second => second === 240 ? [] : [cut], { silent });
    assert.deepEqual([emptied.events, emptied.sustained[270]], [["open@510"], 0]);
  }
  // An open alert does not recover on truncated lists, however many there are, but on complete ones.
  assert.deepEqual((await observe(cut, second => second > 240 ? files : [cut])).events, ["open@240"]);
  assert.deepEqual((await observe(cut, second => second > 240 ? files.filter(file => file !== cut) : [cut])).events, ["open@240", "recover@300"]);
  // A file that a truncated list does name is active as usual.
  assert.deepEqual((await observe(kept, () => files, { until: 270 })).events, ["open@240"]);
  // A truncated plan does not end a scope overlap either.
  const plans = hotspotHarness([worker("t-0001", launchA), worker("t-0002", launchB)]);
  for (const [i, own] of [[cut], [cut], [cut], files, files, [kept], [kept]].entries()) {
    await plans.run(T0 + i * MIN, [planned("t-0001", launchA, own, T0 + i * MIN), planned("t-0002", launchB, [cut], T0 + i * MIN)]);
  }
  assert.deepEqual(plans.steps.map(step => step.map(([transition]) => transition)), [[], [], ["open"], [], [], [], ["recover"]]);
});

test("W05 只读清单器：干净检出不计活动，只列检出后真实编辑；未授权、非 worker、身份不符均拒绝且不写索引", async (context) => {
  const f = fixture(context);
  const source = f.repo("source");
  const git = (...args: string[]) => assert.equal(spawnSync("git", ["-C", source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args]).status, 0, args.join(" "));
  mkdirSync(join(source, "src"));
  writeFileSync(join(source, "src", "base.ts"), "export const base = 1;\n");
  writeFileSync(join(source, "src", "other.ts"), "export const other = 1;\n");
  git("add", ".");
  git("commit", "-q", "-m", "sources");
  f.tp(["new", slug, "--repo", source]);
  const started = f.json<ThreadRecord>(["thread", "start", slug, "--repo", source, "--title", "Hot", "--task-file", "-"], { input: "task" });
  const thread = readJson<ThreadRecord>(join(f.root, slug, "threads", `${started.id}.json`))!;
  const worktree = thread.working_copy!.path;
  const gitDir = thread.working_copy!.identity!.git_dir;
  const before = tree(gitDir);

  // Just checked out: every tracked file is recent, and none is an edit.
  assert.deepEqual(listActiveChanges(thread, { authorized: true })?.files, []);
  const write = (name: string, content = "x") => {
    mkdirSync(dirname(join(worktree, name)), { recursive: true });
    writeFileSync(join(worktree, name), content);
  };
  write("src/base.ts", "export const base = 2;\n");
  write(`src/${SECRET}.ts`);
  write("package-lock.json");
  write("dist/out.js");
  write("src/old.ts");
  const old = (Date.now() - 10 * MIN) / 1000;
  utimesSync(join(worktree, "src/old.ts"), old, old);

  assert.equal(listActiveChanges(thread, { authorized: false }), null);
  const listed = listActiveChanges(thread, { authorized: true });
  assert.deepEqual(listed?.files, ["src/base.ts", `src/${SECRET}.ts`].sort());
  assert.deepEqual([listed?.role, listed?.role_source], ["worker", "explicit"]);
  assert.equal(listActiveChanges({ ...thread, role: undefined }, { authorized: true })?.role_source, "inferred");
  assert.deepEqual(tree(gitDir), before, "listing never writes the index or registration");
  const observed = hashChanges(KEY, listed!, Date.now());
  const events = checked(await projectChanges(slug, [observed], { observedAt: iso(Date.now()) }), worktree, source);
  assert.equal(events.length, 1);

  // Staging and committing refresh the index entry, and the edit still counts. A branch switch that
  // rewrites the file does not.
  const inWorktree = (...args: string[]) => {
    const result = spawnSync("git", ["-C", worktree, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  const edited = () => listActiveChanges(thread, { authorized: true })?.files.filter(file => !file.includes(SECRET));
  inWorktree("add", "src/base.ts");
  assert.deepEqual(edited(), ["src/base.ts"]);
  inWorktree("commit", "-q", "-m", "edit", "src/base.ts");
  assert.deepEqual(edited(), ["src/base.ts"]);
  writeFileSync(join(source, "src", "other.ts"), "export const other = 2;\n");
  git("commit", "-q", "-am", "upstream edit");
  inWorktree("rebase", "-q", "main");
  assert.equal(readFileSync(join(worktree, "src/other.ts"), "utf8"), "export const other = 2;\n");
  assert.deepEqual(edited()?.includes("src/other.ts"), false, "a file that only a rebase rewrote is not an edit");

  const identity = thread.working_copy!.identity!;
  for (const tampered of [
    { ...thread, role: "reviewer" },
    { ...thread, role: "researcher" },
    { ...thread, working_copy: { ...thread.working_copy!, owner: "t-9999" } },
    { ...thread, working_copy: { ...thread.working_copy!, identity: { ...identity, directory: "1:2" } } },
    { ...thread, working_copy: { ...thread.working_copy!, identity: { ...identity, registration: "1:2" } } },
    { ...thread, working_copy: { ...thread.working_copy!, path: source } }, // a main checkout has a .git directory
    { ...thread, status: "resolved" },
  ] as ThreadRecord[]) assert.equal(listActiveChanges(tampered, { authorized: true }), null);
  assert.equal(readFileSync(join(worktree, `src/${SECRET}.ts`), "utf8"), "x");
});
