import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readEvents } from "../orchestrator/acp-client.ts";
import { write as writeInbox } from "../orchestrator/inbox.ts";
import { writeJson } from "../orchestrator/lib.ts";
import { Project } from "../orchestrator/project.ts";
import type { DashboardProject } from "../orchestrator/dashboard.ts";
import type { InboxItem } from "../orchestrator/inbox.ts";
import type { EventPage } from "../orchestrator/snapshot.ts";
import { eventually, fixture, startArgs } from "./fixtures/runs.ts";
import { fakeTern, openView } from "./fixtures/tern.ts";

test("闸门可省略摘要并保留行为变化、架构影响和风险，旧闸门照常可读", (context) => {
  const run = fixture(context), slug = "gate-details";
  run.tp(["new", slug]);
  const add = (title: string, ...fields: string[]) =>
    run.json(["gate", "add", slug, "--kind", "merge", "--title", title, ...fields]);
  const legacy = add("查看旧记录", "--summary", "等候确认。");
  const behavior = "手工开 PR 后口头交接 → 使用命令提交复审";
  const architecture = "无劣化，复用收件箱和调度投递";
  const risks = "缺作者家族时先核实";
  const gate = add("确认复审交接", "--behavior", behavior, "--architecture", architecture, "--risks", risks);
  assert.equal(gate.behavior, behavior);
  assert.equal(gate.architecture, architecture);
  assert.equal(gate.risks, risks);
  assert.ok(gate.summary.includes("口头交接"));
  const architectureOnly = add("核对架构影响", "--architecture", architecture);
  assert.equal(architectureOnly.architecture, architecture);
  assert.match(architectureOnly.summary, /复用收件箱/);
  const explicit = add("查看验收说明", "--summary", "等待验收。", "--risks", "无");
  assert.equal(explicit.summary, "等待验收。");
  for (const key of ["behavior", "architecture", "risks"]) assert.equal(Object.hasOwn(legacy, key), false);
  assert.deepEqual(run.json(["gate", "list", slug]), [legacy, gate, architectureOnly, explicit]);
  const plain = run.tp(["gate", "list", slug]);
  assert.match(plain, /行为变化 · .*使用命令/);
  assert.match(plain, /架构影响 · .*收件箱/);
  assert.match(plain, /风险\/未闭环 · .*核实/);
  const approved = run.json(["gate", "resolve", slug, gate.id, "--action", "approve"]);
  assert.equal(approved.status, "approved");
  assert.equal(approved.architecture, architecture);
  assert.deepEqual(run.json(["dashboard", slug]).project.pendingGates, [legacy, { ...architectureOnly, summaryDerived: true }, explicit]);
});

test("外部声明按登记仓库 ID、目录名或路径认领，并发写入后可分别释放", async (context) => {
  const run = fixture(context), slug = "external-claims", repo = run.repo("fixture-repo");
  run.tp(["new", slug, "--repo", repo]);
  const project = join(run.root, slug, "PROJECT.md");
  writeFileSync(project, readFileSync(project, "utf8").replace("[[repos]]\n", '[[repos]]\nid = "source-id"\n'));
  const list = () => run.json(["claims", slug]);
  assert.deepEqual(list(), []);
  const claim = (name: string, branch: string) => ["claim", slug, "--repo", name, "--branch", branch, "--note", "手工验收", "--owner", "维护者"];
  const results = await Promise.all([
    run.background([...claim("source-id", "fix/one"), "--json"]),
    run.background([...claim("fixture-repo", "fix/two"), "--json"]),
    run.background([...claim(repo, "fix/three"), "--json"]),
  ]);
  for (const result of results) assert.equal(result.status, 0, result.stderr);
  const records = results.map(({ stdout }) => JSON.parse(stdout)).sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(records.map(({ id }) => id), ["c-0001", "c-0002", "c-0003"]);
  assert.deepEqual(new Set(records.map(({ branch }) => branch)), new Set(["fix/one", "fix/two", "fix/three"]));
  for (const record of records) {
    assert.equal(record.repo, repo);
    assert.equal(record.note, "手工验收");
    assert.equal(record.owner, "维护者");
    assert.ok(Number.isFinite(Date.parse(record.createdAt)));
  }
  assert.deepEqual(list(), records);
  assert.deepEqual(run.json(["context", slug]).claims, records);
  assert.match(run.tp(["context", slug]), /外部手工声明[\s\S]*fix\/one/);
  assert.deepEqual(run.json(["dashboard", slug]).project.claims, records);
  assert.match(run.fail(["claim", slug, "--repo", repo]).stderr, /--note/);
  assert.match(run.fail(["unclaim", slug, "../c-0001"]).stderr, /c-0001/);
  await Promise.all(records.map(async ({ id }) => {
    const result = await run.background(["unclaim", slug, id, "--json"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).id, id);
  }));
  assert.deepEqual(list(), []);
  assert.equal(run.json(["dashboard", slug]).project.claims, undefined);
  const wholeRepo = run.json(["claim", slug, "--repo", repo, "--note", "整个仓库"]);
  assert.equal(wholeRepo.id, "c-0004");
  assert.equal(wholeRepo.branch, undefined);
});

test("精简上下文在 4096 UTF-8 字节内保留项目记忆、分支指针和占用信息", (context) => {
  const run = fixture(context), slug = "brief-demo", repo = run.repo("workspace-repo"), missing = run.repo("missing-repo");
  assert.equal(spawnSync("git", ["-C", repo, "update-ref", "refs/remotes/origin/main", "HEAD"]).status, 0);
  run.tp(["new", slug, "--name", "交接项目", "--goal", "按分支安排复审", "--repo", repo, "--repo", missing]);
  renameSync(missing, `${missing}-offline`);
  run.tp(["set", slug, "local_test_runtime", "true"]);
  const memory = join(run.root, slug, "agent", "records", "MEMORY.md");
  writeFileSync(memory, "永久约定：先在隔离工作树验证。\n" + `${"继续核对🧪".repeat(48)}\n`.repeat(80));
  const thread = run.json(startArgs(slug, repo, "brief-worker"), { input: "Fixture task." });
  const claim = run.json(["claim", slug, "--repo", repo, "--branch", "external/check", "--note", "终端验收"]);
  const result = run.exec(["context", slug, "--brief"]);
  assert.equal(result.status, 0, result.stderr);
  const brief = result.stdout;
  assert.ok(Buffer.byteLength(brief, "utf8") <= 4096);
  assert.doesNotMatch(brief, /\ufffd/);
  for (const text of ["交接项目", "按分支安排复审", "--root", "永久约定", memory, "PROJECT.md", "tp-host-test",
    "tp claim", "tp unclaim", "tp submit-pr", thread.id, thread.branch, "workspace-repo", claim.id, "external/check", "missing-repo"]) {
    assert.ok(brief.includes(text), `精简上下文包含 ${text}`);
  }
  assert.match(brief, /\bmain@[a-f0-9]+/);
  assert.match(brief, /\borigin\/main@[a-f0-9]+/);
  assert.match(brief, /已省略.*记忆/);
});

test("手工会话复用工作树、测试授权和 Tern 配置选项，默认静默完成", async (context) => {
  const run = fixture(context), slug = "manual-chat", repo = run.repo("fixture-source");
  fakeTern(run);
  run.tp(["new", slug, "--repo", repo]);
  writeJson(join(run.root, "config.json"), { profiles: { triage: { provider: "codex/fixture-model" } } });
  run.tp(["set", slug, "thread_profiles", "codex,triage"]);
  run.tp(["set", slug, "local_test_runtime", "true"]);
  writeFileSync(join(run.root, slug, "agent", "records", "MEMORY.md"), "每次复审先核对提交。\n");
  run.tp(["claim", slug, "--repo", repo, "--branch", "external/check", "--note", "终端验收"]);
  const { coordinator } = run.json(["open", slug, "--frontend", "cli", "--no-ticker"]);
  run.tp(["dispatcher", "start", slug]);
  const dispatcher = await eventually(() => {
    const status = run.json(["dispatcher", "status", slug]);
    return status.state === "idle" && status;
  });
  const chat = run.json(["chat", slug, "--repo", repo, "--frontend", "tern"]);
  assert.equal(chat.title, "手工会话 · fixture-source");
  assert.equal(chat.interactive, true);
  assert.equal(chat.quiet, true);
  assert.equal(chat.role, "researcher");
  assert.equal(chat.profile, "triage");
  assert.equal(chat.kind, "worktree");
  assert.equal(chat.sandbox, "safehouse");
  assert.notEqual(chat.cwd, repo);
  assert.equal(spawnSync("git", ["-C", chat.cwd, "branch", "--show-current"], { encoding: "utf8" }).stdout.trim(), chat.branch);
  assert.ok(chat.view?.block);
  const brief = readFileSync(join(chat.thread_dir, "brief.md"), "utf8");
  for (const text of ["由用户手工驱动", "每次复审先核对提交", "MEMORY.md", "external/check", "tp submit-pr", "tp-host-test"]) assert.ok(brief.includes(text), text);
  const show = () => run.json(["thread", "show", slug, chat.id, "--frontend", "cli"]);
  const ready = await eventually(() => {
    const row = show();
    return row.live.state === "idle" && row;
  });
  const briefTurn = run.json<EventPage>(["thread", "events", slug, chat.id]).events.find(({ message }) => message.method === "session/prompt");
  const prompt = briefTurn?.message.params as { prompt: { text: string }[] } | undefined;
  assert.match(prompt?.prompt[0]?.text ?? "", /等待用户/);
  const view = openView(context, run.root, slug, chat.launch.id);
  const sessionId = ready.live.session;
  assert.equal((await view.load(sessionId)).error, undefined);
  for (const [id, configId, value] of [[3, "model", "another-model"], [4, "reasoning_effort", "high"]] as const) {
    view.send({ id, method: "session/set_config_option", params: { sessionId, configId, value } });
    assert.equal((await view.reply(id)).error, undefined);
  }
  const live = show().live;
  assert.equal(live.session, sessionId);
  assert.equal(live.session_config.model, "another-model");
  assert.equal(live.session_config.thinking, "high");
  for (const [id, text] of [[5, "请检查示例"], [6, "请汇总检查结果"]] as const) {
    view.send({ id, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text }] } });
    assert.equal((await view.reply(id)).error, undefined);
  }
  const dashboard = () => run.json<{ project: DashboardProject }>(["dashboard", slug]).project;
  const row = dashboard().threads.find(({ id }) => id === chat.id);
  assert.ok(row);
  assert.deepEqual([row.interactive, row.repo, row.branch], [true, repo, chat.branch]);
  assert.match(run.tp(["context", slug]), /手工会话[\s\S]*fixture-source[\s\S]*tp-manual-chat/);
  const compact = run.tp(["context", slug, "--brief"]);
  assert.ok(compact.includes(`${chat.id} · 手工会话`) && compact.includes(chat.branch));
  writeFileSync(join(chat.thread_dir, "report.md"), "## Report\n\n手工会话验收完成。\n");
  run.tp(["report", "--thread", `${slug}/${chat.id}`, "--percent", "100", "--activity", "验收完成"]);
  run.tp(["ticker", "tick", slug]);
  assert.deepEqual(run.json(["inbox", "list", slug]), []);
  assert.match(show().report, /手工会话验收完成/);
  assert.ok(dashboard().activity.some(({ id, latest }) => id === chat.id && latest?.kind === "report"));
  for (const launchId of [coordinator.launchId, dispatcher.launch.id]) {
    const events = readEvents(join(run.root, slug, ".state", "runs", launchId, "events.jsonl"));
    assert.ok(events.every(({ message }) => !JSON.stringify(message).includes("[tp inbox]")));
  }
});

test("没有指定仓库时手工会话使用独立目录，允许使用默认档位和显式关闭静默", (context) => {
  const run = fixture(context), slug = "standalone-chat";
  run.tp(["new", slug]);
  writeJson(join(run.root, "config.json"), { profiles: { triage: { provider: "codex/fixture-model" } } });
  run.tp(["set", slug, "thread_profiles", "codex"]);
  const chat = run.json(["chat", slug, "--no-quiet", "--unsandboxed"]);
  assert.deepEqual([chat.title, chat.kind, chat.profile, chat.quiet, chat.unsandboxed], ["手工会话", "tab", "codex", false, true]);
  assert.equal(chat.repo, "");
  assert.equal(chat.branch, "");
  assert.equal(chat.interactive, true);
  assert.ok(existsSync(chat.cwd));
  assert.match(run.fail(["chat", slug, "--profile", "triage"]).stderr, /not allowed/);
  const next = run.json(["chat", slug, "--profile", "codex", "--title", "继续调研"]);
  assert.equal(next.title, "继续调研");
  assert.notEqual(next.id, chat.id);
  assert.notEqual(next.cwd, chat.cwd);
});

test("外部 PR 校验交接，优先唤醒后台调度员，停用时由前台协调者接收", async (context) => {
  const run = fixture(context), slug = "external-pr";
  run.tp(["new", slug]);
  const url = "https://github.com/Example/repo-name/pull/17";
  for (const bad of ["http://github.com/Example/repo-name/pull/17", url + "?a=1", url.replace("/pull/", "/issues/"),
    url.replace("github.com", "github.com.invalid"), url.replace("/17", "/0")]) {
    assert.match(run.fail(["submit-pr", slug, bad]).stderr, /https:\/\/github\.com/);
  }
  assert.match(run.fail(["submit-pr", slug, url, "--author-family", "other"]).stderr, /codex.*claude.*gemini/);
  assert.deepEqual(run.json(["inbox", "list", slug]), []);

  const { coordinator } = run.json(["open", slug, "--frontend", "cli", "--no-ticker"]);
  const { launch: dispatcher } = run.json(["dispatcher", "start", slug]);
  const receipt = run.json(["submit-pr", slug, url, "--note", "复核回退步骤", "--author-family", "claude"]);
  const [item] = run.json(["inbox", "list", slug]);
  assert.equal(item.id, receipt.id);
  assert.deepEqual([item.kind, item.subject, item.event], ["external-pr", "Example/repo-name#17", "submitted for review"]);
  for (const expected of [url, "author-family: claude", "复核回退步骤"]) assert.ok(item.body.includes(expected));
  for (let i = 1; i <= 6; i++) writeInbox(Project.open(run.root, slug), "routine", `sample-${i}`, "due", "Fixture routine");

  const nudges = (launch: string) => readEvents(join(run.root, slug, ".state", "runs", launch, "events.jsonl"))
    .filter(({ direction, message }) => direction === "out" && message.method === "session/prompt")
    .flatMap(({ message }) => (message.params as { prompt: { text?: string }[] }).prompt.flatMap(({ text }) => text?.startsWith("[tp inbox]") ? [text] : []));
  const tick = () => run.tp(["ticker", "tick", slug]);
  await eventually(() => { tick(); return nudges(dispatcher.id).length; });
  assert.match(nudges(dispatcher.id)[0], /^\[tp inbox\] example-repo-name-17 submitted for review/);
  assert.doesNotMatch(nudges(dispatcher.id)[0], /复核回退步骤/);
  assert.deepEqual(nudges(coordinator.launchId), []);
  await eventually(() => run.json(["dispatcher", "status", slug]).state === "idle");
  tick();
  assert.equal(nudges(dispatcher.id).length, 1);

  run.tp(["dispatcher", "stop", slug]);
  const nextUrl = url.replace("/17", "/18");
  run.tp(["submit-pr", slug, nextUrl]);
  const next = run.json<{ inbox: InboxItem[] }>(["context", slug]).inbox.find(({ subject }) => subject === "Example/repo-name#18");
  assert.ok(next);
  assert.ok(next.body.includes(nextUrl));
  assert.doesNotMatch(next.body, /author-family/);
  await eventually(() => { tick(); return nudges(coordinator.launchId).length; });
  assert.match(nudges(coordinator.launchId)[0], /example-repo-name-18 submitted for review/);
  assert.doesNotMatch(nudges(coordinator.launchId)[0], /example-repo-name-17/);
  tick();
  assert.equal(nudges(coordinator.launchId).length, 1);
});
