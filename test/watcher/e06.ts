import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import * as inbox from "../../orchestrator/inbox.ts";
import * as interactions from "../../orchestrator/interactions.ts";
import { readJson, sha256, writeJson } from "../../orchestrator/lib.ts";
import { withLifecycleLock } from "../../orchestrator/lifecycle-lock.ts";
import { emitHint } from "../../orchestrator/telemetry/emit.ts";
import { HealthFiles } from "../../orchestrator/watcher/health.ts";
import { create, SCHEMA_VERSION } from "../../orchestrator/project.ts";
import { parseEventLine, serializeEventLine } from "../../orchestrator/telemetry/codec.ts";
import { evaluate, runDaemon, type Snapshot, type WatchState } from "../../orchestrator/watcher/daemon.ts";
import { scanInbox } from "../../orchestrator/watcher/inbox.ts";

const min = 60_000, start = Date.parse("2030-01-01T00:00:00.000Z");
const slug = "sample", secret = "private-fixture-marker";
const launch = randomUUID(), turn = randomUUID();
const working = { launch, turn, state: "working", transport: 1, progress: 1, pending: 0, completed: 0 } as const;

function clock(input: Partial<Snapshot> = {}) {
  const snapshot: Snapshot = { project: slug, active: 1, unseen: [], coordinator: null, ticker: null, ...input };
  let state: WatchState | undefined, elapsed = -1;
  function sample(ms: number) {
    elapsed = ms;
    const { next, alerts } = evaluate(state, snapshot, start + ms);
    state = next;
    for (const event of alerts) assert.deepEqual(parseEventLine(serializeEventLine(event)), event);
    return alerts.map(event => event.payload);
  }
  // Keep the measured window continuous without introducing extra threshold samples.
  function before(ms: number, onTick = () => {}) {
    if (elapsed < 0) sample(0);
    while (elapsed + min < ms - 1000) { onTick(); sample(elapsed + min); }
    onTick();
    assert.deepEqual(sample(ms - 1000), []);
  }
  return { snapshot, sample, before, get state() { return state!; } };
}

test("W01 同回合双停滞，跨过阈值再数三次，升级、恢复和复发使用稳定键", () => {
  const c = clock({ coordinator: { ...working } });
  c.before(12 * min);
  assert.deepEqual(c.sample(12 * min), []);
  assert.deepEqual(c.sample(12 * min + 1000), []);
  const [open] = c.sample(12 * min + 2000);
  assert.equal(open.rule, "W01");
  assert.deepEqual([open.transition, open.severity, open.episode, open.channels], ["open", "warning", 1, ["local"]]);
  assert.equal(open.alert_key, sha256(JSON.stringify([slug, "W01", "coordinator", launch])));
  c.before(25 * min);
  assert.deepEqual(c.sample(25 * min), []);
  assert.deepEqual(c.sample(25 * min + 1000), []);
  const [raised] = c.sample(25 * min + 2000);
  assert.deepEqual([raised.alert_key, raised.transition, raised.severity], [open.alert_key, "escalate", "critical"]);
  c.snapshot.coordinator!.progress++;
  assert.deepEqual(c.sample(26 * min), []);
  assert.equal(c.sample(27 * min)[0].transition, "recover");
  c.before(38 * min);
  c.sample(38 * min);
  c.sample(38 * min + 1000);
  const [again] = c.sample(38 * min + 2000);
  assert.deepEqual([again.alert_key, again.episode], [open.alert_key, 2]);
});

test("W01 重复传输只更新传输时间，长工具以声明截止加两分钟为界", () => {
  const c = clock({ coordinator: { ...working } });
  const heartbeat = () => c.snapshot.coordinator!.transport++;
  c.before(30 * min, heartbeat);
  assert.equal(c.state.last_progress, start);
  assert.equal(c.state.last_transport, start + 30 * min - 1000);
  for (const i of [0, 1]) assert.deepEqual(c.sample(30 * min + i), []);
  assert.equal(c.sample(30 * min + 2)[0].severity, "warning");
  c.before(45 * min, heartbeat);
  for (const i of [0, 1]) assert.deepEqual(c.sample(45 * min + i), []);
  assert.equal(c.sample(45 * min + 2)[0].severity, "critical");

  const tool = clock({ coordinator: { ...working, deadline: start + 18 * min } });
  tool.before(20 * min);
  assert.equal(tool.state.cards.length, 0);
  tool.sample(20 * min);
  tool.sample(20 * min + 1);
  assert.equal(tool.sample(20 * min + 2)[0].rule, "W01");
});

test("W02 按项目聚合，年龄和数量不进入键，批量升级仍只有一张卡", () => {
  for (const [count, minutes] of [[1, 10], [5, 5]]) {
    const c = clock({ unseen: Array(count).fill(start) });
    c.before(minutes * min);
    assert.deepEqual(c.sample(minutes * min), []);
    const [first] = c.sample(minutes * min + 1);
    assert.deepEqual([first.rule, first.severity], ["W02", "warning"]);
    if (count > 1) c.snapshot.unseen = Array(100).fill(start);
    const limit = (count === 1 ? 30 : 15) * min;
    c.before(limit);
    assert.deepEqual(c.sample(limit), []);
    const [critical] = c.sample(limit + 1);
    assert.deepEqual([critical.alert_key, critical.severity], [first.alert_key, "critical"]);
    assert.equal(c.state.cards.length, 1);
    assert.equal(c.state.cards[0].affected, c.snapshot.unseen.length);
  }
});

test("W09 区分失联、轮询与心跳双停滞、协调者退出和来源异常", () => {
  for (const [input, subject, minutes] of [
    [{ ticker: { live: false } }, "ticker", 3],
    [{ ticker: { live: true, poll: 1, heartbeat: 2 } }, "ticker", 8],
    [{ coordinator: { ...working, state: "exited" } }, "coordinator", 3],
    [{ sourceError: true }, "source", 2],
  ] as const) {
    const c = clock(input);
    const threshold = minutes * min;
    c.before(threshold);
    assert.equal(c.state.cards.length, 0);
    assert.deepEqual(c.sample(threshold), []);
    assert.deepEqual(c.sample(threshold + 1000), []);
    const [event] = c.sample(threshold + 2000);
    assert.deepEqual([event.rule, event.severity, c.state.cards[0].subject], ["W09", "warning", subject]);
    c.before(15 * min);
    assert.deepEqual(c.sample(15 * min), []);
    assert.deepEqual(c.sample(15 * min + 1), []);
    const raised = c.sample(15 * min + 2);
    if (subject === "source") assert.deepEqual(raised, []);
    else assert.deepEqual([raised[0].transition, raised[0].severity], ["escalate", "critical"]);
    Object.assign(c.snapshot, { ticker: null, coordinator: null, sourceError: false });
    assert.deepEqual(c.sample(16 * min), []);
    assert.equal(c.sample(17 * min)[0].transition, "recover");
  }
});

test("W09 只要有一侧仍在推进就不误报，无活动单不升级，维护期静默", () => {
  for (const field of ["poll", "heartbeat"] as const) {
    const c = clock({ ticker: { live: true, poll: 1, heartbeat: 1 } });
    for (let i = 0; i <= 20; i++) {
      c.snapshot.ticker![field] = start + i * min;
      assert.deepEqual(c.sample(i * min), []);
    }
  }
  const replay = clock({ ticker: { live: true, poll: start, heartbeat: start } });
  for (let i = 0; i <= 10; i++) {
    replay.snapshot.ticker!.heartbeat = i % 2 ? undefined : start;
    assert.equal(replay.sample(i * min).length, Number(i === 10));
  }
  const c = clock({ ticker: { live: false }, active: 0 });
  c.before(16 * min);
  assert.equal(c.state.cards[0].severity, "warning");
  c.snapshot.maintenance = true;
  c.snapshot.active = 10;
  for (let i = 16; i <= 50; i++) {
    assert.deepEqual(c.sample(i * min), []);
    assert.equal(c.state.cards[0].due, false);
  }
});

test("休眠、超过 90 秒及回拨均重采，缺样冻结，冷却后只更新本机卡片", () => {
  for (const gap of [90_001, -1000, 1000]) {
    const c = clock({ unseen: [start - 20 * min] });
    assert.deepEqual(c.sample(0), []);
    c.snapshot.suspended = gap === 1000;
    assert.deepEqual(c.sample(gap), []);
    c.snapshot.suspended = false;
    assert.equal(c.sample(gap + 1000)[0].transition, "open");
    c.snapshot.sourceError = true;
    c.snapshot.unseen = [];
    for (const t of [1, 2]) assert.deepEqual(c.sample(gap + t * min), []);
    c.snapshot.sourceError = false;
    assert.deepEqual(c.sample(gap + 3 * min), []);
    assert.equal(c.sample(gap + 4 * min)[0].transition, "recover");
  }
  const c = clock({ unseen: [start - 31 * min] });
  c.sample(0);
  c.sample(1);
  assert.equal(c.state.cards[0].due, true);
  c.before(30 * min + 1);
  assert.equal(c.state.cards[0].due, false);
  assert.deepEqual(c.sample(30 * min + 1), []);
  assert.equal(c.state.cards[0].due, true);
  assert.deepEqual(c.sample(31 * min), []);
  assert.equal(c.state.cards[0].due, false);
  c.sample(90 * min);
  assert.equal(c.state.cards[0].due, false);
  c.sample(91 * min);
  assert.equal(c.state.cards[0].due, true);
});

test("恰好 90 秒仍连续，W02 每一项都要达到年龄，W09 丢弃跨休眠候选票", () => {
  const mixed = clock({ unseen: [start, start, start, start, start + 2000] });
  mixed.before(5 * min);
  assert.deepEqual(mixed.sample(5 * min), []);
  assert.deepEqual(mixed.sample(5 * min + 2000), []);
  assert.equal(mixed.sample(5 * min + 92_000)[0].rule, "W02");
  const offline = clock({ ticker: { live: false } });
  offline.before(3 * min);
  offline.sample(3 * min);
  offline.sample(4 * min);
  assert.deepEqual(offline.sample(20 * min), []);
  assert.deepEqual(offline.sample(21 * min), []);
  assert.equal(offline.sample(22 * min)[0].severity, "warning");
});

test("W01 正常等待、待答减少、回合切换、投递完成和传输中断分别计时", () => {
  const c = clock({ coordinator: { ...working, state: "blocked", pending: 1 } });
  c.before(60 * min);
  assert.equal(c.state.cards.length, 0);
  c.snapshot.coordinator!.state = "working";
  c.sample(60 * min);
  c.before(72 * min);
  c.snapshot.coordinator!.pending--;
  c.sample(72 * min);
  assert.equal(c.state.last_progress, start + 72 * min);
  c.before(84 * min);
  c.snapshot.coordinator!.completed++;
  c.sample(84 * min);
  assert.equal(c.state.last_progress, start + 84 * min);
  c.before(96 * min);
  c.snapshot.coordinator!.turn = randomUUID();
  c.sample(96 * min);
  assert.equal(c.state.last_progress, start + 96 * min);
  assert.equal(c.state.cards.length, 0);
  assert.deepEqual(c.sample(200 * min), []);
  assert.deepEqual(c.sample(201 * min), []);
  assert.deepEqual(c.sample(202 * min), []);
});

test("同因保留各自事件，只展示最高级别和受影响数量，静音时不提醒", () => {
  for (const state of ["working", "exited"] as const) {
    const c = clock({ coordinator: { ...working, state }, unseen: [start - 31 * min], mute: true });
    c.before(15 * min);
    assert.equal(c.state.cards.length, 1);
    const { rule, affected, severity, due } = c.state.cards[0];
    assert.deepEqual([rule, affected, severity, due], ["W02", 2, "critical", false]);
    assert.equal(Object.keys(c.state.incidents).length, 2);
  }
});

const cli = fileURLToPath(new URL("../../bin/tp.ts", import.meta.url));
const daemon = fileURLToPath(new URL("../../orchestrator/watcher/daemon.ts", import.meta.url));

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-e06-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = create(root, slug);
  const dir = join(root, ".watcher"), health = join(dir, slug, "health.json");
  const file = project.path("telemetry", "events.jsonl");
  const args = ["--root", root, "--project", slug];
  const single = (now: number) => runDaemon({ root, projects: [slug], once: true, now: () => now });
  const events = () => readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(parseEventLine);
  function thread(n: number, changes: Record<string, unknown> = {}) {
    const id = "t-" + String(n).padStart(4, "0");
    const report_hash = sha256("report" + n);
    const record = { id, status: "open", created: new Date().toISOString(), kind: "tab", launch: null, report_hash, ...changes };
    writeJson(project.path("threads", id + ".json"), record);
    return record;
  }
  function complete(n: number, changes: Record<string, unknown> = {}) {
    const { id, report_hash } = thread(n, changes);
    return inbox.write(project, "thread-completion", id, "completed", secret, secret, "completed:" + report_hash);
  }
  return { root, dir, health, file, project, args, single, events, thread, complete };
}

function tree(dir: string) {
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).sort().map(name => {
    const file = join(dir, name), st = statSync(file);
    return [name, st.ino, st.mtimeMs, st.mode, st.isFile() ? sha256(readFileSync(file)) : null];
  });
}

test("T3 未见、已读、同版本确认、结案、过时、待答及已处理分开统计，收件箱全目录零变化", async t => {
  const { project, complete, thread } = fixture(t);
  complete(1, { acked_report_hash: sha256("old") });
  const seen = complete(2);
  complete(3, { acked_report_hash: sha256("report3") });
  complete(4, { status: "resolved" });
  const done = complete(5);
  const id = thread(6, { last_group: "waiting-on-you", last_state: "blocked", state_sequence: 2,
    launch: { id: launch, confirmed: true, ui: "run" } }).id;
  const location = project.path(".state", "runs", launch);
  mkdirSync(location, { recursive: true });
  const stop = Promise.withResolvers<void>();
  const runner = withLifecycleLock({ root: location }, () => stop.promise, ".agent.lock");
  t.after(() => { stop.resolve(); return runner; });
  writeJson(join(location, "launch.json"), { id: launch, executor: "run", binding: { thread: id } });
  writeFileSync(join(location, "started"), String(process.pid));
  writeJson(join(location, "runtime.json"), { state: "blocked", turn });
  const request = interactions.open(location, { method: "elicitation/create", turn, params: { message: secret } });
  const waiting = interactions.read(location, request)!;
  for (const seq of [1, 2]) inbox.write(project, "thread-state", id, "waiting on you", secret, secret, "state:" + seq);
  inbox.write(project, "thread-completion", id, "completed", secret, secret, "completed:" + sha256("earlier"));
  inbox.write(project, "thread-completion", id, "completed", secret, "", "", { silent: true });
  inbox.write(project, "watcher", secret, "needs attention", secret);
  inbox.markSeen(project, [seen]);
  inbox.done(project, [done]);
  const before = tree(project.dir);
  const first = scanInbox(project, start);
  assert.equal(first.events.filter(e => e.payload.stage === "created").length, 8);
  assert.deepEqual(first.events.filter(e => e.payload.stage !== "created").map(e => e.payload.stage).sort(), ["acked", "done", "seen"]);
  assert.equal(first.unseen.length, 1);
  assert.deepEqual(first.summary, { seen: 1, delivered: 0, oldest_delivered: null, users: 1, oldest_user: Date.parse(waiting.at),
    acked: 1, done: 1, resolved: 1, stale: 2 });
  for (const event of first.events) {
    assert.deepEqual(parseEventLine(serializeEventLine(event)), event);
    assert.ok(!JSON.stringify(event).includes(secret));
  }
  assert.equal(scanInbox(project, start + 30 * min - 1000, first.cursor).summary.delivered, 0);
  const again = scanInbox(project, start + 30 * min, first.cursor);
  assert.deepEqual(again.events, []);
  assert.deepEqual([again.summary.delivered, again.summary.oldest_delivered], [1, start]);
  assert.deepEqual(tree(project.dir), before);
  stop.resolve();
  await runner;
  assert.equal(scanInbox(project, start + 31 * min, again.cursor).summary.users, 0);
  interactions.decide(location, request, { action: "accept" });
  writeJson(join(location, "runtime.json"), { state: "working", turn });
  const resumed = scanInbox(project, start + 32 * min, again.cursor);
  assert.deepEqual([resumed.unseen.length, resumed.summary.stale], [1, 3]);
});

test("跨启动的完工提醒只认 sent，claimed 与 sent 共存也只产生一次已读观测", t => {
  const { project, complete } = fixture(t);
  const item = complete(1), key = "inbox:" + inbox.hashIds([item]);
  const current = randomUUID();
  writeJson(project.path(".state", "coordinator.json"), { launch: { id: current, ui: "run" } });
  writeJson(project.path(".state", "ticker.json"), { completion_nudge: { launch, key, ids: [item] } });
  const file = sha256(key) + ".json", location = project.path(".state", "runs", current);
  for (const name of ["claimed", "sent"]) mkdirSync(join(location, name), { recursive: true });
  writeJson(join(location, "claimed", file), { key, state: "delivering", text: secret });
  const one = scanInbox(project, start);
  assert.equal(one.unseen.length, 1);
  writeJson(join(location, "sent", file), { key, accepted_at: new Date(start).toISOString(), state: "accepted", text: secret });
  const before = tree(project.dir);
  const two = scanInbox(project, start + 1, one.cursor);
  assert.deepEqual(two.events.map(e => e.payload.stage), ["seen"]);
  assert.equal(two.unseen.length, 0);
  assert.deepEqual(scanInbox(project, start + 2, two.cursor).events, []);
  assert.deepEqual(tree(project.dir), before);
});

async function waitFor(check: () => unknown) {
  for (let tries = 0; tries < 200; tries++) {
    if (check()) return;
    await delay(50);
  }
  assert.fail("等待临时监护实例超时");
}

test("单轮走同一把锁，E01 可查健康，重启不重发，当前报告确认后两次恢复", async t => {
  const { root, dir, project, args, complete, thread, events, file, single, health } = fixture(t);
  complete(1);
  const before = tree(project.dir);
  assert.equal(existsSync(dir), false);
  const first = spawnSync(process.execPath, [daemon, ...args, "--once"], { timeout: 15000 });
  assert.equal(first.status, 0, first.stderr.toString());
  const status = spawnSync(process.execPath, [cli, "--root", root, "watcher", "status", "--project", slug, "--json"]);
  assert.equal(status.status, 0);
  const parsed = JSON.parse(status.stdout.toString());
  assert.deepEqual([parsed.status, parsed.bad_lines, parsed.gaps, parsed.dropped_known], ["healthy", 0, 0, 0]);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(health).mode & 0o777, 0o600);
  for (const time of [start, start + min, start + 2 * min]) assert.equal(await single(time), 0);
  const alerts = () => events().flatMap(e => e.event === "watcher.alert" ? [e.payload] : []);
  assert.deepEqual(alerts().map(a => [a.rule, a.transition, a.episode]), [["W02", "open", 1]]);
  assert.equal(events().filter(e => e.event === "inbox.changed").length, 1);
  assert.deepEqual(tree(project.dir).filter(([name]) => !String(name).startsWith("telemetry")), before);
  thread(1, { acked_report_hash: sha256("report1") });
  for (const time of [start + 3 * min, start + 4 * min]) assert.equal(await single(time), 0);
  assert.deepEqual(alerts().map(a => a.transition), ["open", "recover"]);
  assert.deepEqual(events().flatMap(e => e.event === "inbox.changed" ? [e.payload.stage] : []), ["created", "acked"]);
  assert.ok(!readFileSync(file, "utf8").includes(secret));
  for (const name of ["alerts.json", "health.json"]) assert.ok(!readFileSync(join(dir, slug, name), "utf8").includes(secret));
});

test("常驻实例排除第二个进程，拒绝旧停止请求，SIGTERM 收尾释放锁和提示套接字", async t => {
  const { dir, args, root, single, health, events } = fixture(t);
  const socket = join(root, "hint.sock");
  const child = spawn(process.execPath, [daemon, ...args], { env: { ...process.env, TP_WATCHER_SOCKET: socket }, stdio: "ignore" });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); });
  await waitFor(() => existsSync(health) && existsSync(join(dir, "daemon.json")));
  assert.ok(statSync(socket).isSocket());
  writeJson(join(dir, "stop.json"), { instance: randomUUID() });
  assert.equal(await single(start), 4);
  const exit = once(child, "exit");
  child.kill("SIGTERM");
  assert.deepEqual(await exit, [0, null]);
  assert.equal(existsSync(socket), false);
  assert.equal(await single(start), 0);
  assert.deepEqual(events(), []);
});

test("暂停、归档、升级格式后停止该项目刷盘，其他项目继续，恢复后补采", async t => {
  const { root, dir, project, complete, file, events } = fixture(t);
  const other = create(root, "other");
  complete(1);
  const stop = new AbortController();
  let round = 0;
  const running = runDaemon({ root, projects: [slug, other.slug], intervalMs: 40, signal: stop.signal,
    now: () => start + round++ * min });
  try {
    await waitFor(() => existsSync(file) && events().some(e => e.event === "inbox.changed"));
    const otherHealth = join(dir, other.slug, "health.json");
    for (const [status, schemaVersion, expected] of [
      ["paused", SCHEMA_VERSION, "paused"], ["archived", SCHEMA_VERSION, "archived"], ["active", SCHEMA_VERSION + 1, "unsupported"],
    ] as const) {
      writeJson(project.path(".state", "project.json"), { ...project.state(), status, schemaVersion });
      await waitFor(() => readJson<{ status: string }>(join(dir, slug, "health.json"))?.status === expected);
      const current = tree(project.path("telemetry")), old = readFileSync(otherHealth, "utf8");
      await waitFor(() => readFileSync(otherHealth, "utf8") !== old);
      assert.deepEqual(tree(project.path("telemetry")), current);
    }
    writeJson(project.path(".state", "project.json"), { ...project.state(), status: "active", schemaVersion: SCHEMA_VERSION });
    complete(2);
    await waitFor(() => events().filter(e => e.event === "inbox.changed").length === 2);
    const instance = readJson<{ instance: string }>(join(dir, "daemon.json"))!.instance;
    writeJson(join(dir, "stop.json"), { instance });
    await waitFor(() => !process.listenerCount("SIGTERM"));
  } finally {
    stop.abort();
    assert.equal(await running, 0);
  }
});

test("拒绝权限过宽、链接、同名目录替换与不支持的项目格式", async t => {
  const { root, dir, project, single } = fixture(t);
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o700 });
  symlinkSync(outside, dir);
  assert.equal(await single(start), 5);
  assert.deepEqual(tree(outside), []);
  rmSync(dir);
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o755);
  assert.equal(await single(start), 5);
  chmodSync(dir, 0o700);
  symlinkSync(outside, join(dir, slug));
  assert.equal(await single(start), 5);
  assert.deepEqual(tree(outside), []);
  rmSync(join(dir, slug));
  const files = new HealthFiles(root);
  files.check();
  renameSync(dir, join(root, "old"));
  mkdirSync(dir, { mode: 0o700 });
  assert.throws(() => files.save(slug, {}));
  assert.deepEqual(tree(dir), []);
  project.setState({ schemaVersion: SCHEMA_VERSION + 1 });
  assert.equal(await single(start), 3);
  assert.equal(existsSync(project.path("telemetry")), false);
});

test("真实运行锁与回合，陈旧 runtime 和其他线程进度不推进，正常待答不告警", async t => {
  const { project, single, health, thread } = fixture(t);
  const location = project.path(".state", "runs", launch);
  mkdirSync(location, { recursive: true });
  const pid = process.pid;
  project.setCoordinator({ launch: { id: launch, confirmed: true, ui: "run", pid } });
  writeJson(join(location, "launch.json"), { id: launch, executor: "run", binding: { coordinator: slug }, prompt: secret });
  const runtime = join(location, "runtime.json");
  writeFileSync(join(location, "started"), String(pid));
  const at = new Date(start - 60 * min).toISOString();
  const state = { state: "working", pid, opened: true, turn, at };
  writeJson(runtime, state);
  const transcript = join(location, "events.jsonl");
  const frame = (seq: number, status: string) => JSON.stringify({ at, seq, direction: "in",
    message: { method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: secret, status } } } }) + "\n";
  writeFileSync(transcript, frame(1, "in_progress"));
  const view = () => readJson<{ coordinator: string; last_progress: number; last_transport: number; cards: unknown[] }>(health)!;
  await withLifecycleLock({ root: location }, async () => {
    assert.equal(await single(start), 0);
    assert.equal(view().last_progress, start);
    thread(1, { updated: new Date(start + min).toISOString() });
    writeFileSync(transcript, frame(2, "in_progress"), { flag: "a" });
    assert.equal(await single(start + min), 0);
    assert.deepEqual([view().last_progress, view().last_transport], [start, start + min]);
    writeFileSync(transcript, frame(3, "completed"), { flag: "a" });
    assert.equal(await single(start + 2 * min), 0);
    assert.equal(view().last_progress, start + 2 * min);
    writeJson(runtime, { ...state, state: "blocked" });
    interactions.open(location, { method: "session/request_permission", turn, params: { message: secret } });
    assert.equal(await single(start + 3 * min), 0);
    assert.deepEqual([view().coordinator, view().cards], ["等待答复", []]);
    assert.ok(!readFileSync(health, "utf8").includes(secret));
  }, ".agent.lock");
  assert.equal(await single(start + 4 * min), 0);
  assert.equal(view().coordinator, "exited");
  rmSync(project.path(".state", "coordinator.json"));
  assert.equal(await single(start + 5 * min), 5);
  assert.equal(view().coordinator, "状态不可核实");
});

test("损坏来源只发布 W09，保存上次成功时间，来源恢复不臆造收件箱处理", async t => {
  const { project, single, events, health } = fixture(t);
  assert.equal(await single(start), 0);
  const corrupt = project.path("inbox", "corrupt.md");
  writeFileSync(corrupt, secret);
  for (let i = 1; i <= 5; i++) assert.equal(await single(start + i * min), 5);
  const view = readJson<{ last_ok: string; cards: { subject: string }[] }>(health)!;
  assert.deepEqual([view.last_ok, view.cards[0].subject], [new Date(start).toISOString(), "source"]);
  rmSync(corrupt);
  for (let i = 6; i <= 7; i++) assert.equal(await single(start + i * min), 0);
  assert.deepEqual(events().map(e => [e.event, e.outcome]), [["watcher.alert", "open"], ["watcher.alert", "recovered"]]);
});

test("事件写入连续中断时仅显示来源异常，重启后补记且不跳过收件箱水位", async t => {
  const { root, complete, single, health, events } = fixture(t);
  assert.equal(await single(start), 0);
  complete(1);
  const space = fs.statfsSync(root);
  const fault = t.mock.method(fs, "statfsSync", () => ({ ...space, bavail: 0 }));
  for (let i = 1; i <= 5; i++) assert.equal(await single(start + i * min), 5);
  assert.equal(readJson<{ cards: { subject: string }[] }>(health)!.cards[0].subject, "source");
  assert.deepEqual(events(), []);
  fault.mock.restore();
  for (let i = 6; i <= 8; i++) assert.equal(await single(start + i * min), 0);
  assert.equal(events().filter(e => e.event === "inbox.changed").length, 1);
  assert.deepEqual(events().flatMap(e => e.event === "watcher.alert" && e.payload.rule === "W09" ? [e.payload.transition] : []),
    ["open", "recover"]);
});

test("采样间协调者归属漂移丢弃整轮，ticker 进程仍在但成功轮询停滞仍报", async t => {
  const { root, complete, project, single, health, file, events } = fixture(t);
  const original = process.env.PATH;
  t.after(() => { process.env.PATH = original; });
  const token = randomUUID(), ps = join(root, "ps");
  process.env.PATH = root + ":" + original;
  const at = new Date(start - 60 * min).toISOString();
  writeJson(join(root, ".ticker.json"), { pid: process.pid, token, started: at, schemaVersion: SCHEMA_VERSION });
  writeJson(project.path(".state", "ticker.json"), { routines: {}, last_pr_poll: at });
  complete(1);
  const stub = (change = "") => writeFileSync(ps, "#!/bin/sh\n" + change + "\necho 'ticker --ticker-token " + token + "'\n", { mode: 0o700 });
  const owner = project.path(".state", "coordinator.json");
  const replacement = JSON.stringify({ launch: { id: launch, ui: "run", confirmed: false } });
  stub("echo '" + replacement + "' > '" + owner + "'");
  assert.equal(await single(start), 0);
  assert.equal(project.coordinator()?.launch?.id, launch);
  assert.equal(existsSync(health), false);
  assert.equal(existsSync(file), false);
  stub();
  for (let i = 0; i <= 10; i++) {
    assert.equal(await single(start + i * min), 0);
    assert.equal(events().filter(e => e.event === "watcher.alert" && e.payload.rule === "W09").length, Number(i === 10));
  }
});

test("提示只能选择核对已提交事实，不能伪造回合或跨项目写入", async t => {
  const { root, health, file, events, project } = fixture(t);
  const old = process.env.TP_WATCHER_SOCKET, socket = join(root, "test.sock");
  process.env.TP_WATCHER_SOCKET = socket;
  t.after(() => {
    if (old === undefined) delete process.env.TP_WATCHER_SOCKET;
    else process.env.TP_WATCHER_SOCKET = old;
  });
  const stop = new AbortController();
  const running = runDaemon({ root, projects: [slug], intervalMs: 250, signal: stop.signal });
  try {
    await waitFor(() => existsSync(health) && existsSync(socket));
    const oldView = readFileSync(health, "utf8");
    for (const name of [slug, "other"]) emitHint({ project: name, event: "coordinator.turn", stage: "begin", turn_id: turn,
      launch_id: launch, sequence: 1, at_ms: Date.now() });
    await waitFor(() => readFileSync(health, "utf8") !== oldView);
    assert.ok(existsSync(file));
    assert.deepEqual(events(), []);
    assert.equal(existsSync(join(root, "other")), false);
    assert.deepEqual(inbox.unhandled(project), []);
  } finally {
    stop.abort();
    assert.equal(await running, 0);
  }
});
