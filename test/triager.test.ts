import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { namedProfile, readProfiles } from "../orchestrator/config.ts";
import type { DashboardProject } from "../orchestrator/dashboard.ts";
import type { InboxItem } from "../orchestrator/inbox.ts";
import { writeJson } from "../orchestrator/lib.ts";
import { Project } from "../orchestrator/project.ts";
import { boardGroup, type ThreadRow } from "../orchestrator/thread-records.ts";
import { threadRole } from "../orchestrator/thread-role.ts";
import { tabTitle } from "../orchestrator/tern.ts";
import { tick } from "../orchestrator/ticker.ts";
import type { ThreadRecord } from "../orchestrator/types.ts";
import { checkGovernance } from "../orchestrator/watcher/governance.ts";
import { eventually, fixture, startArgs } from "./fixtures/runs.ts";

const reviewUrl = "https://github.com/example/product/pull/7";

test("Triager 继承数据根的默认档位，支持同名覆写", (context) => {
  const run = fixture(context);
  mkdirSync(run.root);
  const config = join(run.root, "config.json");
  const triager = () => namedProfile(readProfiles(run.root).profiles, "Triager");

  assert.equal(triager().provider, "codex");
  assert.equal(triager().description, "常驻 Bug 排查与根因定位 (Triager)");
  const defaults = { thread_profile: "worker" };
  const profiles = { worker: { provider: "codex/gpt-6.2-sol", thinking: "high", mode: "plan" } };
  writeJson(config, { defaults, profiles });
  const inherited = triager();
  assert.deepEqual([inherited.provider, inherited.model, inherited.thinking, inherited.mode], ["codex/gpt-6.2-sol", "gpt-6.2-sol", "high", "plan"]);

  writeJson(config, { defaults, profiles: { ...profiles, Triager: { thinking: "medium" } } });
  assert.deepEqual([triager().provider, triager().thinking, triager().description], [inherited.provider, "medium", inherited.description]);

  writeJson(config, { defaults, profiles: { ...profiles, Triager: {
    provider: "claude/claude-sonnet-5-5", thinking: "low", description: "快速排查",
  } } });
  const overridden = triager();
  assert.deepEqual([overridden.provider, overridden.thinking, overridden.description, overridden.mode, overridden.quota_provider],
    ["claude/claude-sonnet-5-5", "low", "快速排查", undefined, "claude"]);

  writeJson(config, { defaults: { thread_profile: "Triager" } });
  assert.equal(triager().provider, "codex");
  for (const name of ["codex", "claude", "antigravity"]) {
    writeJson(config, { profiles: { [name]: { provider: "codex" } } });
    assert.throws(triager, /is a built-in profile/);
  }
});

test("Watcher B2 接受 Triager 客户端默认模型，仍检查显式模型路由", (context) => {
  const run = fixture(context), slug = "triage";
  run.tp(["new", slug]);
  run.tp(["set", slug, "thread_profiles", "Triager"]);
  const project = Project.open(run.root, slug);
  const alerts = () => checkGovernance(project).filter(({ rule, detail }) => rule === "B2" && detail.includes("Triager"));
  assert.deepEqual(alerts(), []);

  const config = join(run.root, "config.json");
  writeJson(config, { profiles: { Triager: { provider: "claude/claude-sonnet-5-5" } } });
  assert.deepEqual(alerts(), []);
  writeJson(config, { profiles: { Triager: { provider: "claude/unknown-model" } } });
  assert.deepEqual(alerts().map(({ title }) => title), ["档位的模型未登记路由"]);
});

test("线程角色从 triage 或 triager 前缀推导，显式角色优先", () => {
  for (const profile of ["Triager", "triager", "triager-gpt", "triage", "TRIAGE-Codex"]) {
    assert.equal(threadRole({ profile }), "triager", profile);
  }
  assert.equal(threadRole({ profile: "triagerish" }), "worker");
  assert.equal(threadRole({ profile: "Triager", role: "researcher" }), "researcher");
  assert.equal(threadRole({ profile: "reviewer-gpt", role: "triager", reviews: reviewUrl }), "triager");
});

test("常驻 Triager 交付报告后归入 idle，只有开着自己的 PR 才进复审与合并分组", () => {
  const thread = { id: "t-0001", title: "排查", status: "open", role: "triager", report_hash: "new", acked_report_hash: "old" } as ThreadRecord;
  const group = (patch: Partial<ThreadRecord> = {}, state = "idle", activity = "Done") =>
    boardGroup({ ...thread, ...patch }, { state }, { percent: 100, activity, at: "" });
  for (const state of ["idle", "exited", "gone"]) assert.equal(group({}, state), "idle", state);
  assert.equal(group({ role: undefined, profile: "Triager" }), "idle", "旧记录按档位推导角色");
  assert.equal(group({ pr_state: "MERGED" }), "idle");
  assert.equal(group({ pr_state: "OPEN" }), "ready-for-review");
  assert.equal(group({ pr_state: "OPEN", acked_report_hash: "new" }), "ready-for-review");
  assert.equal(group({ pr_state: "OPEN", pr_review: "APPROVED" }), "landing");
  for (const state of ["starting", "working"]) assert.equal(group({}, state), "working", state);
  for (const state of ["blocked", "error", "unknown", "uncertain"]) assert.equal(group({}, state), "waiting-on-you", state);
  assert.equal(group({}, "idle", "Waiting for you"), "waiting-on-you");
  assert.equal(group({ role: "worker" }), "ready-for-review", "其他角色仍待复审");
});

test("关闭静默的 Triager 归入 idle 后仍发完工提醒", async (context) => {
  const run = fixture(context), slug = "triage";
  run.tp(["new", slug]);
  const { id } = run.json<ThreadRecord>(["thread", "start", slug, "--title", "诊断", "--task-file", "-", "--frontend", "cli",
    "--role", "triager", "--no-quiet"], { input: "Fixture task." });
  const show = () => run.json<ThreadRow & { report: string }>(["thread", "show", slug, id, "--frontend", "cli"]);
  await eventually(() => {
    const row = show();
    return row.live.state === "idle" && /Approved in fixture/.test(row.report);
  });
  run.tp(["report", "--thread", `${slug}/${id}`, "--percent", "100", "--activity", "Done"]);
  run.tp(["ticker", "tick", slug]);
  assert.equal(show().group, "idle");
  const completions = run.json<InboxItem[]>(["inbox", "list", slug]).filter(({ kind }) => kind === "thread-completion");
  assert.deepEqual(completions.map(({ subject }) => subject), [id]);
});

for (const profile of ["triage", "Triager"]) {
  test(`PR 复审使用 ${profile} 档位时保持 Reviewer 和默认通知`, (context) => {
    const run = fixture(context), slug = "triager-review";
    run.tp(["new", slug]);
    writeJson(join(run.root, "config.json"), { profiles: { triage: { provider: "codex" } } });
    const started = run.json<ThreadRecord>([
      "thread", "start", slug, "--title", "复审", "--task-file", "-", "--frontend", "cli",
      "--profile", profile, "--reviews", reviewUrl,
    ], { input: "Fixture review." });
    assert.deepEqual([started.role, started.quiet], ["reviewer", false]);
  });
}

test("PR 复审的旧线程记录没有显式角色时在看板仍显示为 Reviewer", (context) => {
  const run = fixture(context), slug = "triager-review", id = "t-0001";
  run.tp(["new", slug]);
  const project = Project.open(run.root, slug);
  writeJson(project.path("threads", `${id}.json`), {
    id, title: "旧复审", status: "open", kind: "tab", profile: "triage", launch: null,
    cwd: project.dir, thread_dir: project.agentPath("threads", id),
    reviewed_pr: { url: reviewUrl, state: "OPEN", merged_at: "" },
  } satisfies Partial<ThreadRecord>);

  const { project: { threads } } = run.json<{ project: DashboardProject }>(["dashboard", slug]);
  assert.deepEqual(threads.map(({ id, role, reviewedPr }) => [id, role, reviewedPr?.url]), [[id, "reviewer", reviewUrl]]);
});

test("新建 Triager 默认静默，可以显式关闭并正确识别派工重试", (context) => {
  const run = fixture(context), slug = "triage";
  run.tp(["new", slug]);
  const args = ["thread", "start", slug, "--title", "诊断", "--task-file", "-", "--frontend", "cli"];
  const input = { input: "Fixture task." };
  const start = (...flags: string[]) => run.json<ThreadRecord>([...args, ...flags], input);
  const explicit = start("--role", "triager", "--request-id", "silent");
  assert.deepEqual([explicit.role, explicit.quiet], ["triager", true]);
  assert.equal(start("--role", "triager", "--request-id", "silent").id, explicit.id);
  assert.match(run.fail([...args, "--role", "triager", "--request-id", "silent", "--no-quiet"], input).stderr, /different inputs/);
  assert.match(readFileSync(join(explicit.thread_dir, "brief.md"), "utf8"), /skill\/TRIAGER\.md/);

  const loud = start("--role", "triager", "--no-quiet");
  assert.deepEqual([loud.role, loud.quiet], ["triager", false]);
  const inferred = start("--profile", "Triager");
  assert.deepEqual([inferred.role, inferred.quiet], ["triager", true]);
});

test("thread restart --role 可将旧排查线程迁移到 Triager，保留会话与工作树", async (context) => {
  const run = fixture(context), slug = "triage", repo = run.repo("source");
  run.tp(["new", slug, "--repo", repo]);
  writeJson(join(run.root, "config.json"), { profiles: { triage: { provider: "codex" } } });
  const started = run.json<ThreadRecord>([...startArgs(slug, repo, "legacy"), "--profile", "triage", "--role", "researcher"], { input: "Fixture task." });
  const show = () => run.json<ThreadRow>(["thread", "show", slug, started.id, "--frontend", "cli"]);
  const idle = () => eventually(() => { const row = show(); return row.live.state === "idle" && row; });
  const original = await idle();
  const restart = ["thread", "restart", slug, started.id, "--frontend", "cli", "--role"];
  assert.match(run.fail([...restart, "unknown"]).stderr, /--role takes/);
  assert.deepEqual([show().role, show().launch?.id], ["researcher", original.launch?.id]);

  run.tp([...restart, "triager", "--profile", "Triager"]);
  const migrated = await idle();
  assert.ok(original.live.session);
  assert.deepEqual([migrated.role, migrated.profile, migrated.quiet], ["triager", "Triager", false]);
  assert.deepEqual([migrated.id, migrated.cwd, migrated.branch, migrated.live.session], [original.id, original.cwd, original.branch, original.live.session]);
  assert.match(readFileSync(join(migrated.thread_dir, "brief.md"), "utf8"), /skill\/TRIAGER\.md/);

  run.tp([...restart, "worker"]);
  const worker = await idle();
  assert.deepEqual([worker.role, worker.profile, worker.live.session], ["worker", "Triager", original.live.session]);
});

test("ticker 保留达到自动结案期限的 Triager，手动结案归入 Triage", async (context) => {
  const run = fixture(context), slug = "triage";
  run.tp(["new", slug]);
  run.tp(["set", slug, "auto_resolve_days", "1"]);
  writeJson(join(run.root, "config.json"), { profiles: { triage: { provider: "codex" } } });
  const project = Project.open(run.root, slug);
  const start = async (title: string, ...flags: string[]) => {
    const thread = run.json<ThreadRecord>(["thread", "start", slug, "--title", title, "--task-file", "-", "--frontend", "cli", ...flags], { input: "Fixture task." });
    await eventually(() => {
      const row = run.json<ThreadRow & { report: string }>(["thread", "show", slug, thread.id, "--frontend", "cli"]);
      return row.live.state === "idle" && /Approved in fixture/.test(row.report);
    });
    return thread;
  };
  const triager = await start("常驻排查", "--profile", "triage");
  const worker = await start("普通任务");
  tick(project);
  for (const { id } of [triager, worker]) run.tp(["thread", "ack", slug, id]);
  const started = new Date().toISOString();
  tick(project, { at: Date.parse(started) + 2 * 86_400_000, started });
  const show = (id: string) => run.json<ThreadRow>(["thread", "show", slug, id, "--frontend", "cli"]);
  assert.equal(show(worker.id).status, "resolved");
  assert.equal(show(triager.id).status, "open");

  writeFileSync(join(triager.thread_dir, "library", "evidence.txt"), "排查证据\n");
  run.tp(["thread", "resolve", slug, triager.id, "--frontend", "cli"]);
  assert.equal(readFileSync(project.path("library", "Triage", triager.id, "evidence.txt"), "utf8"), "排查证据\n");
});

test("Tern 标签页名称：Coordinator/Dispatcher/Triager 使用简短角色名，普通线程保留线程号", (context) => {
  const run = fixture(context), slug = "short-tabs";
  run.tp(["new", slug, "--name", "Chipos Fullstack"]);
  const project = Project.open(run.root, slug);
  writeJson(project.path("threads", "t-0001.json"), { id: "t-0001", title: "常驻排查", role: "triager", status: "open" });
  writeJson(project.path("threads", "t-0002.json"), { id: "t-0002", title: "普通实施", role: "worker", status: "open" });
  const target = (owner: Parameters<typeof tabTitle>[1]["owner"]) => ({ root: run.root, project: slug, owner, launchId: "launch-1" });

  assert.equal(tabTitle(project, target({ kind: "coordinator" }), { title: "Chipos Fullstack · coordinator" }), "Coordinator");
  assert.equal(tabTitle(project, target({ kind: "dispatcher" }), { title: "Chipos Fullstack · dispatcher" }), "Dispatcher");
  assert.equal(tabTitle(project, target({ kind: "thread", id: "t-0001" }), { title: "t-0001" }), "Triager");
  assert.equal(tabTitle(project, target({ kind: "thread", id: "t-0002" }), { title: "t-0002" }), "t-0002");
});
