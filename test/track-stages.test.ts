import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Gate } from "../src/core/gate.ts";
import { pendingNudges, type InboxItem } from "../src/core/inbox.ts";
import { quote } from "../src/core/lib.ts";
import { load } from "../src/core/track.ts";
import { Project } from "../src/core/project.ts";
import { advanceStages } from "../src/core/track-stages.ts";
import type { TrackView } from "../src/core/track-view.ts";
import type { LaunchRecord, LiveState, ThreadRecord, TrackStage } from "../src/core/types.ts";
import type { DashboardProject } from "../src/frontends/dashboard.ts";
import { deliveries } from "../src/runtime/prompt-queue.ts";
import { eventually, fixture, startArgs } from "./fixtures/runs.ts";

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
  const ready = (kind = "stage-ready") => run.json<InboxItem[]>(["inbox", "list", slug]).filter((item) => item.kind === kind);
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

async function readyAgents(run: ReturnType<typeof fixture>) {
  const { coordinator: { launchId } } = run.json<{ coordinator: { launchId: string } }>(["open", slug, "--frontend", "cli", "--no-ticker"]);
  const { launch } = run.json<{ launch: LaunchRecord }>(["dispatcher", "start", slug]);
  const status = () => run.json<{ coordinator: LiveState }>(["board", slug]).coordinator;
  const pid = await eventually(() => { const live = status(); return live.state === "idle" && live.pid; });
  await eventually(() => run.json<LiveState>(["dispatcher", "status", slug]).state === "idle");
  const nudges = (id: string) => deliveries(join(run.root, slug, ".state", "runs", id), { write: false })
    .filter(({ text }) => text.startsWith("[tp inbox]"));
  return { status, pid, coordinator: () => nudges(launchId), dispatcher: () => nudges(launch.id) };
}

test("batch-ready reaches only the coordinator on the tick that polls a merged prerequisite PR", async (context) => {
  const { run, project, tick, ready } = setup(context), repo = run.repo("source");
  run.tp(["set", slug, "repos.add", repo]);
  const origin = "https://github.com/fixture/source", pr = `${origin}/pull/1`;
  assert.equal(spawnSync("git", ["-C", repo, "remote", "add", "origin", `${origin}.git`]).status, 0);
  const answer = join(run.temp, "pr.json");
  writeFileSync(join(run.tools, "gh"), `#!/bin/sh\ncase "$1 $2" in\n  'pr view') cat ${quote(answer)} ;;\n  'pr list') echo '[]' ;;\n  *) exit 1 ;;\nesac\n`, { mode: 0o755 });
  const batch = (id: string, ...args: string[]) => run.tp(["track", "batch", slug, `k-0001/${id}`, ...args]);
  batch("A", "--title", "准备发布");
  batch("C", "--title", "发布确认");
  batch("B", "--title", "正式发布", "--after", "A,C");
  const { pid, coordinator, dispatcher } = await readyAgents(run);
  const { id, branch, thread_dir } = run.json<ThreadRecord>([...startArgs(slug, repo, "pr"), "--track", ref, "--quiet"], { input: "Prepare release." });
  await eventually(() => run.json(["thread", "show", slug, id]).live.state === "idle");
  writeFileSync(join(thread_dir, "report.md"), `PR: ${pr}\n\n## Report\n\nReady to merge.\n`);
  const showPr = (state: "OPEN" | "MERGED") => writeFileSync(answer, JSON.stringify({ state, headRefName: branch,
    headRepository: { name: "source" }, headRepositoryOwner: { login: "fixture" },
    ...(state === "MERGED" && { mergeCommit: { oid: "75a36c4a0123456789abcdef0123456789abcdef" }, mergedAt: new Date().toISOString() }) }));
  const notices = () => ready("batch-ready");
  showPr("OPEN");
  tick();
  batch("C", "--done", "确认完毕");
  tick();
  assert.deepEqual(notices(), [], "all prerequisites must be complete");
  assert.deepEqual(coordinator(), []);
  assert.deepEqual(dispatcher(), []);

  showPr("MERGED");
  process.kill(-pid, "SIGSTOP");
  let archived: string;
  try {
    tick();
    const items = notices();
    assert.deepEqual(items.map(({ subject, event }) => [subject, event]), [["k-0001/B", "batch-ready"]]);
    const [item] = items;
    assert.deepEqual(JSON.parse(item.body), { track: { id: "k-0001", title: "发布准备" }, batch: { id: "B", title: "正式发布" },
      after: [{ id: "A", title: "准备发布", pr }, { id: "C", title: "发布确认" }] });
    assert.deepEqual(coordinator().map(({ state }) => state), ["queued"]);
    assert.ok(coordinator()[0].text.includes(`${item.id}.md`));
    run.tp(["context", slug, "--active"]);
    assert.ok(pendingNudges(project).some(({ id }) => id === item.id));
    tick();
    assert.deepEqual(notices().map(({ id }) => id), [item.id]);
    assert.deepEqual(dispatcher(), []);
    archived = project.path("inbox", "done", `${item.id}.md`);
    assert.ok(!existsSync(archived), "queued is not a delivery receipt");
  } finally { process.kill(-pid, "SIGCONT"); }
  await eventually(() => coordinator()[0]?.completed);
  tick();
  assert.ok(existsSync(archived));
  const expired = new Date(Date.now() - 31 * 86_400_000);
  utimesSync(archived, expired, expired);
  batch("B", "--after", "C,A");
  tick();
  tick();
  assert.ok(existsSync(archived), "the deduplication key survives Inbox pruning");
  assert.deepEqual(notices(), []);
  assert.equal(coordinator().length, 1);
  assert.deepEqual(dispatcher(), []);
});

test("batch-ready after --done skips initial, held, done, bound, PR-linked and shelved work", (context) => {
  const { run, tick, ready } = setup(context);
  const batch = (id: string, ...args: string[]) => run.tp(["track", "batch", slug, id, ...args]);
  batch(ref, "--title", "前置批次");
  batch("k-0001/initial", "--title", "独立起点");
  for (const id of ["next", "held", "done", "bound", "pr"]) batch(`k-0001/${id}`, "--title", id, "--after", "A");
  batch("k-0001/held", "--hold", "等排期");
  batch("k-0001/done", "--done", "已完成");
  writeFileSync(join(run.tools, "gh"), "#!/bin/sh\necho '{\"state\":\"OPEN\"}'\n", { mode: 0o755 });
  batch("k-0001/pr", "--pr", "https://github.com/fixture/source/pull/2");
  batch(ref, "--done", "可继续");
  run.tp(["thread", "start", slug, "--track", "k-0001/bound", "--title", "Bound", "--quiet", "--task-file", "-"], { input: "Already started." });
  run.tp(["track", "add", slug, "--title", "搁置专题"]);
  batch("k-0002/A", "--title", "已完成", "--done", "可继续");
  batch("k-0002/B", "--title", "后继", "--after", "A");
  run.tp(["track", "shelve", slug, "k-0002", "--reason", "等排期", "--revisit", "开始下一次发布"]);

  tick();
  const notices = ready("batch-ready");
  assert.deepEqual(notices.map(({ subject }) => subject), ["k-0001/next"]);
  tick();
  assert.deepEqual(ready("batch-ready"), notices);
});

test("stage-ready waits for the coordinator even when the dispatcher is idle", async (context) => {
  const { run, project, declare, tick, ready } = setup(context);
  const { status, coordinator, dispatcher } = await readyAgents(run);
  run.tp(["coordinator", "prompt", slug, "--text", 'play fixture turn {"release":"release-coordinator"}']);
  await eventually(() => status().state === "working");
  run.tp(declare([{ id: "execute", title: "准备", taskFile: "release.md" }]));
  tick();
  const stages = ready();
  assert.deepEqual(stages.map(({ subject }) => subject), [`${ref}/execute`]);
  assert.deepEqual(coordinator(), []);
  assert.deepEqual(dispatcher(), []);

  writeFileSync(project.path("release-coordinator"), "");
  await eventually(() => status().state === "idle");
  tick();
  await eventually(() => coordinator()[0]?.completed);
  tick();
  assert.ok(existsSync(project.path("inbox", "done", `${stages[0].id}.md`)));
  assert.deepEqual(ready(), []);
  assert.equal(coordinator().length, 1);
  assert.deepEqual(dispatcher(), []);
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
