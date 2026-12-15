import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createInterface } from "node:readline";
import { quote, readJson, sha256, writeJson } from "../../orchestrator/lib.ts";
import { Project } from "../../orchestrator/project.ts";
import { parseEventLine, serializeEventLine, type TelemetryEvent } from "../../orchestrator/telemetry/codec.ts";
import type { RuntimeRecord, ThreadRecord } from "../../orchestrator/types.ts";
import { createLaunchEmitter, scanLaunches, type LaunchHint } from "../../orchestrator/watcher/launch.ts";
import { eventually, fixture, startArgs } from "../fixtures/runs.ts";

const slug = "sample", thread = "t-0001", observedAt = "2099-01-01T00:00:00.000Z";
const secret = "private-fixture-marker";
const starts = (events: TelemetryEvent[]) => events.filter(e => e.event === "thread.started" || e.event === "thread.restarted");
const stages = (events: TelemetryEvent[]) => events.flatMap(e => e.event === "launch.observed" ? [e.payload.stage] : []);

function setup(context: TestContext) {
  const run = fixture(context);
  const source = run.repo("source");
  run.tp(["new", slug, "--repo", source]);
  const project = Project.open(run.root, slug);
  const args = startArgs(slug, source, "same-request", secret);
  const record = () => readJson<ThreadRecord>(project.path("threads", thread + ".json"))!;
  const location = (id: string) => project.path(".state", "runs", id);
  const state = (id: string) => readJson<RuntimeRecord>(join(location(id), "runtime.json"));
  const ready = (id: string) => eventually(() => readJson<{ completed?: unknown }>(
    join(location(id), "sent", sha256("launch") + ".json"))?.completed && state(id)?.state === "idle");
  const events: TelemetryEvent[] = [];
  const scan = async (hints: LaunchHint[] = []) => {
    const next = await scanLaunches(project, { previous: events, observedAt, hints });
    for (const event of next) {
      const line = serializeEventLine(event);
      assert.deepEqual(parseEventLine(line), event);
      assert.ok(!line.includes(secret) && !line.includes(run.temp));
    }
    events.push(...next);
    assert.equal(new Set(events.map(e => e.event_id)).size, events.length);
    return next;
  };
  return { ...run, args, project, record, location, state, ready, events, scan };
}

async function receiver(context: TestContext, temp: string) {
  const hints: LaunchHint[] = [];
  const socket = join(temp, "observe.sock");
  const server = createServer(input => {
    createInterface({ input }).on("line", line => {
      assert.ok(Buffer.byteLength(line) < 2048);
      assert.ok(!line.includes(secret) && !line.includes(temp));
      const hint = JSON.parse(line);
      assert.ok(Object.values(hint).every(value => ["string", "boolean", "number"].includes(typeof value)));
      assert.ok(!("delivery_id" in hint));
      hints.push(hint);
    });
  });
  server.listen(socket);
  await once(server, "listening");
  context.after(() => { server.close(); });
  return { env: { TP_WATCHER_SOCKET: socket }, hints };
}

test("宿主保留提示能力，协调者和工作线程的 ACP 适配器及其工具均不继承套接字", async context => {
  const { args, json, fail, tools, temp, record, location } = setup(context);
  const adapter = join(tools, "probe"), log = join(temp, "probe.log");
  writeFileSync(adapter, `#!/bin/sh
if printenv TP_WATCHER_SOCKET >/dev/null; then echo inherited; else echo clean; fi >> ${quote(log)}
exec ${quote(join(tools, "acp-complete"))}
`, { mode: 0o755 });
  const env = { TP_CODEX_ACP: adapter, TP_WATCHER_SOCKET: join(temp, "absent.sock") };
  json(["open", slug, "--no-ticker", "--frontend", "cli"], { env });
  assert.equal(fail(args, { input: "Task", env: { ...env, TP_FAULT_POINT: "after-intent" } }).status, 86);
  // Exercise the adapter override as well as the inherited process environment.
  const file = join(location(record().launch!.id), "launch.json");
  const launch = readJson<{ adapter: { env: Record<string, string> } }>(file)!;
  launch.adapter.env.TP_WATCHER_SOCKET = env.TP_WATCHER_SOCKET;
  writeJson(file, launch);
  json(["recover", slug], { env });
  await eventually(() => readFileSync(log, "utf8").trim().split("\n").length === 2);
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["clean", "clean"]);
});

for (const point of ["before-intent", "after-intent", "before-ack", "after-ack"]) {
  test(`T1 · ${point} 中断后重试、同 ID 恢复和指纹命中只确认一次`, async context => {
    const { args, scan, events, state, fail, json, record, runDirs } = setup(context);
    const input = "fixture work";
    assert.equal(fail(args, { input, env: { TP_FAULT_POINT: point } }).status, 86);
    const before = record();
    const first = await scan();
    assert.equal(first[0].event, "thread.recorded");
    assert.equal(first[0].ts, before.created);
    assert.equal(starts(first).length, Number(point === "after-ack"));
    if (point === "before-intent") assert.deepEqual(stages(first), []);
    else if (point !== "after-ack") {
      assert.deepEqual(stages(first).slice(0, 2), ["intent", "unconfirmed"]);
      assert.ok(first.filter(e => e.event === "launch.observed").every(e => ["pending", "uncertain"].includes(e.outcome)));
      const target = json(["recover", slug]).find((e: { id: string }) => e.id === thread);
      assert.deepEqual([target.launchId, target.outcome], [before.launch!.id, point === "before-ack" ? "confirmed" : "started"]);
    }
    const retry = json(args, { input });
    assert.equal(retry.launch.confirmed, true);
    assert.equal(retry.launch.id, before.launch?.id ?? retry.launch.id);
    await eventually(() => state(retry.launch.id)?.state === "idle");
    await scan();
    assert.equal(json(args.slice(0, -3), { input }).launch.id, retry.launch.id);
    json(["recover", slug]);
    assert.deepEqual(await scan(), []);
    assert.deepEqual(runDirs(slug), [retry.launch.id]);
    assert.deepEqual(starts(events).map(e => e.event), ["thread.started"]);
    assert.equal(events.filter(e => e.event === "thread.recorded").length, 1);
    for (const stage of ["intent", "confirmed", "opened"]) assert.equal(stages(events).filter(s => s === stage).length, 1);
    assert.ok(!events.some(e => e.event === "thread.prompted"));
  });
}

test("T1 · 并发派工共享确认，换档、权限重开、全新会话和恢复各计一次", async context => {
  const { args, events, scan, json, fail, root, temp, state, background, record, tp, ready, project } = setup(context);
  const { hints, env: socket } = await receiver(context, temp);
  // The ordinary CLI is allowed to exit before its unref'ed immediate. Exercise a
  // resident host as well, keeping only the test process alive for one flush.
  const resident = join(temp, "resident.mjs");
  writeFileSync(resident, 'process.once("beforeExit", () => setTimeout(() => {}, 100));\n');
  const env = { ...socket, NODE_OPTIONS: "--import=" + resident };
  const config = join(root, "config.json");
  writeJson(config, { ...readJson(config, {}), profiles: { higher: { provider: "codex/another-model", thinking: "high" } } });
  const requests = await Promise.all([1, 2].map(() => background(args, { input: "same", env })));
  for (const r of requests) assert.equal(r.status, 0, r.stderr);
  let id = record().launch!.id;
  assert.ok(requests.every(r => JSON.parse(r.stdout).launch.id === id));
  const restart = (...extra: string[]) => json(["thread", "restart", slug, thread, ...extra], { env });
  await ready(id);
  await scan(hints);
  assert.equal(restart().launch.id, id);
  fail(["thread", "restart", slug, thread, "--profile", "claude"], { env });
  tp(["thread", "prompt", slug, thread, "--text", "hold for steering"], { env });
  await eventually(() => state(id)?.turn);
  fail(["thread", "restart", slug, thread, "--lark"], { env });
  assert.ok(record().pending_grant);
  await scan(hints);
  assert.deepEqual(starts(events).map(e => e.event), ["thread.started"]);
  for (const [reason, flags, profile] of [
    ["grant", ["--lark", "--revoke"], "codex"], ["profile", ["--profile", "higher"], "higher"],
    ["manual", ["--fresh"], "higher"], ["recover", [], "higher"],
  ] as const) {
    const from = record().profile, previous = id;
    if (reason === "recover") {
      process.kill(state(id)!.pid!, "SIGTERM");
      await eventually(() => state(id)?.ended);
      assert.ok(stages(await scan(hints)).includes("exited"));
      json(["recover", slug], { env });
    } else restart(...flags);
    id = record().launch!.id;
    assert.notEqual(id, previous);
    await ready(id);
    await eventually(() => hints.some(h => h.event === "thread.restarted" && h.launch_id === id), 2000);
    assert.equal(hints.filter(h => h.event === "thread.restarted" && h.launch_id === id).length, 1, reason);
    const disk = starts(await scanLaunches(project, { previous: events, observedAt }));
    assert.equal(disk[0]?.event, "thread.restarted");
    assert.equal(disk[0].payload.reason, reason === "manual" || reason === "recover" ? "unknown" : reason);
    assert.equal(disk[0].payload.fresh, reason === "manual");
    const next = await scan(hints);
    const [event] = starts(next);
    assert.equal(event?.event, "thread.restarted");
    assert.deepEqual(event.payload, {
      previous_launch: previous, from_profile: from, to_profile: profile, reason, fresh: reason === "manual",
    });
    if (reason === "profile") assert.equal(event.model, "another-model");
    assert.deepEqual(await scan([...hints].reverse()), []);
  }
  assert.equal(starts(events).length, 5);
  const retained = await scanLaunches(project, { backfilled: true, observedAt });
  assert.equal(retained.filter(e => e.event === "thread.prompted").length, 1);
});

function snapshot(directory: string) {
  return readdirSync(directory, { recursive: true, withFileTypes: true }).map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [path, entry.isFile() ? sha256(readFileSync(path)) : null];
  }).sort();
}

test("T3 · sent 胜过同名 claimed，排队和孤立认领不计，重试、steer 和跨启动搬运不重算", async context => {
  const { args, json, tp, scan, events, record, state, ready, location, project, temp } = setup(context);
  const { env, hints } = await receiver(context, temp);
  const { launch } = json(args, { input: "Task", env });
  const old = location(launch.id);
  await ready(launch.id);
  const prompt = (key: string, text: string) => json(["thread", "prompt", slug, thread, "--text", text, "--request-id", key], { env });
  prompt("held", "wait for interrupt");
  const turn = await eventually(() => state(launch.id)?.turn);
  prompt("inside", secret);
  const file = sha256("inside") + ".json";
  const sent = join(old, "sent", file);
  await eventually(() => existsSync(sent));
  assert.equal(state(launch.id)?.turn, turn);
  const original = prompt("inside", secret);
  assert.equal(original.state, "accepted");
  tp(["thread", "stop", slug, thread]);
  await eventually(() => state(launch.id)?.state === "idle");
  copyFileSync(sent, join(old, "claimed", file));
  const first = await scan(hints);
  const prompts = first.filter(e => e.event === "thread.prompted");
  assert.equal(prompts.length, 2);
  const steered = prompts.find(e => e.payload.delivery_id === sha256("inside"))!;
  assert.deepEqual([steered.ts, steered.payload.at_ms, steered.payload.steer, steered.round],
    [original.accepted_at, original.at, true, null]);
  assert.ok(hints.some(h => h.event === "thread.prompted" && h.at_ms === original.at));
  assert.ok(!events.some(e => e.event === "coordinator.turn"));
  assert.ok(existsSync(join(old, "claimed", file)));
  process.kill(state(launch.id)!.pid!, "SIGTERM");
  await eventually(() => state(launch.id)?.ended);
  tp(["thread", "restart", slug, thread]);
  const current = record().launch!.id;
  assert.notEqual(current, launch.id);
  await ready(current);
  assert.ok(existsSync(join(location(current), "sent", file)));
  assert.equal(prompt("inside", secret).accepted_at, original.accepted_at);
  process.kill(state(current)!.pid!, "SIGTERM");
  await eventually(() => state(current)?.ended);
  for (const folder of ["queue", "claimed"]) {
    const path = join(location(current), folder);
    mkdirSync(path, { recursive: true });
    writeJson(join(path, sha256(folder) + ".json"), { key: folder, text: secret, at: 1 });
  }
  writeJson(project.path(".state", "inbox-seen.json"), ["seen"]);
  writeJson(project.path("threads", thread + ".json"), { ...record(), acked_report_hash: sha256("old") });
  writeFileSync(project.path("inbox", "new.md"), secret);
  writeFileSync(project.path("inbox", "done", "old.md"), secret);
  const before = snapshot(project.dir);
  await scan(hints);
  assert.equal(events.filter(e => e.event === "thread.prompted").length, 2);
  const cold = await scanLaunches(project, { observedAt, backfilled: true });
  assert.equal(cold.filter(e => e.event === "thread.prompted").length, 2);
  assert.ok(cold.filter(e => e.event === "thread.prompted").every(e => e.launch_id !== current));
  assert.deepEqual(snapshot(project.dir), before);
});

for (const client of ["codex", "antigravity"]) test(`T3 · ${client} 协调者以真实 turn 为界，重开视图与同回合 steer 不加轮，取消和缺尾有区别`, async context => {
  const { json, tp, state, scan, temp, events, location } = setup(context);
  const { env, hints } = await receiver(context, temp);
  const open = () => json(["open", slug, "--frontend", "cli", "--profile", client, "--no-ticker"], { env }).coordinator.launchId;
  const id = open();
  const idle = () => eventually(() => state(id)?.state === "idle");
  await idle();
  assert.equal(open(), id);
  await eventually(() => hints.some(h => h.event === "coordinator.turn" && h.stage === "end"));
  const first = (await scan(hints)).filter(e => e.event === "coordinator.turn");
  assert.deepEqual(first.map(e => [e.thread_id, e.role, e.payload.stage, e.outcome]),
    [[null, "coordinator", "begin", "pending"], [null, "coordinator", "end", "ok"]]);
  assert.equal(first[0].payload.turn_id, first[1].payload.turn_id);
  assert.ok(first[1].duration_ms !== null && first[1].duration_ms >= 0);
  const prompt = (key: string, text: string) => tp(["coordinator", "prompt", slug, "--text", text, "--request-id", key, "--launch-id", id]);
  prompt("held", "hold for steering");
  const active = await eventually(() => state(id)?.turn);
  const turns = () => events.filter(e => e.event === "coordinator.turn");
  // No prompt hook or transcript text needed while the live runtime supplies its UUID.
  await scan();
  assert.equal(turns().at(-1)!.payload.turn_id, active);
  prompt("inside", secret);
  await eventually(() => existsSync(join(location(id), "sent", sha256("inside") + ".json")));
  await scan(hints);
  assert.equal(turns().length, 3);
  assert.equal(state(id)?.turn, active);
  tp(["coordinator", "stop", slug, "--turn", active]);
  await idle();
  await scan();
  assert.equal(turns().at(-1)!.outcome, "cancelled");
  prompt("gone", "wait for interrupt");
  const lost = await eventually(() => state(id)?.turn);
  await scan();
  process.kill(-state(id)!.pid!, "SIGKILL");
  await eventually(() => json(["board", slug]).coordinator.state === "gone");
  assert.ok(stages(await scan()).includes("gone"));
  assert.equal(turns().length, 6);
  const last = turns().at(-1)!;
  assert.deepEqual([last.payload.turn_id, last.payload.stage, last.outcome, last.duration_ms, last.ts],
    [lost, "end", "uncertain", null, null]);
  assert.deepEqual(await scan([...hints].reverse()), []);
});

test("旧 pane 仅按当前归属读取回执，缺确认链、错绑定和孤立目录不推断启动或回合", async context => {
  const { project, scan, location } = setup(context);
  const pane = "00000000-0000-4000-b000-000000000001", run = "00000000-0000-4000-b000-000000000002";
  const coordinator = "00000000-0000-4000-b000-000000000003";
  const at = "2026-01-01T00:00:00.000Z";
  const legacy = project.path(".state", "panes", pane);
  writeJson(project.path("threads", thread + ".json"), { id: thread, created: at, kind: "tab", profile: "reviewer-" + secret,
    launch: { ui: "acp", id: pane, confirmed: true } });
  mkdirSync(join(legacy, "sent"), { recursive: true });
  writeJson(join(legacy, "launch.json"), { id: pane, profile: "codex" });
  writeJson(join(legacy, "runtime.json"), { state: "idle", session: secret, session_config: { model: secret } });
  writeJson(join(legacy, "sent", sha256("old") + ".json"), { at: 10, text: secret });
  writeJson(join(legacy, "sent", sha256("launch") + ".json"), { at: 20, text: secret });
  writeJson(project.path("threads", "t-0002.json"), { id: "t-0002", kind: "worktree", role: "worker", profile: "codex",
    launch: { ui: "run", id: run, at, confirmed: true } });
  mkdirSync(location(run), { recursive: true });
  writeJson(join(location(run), "launch.json"), { id: run, executor: "run", binding: { thread: "t-0003" } });
  writeJson(project.path(".state", "coordinator.json"), { launch: { id: coordinator, ui: "acp", confirmed: true } });
  const dir = project.path(".state", "panes", coordinator);
  mkdirSync(dir);
  writeJson(join(dir, "launch.json"), { id: coordinator, profile: "codex" });
  writeJson(join(dir, "runtime.json"), { state: "working", turn: run, session: secret });
  const before = snapshot(project.dir);
  const events = await scan([{ event: "launch.observed", project: slug, at_ms: Date.parse(at),
    stage: "confirmed", launch_id: run, thread_id: "t-0002" }]);
  assert.deepEqual(starts(events), []);
  assert.ok(!events.some(e => e.event === "coordinator.turn"));
  assert.deepEqual(stages(events.filter(e => e.launch_id === run)), ["unconfirmed"]);
  assert.ok(events.some(e => e.launch_id === run && e.quality === "conflict"));
  const prompts = events.filter(e => e.event === "thread.prompted");
  assert.equal(prompts.length, 1);
  const [old] = prompts;
  assert.deepEqual([old.role, old.role_source, old.profile, old.model, old.ts, old.time_quality, old.payload.steer],
    ["reviewer", "inferred", null, null, null, "unknown", null]);
  assert.equal(old.payload.delivery_id, sha256("old"));
  assert.deepEqual(snapshot(project.dir), before);
});

test("丢弃式宿主钩子在锁栈退出后分批，关闭、地址越界和发送异常都不阻塞", async context => {
  const { temp } = fixture(context);
  assert.equal(createLaunchEmitter(""), undefined);
  assert.equal(createLaunchEmitter("/" + "x".repeat(103)), undefined);
  const batches: number[] = [];
  const emit = createLaunchEmitter(join(temp, "unused.sock"), (_path, batch) => {
    batches.push(batch.length);
    throw new Error("unavailable");
  })!;
  emit({ event: "thread.recorded", thread_id: thread, project: slug, at_ms: 0, text: secret } as LaunchHint);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(batches, []);
  for (let i = 0; i < 200; i++) emit({ event: "thread.recorded", thread_id: thread, project: slug, at_ms: i });
  assert.deepEqual(batches, []);
  for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(batches, [32, 32, 32, 32]);
});

test("T1 · 复查恢复失败后自动另开会话，保留直接前驱并区分恢复失败", async context => {
  const { args, temp, adapter, json, tp, ready, scan, state } = setup(context);
  const initial = json(args, { input: "Task" });
  await ready(initial.launch.id);
  await scan();
  tp(["thread", "defer", slug, thread, "--github", "https://github.com/fixtures/example/issues/1",
    "--base", initial.base, "--text", "Run the fixture"]);
  const expired = join(temp, "expired");
  writeFileSync(expired, "");
  const next = json(["thread", "recheck", slug, thread, "--ref", initial.base],
    { env: adapter("codex", { TP_FIXTURE_EXPIRED_SESSION: expired }) });
  const previous = next.launch.fresh_from.launch;
  assert.equal(state(previous)?.resume_failed, true);
  const attempts = starts(await scan());
  assert.equal(attempts.length, 1);
  const [attempt] = attempts;
  assert.equal(attempt.event, "thread.restarted");
  assert.equal(attempt.launch_id, next.launch.id);
  assert.deepEqual([attempt.payload.previous_launch, attempt.payload.fresh, attempt.payload.reason], [previous, true, "resume_failed"]);
});

for (const replaced of [false, true]) test(replaced ? "协调者已更换时仍按原启动读取已知回合的末次回复"
  : "协调者转录轮转后只删失已知的缺尾回合，不用运行态更新时间推算耗时", async context => {
  const { project, location, scan } = setup(context);
  const id = "00000000-0000-4000-8000-000000000001", turn = "00000000-0000-4000-8000-000000000002";
  const at = "2026-01-01T00:00:00.000Z";
  const dir = location(id);
  mkdirSync(dir, { recursive: true });
  writeJson(project.path(".state", "coordinator.json"), { launch: { id, ui: "run", at, confirmed: true }, profile: "codex" });
  writeJson(join(dir, "launch.json"), { id, executor: "run", profile: "codex", binding: { coordinator: slug } });
  writeJson(join(dir, "runtime.json"), { state: "working", opened: true, turn });
  const stream = join(dir, "events.jsonl");
  writeFileSync(stream, JSON.stringify({ seq: 10, direction: "out", at, message: { method: "session/prompt", id: "rpc" } }) + "\n");
  assert.equal((await scan()).filter(e => e.event === "coordinator.turn").length, 1);
  const replyAt = "2026-01-01T00:00:02.000Z";
  if (replaced) {
    const other = "00000000-0000-4000-8000-000000000003";
    mkdirSync(location(other), { recursive: true });
    writeJson(project.path(".state", "coordinator.json"), { launch: { id: other, ui: "run", at, confirmed: true } });
    writeJson(join(location(other), "launch.json"), { id: other, executor: "run", binding: { coordinator: slug } });
    writeFileSync(stream, JSON.stringify({ seq: 11, direction: "in", at: replyAt,
      message: { id: "rpc", result: { stopReason: "end_turn" } } }) + "\n", { flag: "a" });
  } else writeFileSync(stream, "{");
  writeJson(join(dir, "runtime.json"), { state: "exited", ended: true, at: observedAt });
  const final = (await scan()).filter(e => e.event === "coordinator.turn");
  assert.equal(final.length, 1);
  const [end] = final;
  assert.deepEqual([end.launch_id, end.payload.turn_id, end.payload.stage], [id, turn, "end"]);
  assert.deepEqual([end.ts, end.duration_ms, end.outcome], replaced ? [replyAt, 2000, "ok"] : [null, null, "uncertain"]);
  assert.deepEqual(await scan(), []);
});
