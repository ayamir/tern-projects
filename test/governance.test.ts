import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { Project } from "../orchestrator/project.ts";
import { runDaemon } from "../orchestrator/watcher/daemon.ts";
import { diagnoseNotifications } from "../orchestrator/watcher/notify/index.ts";
import { eventually, fixture } from "./fixtures/runs.ts";

type Alert = { id: string; rule: string; severity: string; title: string; detail: string; path: string; prompt: string };
const slug = "governance";
const rules = ["B1", "B2", "B3", "B4", "B5"];

function projectFixture(t: Parameters<typeof fixture>[0]) {
  const s = fixture(t);
  writeFileSync(join(s.tools, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const repo = s.repo("app"), dependency = s.repo("dependency");
  s.tp(["new", slug]);
  const dir = join(s.root, slug), records = join("agent", "records");
  const files = {
    project: "PROJECT.md", tasks: join(records, "TASKS.md"), memory: join(records, "MEMORY.md"),
    rules: join(records, "memory", "rules.md"), archive: join(records, "memory", "archive-2025.md"),
    brief: "scratch/briefs/current.md", common: "scratch/arch-rootcause/common-rules.md",
  };
  mkdirSync(join(dir, "scratch", "briefs"), { recursive: true });
  mkdirSync(join(dir, "scratch", "arch-rootcause"), { recursive: true });
  const write = (file: string, data: string) => writeFileSync(join(dir, file), data);
  const configure = () => writeFileSync(join(s.root, "config.json"), JSON.stringify({
    profiles: {
      "worker-steady": { provider: "codex/gpt-6.2-sol" },
      "coord-steady": { provider: "claude/claude-opus-5-5" },
      "third-party": { provider: "antigravity/claude-opus-5-5", quota_model: "claude-opus-5-5" },
      "gemini-profile": { provider: "antigravity/gemini-helium" },
      "route-missing": { provider: "codex/gpt-unlisted" },
      "pool-missing": { provider: "antigravity/gemini-helium", quota_model: "not-a-pool" },
    },
    defaults: { coordinator_profile: "coord-steady", thread_profile: "worker-steady" },
  }));
  configure();
  const settings = (broken = false, thresholds = "") => write(files.project, `+++
name = "治理验收"
coordinator_profile = "coord-steady"
thread_profile = "${broken ? "missing-default" : "worker-steady"}"
coordinator_profiles = ["coord-steady", "third-party"${broken ? ', "route-missing"' : ""}]
thread_profiles = ["worker-steady", "gemini-profile"${broken ? ', "pool-missing", "missing-enabled"' : ""}]
ide_test_runtime = true
${thresholds}
[[repos]]
id = "app"
path = ${JSON.stringify(repo)}
[[repos]]
id = "dependency"
path = ${JSON.stringify(broken ? join(s.temp, "missing-repository") : dependency)}
[[resources]]
id = "source"
kind = "git-objects-read"
repo = "dependency"
${broken ? '[[resources]]\nid = "orphan"\nkind = "git-checkout-read"\nrepo = "missing-id"\n' : ""}
[[workflows]]
id = "bound"
capability = "ide-test"
repo = "app"
inputs = ["${broken ? "missing-input" : "source"}"]
+++
# 项目说明

[规则](agent/records/memory/rules.md)
`);
  const alertList = () => s.json<{ project: { governanceAlerts: Alert[] } }>(["dashboard", slug]).project.governanceAlerts;
  return { ...s, dir, files, write, configure, settings, alertList };
}

test("B1–B5 在 Watcher 停机时仍由 dashboard 和 doctor 检出，修复后清零", t => {
  const s = projectFixture(t), { files, write } = s;
  s.settings(true);
  for (const [id, status] of [["t-0001", "resolved"], ["t-0002", "open"]]) {
    write(`threads/${id}.json`, JSON.stringify({ id, status, kind: "tab", title: id }));
  }
  write(files.tasks, [
    "- [ ] 已结案 · t-0001", "- [ ] 找不到 · t-9999", "- [ ] 正常 · t-0002",
    "- [x] 已处理 · t-9998", "- [ ] 提及但未绑定 t-9997", "x".repeat(8192),
  ].join("\n"));
  write(files.memory, "记".repeat(1025));
  write(files.rules, [
    "[失效](missing%20rule.md#step)", "[绝对](<" + join(s.dir, "missing absolute.md") + ">)",
    "[引用][gone]", "[gone]: gone.md \"说明\"", "Profile `retired-agent`", "`worker-retired`",
    "--profile retired-cli", 'thread_profiles = ["retired-list"]', "保留 `worker-steady` 和普通的 `overview`",
    "命令示例 `tp thread start demo --profile NAME`",
    "[远程](https://example.invalid/remote.md) [页内](#part) [资源](image.png)",
    "`[示范](example.md)`", "x".repeat(10240),
    "历史归档", "--------", "### 2025", "Profile `retired-history` 与 [旧规则](history.md)",
  ].join("\n"));
  write(files.archive, "[忽略](missing.md) Profile `retired-archive`\n" + "x".repeat(10241));
  write(files.brief, "[现行](../../agent/records/memory/rules.md)");
  write(files.common, "x".repeat(10240));

  assert.equal(s.json(["watcher", "status"]).status, "not_running");
  const alerts = s.alertList();
  assert.ok(Array.isArray(alerts), "dashboard should expose the governance alerts without a watcher");
  assert.deepEqual([...new Set(alerts.map(alert => alert.rule))].sort(), rules);
  assert.equal(new Set(alerts.map(alert => alert.id)).size, alerts.length);
  assert.deepEqual(s.alertList(), alerts);
  const index = s.json<{ projects: { governanceAlerts: Alert[] }[] }>(["dashboard"]);
  assert.deepEqual(index.projects[0].governanceAlerts, alerts);
  for (const [rule, expected] of [
    ["B1", ["missing-repository", "missing-id", "missing-input"]],
    ["B2", ["route-missing", "pool-missing", "missing-default", "missing-enabled"]],
    ["B3", ["t-0001", "t-9999"]],
    ["B4", ["missing rule.md", "missing absolute.md", "gone.md", "retired-agent", "worker-retired", "retired-cli", "retired-list"]],
    ["B5", [files.memory, files.tasks, files.rules]],
  ] as const) {
    const group = alerts.filter(alert => alert.rule === rule);
    assert.equal(group.length, expected.length, JSON.stringify(group));
    for (const part of expected) assert.ok(group.some(({ detail, path }) => detail.includes(part) || path.includes(part)), `${rule} missing ${part}`);
  }
  for (const alert of alerts) {
    assert.equal(alert.severity, "warning");
    for (const part of [alert.rule, alert.path, alert.detail]) assert.ok(alert.prompt.includes(part), alert.prompt);
  }
  // The hand-edited default is also a worker check failure. The governance section contains
  // every drift even when another doctor check returns a nonzero status.
  const doctor = s.exec(["doctor", slug]).stdout;
  for (const { rule, title, path } of alerts) assert.ok(doctor.includes(rule) && doctor.includes(title) && doctor.includes(path), title);
  assert.equal(existsSync(join(s.root, ".watcher")), false);
  assert.equal(existsSync(join(s.dir, ".state", "coordinator.json")), false);

  s.settings();
  write(files.tasks, "- [x] 已结案 · t-0001\n- [ ] 正常 · t-0002");
  write(files.memory, "记".repeat(1024));
  write(files.rules, "# 规则\n[任务](../TASKS.md)\nProfile `worker-steady`");
  assert.deepEqual(s.alertList(), []);
  assert.match(s.tp(["doctor", slug]), /治理告警.*0/);
});

test("B5 按 UTF-8 字节应用三个项目阈值，略过 archive 文件", t => {
  const s = projectFixture(t), { files, write } = s;
  s.settings(false, "governance_memory_bytes = 6\ngovernance_tasks_bytes = 9\ngovernance_rules_bytes = 12");
  write(files.memory, "中文！");
  write(files.tasks, "x".repeat(10));
  write(files.common, "x".repeat(13));
  write(files.brief, "x".repeat(13));
  write(files.rules, "x".repeat(12));
  write(files.archive, "x".repeat(10241));
  const sizeAlerts = () => s.alertList().filter(({ rule }) => rule === "B5");
  assert.deepEqual(sizeAlerts().map(({ path }) => path).sort(), [files.memory, files.tasks, files.common, files.brief].sort());
  const ids = Object.fromEntries(sizeAlerts().map(({ path, id }) => [path, id]));
  write(files.memory, "中文字！");
  assert.equal(sizeAlerts().find(({ path }) => path === files.memory)?.id, ids[files.memory]);
  write(files.memory, "中文");
  write(files.tasks, "x".repeat(9));
  write(files.common, "x".repeat(12));
  write(files.brief, "x".repeat(12));
  assert.deepEqual(sizeAlerts(), []);
});

test("B1 复用启动授权预检，档位配置损坏时仍检查项目与文档", t => {
  const s = projectFixture(t), { files, write } = s;
  s.settings();
  write(files.rules, "# Rules");
  const registration = readFileSync(join(s.dir, files.project), "utf8");
  write(files.project, registration.replace("\n+++\n", [
    "", '[[workflows]]', 'id = "competing"', 'capability = "ide-test"', 'repo = "app"', 'inputs = ["source"]', "+++", "",
  ].join("\n")));
  assert.deepEqual(s.alertList().map(({ rule, detail }) => [rule, detail]), [
    ["B1", "ide_test_runtime: workflows bound, competing all apply to " + join(s.temp, "app")],
  ]);

  writeFileSync(join(s.root, "config.json"), '{"defaults":{"thread_profile":"unregistered-default"}}');
  write(files.rules, "[Missing](missing.md)");
  assert.deepEqual([...new Set(s.alertList().map(({ rule }) => rule))], ["B1", "B2", "B4"]);
  const doctor = s.exec(["doctor", slug]);
  assert.match(doctor.stdout, /治理告警 · 3 条/);
  assert.match(doctor.stdout, /B2.*unregistered-default/);
});

test("Watcher 周期同步 B1–B5，Inbox、飞书队列和协调者均零打扰", async t => {
  const s = projectFixture(t), { files, write } = s;
  write(files.rules, "# Rules");
  const opened = s.json(["open", slug, "--frontend", "cli", "--coordinator-only", "--no-ticker"]);
  const transcript = () => s.json(["view", "snapshot", slug, "coordinator"]);
  const input = s.exec(["coordinator", "prompt", slug, "--text", "fixture before audit"]);
  assert.equal(input.status, 0, input.stderr);
  const runDir = join(s.dir, ".state", "runs", opened.coordinator.launchId);
  const sent = await eventually(() => {
    if (transcript().state !== "idle") return;
    const files = readdirSync(join(runDir, "sent")).sort();
    if (files.some(file => readFileSync(join(runDir, "sent", file), "utf8").includes("fixture before audit"))) return files;
  });

  let cards = 0;
  const receiver = createServer((_request, response) => { cards++; response.end('{"code":0}'); });
  await new Promise<void>(resolve => receiver.listen(0, "127.0.0.1", resolve));
  t.after(() => receiver.close());
  const address = receiver.address();
  assert.ok(address && typeof address !== "string");
  const watcher = join(s.root, ".watcher"), webhook = join(watcher, "fixture-webhook");
  mkdirSync(watcher, { mode: 0o700 });
  writeFileSync(webhook, `http://127.0.0.1:${address.port}/fixture`, { mode: 0o600 });
  writeFileSync(join(watcher, "config.json"), JSON.stringify({
    version: 1, projects: { [slug]: { inbox: true, lark: { group: "fixture", file: webhook } } },
  }), { mode: 0o600 });
  s.settings(true);
  write(files.tasks, "- [ ] 缺失 · t-9999\n" + "x".repeat(8192));
  write(files.rules, "[失效](missing.md)");
  const result = () => JSON.parse(readFileSync(join(watcher, slug, "governance.json"), "utf8"));
  const project = Project.open(s.root, slug);
  const before = diagnoseNotifications(project);

  assert.equal(await runDaemon({ root: s.root, projects: [slug], once: true, expectTicker: false }), 0);
  const alerts = s.alertList();
  assert.deepEqual([...new Set(alerts.map(alert => alert.rule))].sort(), rules);
  assert.deepEqual(result().alerts, alerts);
  assert.deepEqual(diagnoseNotifications(project), before);
  assert.equal(cards, 0);
  assert.deepEqual(readdirSync(join(s.dir, "inbox")), ["done"]);
  assert.deepEqual(readdirSync(join(runDir, "sent")).sort(), sent);
  for (const folder of ["queue", "claimed"]) assert.deepEqual(readdirSync(join(runDir, folder)), []);
  assert.equal(transcript().launchId, opened.coordinator.launchId);
  assert.doesNotMatch(s.tp(["watcher", "status", "--project", slug]), /治理告警|B[1-5]/);

  s.settings();
  write(files.tasks, "# Tasks");
  write(files.rules, "# Rules");
  assert.equal(await runDaemon({ root: s.root, projects: [slug], once: true, expectTicker: false }), 0);
  assert.deepEqual(result().alerts, []);
  assert.deepEqual(s.alertList(), []);
});

test("CLI 仅拉起协调者，等待就绪后可接收单条和批量治理提示", async t => {
  const s = projectFixture(t), { files, write } = s;
  write(files.tasks, "- [ ] Missing · t-9001");
  write(files.rules, "[Broken](missing.md)");
  const snapshot = () => s.json(["view", "snapshot", slug, "coordinator"]);
  assert.equal(snapshot().state, "unstarted");
  const { coordinator, threads } = s.json(["open", slug, "--coordinator-only", "--frontend", "cli", "--no-ticker"]);
  assert.ok(["idle", "working"].includes(coordinator.state));
  assert.deepEqual(threads, []);
  assert.equal(existsSync(join(s.root, ".ticker.json")), false);
  const alerts = s.alertList().filter(({ rule }) => rule === "B3" || rule === "B4");
  assert.deepEqual(alerts.map(({ rule }) => rule), ["B3", "B4"]);
  const sent = join(s.dir, ".state", "runs", coordinator.launchId, "sent");
  const submit = async (text: string, key: string) => {
    assert.equal(s.json(["coordinator", "prompt", slug, "--text-file", "-", "--request-id", key], { input: text }).state, "queued");
    const receipt = await eventually(() => existsSync(sent) && readdirSync(sent).filter(file => file.endsWith(".json"))
      .map(file => JSON.parse(readFileSync(join(sent, file), "utf8"))).find(item => item.key === key));
    assert.equal(receipt.text, text);
  };
  await submit(alerts[0].prompt, "single-alert");
  assert.equal(snapshot().launchId, coordinator.launchId);
  await submit(alerts.map(({ prompt }) => prompt).join("\n\n"), "all-alerts");
  assert.deepEqual(s.runDirs(slug), [coordinator.launchId]);
  assert.deepEqual(s.alertList().filter(({ rule }) => rule === "B3" || rule === "B4"), alerts);
});
