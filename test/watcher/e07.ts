import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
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
  assert.deepEqual(unselected.results[2].state.windows, {});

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
  const release = async (path: string) => {
    record("t-0001", { cleanup: { release_work: { directories: [{ path, blocked: "x" }], removed: [] } } });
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
  // A missing sample only freezes: the run continues when the data returns within two minutes.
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
