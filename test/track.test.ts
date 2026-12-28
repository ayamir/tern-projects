// Tracks: the rules that derive a batch's state, the records behind them and every entry point that shows them.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as activity from "../src/core/activity.ts";
import type { Gate } from "../src/core/gate.ts";
import { quote, readJson, writeJson } from "../src/core/lib.ts";
import { mentionsPr, prStatus } from "../src/core/pr.ts";
import { Project } from "../src/core/project.ts";
import { load as loadThread } from "../src/core/thread.ts";
import { applyBatch, type Track } from "../src/core/track.ts";
import { batchState, compareTracks, deriveTrack, trackState, type BatchFacts, type BatchView, type BrokenTrack, type TrackThread, type TrackView } from "../src/core/track-view.ts";
import type { ThreadRecord } from "../src/core/types.ts";
import type { DashboardProject } from "../src/frontends/dashboard.ts";
import { fixture, startArgs } from "./fixtures/runs.ts";

const slug = "demo", oid = "75a36c4a0123456789abcdef0123456789abcdef", mergedAt = "2026-12-28T07:21:00.000Z";
const pull = (number: number) => `https://github.com/demo/app/pull/${number}`;
type Listed = TrackView | BrokenTrack;

test("批次状态取从上到下第一条命中的规则", () => {
  const none: BatchFacts = { unmet: [] }, open = { state: "OPEN" }, merged = { state: "MERGED" };
  const thread = (state: string, group = "working") => ({ group, live: { state } }) as BatchFacts["thread"];
  const idle = thread("idle", "ready-for-review"), busy = thread("working"), closed = thread("resolved", "resolved"), stuck = thread("error", "waiting-on-you");
  const on = { live: { state: "working" } }, off = { live: { state: "idle" } };
  const approved = { status: "approved" as const }, rejected = { status: "rejected" as const, decisionNote: "先补测试" }, deferred = { status: "deferred" as const, decisionNote: "下周再说" };
  const gate = { kind: "merge" as const };
  const cases: [string, Parameters<typeof batchState>[0], Partial<BatchFacts>, string[]][] = [
    // Each case also satisfies later rules, so a reordered rule fails here.
    ["1 写了 done", { done: "已手工处理", hold: "x" }, { gate, thread: stuck, pr: open }, ["done", "已完成", "已手工处理"]],
    ["2 PR 已合入", { hold: "x" }, { gate, thread: closed, pr: merged }, ["done", "已合入"]],
    ["3 待批派工", { hold: "x" }, { gate: { kind: "dispatch" }, dispatch: approved }, ["wait", "待批派工"]],
    ["3 待批合并", {}, { gate, thread: busy, pr: open }, ["wait", "待批合并"]],
    ["3 待拍板", {}, { gate: { kind: "decision" }, thread: closed, pr: open }, ["wait", "待拍板"]],
    ["4 派工已批，线程未启动", { hold: "x" }, { dispatch: approved, unmet: ["A"] }, ["queued", "已批，待启动"]],
    ["5 写了 hold", { hold: "等复验" }, { thread: stuck, pr: open }, ["hold", "等条件", "等复验"]],
    ["6 线程要你处理", {}, { thread: stuck, pr: open, reviewer: on }, ["wait", "等你处理"]],
    ["7 派工被暂缓", {}, { dispatch: deferred, unmet: ["A"] }, ["hold", "已暂缓", "下周再说"]],
    ["7 派工被打回", {}, { dispatch: rejected }, ["hold", "已打回", "先补测试"]],
    ["8 前置未完成", {}, { unmet: ["PR1", "授权"] }, ["blocked", "等 PR1、授权"]],
    ["9 前置已完成", {}, {}, ["ready", "可启动"]],
    ["10 已结案，没有 PR", {}, { thread: closed, dispatch: approved }, ["done", "已完成"]],
    ["11 已结案，PR 已关闭", {}, { thread: closed, pr: { state: "CLOSED" }, merge: approved }, ["stray", "PR 已关闭"]],
    ["11 已结案，PR 仍记为 OPEN", {}, { thread: closed, pr: open, reviewer: on }, ["stray", "合并状态未知"]],
    ["11 已结案，PR 从未查到", {}, { thread: closed, pr: {} }, ["stray", "合并状态未知"]],
    ["12 线程在跑", {}, { thread: busy, pr: open, reviewer: on, merge: rejected, dispatch: deferred }, ["run", "运行中"]],
    ["12 线程启动中", {}, { thread: thread("starting"), merge: approved }, ["run", "运行中"]],
    ["13 复审在跑", {}, { thread: idle, pr: open, reviewer: on, merge: approved }, ["review", "复审中"]],
    ["14 合并已批", {}, { thread: idle, pr: open, reviewer: off, merge: approved }, ["queued", "已批，待合并"]],
    ["15 合并被暂缓", {}, { thread: idle, pr: open, reviewer: off, merge: deferred }, ["hold", "合并已暂缓", "下周再说"]],
    ["15 合并被打回", {}, { thread: idle, pr: open, merge: rejected }, ["hold", "合并已打回", "先补测试"]],
    ["16 复审已交", {}, { thread: idle, pr: open, reviewer: off }, ["review", "复审已交"]],
    ["16 待复审", {}, { thread: idle, pr: open }, ["review", "待复审"]],
    ["17 其余", {}, { thread: idle }, ["idle", "空闲"]],
    ["闸门已关闭视为没有结论", {}, { dispatch: { status: "closed" } }, ["ready", "可启动"]],
    ["没有线程的 PR 查不到状态", {}, { pr: {} }, ["ready", "可启动", "合并状态未知"]],
  ];
  for (const [name, batch, facts, expected] of cases) assert.deepEqual(batchState(batch, { ...none, ...facts }).filter((part) => part !== undefined), expected, name);
});

test("专题状态依次判断搁置、等你拍板、收官和推进中", () => {
  const shelved = { reason: "r", revisit: "v", at: mergedAt }, of = (...states: BatchView["state"][]) => states.map((state) => ({ state }));
  assert.equal(trackState({ shelved }, of("wait"), [{}]), "shelved");
  assert.equal(trackState({}, of("done"), [{}]), "waiting");
  assert.equal(trackState({}, of("done", "wait"), []), "waiting");
  assert.equal(trackState({}, of("done", "done"), []), "done");
  assert.equal(trackState({}, [], []), "active");
  assert.equal(trackState({}, of("done", "stray"), []), "active");
});

const row = (id: string, changes: Partial<TrackThread> = {}): TrackThread => ({
  id, title: id, status: "open", kind: "tab", role: "worker", created: "2026-12-01T00:00:00.000Z", group: "ready-for-review", next: [], live: { state: "idle" }, ...changes,
}) as TrackThread;
const gateOf = (id: string, changes: Partial<Gate>): Gate => ({ id, kind: "merge", title: id, summary: "s", options: [], status: "pending", createdAt: "2026-12-02T00:00:00.000Z", ...changes });
const trackOf = (...batches: Track["batches"]): Track => ({ id: "k-0001", title: "专题", batches, createdAt: "2026-12-01T00:00:00.000Z" });

test("闸门先按归属匹配，没有归属时按完整 PR 地址匹配，34 不会匹配 347", () => {
  assert.equal(mentionsPr(`${pull(347)} · head`, pull(34)), false);
  assert.equal(mentionsPr(`${pull(347)}, ${pull(34)}`, pull(34)), true);
  assert.equal(mentionsPr(undefined, pull(34)), false);
  const batch = { id: "A", title: "A", thread: "t-0001" }, threads = [row("t-0001", { pr: pull(34), pr_state: "OPEN" })];
  const state = (...gates: Gate[]) => deriveTrack(trackOf(batch), { threads, gates }).batches[0].label;
  assert.equal(state(gateOf("g-1", { ref: pull(347) }), gateOf("g-2", { ref: pull(347), status: "approved" })), "待复审");
  assert.equal(state(gateOf("g-1", { ref: `${pull(34)} · head 0123` })), "待批合并");
  assert.equal(state(gateOf("g-1", { ref: pull(34), status: "approved" })), "已批，待合并");
  assert.equal(state(gateOf("g-1", { track: "k-0001/A" })), "待批合并");
  // An explicit track outranks the address, and a track-level gate asks for the whole track.
  assert.equal(state(gateOf("g-1", { ref: pull(34), track: "k-0002/A" })), "待复审");
  const whole = deriveTrack(trackOf(batch), { threads, gates: [gateOf("g-1", { ref: pull(34), track: "k-0001" })] });
  assert.deepEqual([whole.state, whole.batches[0].label, whole.asks], ["waiting", "待复审", [{ gate: "g-1", text: "g-1", at: "2026-12-02T00:00:00.000Z" }]]);
  // The latest decision of the matching kind counts, not one about something else.
  assert.equal(state(gateOf("g-1", { ref: pull(34), status: "approved" }), gateOf("g-2", { kind: "decision", ref: pull(34), status: "approved" })), "已批，待合并");
});

test("PR 状态只认同一个 PR 的记录，查不到时不算完成", () => {
  const resolved = { status: "resolved", group: "resolved", live: { state: "resolved" } } as const;
  const only = (batch: object, thread?: Partial<TrackThread>, reported?: string) => {
    const [view] = deriveTrack(trackOf({ id: "A", title: "A", ...batch }), { threads: thread ? [row("t-0001", thread)] : [], gates: [], reportedPr: () => reported }).batches;
    return [view.state, view.label, view.pr?.sha, view.pr?.mergedAt];
  };
  const bound = { thread: "t-0001" }, kept = { url: pull(5), state: "MERGED", mergeCommit: oid, mergedAt } as const;
  assert.deepEqual(only(bound, { ...resolved, pr: pull(5), pr_state: "MERGED", pr_merge_commit: oid, merged_at: mergedAt }), ["done", "已合入", "75a36c4a", mergedAt]);
  assert.deepEqual(only(bound, { ...resolved, pr: pull(5), pr_state: "OPEN" }), ["stray", "合并状态未知", undefined, undefined]);
  assert.deepEqual(only({ ...bound, prStatus: kept }, { ...resolved, pr: pull(5), pr_state: "OPEN" }), ["done", "已合入", "75a36c4a", mergedAt]);
  assert.deepEqual(only({ ...bound, prStatus: { url: pull(5), state: "CLOSED" } }, { ...resolved, pr: pull(5), pr_state: "OPEN" }).slice(0, 2), ["stray", "PR 已关闭"]);
  // The answer and the thread are both about another PR.
  assert.deepEqual(only({ ...bound, prStatus: kept }, { ...resolved, pr: pull(6), pr_state: "OPEN" }).slice(0, 2), ["stray", "合并状态未知"]);
  assert.deepEqual(only({ ...bound, pr: pull(5) }, { ...resolved, pr: pull(6), pr_state: "MERGED" }).slice(0, 2), ["stray", "合并状态未知"]);
  // A PR named only by the report was never confirmed.
  assert.deepEqual(only(bound, resolved, pull(5)).slice(0, 2), ["stray", "合并状态未知"]);
  assert.deepEqual(only(bound, resolved).slice(0, 2), ["done", "已完成"]);
  assert.deepEqual(only({ pr: pull(5), prStatus: kept }), ["done", "已合入", "75a36c4a", mergedAt]);
  assert.deepEqual(only({ pr: pull(5) }).slice(0, 2), ["ready", "可启动"]);
});

test("快照带上进度、复审、前置、提问和排序所需的时间", () => {
  const reviewer = { role: "reviewer", reviews: pull(5), group: "working", progress: { percent: 45, activity: "核对差异", at: "2026-12-03T00:00:00.000Z" }, live: { state: "working", block: 9 } } as Partial<TrackThread>;
  const threads = [row("t-0001", { pr: pull(5), pr_state: "OPEN", live: { state: "idle", block: 7 } }), row("t-0002", { ...reviewer, live: { state: "idle" } }), row("t-0003", reviewer),
    row("t-0004", { group: "waiting-on-you", error: "授权失效", last_state_change: "2026-12-04T00:00:00.000Z" }), row("t-0005", { live: { state: "idle", block: 3 } })];
  // C is listed before the batch it waits for.
  const track: Track = { ...trackOf({ id: "C", title: "C", after: ["A", "D"] }, { id: "A", title: "A", thread: "t-0001" }, { id: "B", title: "B", thread: "t-0004" }, { id: "D", title: "D", done: "手工完成" }), source: "t-0005" };
  const entries = [{ kind: "report", text: "r", at: "2026-12-06T00:00:00.000Z" }, { kind: "question", text: "选哪个？", at: "2026-12-05T00:00:00.000Z" }, { kind: "decision", text: "先做 A", at: "2026-12-01T00:00:00.000Z" }];
  const view = deriveTrack(track, { threads, gates: [], entries });
  const [c, a, b] = view.batches;
  assert.deepEqual([c.label, c.unmet], ["等 A", ["A"]]);
  assert.deepEqual([a.label, a.percent, a.activity, a.thread, a.block, a.reviewer, a.pr?.number], ["复审中", 45, "核对差异", "t-0001", 7, "t-0003", 5]);
  assert.deepEqual([b.label, b.note], ["等你处理", "授权失效"]);
  assert.deepEqual([view.state, view.done, view.sourceBlock, view.waitingSince, view.updated], ["waiting", 1, 3, "2026-12-04T00:00:00.000Z", "2026-12-06T00:00:00.000Z"]);
  assert.deepEqual([view.asks, view.decision], [[{ text: "选哪个？", at: "2026-12-05T00:00:00.000Z" }], { text: "先做 A", at: "2026-12-01T00:00:00.000Z" }]);
  // An answered question no longer waits.
  assert.deepEqual(deriveTrack(track, { threads, gates: [], entries: [entries[2], entries[1]] }).asks, []);
  const at = (id: string, state: string, waitingSince: string | undefined, updated: string) => ({ id, state, waitingSince, updated }) as TrackView;
  assert.deepEqual([at("old", "active", undefined, "1"), at("late", "waiting", "5", "9"), at("new", "done", undefined, "3"), at("early", "waiting", "2", "1")]
    .sort(compareTracks).map(({ id }) => id), ["early", "late", "new", "old"]);
});

test("新增与更新批次：保留未提及的字段，done、hold 和 resume 互相取代", () => {
  const start = trackOf({ id: "A", title: "甲", thread: "t-0001" });
  const batch = (track: Track, id: string) => track.batches.find((item) => item.id === id);
  const held = applyBatch(applyBatch(start, "B", { title: "乙", after: ["A"] }), "B", { hold: "等复验" });
  assert.deepEqual(batch(held, "B"), { id: "B", title: "乙", after: ["A"], hold: "等复验" });
  assert.deepEqual(batch(applyBatch(held, "B", { done: "已处理" }), "B"), { id: "B", title: "乙", after: ["A"], done: "已处理" });
  assert.deepEqual(batch(applyBatch(held, "B", { resume: true, after: [] }), "B"), { id: "B", title: "乙" });
  assert.deepEqual(batch(applyBatch(held, "A", { title: "新甲" }), "A"), { id: "A", title: "新甲", thread: "t-0001" });
  assert.deepEqual(batch(held, "A"), batch(start, "A"));
});

test("GitHub 的回答只取合入状态，查不到或归属不符时为未知", () => {
  const answer = { state: "MERGED", mergeCommit: { oid }, mergedAt: "2026-12-28T07:21:00Z", headRefName: "topic", headRepository: { name: "app" }, headRepositoryOwner: { login: "demo" } };
  const ask = (reply: unknown, owner?: { branch: string; origin: string }) => prStatus(pull(5), owner, () => JSON.stringify(reply));
  const merged = { url: pull(5), state: "MERGED", mergeCommit: oid, mergedAt };
  assert.deepEqual(ask(answer), merged);
  assert.deepEqual(ask(answer, { branch: "topic", origin: "git@github.com:demo/app.git" }), merged);
  assert.equal(ask(answer, { branch: "other", origin: "git@github.com:demo/app.git" }), undefined);
  assert.deepEqual(ask({ ...answer, mergeCommit: { oid: "$(rm)" }, mergedAt: "later" }), { url: pull(5), state: "MERGED" });
  assert.deepEqual(ask({ state: "OPEN", mergeCommit: null, mergedAt: null }), { url: pull(5), state: "OPEN" });
  for (const reply of [null, {}, { state: "DRAFT" }]) assert.equal(ask(reply), undefined);
  assert.equal(prStatus(pull(5), undefined, () => { throw new Error("offline"); }), undefined);
});

// A project with thread records as the ticker left them, and a `gh` that answers from a file.
function demo(context: TestContext) {
  const run = fixture(context), reply = join(run.temp, "gh.json"), calls = join(run.temp, "gh-calls");
  run.tp(["init", slug]);
  const project = Project.open(run.root, slug);
  writeFileSync(join(run.tools, "gh"), `#!/bin/sh\necho "$*" >> ${quote(calls)}\ncat ${quote(reply)} 2>/dev/null || exit 1\n`, { mode: 0o755 });
  const thread = (id: string, changes: Partial<ThreadRecord> = {}, report = "") => {
    const thread_dir = project.path("threads", id);
    mkdirSync(thread_dir);
    writeJson(project.path("threads", `${id}.json`), { id, title: id, status: "resolved", kind: "tab", profile: "codex", role: "worker", cwd: thread_dir, thread_dir, directory: "",
      working_copy: null, launch: null, created: mergedAt, branch: `tp-${id}`, origin: "git@github.com:demo/app.git", ...changes });
    if (report) for (const path of [project.path("threads", `${id}.md`), join(thread_dir, "report.md")]) writeFileSync(path, report);
    return id;
  };
  const github = (state?: string, branch = "") => state === undefined ? rmSync(reply, { force: true })
    : writeJson(reply, { state, mergeCommit: state === "MERGED" ? { oid } : null, mergedAt: state === "MERGED" ? mergedAt : null, headRefName: branch, headRepository: { name: "app" }, headRepositoryOwner: { login: "demo" } });
  const track = (action: string, ...args: string[]) => run.json<Track>(["track", action, slug, ...args]);
  const list = (...args: string[]) => run.json<Listed[]>(["track", "list", slug, ...args]);
  const batch = (id: string, name: string) => (list("--all").find((item) => item.id === id) as TrackView).batches.find((item) => item.id === name)!;
  const files = () => existsSync(project.path("tracks")) ? readdirSync(project.path("tracks")).sort().map((name) => [name, readFileSync(project.path("tracks", name), "utf8")]) : [];
  return { run, project, thread, github, track, list, batch, files, asked: () => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
}

test("tp track 建立、更新、搁置、恢复并自动收官", (context) => {
  const { run, project, thread, track, list } = demo(context);
  assert.equal(run.tp(["track", "list", slug]), "暂无专题");
  thread("t-0001", {}, "## Report\n\n结论\n");
  mkdirSync(project.path("threads", "t-0001", "library"));
  for (const name of ["b.html", "a.html", "z.txt"]) writeFileSync(project.path("threads", "t-0001", "library", name), "");
  activity.note(project, loadThread(project, "t-0001"), "question", "先做哪一批？");
  assert.equal(run.tp(["track", "add", slug, "--title", "性能优化", "--goal", "切页 <200 ms", "--source", "t-0001"]), "k-0001");
  assert.equal(track("add", "--title", "另一件事").id, "k-0002");
  const [first] = list() as TrackView[];
  assert.deepEqual([first.id, first.state, first.asks[0].text, first.report, first.prototype],
    ["k-0001", "waiting", "先做哪一批？", "threads/t-0001/report.md", "threads/t-0001/library/a.html"]);
  activity.note(project, loadThread(project, "t-0001"), "decision", "先做 A");
  track("batch", "k-0001/A", "--title", "请求去重", "--done", "已手工处理");
  track("batch", "k-0001/B", "--title", "后端摘要", "--after", "A");
  assert.match(run.tp(["track", "list", slug]), /^- k-0001 性能优化 · 推进中 1\/2$/m);
  track("shelve", "k-0001", "--reason", "没有样本", "--revisit", "样本满 30 条");
  assert.match(run.tp(["track", "list", slug]), /^- k-0001 性能优化 · 已搁置 · 重评：样本满 30 条$/m);
  assert.equal(track("resume", "k-0001").shelved, undefined);
  track("batch", "k-0001/B", "--done", "完成");
  assert.deepEqual(list().map(({ id }) => id), ["k-0002"]);
  assert.equal(list("--all").find(({ id }) => id === "k-0001")?.state, "done");
});

test("不合法的输入报错且不写文件", async (context) => {
  const { run, thread, track, files, asked } = demo(context);
  thread("t-0001");
  track("add", "--title", "专题");
  track("batch", "k-0001/A", "--title", "甲");
  track("batch", "k-0001/B", "--title", "乙", "--after", "A");
  const before = files();
  const refused: [RegExp, string, ...string[]][] = [
    [/--title/, "add"], [/--title/, "add", "--title", "两\n行"], [/t-0009/, "add", "--title", "x", "--source", "t-0009"], [/--goal/, "add", "--title", "x", "--goal", "两\n行"],
    [/找不到专题 k-0009/, "batch", "k-0009/A", "--title", "x"], [/新增批次需要 --title/, "batch", "k-0001/C", "--hold", "x"], [/没有要修改/, "batch", "k-0001/A"],
    [/写明批次/, "batch", "k-0001", "--title", "x"], [/k-0001/, "batch", "../k-0001/A", "--title", "x"], [/批次编号/, "batch", "k-0001/a b", "--title", "x"],
    [/批次编号/, "batch", "k-0001/a,b", "--title", "x"], [/--title/, "batch", "k-0001/A", "--title", "两\n行"], [/--hold/, "batch", "k-0001/A", "--hold", ""],
    [/前置批次 Z 不存在/, "batch", "k-0001/A", "--after", "Z"], [/形成环：A → B → A/, "batch", "k-0001/A", "--after", "B"], [/形成环：A → A/, "batch", "k-0001/A", "--after", "A"],
    [/GitHub PR 地址/, "batch", "k-0001/A", "--pr", "https://example.com/pull/1"], [/GitHub PR 地址/, "batch", "k-0001/A", "--pr", `${pull(1)}/files`],
    [/t-0009/, "batch", "k-0001/A", "--thread", "t-0009"], [/只能用一个/, "batch", "k-0001/A", "--done", "x", "--hold", "y"],
    [/只能用一个/, "batch", "k-0001/A", "--done", "x", "--resume", "--pr", pull(1)], [/只能用一个/, "batch", "k-0001/A", "--hold", "x", "--resume"],
    [/找不到专题/, "shelve", "k-0009", "--reason", "x", "--revisit", "y"], [/--reason/, "shelve", "k-0001", "--revisit", "y"], [/--revisit/, "shelve", "k-0001", "--reason", "x"],
    [/--revisit/, "shelve", "k-0001", "--reason", "x", "--revisit", "两\n行"], [/找不到专题/, "resume", "k-0009"], [/tp track/, "remove"],
  ];
  // Refusals write nothing, so a few can run at once.
  for (let next = 0; next < refused.length; next += 6) {
    await Promise.all(refused.slice(next, next + 6).map(async ([message, action, ...args]) => {
      const { status, stderr } = await run.background(["track", action, slug, ...args]);
      assert.notEqual(status, 0, [action, ...args].join(" "));
      assert.match(stderr, message, [action, ...args].join(" "));
    }));
  }
  assert.deepEqual(files(), before);
  assert.deepEqual(asked(), [], "校验失败时不查询 GitHub");
});

test("绑定旧线程或裸 PR 时补查一次合入信息，离线时保持未知且不改写线程", (context) => {
  const { run, project, thread, github, track, batch, asked } = demo(context), record = (id: string) => readFileSync(project.path("threads", `${id}.json`), "utf8");
  for (const [id, changes, report] of [["t-0001", { pr: pull(1), pr_state: "OPEN" }], ["t-0002", {}, `PR: ${pull(2)}\n`], ["t-0003", { pr: pull(3), pr_state: "MERGED", pr_merge_commit: oid }],
    ["t-0004", { pr: pull(4), pr_state: "MERGED" }], ["t-0005"]] as [string, object?, string?][]) thread(id, changes, report);
  track("add", "--title", "专题");
  const bind = (name: string, ...args: string[]) => run.exec(["track", "batch", slug, `k-0001/${name}`, "--title", name, ...args]);
  const seen = (name: string) => { const { state, label, pr } = batch("k-0001", name); return [state, label, pr?.sha, pr?.mergedAt]; };
  const before = record("t-0001"), merged = ["done", "已合入", "75a36c4a", mergedAt];

  // Offline: the binding is kept, nothing claims a merge.
  const offline = bind("A", "--thread", "t-0001");
  assert.equal(offline.status, 0, offline.stderr);
  assert.match(offline.stderr, /没有查到 PR 的合入信息/);
  assert.deepEqual(seen("A"), ["stray", "合并状态未知", undefined, undefined]);
  github("MERGED", "someone-else");
  bind("A", "--thread", "t-0001");
  assert.equal(seen("A")[1], "合并状态未知", "别的分支的 PR 不算本线程的");
  github("MERGED", "tp-t-0001");
  assert.equal(bind("A", "--thread", "t-0001").stderr, "");
  assert.deepEqual(seen("A"), merged);
  assert.equal(record("t-0001"), before);
  // Later failures keep the answer already recorded.
  github();
  bind("A", "--thread", "t-0001");
  assert.deepEqual(seen("A"), merged);
  bind("E", "--thread", "t-0004");
  assert.deepEqual(seen("E").slice(0, 3), ["done", "已合入", undefined]);

  github("MERGED", "tp-t-0002");
  bind("B", "--thread", "t-0002");
  assert.deepEqual(seen("B"), merged);
  // A bare PR has no thread or branch to match.
  bind("C", "--pr", pull(7));
  assert.deepEqual(seen("C"), merged);
  github("OPEN");
  bind("D", "--pr", pull(8));
  assert.deepEqual([seen("D").slice(0, 2), batch("k-0001", "D").note], [["ready", "可启动"], "PR 未合入"]);
  const count = asked().length;
  bind("F", "--thread", "t-0003");
  bind("G", "--thread", "t-0005");
  assert.equal(asked().length, count, "记录完整或没有 PR 时不查询");
  assert.deepEqual([seen("F").slice(0, 3), seen("G").slice(0, 2)], [["done", "已合入", "75a36c4a"], ["done", "已完成"]]);
});

test("启动线程和新增闸门时按 --track 归属，目标不存在就不执行", (context) => {
  const { run, project, track, batch, list } = demo(context), repo = run.repo("source");
  run.tp(["set", slug, "repos.add", repo]);
  track("add", "--title", "专题");
  track("batch", "k-0001/A", "--title", "甲", "--hold", "等排期");
  const start = (request: string, ref: string) => [...startArgs(slug, repo, request, request), "--track", ref];
  for (const ref of ["k-0001", "k-0001/Z", "k-0009/A"]) run.fail(start("bad", ref), { input: "Work." });
  assert.deepEqual(run.threadFiles(slug), []);
  const gate = (...args: string[]) => ["gate", "add", slug, "--kind", "dispatch", "--title", "派工甲", "--summary", "范围。", ...args];
  for (const ref of ["k-0009", "k-0001/Z", "A"]) run.fail(gate("--track", ref));
  assert.deepEqual(run.json(["gate", "list", slug, "--all"]), []);

  const added = run.json<Gate>(gate("--track", "k-0001/A"));
  assert.equal(added.track, "k-0001/A");
  assert.match(run.tp(["gate", "list", slug]), /^  专题 · k-0001\/A$/m);
  assert.deepEqual([batch("k-0001", "A").label, batch("k-0001", "A").gate?.id], ["待批派工", added.id]);
  run.tp(["gate", "resolve", slug, added.id, "--action", "approve"]);
  assert.equal(batch("k-0001", "A").label, "已批，待启动");
  const started = run.json<ThreadRecord>(start("work", "k-0001/A"), { input: "Work." });
  const [saved] = readJson<Track>(project.path("tracks", "k-0001.json"))!.batches;
  assert.deepEqual(saved, { id: "A", title: "甲", thread: started.id });
  assert.equal(run.json<Gate>(gate("--track", "k-0001")).track, "k-0001");
  assert.equal((list()[0] as TrackView).asks[0].text, "派工甲");
  assert.equal("track" in run.json<Gate>(gate()), false);
});

test("看板和 --active 显示专题，单个损坏文件只影响自己，其他输出逐字节不变", (context) => {
  const { run, project, thread, track } = demo(context);
  thread("t-0001", { pr: pull(5), pr_state: "MERGED", pr_merge_commit: oid, merged_at: mergedAt });
  const views = () => [["context", slug], ["context", slug, "--json"], ["context", slug, "--brief"], ["board", slug], ["board", slug, "--json"]].map((args) => run.tp(args));
  const active = () => run.tp(["context", slug, "--active"]), dashboard = () => run.json<{ project: DashboardProject }>(["dashboard", slug]).project;
  const plain = views(), empty = active(), { tracks: none, ...rest } = dashboard();
  assert.deepEqual(none, []);
  mkdirSync(project.path("tracks"));
  assert.equal(active(), empty);

  track("add", "--title", "已收官的事");
  track("batch", "k-0001/A", "--title", "甲", "--thread", "t-0001");
  assert.equal(active(), empty, "只有已收官专题时不增加段落");
  track("add", "--title", "搁置的事");
  track("shelve", "k-0002", "--reason", "没有样本", "--revisit", "样本满 30 条");
  writeFileSync(project.path("tracks", "k-0003.json"), "{ broken");
  writeJson(project.path("tracks", "k-0004.json"), { id: "k-0004", title: "字段异常", batches: [{ id: "A", title: "甲", after: ["A"] }] });
  writeJson(project.path("tracks", "k-0005.json"), { id: "k-0005", title: "线程不见了", batches: [{ id: "A", title: "甲", thread: "t-0009" }] });
  mkdirSync(project.path("tracks", "k-0006.json"));

  const output = active(), section = /\n## 专题\n([\s\S]*?)\n\n/.exec(output)!;
  assert.equal(output.replace(section[0], "").replaceAll("\n", ""), empty.replaceAll("\n", ""));
  const lines = section[1].split("\n");
  assert.equal(lines[0], "- k-0002 搁置的事 · 已搁置 · 重评：样本满 30 条");
  for (const [index, id] of ["k-0003", "k-0004", "k-0005", "k-0006"].entries()) assert.ok(lines[index + 1].startsWith(`- ${id} · 读取失败 · tracks/${id}.json · `), lines[index + 1]);
  assert.equal(lines.length, 5);
  const { tracks, ...same } = dashboard();
  assert.deepEqual(same, rest);
  assert.deepEqual(tracks!.map(({ id, state }) => [id, state]).sort(), [["k-0001", "done"], ["k-0002", "shelved"], ...["k-0003", "k-0004", "k-0005", "k-0006"].map((id) => [id, "broken"])]);
  assert.deepEqual(same.resolvedThreads[0].pr, { url: pull(5), state: "MERGED", mergeCommit: oid, mergedAt });
  assert.deepEqual(views(), plain);
  // A damaged file keeps its number.
  assert.equal(track("add", "--title", "新的事").id, "k-0007");
});
