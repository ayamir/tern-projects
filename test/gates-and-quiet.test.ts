import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readJson, writeJson } from "../orchestrator/lib.ts";
import type { DashboardProject } from "../orchestrator/dashboard.ts";
import type { Gate } from "../orchestrator/gates.ts";
import type { InboxItem } from "../orchestrator/inbox.ts";
import type { Interaction } from "../orchestrator/interactions.ts";
import type { PromptRecord } from "../orchestrator/prompt-queue.ts";
import type { ThreadRow } from "../orchestrator/thread-records.ts";
import type { ThreadRecord } from "../orchestrator/types.ts";
import { eventually, fixture, startArgs } from "./fixtures/runs.ts";

test("静默线程保留互动、报告和动态，只有普通线程写入收件箱并唤醒协调者", async (context) => {
  const run = fixture(context), slug = "quiet-demo", repo = run.repo("source");
  run.tp(["new", slug, "--repo", repo]);
  const opened = run.json<{ coordinator: { launchId: string } }>(["open", slug, "--frontend", "cli", "--no-ticker"]);
  const quiet = run.json<ThreadRecord>([...startArgs(slug, repo, "quiet", "Quiet thread"), "--quiet"], { input: "Direct chat." });
  const ordinary = run.json<ThreadRecord>(startArgs(slug, repo, "ordinary"), { input: "Normal work." });
  const show = (id: string) => run.json<ThreadRow & { report: string }>(["thread", "show", slug, id, "--frontend", "cli"]);
  const board = () => run.json<{ project: DashboardProject }>(["dashboard", slug]).project;
  const inbox = () => run.json<InboxItem[]>(["inbox", "list", slug]);
  const tick = () => run.tp(["ticker", "tick", slug]);
  for (const { id } of [quiet, ordinary]) {
    await eventually(() => {
      const row = show(id);
      return row.live.state === "idle" && /Approved in fixture/.test(row.report);
    });
    run.tp(["thread", "prompt", slug, id, "--text", "ask structured"]);
  }
  const requests = [];
  for (const { id } of [quiet, ordinary]) {
    requests.push(await eventually(() => (show(id).live.interactions as Interaction[] | undefined)?.[0]));
  }
  tick();
  assert.deepEqual(inbox().filter(({ event }) => event === "waiting on you").map(({ subject }) => subject), [ordinary.id]);
  assert.equal(board().threads.find(({ id }) => id === quiet.id)?.interactions[0]?.id, requests[0].id);
  for (const request of requests) run.tp(["interaction", "answer", slug, request.id, "--text", "yaml"]);
  for (const { id } of [quiet, ordinary]) {
    await eventually(() => show(id).live.state === "idle");
    run.tp(["report", "--thread", `${slug}/${id}`, "--percent", "100", "--activity", "Done"]);
  }
  const sent = join(run.root, slug, ".state", "runs", opened.coordinator.launchId, "sent");
  const nudges = () => (existsSync(sent) ? readdirSync(sent) : [])
    .map((file) => readJson<PromptRecord>(join(sent, file))!).filter(({ key }) => key.startsWith("inbox:"));
  await eventually(() => {
    tick();
    return nudges().some(({ text }) => text.includes(`${ordinary.id} completed`));
  });
  assert.deepEqual(inbox().filter(({ kind }) => kind === "thread-completion").map(({ subject }) => subject), [ordinary.id]);
  assert.ok(nudges().every(({ text }) => !text.includes(quiet.id)));
  assert.match(show(quiet.id).report, /Approved in fixture/);
  assert.ok(board().activity.some(({ id, latest }) => id === quiet.id && latest?.kind === "report"));
  run.tp(["thread", "restart", slug, quiet.id, "--no-quiet", "--frontend", "cli"]);
  tick();
  assert.ok(inbox().every(({ subject }) => subject !== quiet.id), "关闭静默后不补发此前已观察到的完成回执");
});

test("静默线程的启动崩溃在原线程与看板显示原因", async (context) => {
  const run = fixture(context), slug = "quiet-crash", repo = run.repo("source");
  run.tp(["new", slug, "--repo", repo]);
  run.exec([...startArgs(slug, repo, "crash"), "--quiet"], { input: "Direct chat.", env: { TP_CODEX_ACP: join(run.tools, "acp-crash") } });
  const thread = await eventually(() => {
    const row = run.json<ThreadRow>(["thread", "show", slug, "t-0001", "--frontend", "cli"]);
    return (row.status === "failed" || row.live.state === "error") && row;
  });
  assert.equal(thread.quiet, true);
  assert.ok(thread.error || thread.live.error);
  run.tp(["ticker", "tick", slug]);
  const { project } = run.json<{ project: DashboardProject }>(["dashboard", slug]);
  assert.equal(project.threads[0].group, "waiting-on-you");
  assert.equal(project.threads[0].error, thread.error || thread.live.error);
});

test("Gate CLI 串行分配并发编号，记录选项及首次决策，关闭后仍可查询", async (context) => {
  const run = fixture(context), slug = "gate-demo";
  run.tp(["new", slug]);
  const list = (...args: string[]) => run.json<Gate[]>(["gate", "list", slug, ...args]);
  const add = (kind: string, title: string, ...args: string[]) =>
    ["gate", "add", slug, "--kind", kind, "--title", title, "--summary", "确认本轮操作的范围。", ...args];
  const resolve = (id: string, action: string, ...args: string[]) =>
    ["gate", "resolve", slug, id, "--action", action, ...args];
  assert.deepEqual(list(), []);
  const ref = "https://github.com/fixtures/example/pull/17 · head 0123456789abcdef";
  const merge = run.json<Gate>(add("merge", "合并本轮改动", "--ref", ref));
  assert.equal(merge.id, "g-0001");
  assert.equal(merge.ref, ref);
  assert.equal(merge.status, "pending");
  assert.deepEqual(merge.options, ["批准", "打回"]);
  const decision = run.json<Gate>(add("decision", "选择试点范围", "--option", "A", "--option", "B"));
  assert.deepEqual(decision.options, ["A", "B"]);
  assert.ok(Number.isFinite(Date.parse(decision.createdAt)));
  const [left, right] = await Promise.all(["整理报告", "扩大试点"].map((title) => run.background(add("dispatch", title, "--json"))));
  for (const result of [left, right]) assert.equal(result.status, 0, result.stderr);
  assert.deepEqual([JSON.parse(left.stdout).id, JSON.parse(right.stdout).id].sort(), ["g-0003", "g-0004"]);
  assert.match(run.tp(add("decision", "查阅排期")), /g-0005/);
  assert.deepEqual(list().map(({ id }) => id), ["g-0001", "g-0002", "g-0003", "g-0004", "g-0005"]);
  assert.match(run.fail(add("merge", "字".repeat(41))).stderr, /40/);
  assert.match(run.fail(resolve(decision.id, "approve", "--choice", "C")).stderr, /C/);
  const approved = run.json<Gate>(resolve(decision.id, "approve", "--choice", "B", "--note", "先小范围试用"));
  assert.equal(approved.status, "approved");
  assert.equal(approved.choice, "B");
  assert.equal(approved.decisionNote, "先小范围试用");
  assert.ok(Number.isFinite(Date.parse(approved.resolvedAt!)));
  assert.deepEqual(run.json(resolve(decision.id, "approve")), approved);
  assert.notEqual(run.fail(resolve(decision.id, "approve", "--choice", "A")).status, 0);
  assert.notEqual(run.fail(resolve(decision.id, "close", "--choice", "A")).status, 0);

  const competing = await Promise.all(["reject", "defer"].map((action) => run.background(resolve(merge.id, action, "--json"))));
  assert.deepEqual(competing.map(({ status }) => status).sort(), [0, 1]);
  const winner = JSON.parse(competing.find(({ status }) => status === 0)!.stdout) as Gate;
  assert.ok(["rejected", "deferred"].includes(winner.status));
  assert.deepEqual(run.json(resolve(merge.id, winner.status === "deferred" ? "defer" : "reject")), winner);
  const closed = run.json<Gate>(resolve(decision.id, "close"));
  assert.equal(closed.status, "closed");
  assert.equal(closed.choice, approved.choice);
  assert.equal(closed.decisionNote, approved.decisionNote);
  assert.deepEqual(run.json(resolve(decision.id, "close")), closed);
  assert.deepEqual(list().map(({ id }) => id), ["g-0003", "g-0004", "g-0005"]);
  assert.deepEqual(list("--all").slice(0, 2), [winner, closed]);
  assert.match(run.fail(resolve("../g-0001", "defer")).stderr, /g-0001/);
});

test("线程静默默认关闭，重启保留、原地切换并拒绝冲突参数", async (context) => {
  const run = fixture(context), slug = "quiet-flags", repo = run.repo("source");
  run.tp(["new", slug, "--repo", repo]);
  const thread = run.json<ThreadRecord>(startArgs(slug, repo, "legacy"), { input: "Direct chat." });
  const show = () => run.json<ThreadRow>(["thread", "show", slug, thread.id, "--frontend", "cli"]);
  const restart = (...args: string[]) => run.json<ThreadRecord>(["thread", "restart", slug, thread.id, "--frontend", "cli", ...args]);
  const ready = await eventually(() => {
    const state = show();
    return state.live.state === "idle" && state;
  });
  assert.equal(ready.quiet, false);
  const record = join(run.root, slug, "threads", `${thread.id}.json`);
  const legacy = readJson<ThreadRecord>(record)!;
  delete legacy.quiet;
  writeJson(record, legacy);
  assert.equal(show().quiet, false, "旧记录缺省为关闭");
  const marked = restart("--quiet");
  assert.equal(marked.quiet, true);
  assert.equal(marked.launch?.id, ready.launch?.id);
  assert.equal(restart().quiet, true);
  assert.match(run.tp(["thread", "show", slug, thread.id, "--frontend", "cli"]), /^Quiet: on$/m);
  assert.match(run.fail(["thread", "restart", slug, thread.id, "--quiet", "--no-quiet"]).stderr, /--quiet.*--no-quiet/);
  assert.equal(show().quiet, true);
  const unmarked = restart("--no-quiet");
  assert.equal(unmarked.quiet, false);
  assert.equal(unmarked.launch?.id, ready.launch?.id);
  assert.equal(show().quiet, false);
});
