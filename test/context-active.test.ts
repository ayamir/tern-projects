// tp context --active: the standing roles' refresh view folds the resolved history and nothing else.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as activity from "../src/core/activity.ts";
import { write as writeInbox } from "../src/core/inbox.ts";
import { quote, writeJson } from "../src/core/lib.ts";
import { Project, prefix } from "../src/core/project.ts";
import { load } from "../src/core/thread.ts";
import { readEvents } from "../src/runtime/acp-client.ts";
import { base, eventually, fixture } from "./fixtures/runs.ts";

const slug = "demo";

function demo(context: TestContext, resolved: number) {
  const run = fixture(context);
  run.tp(["init", slug, "--name", "Demo", "--goal", "演示目标", "--repo", run.repo("app")]);
  const project = Project.open(run.root, slug);
  let count = 0;
  const thread = (title: string, fields: object) => {
    const id = `t-${String(++count).padStart(4, "0")}`, thread_dir = project.path("threads", id);
    mkdirSync(thread_dir);
    writeJson(project.path("threads", `${id}.json`), { id, title, status: "open", kind: "tab", profile: "codex", cwd: thread_dir, thread_dir, launch: null, ...fields });
    writeFileSync(project.path("threads", `${id}.md`), `## Report\n\n${title}\n\n## Next\n\n- ${title}的下一步\n`);
    return id;
  };
  for (let i = 1; i <= resolved; i++) thread(`历史任务 ${i}`, { status: "resolved" });
  const waiting = thread("等待答复", { status: "failed", error: "需要处理" });
  thread("待审任务", { report_hash: "new" });
  thread("待合并任务", { report_hash: "new", pr: "https://github.com/fixtures/app/pull/1", pr_state: "OPEN", pr_review: "APPROVED" });
  thread("进行中任务", { status: "starting" });
  thread("空闲任务", { report_hash: "old", acked_report_hash: "old" });
  thread("推迟任务", { status: "deferred", research: { github: "https://github.com/fixtures/app/issues/2", baseline: "abc123" } });
  activity.note(project, load(project, waiting), "question", "是否扩大范围？");
  run.tp(["gate", "add", slug, "--kind", "decision", "--title", "选择范围", "--summary", "确认范围。"]);
  run.tp(["claim", slug, "--repo", "app", "--note", "手工占用"]);
  // Board headings inside the user's own text must survive: sections are chosen by structure.
  writeFileSync(project.path("memory", "MEMORY.md"), "记忆内容\n\n## Resolved\n\n- 记忆里的同名标题\n");
  writeFileSync(project.path("TASKS.md"), "# Tasks\n\n- [ ] 未完成事项\n");
  writeFileSync(project.path("routines", "sync.md"), "+++\nschedule = \"every 1h\"\n+++\n\nCheck.\n");
  writeInbox(project, "routine", "sync", "due", "历史之后的通知", "通知正文");
  return { run, project };
}

test("--active 只把结案历史折叠为一行，其余内容与全量输出逐字一致", (context) => {
  const { run, project } = demo(context, 52);
  const full = run.tp(["context", slug]), active = run.tp(["context", slug, "--active"]);
  const command = prefix(project.root);
  const start = full.lastIndexOf("\n## Resolved\n"), end = full.indexOf("\n\n## Inbox", start);
  assert.equal(full.slice(start, end).match(/^- t-\d+ 历史任务/gm)?.length, 52);
  const folded = `\n## Resolved\n- 已结案 52 条，已折叠。全量：\`${command} context ${slug}\`；单条：\`${command} thread show ${slug} <id>\``;
  assert.equal(active, full.slice(0, start) + folded + full.slice(end));
  assert.doesNotMatch(active, /历史任务/);
  for (const text of ["Goal: 演示目标", "## Pending Gates", "选择范围", "手工占用", "## Profiles", "## Agent files", "## Instructions", "## Memory",
    "记忆里的同名标题", "## Tasks", "未完成事项", "## Waiting on you", "需要处理", "## Ready for review", "待审任务", "## Landing", "待合并任务",
    "## Working", "进行中任务", "## Idle", "空闲任务的下一步", "## Deferred", "推迟任务", "## Inbox", "历史之后的通知", "通知正文",
    "## Project activity", "Pending decision: 是否扩大范围？", "## Routines", "- sync"]) assert.ok(active.includes(text), text);
});

test("--active 在没有结案历史时说明为空", (context) => {
  const { run } = demo(context, 0);
  const full = run.tp(["context", slug]), active = run.tp(["context", slug, "--active"]);
  assert.equal(active.replace("\n\n## Resolved\n- 无已结案历史", ""), full);
  assert.notEqual(active, full);
});

test("--active 可在项目目录内省略 slug，拒绝与 --brief、--json 同用，且不影响其他视图", (context) => {
  const { run, project } = demo(context, 2);
  assert.equal(run.tp(["context", "--active"], { cwd: project.dir }), run.tp(["context", slug, "--active"]));
  for (const other of ["--brief", "--json"]) assert.match(run.fail(["context", slug, "--active", other]).stderr, /^--active 不能与 --brief 或 --json 同时使用$/m);
  for (const args of [["context", slug], ["board", slug]]) assert.match(run.tp(args), /- t-0001 历史任务 1 [\s\S]*- t-0002 历史任务 2 /);
  assert.equal(run.json(["context", slug]).threads.filter(({ group }: { group: string }) => group === "resolved").length, 2);
  assert.doesNotMatch(run.tp(["context", slug, "--brief"]), /已折叠/);
});

test("协调者和调度员的提示词用 --active 刷新，并说明如何查历史", () => {
  const line = (name: string, number: number) => readFileSync(join(base, "prompts", name), "utf8").split("\n")[number - 1];
  assert.match(line("COORDINATOR.md", 5), /`tp context --active`.*`tp context <slug>`.*`tp thread show <slug> <id>`/);
  assert.match(line("DISPATCHER.md", 3), /`tp context <slug> --active`.*`tp context <slug>`.*`tp thread show <slug> <id>`/);
});

test("tp init 生成的 AGENTS.md 用 --active 刷新，命令在项目目录内可直接执行", (context) => {
  const { run, project } = demo(context, 2);
  const [, refresh] = readFileSync(project.path("AGENTS.md"), "utf8").match(/Start each turn with `([^`]+)`/)!;
  assert.equal(refresh, `${prefix(run.root)} context ${slug} --active`);
  // The launcher asks mise for Node; answer with the Node running this test.
  writeFileSync(join(run.tools, "mise"), `#!/bin/sh\nprintf '%s\\n' ${quote(process.execPath)}\n`, { mode: 0o755 });
  const result = spawnSync("/bin/sh", ["-c", refresh], { cwd: project.dir, env: run.env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\n## Resolved\n- 已结案 2 条，已折叠。/);
});

test("协调者和调度员启动时收到的首条提示用 --active 刷新", async (context) => {
  const run = fixture(context);
  run.tp(["init", slug]);
  const { coordinator } = run.json(["open", slug, "--frontend", "cli", "--no-ticker"]);
  const dispatcher = run.json(["dispatcher", "start", slug]);
  const refresh = `Run ${prefix(run.root)} context ${slug} --active and follow`;
  for (const [id, expected] of [[coordinator.launchId, refresh.replace("Run", "run")], [dispatcher.launch.id, refresh]]) {
    const first = await eventually(() => readEvents(join(run.root, slug, ".state", "runs", id, "events.jsonl")).find(({ message }) => message.method === "session/prompt"));
    assert.ok(JSON.stringify(first.message.params).includes(expected), expected);
  }
});
