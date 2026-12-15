import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { readJson, writeJson } from "../../orchestrator/lib.ts";
import { collect, observeGc, type GcReport } from "../../orchestrator/gc.ts";
import { Project } from "../../orchestrator/project.ts";
import { chooseProfile, type QuotaCandidate, type QuotaSnapshot, type QuotaWindow } from "../../orchestrator/quota.ts";
import { parseEventLine, serializeEventLine, type TelemetryEvent } from "../../orchestrator/telemetry/codec.ts";
import type { ThreadRecord } from "../../orchestrator/types.ts";
import {
  detectHotspots, hashChanges, listActiveChanges, MAX_FILES, projectChanges, type HotspotState, type ObservedChange,
} from "../../orchestrator/watcher/hotspots.ts";
import {
  inventoryResidue, observeQuota, projectGc, type QuotaOptions, type QuotaState, type ResidueState,
} from "../../orchestrator/watcher/resources.ts";
import { fixture } from "../fixtures/runs.ts";

const KEY = "e07-private-observation-key-0123456789";
const SECRET = "synthetic-secret-e07-marker";
const MIN = 60_000, GiB = 1024 ** 3;
const slug = "alpha";
const iso = (ms: number) => new Date(ms).toISOString();
const T0 = Math.floor(Date.now() / 1000) * 1000;

type Alert = TelemetryEvent<"watcher.alert">;
const alerts = (events: TelemetryEvent[]) => events.filter((e): e is Alert => e.event === "watcher.alert");
const transitions = (events: TelemetryEvent[]) => alerts(events).map(e => [e.payload.transition, e.payload.severity, e.payload.channels.join("+")]);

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
// W08 quota
// ---------------------------------------------------------------------------------------------

const sol: QuotaCandidate = { name: "sol", model: "gpt-6.2-sol", quota_provider: "codex" };
const astra: QuotaCandidate = { name: "astra", model: "gpt-6.2-astra", quota_provider: "codex" };
const neon: QuotaCandidate = { name: "neon", model: "gemini-4-neon", quota_provider: "antigravity" };
const sonnet: QuotaCandidate = { name: "native-claude", model: "claude-sonnet", quota_provider: "antigravity" };
const win = (name: string, remaining: number, resetsAt: number | undefined, extra: Partial<QuotaWindow> = {}): QuotaWindow =>
  ({ name, remaining, ...(resetsAt !== undefined && { resetsAt: iso(resetsAt) }), ...extra });
const snapshot = (updated: number, sources: QuotaSnapshot["sources"]): QuotaSnapshot => ({ updated: iso(updated), sources });
const codexOnly = (updated: number, remaining: number, reset = T0 + 3 * 86_400_000) =>
  snapshot(updated, [{ id: "codex", subscriptions: [{ provider: "codex", windows: [win("7 days", remaining, reset)] }] }]);

async function quotaRun(steps: [number, QuotaSnapshot | null][], options: Partial<QuotaOptions> = {}) {
  let state: QuotaState | undefined, previous: TelemetryEvent[] = [];
  const results = [];
  for (const [at, snap] of steps) {
    const result = await observeQuota(slug, { candidates: [sol, astra], ...options, observedAt: iso(at), snapshot: snap, state, previous });
    checked(result.events);
    state = result.state;
    previous = [...previous, ...result.events];
    results.push(result);
  }
  return { results, previous };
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

test("W08 单候选不读额度；无限窗口、不可读、超时、过期快照与已重置窗口分开", async () => {
  const never = async () => { throw new Error("single candidate must not read quota"); };
  const single = await observeQuota(slug, { candidates: [sol], observedAt: iso(T0), sample: never });
  checked(single.events);
  assert.deepEqual(single.readings.map(r => r.availability), ["single_candidate"]);
  assert.equal(single.group, "single_candidate");
  assert.equal(alerts(single.events).length, 0);

  const unlimited = await observeQuota(slug, { candidates: [sol, astra], observedAt: iso(T0), snapshot: snapshot(T0, [
    { id: "codex", subscriptions: [{ provider: "codex", windows: [win("7 days", 0, undefined, { unlimited: true })] }] }]) });
  assert.deepEqual(unlimited.readings.map(r => [r.availability, r.remaining_pct]), [["unlimited", null], ["unlimited", null]]);
  assert.equal(unlimited.group, "available");

  // A stale snapshot without explicit extra sampling yields no sample at all.
  const stale = await observeQuota(slug, { candidates: [sol, astra], observedAt: iso(T0), snapshot: codexOnly(T0 - 11 * MIN, 50) });
  assert.deepEqual([stale.skipped, stale.events.length, stale.state.sampled_at], ["no_snapshot", 0, null]);
  // Explicit sampling merges one request per provider.
  const asked: string[][] = [];
  const merged = await observeQuota(slug, { candidates: [sol, astra, neon], observedAt: iso(T0), snapshot: codexOnly(T0 - 11 * MIN, 50),
    sample: async ({ providers }) => { asked.push(providers); return codexOnly(T0, 50); } });
  assert.deepEqual(asked, [["codex", "antigravity"]]);
  assert.deepEqual(merged.readings.map(r => [r.profile, r.availability, r.failure]),
    [["sol", "available", null], ["astra", "available", null], ["neon", "unavailable", "missing"]]);

  const timeout = await observeQuota(slug, { candidates: [sol, astra], observedAt: iso(T0), deadlineMs: 20, sample: () => new Promise(() => {}) });
  assert.deepEqual(timeout.readings.map(r => [r.availability, r.failure]), [["unavailable", "timeout"], ["unavailable", "timeout"]]);
  assert.equal(timeout.group, "undetermined");

  // A window whose reset has passed no longer describes the cached remaining amount.
  const reset = await observeQuota(slug, { candidates: [sol, astra], observedAt: iso(T0), snapshot: codexOnly(T0 - MIN, 0, T0 - 1000) });
  assert.deepEqual(reset.readings.map(r => r.availability), ["unavailable", "unavailable"]);
  assert.equal(reset.group, "undetermined");

  // Three unreadable samples in a row raise only a local notice.
  const invalid = (at: number) => snapshot(at, [{ id: "codex", subscriptions: [], error: "invalid" }]);
  const { results } = await quotaRun([[T0, invalid(T0)], [T0 + 5 * MIN, invalid(T0 + 5 * MIN)], [T0 + 10 * MIN, invalid(T0 + 10 * MIN)]]);
  assert.deepEqual(results.map(r => r.readings[0].failure), ["invalid", "invalid", "invalid"]);
  assert.deepEqual(results.map(r => transitions(r.events)), [[], [], [["open", "info", "local"]]]);
});

test("W08 阈值、同快照不重复计数、5 分钟限频、>15% 两次恢复与新窗口确证恢复", async () => {
  const { results } = await quotaRun([
    [T0, codexOnly(T0, 9)],
    [T0 + 5 * MIN, codexOnly(T0, 9)], // the same snapshot again: no second sample
    [T0 + 10 * MIN, codexOnly(T0 + 10 * MIN, 8)],
    [T0 + 12 * MIN, codexOnly(T0 + 12 * MIN, 1)], // within 5 minutes: skipped
    [T0 + 15 * MIN, codexOnly(T0 + 15 * MIN, 2)],
    [T0 + 20 * MIN, codexOnly(T0 + 20 * MIN, 12)],
    [T0 + 25 * MIN, codexOnly(T0 + 25 * MIN, 16)],
    [T0 + 30 * MIN, codexOnly(T0 + 30 * MIN, 14)],
    [T0 + 35 * MIN, codexOnly(T0 + 35 * MIN, 16)],
    [T0 + 40 * MIN, codexOnly(T0 + 40 * MIN, 17)],
  ]);
  assert.equal(results[1].events.filter(e => e.event === "quota.sampled").length, 0);
  assert.equal(results[3].skipped, "rate");
  const steps = results.map(r => transitions(r.events));
  assert.deepEqual(steps, [[], [], [["open", "warning", "local+inbox"]], [], [["escalate", "critical", "local+lark"]], [], [], [], [],
    [["recover", "critical", "local+lark"]]]);

  // A later window confirmed available recovers at once.
  const renewed = await quotaRun([
    [T0, codexOnly(T0, 5)], [T0 + 5 * MIN, codexOnly(T0 + 5 * MIN, 5)],
    [T0 + 10 * MIN, codexOnly(T0 + 10 * MIN, 60, T0 + 10 * 86_400_000)],
  ]);
  assert.deepEqual(renewed.results.map(r => transitions(r.events)), [[], [["open", "warning", "local+inbox"]], [["recover", "warning", "local+inbox"]]]);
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

function residueFixture(context: TestContext) {
  const f = fixture(context);
  f.tp(["new", slug]);
  const project = Project.open(f.root, slug);
  const scratch = (id: string) => project.agentPath("scratch", "threads", id);
  const put = (path: string, content: string | Buffer = "test data") => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    return path;
  };
  const record = (id: string, change: Partial<ThreadRecord> = {}) => {
    const metadata = project.agentPath("threads", id);
    mkdirSync(metadata, { recursive: true });
    writeJson(project.path("threads", `${id}.json`), {
      id, title: id, status: "resolved", kind: "tab", cwd: scratch(id), thread_dir: metadata, working_copy: null, launch: null,
      created: iso(T0 - 5 * 3_600_000), archived_at: iso(T0 - 2 * 3_600_000), ...change,
    });
    return metadata;
  };
  const keep = (id: string) => writeJson(join(project.agentPath("threads", id), "cleanup.json"), { keep: [{ path: ".", why: `${SECRET} evidence` }] });
  return { ...f, project, scratch, put, record, keep };
}

async function inventories(project: Project, steps: [number, Partial<Parameters<typeof inventoryResidue>[1]>?][]) {
  let state: ResidueState | undefined, previous: TelemetryEvent[] = [];
  const results = [];
  for (const [at, extra] of steps) {
    const result = await inventoryResidue(project, { key: KEY, observedAt: iso(at), state, previous, ...extra });
    checked(result.events, project.root);
    clean(result, project.root);
    state = result.state;
    previous = [...previous, ...result.events];
    results.push(result);
  }
  return { results, previous, state: state! };
}

test("W07 keep 单列「申请保留」且超 10 GiB 仍预警；累计/单树阈值需两次间隔 15 分钟的清点，>20 GiB 升级", async (context) => {
  const { project, scratch, put, record, keep } = residueFixture(context);
  const residue = (id: string, bytes: number, blocked?: string, archived = T0 - 2 * 3_600_000) => {
    put(join(scratch(id), `${SECRET}.log`));
    record(id, { archived_at: iso(archived), cleanup: { scratch: { path: scratch(id), bytes, ...(blocked && { blocked }) } } });
  };
  residue("t-0001", 11 * GiB, "thread requested retention in cleanup.json");
  keep("t-0001");
  residue("t-0002", 6 * GiB, `dependency uses this directory: /private/${SECRET}`);
  residue("t-0003", 30 * GiB, undefined, T0 - 10 * MIN); // closed for less than 60 minutes throughout
  residue("t-0004", 40 * GiB);
  const open = project.path("threads", "t-0004.json");
  writeJson(open, { ...readJson<ThreadRecord>(open)!, status: "open" });

  const before = tree(project.root);
  const first = await inventories(project, [[T0], [T0 + 5 * MIN], [T0 + 15 * MIN]]);
  assert.deepEqual(tree(project.root), before, "the inventory writes nothing");
  const [r1, r2, r3] = first.results;
  assert.deepEqual(r1.items.map(i => [i.thread_id, i.keep, i.bytes, i.reason]).sort(),
    [["t-0001", true, 11 * GiB, "keep"], ["t-0002", false, 6 * GiB, "referenced"]]);
  assert.deepEqual([r1.total_bytes, r1.largest_bytes, r1.unknown, r1.level], [6 * GiB, 6 * GiB, 0, "warning"]);
  // Persisted outcomes project as cleanup.completed without released bytes.
  const cleanups = r1.events.filter((e): e is TelemetryEvent<"cleanup.completed"> => e.event === "cleanup.completed");
  assert.deepEqual(cleanups.map(e => [e.thread_id, e.outcome, e.payload.reason, e.payload.released_bytes]).sort(),
    [["t-0001", "retained", "keep", null], ["t-0002", "blocked", "referenced", null]]);
  assert.deepEqual([transitions(r1.events), transitions(r2.events)], [[], []]);
  assert.deepEqual(transitions(r3.events).sort(), [["open", "warning", "local"], ["open", "warning", "local+inbox"]]);

  residue("t-0005", 15 * GiB);
  const later = await inventoryResidue(project, { key: KEY, observedAt: iso(T0 + 30 * MIN), state: first.state, previous: first.previous });
  checked(later.events);
  assert.equal(later.total_bytes, 21 * GiB);
  assert.deepEqual(transitions(later.events), [["escalate", "critical", "local+lark"]]);
});

test("W07 未知大小不按零计；授权清点每批 5 项、2 秒上限，不跟随软链，超时、路径替换与身份变更计为未知", async (context) => {
  const { project, scratch, put, record, temp } = residueFixture(context);
  const outside = put(join(temp, "outside", `${SECRET}.bin`), Buffer.alloc(1024 * 1024, 1));
  for (let i = 1; i <= 7; i++) {
    const id = `t-000${i}`;
    put(join(scratch(id), "data.txt"), Buffer.alloc(8192, 2));
    record(id);
  }
  symlinkSync(outside, join(scratch("t-0001"), "external"));
  linkSync(join(scratch("t-0002"), "data.txt"), join(scratch("t-0002"), "twin.txt"));
  // A residue path replaced by a link to a large directory is never measured through the link.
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
  assert.deepEqual(results.map(r => [r.unknown, r.level]), [[8, "unknown"], [3, "unknown"], [3, "unknown"], [1, "unknown"]]);
  const sizes = Object.fromEntries(results[3].items.map(i => [i.thread_id, i.bytes]));
  assert.equal(sizes["t-0008"], null);
  assert.equal(results[3].items.find(i => i.thread_id === "t-0008")?.reason, "identity");
  for (let i = 1; i <= 7; i++) assert.ok(sizes[`t-000${i}`]! > 0 && sizes[`t-000${i}`]! < 1024 * 1024, `t-000${i}: ${sizes[`t-000${i}`]}`);
  // The hard link counts once, so both files in t-0002 cost about one file.
  assert.ok(sizes["t-0002"]! < sizes["t-0003"]! + 4096);
  assert.equal(alerts(results.flatMap(r => r.events)).length, 0, "unknown sizes never confirm an all-clear or a breach");

  // A replaced directory does not inherit the old estimate.
  renameSync(scratch("t-0003"), scratch("t-0003") + ".old");
  put(join(scratch("t-0003"), "data.txt"));
  const replaced = await inventoryResidue(project, { key: KEY, observedAt: iso(T0 + 20 * MIN), state });
  assert.equal(replaced.items.find(i => i.thread_id === "t-0003")?.bytes, null);
  // Timeouts count as unknown rather than zero.
  const slow = await inventoryResidue(project, { key: KEY, observedAt: iso(T0), estimate: { enabled: true, timeoutMs: 1 } });
  assert.equal(slow.items.filter(i => i.bytes !== null).length, 0);
  assert.equal(slow.unknown, 8);
});

test("GC 只读观测钩子：dry-run 零写入且释放 0 项，真实 GC 与嵌套清理共用尝试编号不重复计入释放量", async (context) => {
  const { project, scratch, put, record, keep } = residueFixture(context);
  put(join(scratch("t-0001"), "cache", `${SECRET}.bin`), Buffer.alloc(16384, 3));
  record("t-0001");
  put(join(scratch("t-0002"), "evidence"));
  record("t-0002");
  keep("t-0002");
  put(join(scratch("t-0099"), "orphan"), Buffer.alloc(8192, 4));

  const reports: GcReport[] = [];
  const stop = observeGc(report => { reports.push(report); });
  const stopFaulty = observeGc(() => { throw new Error("observer failure"); });
  context.after(() => { stop(); stopFaulty(); });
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
  const cleaned = (events: TelemetryEvent[]) => events.filter((e): e is TelemetryEvent<"cleanup.completed"> => e.event === "cleanup.completed");
  assert.deepEqual(cleaned(gc).map(e => [e.thread_id, e.payload.resource, e.outcome, e.payload.reason]).sort(), [
    ["t-0001", "scratch", "removed", "none"], ["t-0002", "scratch", "retained", "keep"], ["t-0099", "orphan_scratch", "removed", "none"],
  ]);
  const released = (events: TelemetryEvent[]) => cleaned(events).reduce((sum, e) => sum + (e.payload.released_bytes ?? 0), 0);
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

// ---------------------------------------------------------------------------------------------
// W05 hotspots and change.observed
// ---------------------------------------------------------------------------------------------

const launchA = "11111111-1111-4111-8111-111111111111", launchA2 = "22222222-2222-4222-8222-222222222222";
const launchB = "33333333-3333-4333-8333-333333333333", launchR = "44444444-4444-4444-8444-444444444444";
const repo = `/private/repos/${SECRET}`;

test("W05 授权清单按仓与路径做私域 HMAC，排除生成物与依赖锁，超 256 项分块并标覆盖率，5 分钟无刷新过期", async () => {
  const a = hashChanges(KEY, { thread_id: "t-0001", launch_id: launchA, repo, method: "measured", origin: "inventory",
    files: ["src/a.ts", "package-lock.json", "dist/x.js", "src/view.generated.ts", "node_modules/m/index.js", "../escape.ts", "/abs.ts", `src/${SECRET}.ts`] }, T0);
  const b = hashChanges(KEY, { thread_id: "t-0002", launch_id: launchB, repo, method: "measured", origin: "inventory", files: ["src/a.ts"] }, T0);
  const other = hashChanges(KEY, { thread_id: "t-0003", launch_id: launchR, repo: repo + "-fork", method: "measured", origin: "inventory", files: ["src/a.ts"] }, T0);
  assert.equal(a.file_ids.length, 2);
  assert.ok(a.file_ids.includes(b.file_ids[0]), "the same repository yields comparable IDs");
  assert.notEqual(other.file_ids[0], b.file_ids[0]);
  const rekeyed = hashChanges("another-private-observation-key", { thread_id: "t-0002", launch_id: launchB, repo, method: "measured", origin: "inventory", files: ["src/a.ts"] }, T0);
  assert.notEqual(rekeyed.file_ids[0], b.file_ids[0]);

  const files = Array.from({ length: 300 }, (_, i) => `src/file-${i}.ts`);
  const large = hashChanges(KEY, { thread_id: "t-0001", launch_id: launchA, repo, method: "measured", origin: "inventory", files }, T0);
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
});

test("W05 两名在工作的 worker 同一手写文件持续活动 ≥3 分钟才警告；复审、调研、挂起、同线程视图与仅范围交集不报警", async () => {
  const thread = (id: string, change: Partial<ThreadRecord>) => ({ id, status: "open", role: "worker", last_group: "working", ...change }) as ThreadRecord;
  let threads = [
    thread("t-0001", {}), thread("t-0002", {}), thread("t-0003", { role: "reviewer" }), thread("t-0004", { role: "researcher" }),
    thread("t-0005", { status: "deferred" }), thread("t-0006", { last_group: "idle" }),
  ];
  const measured = (id: string, launch: string, files: string[], at: number) =>
    hashChanges(KEY, { thread_id: id, launch_id: launch, repo, method: "measured", origin: "inventory", files }, at);
  const planned = (id: string, launch: string, files: string[], at: number) =>
    hashChanges(KEY, { thread_id: id, launch_id: launch, repo, method: "planned", origin: "assignment", files }, at);
  const changesAt = (at: number, withB = true): ObservedChange[] => [
    measured("t-0001", launchA, ["src/hot.ts", "src/views.ts", "src/review.ts", "package-lock.json"], at),
    measured("t-0001", launchA2, ["src/views.ts"], at),
    ...(withB ? [measured("t-0002", launchB, ["src/hot.ts", "package-lock.json"], at)] : []),
    ...["t-0003", "t-0004", "t-0005", "t-0006"].map(id => measured(id, launchR, ["src/review.ts", "src/hot.ts"], at)),
    planned("t-0001", launchA, ["src/scope.ts"], at), planned("t-0002", launchB, ["src/scope.ts"], at),
  ];
  let state: HotspotState | undefined, previous: TelemetryEvent[] = [];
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
  const first = await run(T0, changesAt(T0));
  assert.deepEqual(first.hotspots.map(h => [h.kind, h.threads.join("+")]).sort(), [["activity", "t-0001+t-0002"], ["scope", "t-0001+t-0002"]]);
  for (let minute = 1; minute <= 5; minute++) await run(T0 + minute * MIN, changesAt(T0 + minute * MIN));
  // Scope overlap: a local notice after three samples. Activity: warns only once sustained for 3 minutes and seen 3 times.
  assert.deepEqual(steps, [[], [], [["open", "info", "local"]], [], [], [["open", "warning", "local+inbox"]]]);

  // An expired observation for a worker still working freezes the alert. Valid absence clears it twice.
  await run(T0 + 12 * MIN, changesAt(T0 + 12 * MIN, false).filter(c => c.method === "measured"));
  assert.deepEqual(steps.at(-1), []);
  threads = threads.map(t => t.id === "t-0002" ? { ...t, last_group: "idle" } : t);
  await run(T0 + 13 * MIN, changesAt(T0 + 13 * MIN, false).filter(c => c.method === "measured"));
  await run(T0 + 14 * MIN, changesAt(T0 + 14 * MIN, false).filter(c => c.method === "measured"));
  assert.deepEqual(steps.slice(-2).flat().map(([transition, severity]) => transition + ":" + severity).sort(), ["recover:info", "recover:warning"]);
});

test("W05 只读清单器：未授权关闭、owner/目录/登记身份不符拒绝，只列近 5 分钟手写文件且不写索引", async (context) => {
  const f = fixture(context);
  const source = f.repo("source");
  f.tp(["new", slug, "--repo", source]);
  const started = f.json<ThreadRecord>(["thread", "start", slug, "--repo", source, "--title", "Hot", "--task-file", "-"], { input: "task" });
  const thread = readJson<ThreadRecord>(join(f.root, slug, "threads", `${started.id}.json`))!;
  const worktree = thread.working_copy!.path;
  const write = (name: string, content = "x") => {
    mkdirSync(dirname(join(worktree, name)), { recursive: true });
    writeFileSync(join(worktree, name), content);
  };
  write(`src/${SECRET}.ts`);
  write("package-lock.json");
  write("dist/out.js");
  write("src/old.ts");
  const old = (Date.now() - 10 * MIN) / 1000;
  utimesSync(join(worktree, "src/old.ts"), old, old);
  const gitDir = thread.working_copy!.identity!.git_dir;
  const before = tree(gitDir);

  assert.equal(listActiveChanges(thread, { authorized: false }), null);
  const listed = listActiveChanges(thread, { authorized: true });
  assert.deepEqual(listed?.files, [`src/${SECRET}.ts`]);
  assert.deepEqual(tree(gitDir), before, "listing never writes the index or registration");
  const observed = hashChanges(KEY, listed!, Date.now());
  const events = checked(await projectChanges(slug, [observed], { observedAt: iso(Date.now()) }), worktree, source);
  assert.equal(events.length, 1);

  const identity = thread.working_copy!.identity!;
  for (const tampered of [
    { ...thread, working_copy: { ...thread.working_copy!, owner: "t-9999" } },
    { ...thread, working_copy: { ...thread.working_copy!, identity: { ...identity, directory: "1:2" } } },
    { ...thread, working_copy: { ...thread.working_copy!, identity: { ...identity, registration: "1:2" } } },
    { ...thread, working_copy: { ...thread.working_copy!, path: source } }, // a main checkout has a .git directory
    { ...thread, status: "resolved" },
  ] as ThreadRecord[]) assert.equal(listActiveChanges(tampered, { authorized: true }), null);
  assert.equal(spawnSync("git", ["-C", worktree, "status", "--porcelain"]).status, 0);
  assert.ok(readFileSync(join(worktree, `src/${SECRET}.ts`), "utf8") === "x");
});
