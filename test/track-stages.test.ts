import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Gate } from "../src/core/gate.ts";
import type { InboxItem } from "../src/core/inbox.ts";
import { load } from "../src/core/track.ts";
import { Project } from "../src/core/project.ts";
import { advanceStages } from "../src/core/track-stages.ts";
import type { TrackView } from "../src/core/track-view.ts";
import type { ThreadRecord, TrackStage } from "../src/core/types.ts";
import type { DashboardProject } from "../src/frontends/dashboard.ts";
import { eventually, fixture } from "./fixtures/runs.ts";

const slug = "demo", ref = "k-0001/A";

function setup(context: TestContext) {
  const run = fixture(context);
  run.tp(["init", slug]);
  const project = Project.open(run.root, slug);
  run.tp(["track", "add", slug, "--title", "发布准备"]);
  const stage = (id: string, ...args: string[]) => ["track", "stage", slug, `${ref}/${id}`, ...args];
  const declare = (definitions: unknown, batch = ref) => {
    const path = join(run.temp, "stages.json");
    writeFileSync(path, JSON.stringify(definitions));
    return ["track", "batch", slug, batch, "--title", "发布", "--stages-file", path];
  };
  const states = () => load(project, "k-0001").batches.find(({ id }) => id === "A")!.stages!.map(({ status }) => status ?? "pending");
  const tick = () => run.tp(["ticker", "tick", slug]);
  const gates = () => run.json<Gate[]>(["gate", "list", slug, "--all"]);
  const ready = () => run.json<InboxItem[]>(["inbox", "list", slug]).filter(({ event }) => event === "stage-ready");
  const resolve = (id: string, action: string) => run.tp(["gate", "resolve", slug, id, "--action", action]);
  return { run, project, stage, declare, states, tick, gates, ready, resolve };
}

test("阶段按顺序绑定线程、等待审批并在最后一阶段完成时计入批次", (context) => {
  const { run, stage, declare, states, tick, gates, ready, resolve } = setup(context);
  run.tp(declare([{ id: "execute", title: "准备", prompt: "Prepare the release." },
    { id: "review", title: "复审", gate: { kind: "decision", summary: "确认复审范围" }, taskFile: "review.md" },
    { id: "verify", title: "验证" }]));
  assert.deepEqual(states(), ["pending", "pending", "pending"]);
  assert.match(run.tp(["context", slug]), /阶段 1\/3.*execute/);
  assert.deepEqual(gates(), []);

  run.tp(stage("execute", "--advance"));
  assert.deepEqual(ready().map(({ subject }) => subject), [`${ref}/execute`]);
  const thread = run.json<{ id: string }>(["thread", "start", slug, "--track", `${ref}/execute`, "--request-id", "execute"]);
  assert.deepEqual(states(), ["running", "pending", "pending"]);
  assert.equal(run.json<{ id: string }>(["thread", "start", slug, "--track", `${ref}/execute`, "--request-id", "execute"]).id, thread.id);
  run.tp(["thread", "resolve", slug, thread.id]);
  tick();
  assert.deepEqual(states(), ["done", "waiting-gate", "pending"]);
  assert.match(run.tp(["track", "list", slug]), /阶段 2\/3.*review.*待审批/);
  const [gate] = gates();
  assert.equal(gate.track, `${ref}/review`);
  assert.equal(gate.summary, "确认复审范围");
  const snapshot = run.json<{ project: DashboardProject }>(["dashboard", slug]).project;
  const shown = (snapshot.tracks![0] as TrackView).batches[0];
  assert.deepEqual([shown.stageIndex, shown.stages?.[1].status, shown.gate?.id], [2, "waiting-gate", gate.id]);
  tick();
  run.tp(stage("review", "--advance"));
  assert.deepEqual(gates(), [gate]);
  assert.deepEqual(ready().map(({ subject }) => subject), [`${ref}/execute`]);
  assert.match(run.fail(stage("review", "--status", "skipped")).stderr, /审批/);
  assert.match(run.fail(["thread", "start", slug, "--track", `${ref}/review`, "--title", "复审", "--task-file", "-"], { input: "Review." }).stderr, /审批/);

  resolve(gate.id, "approve");
  tick();
  tick();
  assert.deepEqual(states(), ["done", "pending", "pending"]);
  const review = ready().find(({ subject }) => subject === `${ref}/review`)!;
  assert.equal(ready().filter(({ subject }) => subject === `${ref}/review`).length, 1);
  assert.equal(JSON.parse(review.body).taskFile, "review.md");
  assert.equal(JSON.parse(review.body).gateId, gate.id);
  assert.equal(run.threadFiles(slug).length, 1, "审批后由调用方显式启动");
  run.tp(stage("review", "--status", "running"));
  resolve(gate.id, "close");
  tick();
  assert.deepEqual(states(), ["done", "running", "pending"]);
  run.tp(stage("review", "--status", "done", "--advance"));
  run.tp(stage("verify", "--status", "skipped"));
  assert.deepEqual(states(), ["done", "done", "skipped"]);
  assert.deepEqual(run.json(["track", "list", slug]), []);
  const [track] = run.json<TrackView[]>(["track", "list", slug, "--all"]);
  assert.equal(track.done, 1);
  assert.equal(track.state, "done");
});

test("旧批次经 ticker 后仍按原样读写和渲染", (context) => {
  const { run, project, tick, ready } = setup(context);
  run.tp(["track", "batch", slug, ref, "--title", "旧批次", "--done", "已有记录"]);
  const record = project.path("tracks", "k-0001.json");
  const before = readFileSync(record, "utf8");
  assert.equal(run.tp(["track", "list", slug, "--all"]), "- k-0001 发布准备 · 已收官 1/1");
  tick();
  assert.equal(readFileSync(record, "utf8"), before);
  assert.equal(Object.hasOwn(run.json<TrackView[]>(["track", "list", slug, "--all"])[0].batches[0], "stages"), false);
  assert.doesNotMatch(run.tp(["context", slug]), /## 专题/);
  assert.equal(run.tp(["board", slug, "--active"]), run.tp(["board", slug]));
  assert.deepEqual(ready(), []);
});

test("并发 tick 重用同一闸门，拒绝停线，重新审批后可显式恢复", async (context) => {
  const { run, stage, declare, states, tick, gates, ready, resolve } = setup(context);
  run.tp(declare([{ id: "review", title: "复审", gate: { kind: "merge" } }, { id: "verify", title: "验证", gate: { kind: "dispatch" } }]));
  const ticks = await Promise.all(Array.from({ length: 3 }, () => run.background(["ticker", "tick", slug])));
  for (const result of ticks) assert.equal(result.status, 0, result.stderr);
  const [gate] = gates();
  assert.equal(gates().length, 1);
  assert.deepEqual(states(), ["waiting-gate", "pending"]);
  assert.equal(gate.kind, "merge");
  assert.equal(gate.track, `${ref}/review`);

  resolve(gate.id, "reject");
  tick();
  run.tp(stage("verify", "--advance"));
  assert.deepEqual(states(), ["failed", "pending"]);
  assert.match(run.tp(["track", "list", slug]), /阶段 1\/2.*review.*失败/);
  assert.match(run.fail(stage("review", "--status", "skipped")).stderr, /已失败/);
  assert.match(run.fail(stage("verify", "--status", "running")).stderr, /不是当前阶段/);
  assert.deepEqual(gates().map(({ id }) => id), [gate.id]);
  assert.deepEqual(ready(), []);

  const retry = run.json<Gate>(["gate", "add", slug, "--kind", "merge", "--title", "复审重试", "--summary", "再次确认", "--track", `${ref}/review`]);
  run.tp(stage("review", "--gate", retry.id, "--status", "pending", "--note", "重新送审", "--advance"));
  assert.deepEqual(states(), ["waiting-gate", "pending"]);
  resolve(retry.id, "approve");
  tick();
  assert.deepEqual(ready().map(({ subject }) => subject), [`${ref}/review`]);
  run.tp(stage("review", "--status", "done", "--advance"));
  assert.deepEqual(states(), ["done", "waiting-gate"]);
  assert.equal(gates()[2].kind, "dispatch");
});

test("启动中断可重试同一绑定，线程失败后结案也不会进入下一阶段", async (context) => {
  const { run, stage, declare, states, tick, gates, ready } = setup(context);
  run.tp(declare([{ id: "execute", title: "执行", prompt: "Fixture work." }, { id: "verify", title: "验证", gate: { kind: "dispatch" } }]));
  const start = ["thread", "start", slug, "--track", `${ref}/execute`, "--request-id", "retry"];
  assert.equal(run.fail(start, { env: { TP_FAULT_POINT: "before-intent" } }).status, 86);
  assert.deepEqual(states(), ["running", "pending"]);
  const thread = run.json<ThreadRecord>(start, { env: { TP_CODEX_ACP: join(run.tools, "acp-crash") } });
  assert.equal(run.threadFiles(slug).length, 1);
  await eventually(() => run.json<{ live: { state: string } }>(["thread", "show", slug, thread.id]).live.state === "error");
  run.tp(["thread", "resolve", slug, thread.id]);
  tick();
  assert.deepEqual(states(), ["failed", "pending"]);
  assert.match(run.fail(stage("verify", "--status", "done")).stderr, /不是当前阶段/);
  assert.deepEqual(gates(), []);
  assert.deepEqual(ready(), []);
});

test("CLI 拒绝无效声明、越序绑定及错配的审批，并在更新定义时保留已发生的进度", (context) => {
  const { run, project, declare, stage, states, tick, gates, ready } = setup(context);
  const execute = { id: "execute", title: "执行", role: "worker", prompt: "Prepare." };
  const review = { id: "review", title: "复审", gate: { kind: "decision" } };
  for (const [input, error] of [[{}, /JSON 数组/], [[execute, execute], /id 重复/], [[{ ...execute, id: "" }], /id 不能/],
    [[{ ...execute, role: "coordinator" }], /有效的线程角色/], [[{ ...review, gate: { kind: "auto" } }], /dispatch/]] as const) {
    assert.match(run.fail(declare(input)).stderr, error);
  }
  run.tp(declare([execute, review]));
  const start = (suffix: string) => ["thread", "start", slug, "--track", `${ref}${suffix}`, "--title", "工作", "--task-file", "-"];
  for (const suffix of ["", "/missing", "/", "/review"]) run.fail(start(suffix), { input: "Task." });
  assert.deepEqual(run.threadFiles(slug), []);
  assert.match(run.fail(stage("execute", "--status", "waiting-gate")).stderr, /--status/);
  assert.match(run.fail(stage("execute", "--thread", "t-9999")).stderr, /t-9999/);
  assert.match(run.fail(stage("execute", "--gate", "g-9999")).stderr, /g-9999/);
  assert.match(run.fail(stage("execute")).stderr, /没有要修改/);
  assert.match(run.fail(["track", "stage", slug, ref, "--advance"]).stderr, /需要写明阶段/);

  const started = run.json<ThreadRecord>(start("/execute"), { input: "Task." });
  run.tp(stage("execute", "--note", "仅校验流程"));
  run.tp(declare([execute, { ...review, title: "人工复审" }, { id: "verify", title: "验证" }]));
  const saved = load(project, "k-0001").batches[0].stages!;
  assert.deepEqual([saved[0].status, saved[0].thread, saved[0].note], ["running", started.id, "仅校验流程"]);
  assert.match(run.fail(declare([review, execute])).stderr, /保留原有声明和顺序/);
  assert.match(run.fail(["track", "batch", slug, ref, "--done", "跳过复审"]).stderr, /tp track stage/);

  run.tp(["thread", "resolve", slug, started.id]);
  const gate = run.json<Gate>(["gate", "add", slug, "--kind", "decision", "--title", "复审", "--summary", "范围", "--track", `${ref}/review`]);
  const other = run.json<Gate>(["gate", "add", slug, "--kind", "decision", "--title", "批次", "--summary", "范围", "--track", ref]);
  tick();
  assert.match(run.fail(stage("review", "--gate", other.id)).stderr, /需要关联/);
  assert.deepEqual(states(), ["done", "waiting-gate", "pending"]);
  assert.equal(gates().length, 2, "已有阶段闸门可接续，无需另建");
  assert.equal(load(project, "k-0001").batches[0].stages![1].gateId, gate.id);
  assert.equal(ready().filter(({ subject }) => subject === `${ref}/review`).length, 0);
});

test("前置未完成或批次搁置时，手动和 ticker 都不准入阶段", (context) => {
  const { run, stage, declare, tick, ready, states } = setup(context);
  run.tp(["track", "batch", slug, "k-0001/prepare", "--title", "准备"]);
  run.tp([...declare([{ id: "work", title: "执行" }]), "--after", "prepare"]);
  tick();
  assert.deepEqual(ready(), []);
  assert.match(run.fail(stage("work", "--status", "running")).stderr, /前置批次尚未完成/);
  run.tp(["track", "batch", slug, "k-0001/prepare", "--done", "完成"]);
  run.tp(["track", "batch", slug, ref, "--hold", "等窗口"]);
  run.tp(stage("work", "--advance"));
  assert.deepEqual(ready(), []);
  assert.match(run.fail(stage("work", "--status", "running")).stderr, /等窗口/);
  run.tp(["track", "batch", slug, ref, "--resume"]);
  tick();
  assert.deepEqual(ready().map(({ subject }) => subject), [`${ref}/work`]);
  assert.deepEqual(states(), ["pending"]);
  const thread = run.json<ThreadRecord>(["thread", "start", slug, "--title", "已启动的手工作业", "--task-file", "-"], { input: "Fixture." });
  run.tp(stage("work", "--thread", thread.id));
  assert.deepEqual(states(), ["running"]);
});

test("纯推进规则在未结案、暂缓、关闭或失败时都不会跨过当前阶段", () => {
  const at = "2026-12-30T01:01:00.000Z", next: TrackStage = { id: "next", title: "下一步" };
  const stage: TrackStage = { id: "start", title: "启动", gate: { kind: "dispatch" } };
  const gate: Gate = { id: "g-0001", kind: "dispatch", title: "待批", summary: "审批", options: [], status: "pending", createdAt: at };
  const plan = (current: TrackStage, approval?: Gate["status"], thread?: Pick<ThreadRecord, "status" | "error">) =>
    advanceStages([current, next], { gate: (value) => value === current && approval ? { ...gate, status: approval } : undefined, thread: () => thread, at });
  assert.equal(plan(stage).effect?.kind, "gate");
  for (const status of ["pending", "deferred", "closed"] as const) {
    const result = plan(stage, status);
    assert.deepEqual(result.stages.map(({ status }) => status), ["waiting-gate", undefined]);
    assert.equal(result.effect, undefined);
  }
  assert.equal(plan(stage, "approved").effect?.stage.id, "start");
  const running: TrackStage = { ...stage, thread: "t-0001", status: "running", gateId: gate.id };
  assert.deepEqual(plan(running, "approved", { status: "open" }).stages, [running, next]);
  const done = plan(running, "approved", { status: "resolved" });
  assert.deepEqual(done.stages.map(({ status }) => status), ["done", "pending"]);
  assert.equal(done.effect?.stage.id, "next");
  for (const result of [plan(running, "approved", { status: "failed" }), plan(running, "approved", { status: "resolved", error: "失败" }), plan(stage, "rejected")]) {
    assert.deepEqual(result.stages.map(({ status }) => status), ["failed", undefined]);
    assert.equal(result.effect, undefined);
  }
});
