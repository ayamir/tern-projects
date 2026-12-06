import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { agentAdapter, profileSettings } from "../orchestrator/config.mjs";
import { chooseProfile, claudeUsageWindows, codexUsageWindows } from "../orchestrator/quota.mjs";
import { quote, readJson, sha256, writeJson } from "../orchestrator/lib.mjs";
import { hashIds, pendingNudges, write as writeInbox } from "../orchestrator/inbox.mjs";
import { dirIdentity, interruptTurn, promptReceipt, queuePrompt } from "../orchestrator/tern.mjs";
import { tick } from "../orchestrator/ticker.mjs";
import { Project } from "../orchestrator/project.mjs";

const base = fileURLToPath(new URL("..", import.meta.url));
const command = join(base, "bin", "tp.mjs");
const legacyFixture = fileURLToPath(new URL("fixtures/claude.mjs", import.meta.url));
const acpFixture = fileURLToPath(new URL("fixtures/acp.mjs", import.meta.url));
const useTern = process.env.TP_REAL_TERN === "1";

function run(program, args, { cwd, env = process.env, input, fail = false } = {}) {
  const result = spawnSync(program, args, { cwd, env, input, encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status === 0, !fail, `${program} ${args.join(" ")}\n${result.stdout}${result.stderr}${result.error ?? ""}`);
  if (!fail && result.stderr.includes(" demo/")) console.error(result.stderr.trim());
  return fail ? result.stderr : result.stdout.trim();
}

async function eventually(check, timeout = 9000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const result = check();
    if (result) return result;
    await sleep(100);
  }
  assert.fail(`timed out waiting for ${check.name || check.toString()}`);
}

test("ACP records delivery of a queued prompt with an image attachment", async (context) => {
  const cwd = realpathSync(mkdtempSync("/tmp/tp-acp-receipt-"));
  const config = join(cwd, "launch.json");
  const native = join(cwd, "tern");
  for (const directory of [native, join(cwd, "queue"), join(cwd, "sent")]) mkdirSync(directory);
  writeJson(config, {
    id: "receipt", cwd, profile: "claude", identity: dirIdentity(cwd),
    adapter: { command: process.execPath, args: [acpFixture, "claude"], env: {} },
    tern: { command: "/usr/bin/true" },
  });
  const runner = spawn(process.execPath, [join(base, "bin", "acp-agent.mjs"), config, "tp-launch-receipt"], {
    cwd, env: { ...process.env, TERN_PANE: "1", TERN_CONFIG_DIR: native }, stdio: ["pipe", "ignore", "inherit"],
  });
  context.after(async () => {
    if (runner.exitCode === null && runner.signalCode === null) {
      const exited = once(runner, "exit");
      runner.stdin.end();
      await exited;
    }
    rmSync(cwd, { force: true, recursive: true });
  });
  const request = (id, method, params) => runner.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  const runtime = () => readJson(join(cwd, "runtime.json"));
  request(1, "session/new", { cwd });
  const sessionId = await eventually(() => runtime()?.state === "idle" && runtime().session);
  const reminder = "[tp inbox] t-0045 completed\nRun tp context";
  queuePrompt(cwd, reminder, "completion");
  await eventually(() => runtime()?.state === "working");
  request(2, "session/prompt", {
    sessionId, prompt: [
      { type: "text", text: reminder },
      { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aBC0AAAAASUVORK5CYII=" },
    ],
  });
  await eventually(() => existsSync(join(cwd, "prompts.jsonl")));
  assert.equal(promptReceipt(cwd, "completion", { sentOnly: true })?.text, reminder);
  await eventually(() => runtime()?.state === "idle");
});

for (const { profile, native, mode } of [
  { profile: "codex", native: false, mode: "agent-full-access" },
  { profile: "codex", native: true, mode: "agent-full-access" },
  { profile: "claude", native: true, mode: "bypassPermissions" },
]) {
  test(`ACP restores the ${native ? "native" : "legacy"} ${profile} session configuration`, async (context) => {
    const cwd = realpathSync(mkdtempSync("/tmp/tp-acp-mode-"));
    const config = join(cwd, "launch.json");
    const ternConfig = join(cwd, "tern");
    const sessionId = "original-session";
    for (const directory of [ternConfig, join(cwd, "queue"), join(cwd, "sent")]) mkdirSync(directory);
    const env = profile === "codex" ? {
      INITIAL_AGENT_MODE: "workspace-write", MODEL_PROVIDER: "magpie", CODEX_CONFIG: '{"model_provider":"magpie"}',
      OPENAI_BASE_URL: "http://127.0.0.1:3425", OPENAI_API_KEY: "fixture-key",
    } : {
      ANTHROPIC_BASE_URL: "http://127.0.0.1:3425", ANTHROPIC_AUTH_TOKEN: "fixture-key",
    };
    writeJson(config, {
      id: "mode", cwd, profile, native, identity: dirIdentity(cwd), resume: sessionId, mode, model: "another-model",
      adapter: { command: process.execPath, args: [acpFixture, profile], env },
      tern: { command: "/usr/bin/true" },
    });
    const runner = spawn(process.execPath, [join(base, "bin", "acp-agent.mjs"), config, "tp-launch-mode"], {
      cwd, env: { ...process.env, PATH: "/usr/bin:/bin", TERN_PANE: "1", TERN_CONFIG_DIR: ternConfig }, stdio: ["pipe", "pipe", "inherit"],
    });
    const responses = createInterface({ input: runner.stdout });
    context.after(async () => {
      responses.close();
      if (runner.exitCode === null && runner.signalCode === null) {
        const exited = once(runner, "exit");
        runner.stdin.end();
        await exited;
      }
      rmSync(cwd, { force: true, recursive: true });
    });
    let reply;
    responses.on("line", (line) => {
      const message = JSON.parse(line);
      if (message.id === 1) reply = message;
    });
    const configOptions = [{ configId: "mode", value: "plan" }, { configId: "model", value: "fixture-model" }];
    const settings = { env, apiKeyHelper: "/bad/gateway-key-helper" };
    const params = { cwd, sessionId, configOptions, _meta: { claudeCode: { options: { env, settings } } } };
    runner.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/load", params })}\n`);
    const { result } = await eventually(() => reply, 3500);
    assert.equal(result.sessionId, sessionId);
    assert.equal(result.configOptions.find(({ id }) => id === "mode").currentValue, mode);
    assert.equal(result.configOptions.find(({ id }) => id === "model").currentValue, native ? "another-model" : "fixture-model");
    assert.equal(readJson(join(cwd, "runtime.json")).startup_mode, mode);
  });
}

for (const settings of [
  { title: "configures a new Antigravity session and steers during permission wait", model: "another-model", thinking: "high" },
  { title: "restores the Orchestrator model without a thinking option", model: "gemini-pro-orchestrator", resume: "original-session" },
]) {
  test(`ACP ${settings.title}`, async (context) => {
    const cwd = realpathSync(mkdtempSync("/tmp/tp-antigravity-"));
    const config = join(cwd, "launch.json");
    const native = join(cwd, "tern");
    const sendLog = join(cwd, "tern-send.log");
    const tern = join(cwd, "tern-command");
    for (const directory of [native, join(cwd, "queue"), join(cwd, "sent")]) mkdirSync(directory);
    writeFileSync(tern, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${quote(sendLog)}\n`, { mode: 0o700 });
    const mode = "full-access";
    const adapter = agentAdapter("antigravity", process.execPath, mode);
    assert.deepEqual(adapter.args, ["acp", "--dangerously-skip-permissions"]);
    writeJson(config, {
      id: "antigravity", cwd, profile: "antigravity", identity: dirIdentity(cwd),
      model: settings.model, thinking: settings.thinking, mode, resume: settings.resume,
      adapter: { ...adapter, args: [acpFixture, "antigravity", ...adapter.args] },
      tern: { command: tern },
    });
    const runner = spawn(process.execPath, [join(base, "bin", "acp-agent.mjs"), config, "tp-launch-antigravity"], {
      cwd, env: { ...process.env, TERN_PANE: "1", TERN_CONFIG_DIR: native }, stdio: ["pipe", "pipe", "inherit"],
    });
    const responses = new Map();
    const stream = createInterface({ input: runner.stdout });
    stream.on("line", (line) => {
      const response = JSON.parse(line);
      if (!response.method) responses.set(response.id, response);
    });
    context.after(async () => {
      stream.close();
      if (runner.exitCode === null && runner.signalCode === null) {
        const exited = once(runner, "exit");
        runner.stdin.end();
        await exited;
      }
      rmSync(cwd, { force: true, recursive: true });
    });
    const send = (method, params, id) => runner.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const reply = (id) => eventually(() => responses.get(id));
    const runtime = () => readJson(join(cwd, "runtime.json"));
    const readTexts = (file) => readFileSync(join(cwd, file), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    send("initialize", { protocolVersion: 1 }, 1);
    assert.deepEqual((await reply(1)).result._meta, { antigravity: { tier: true }, steering: { supported: true } });
    send(settings.resume ? "session/resume" : "session/new", { cwd, sessionId: settings.resume }, 2);
    const { sessionId, configOptions } = (await reply(2)).result;
    if (settings.resume) assert.equal(sessionId, settings.resume);
    const applied = Object.fromEntries(configOptions.map(({ id, currentValue }) => [id, currentValue]));
    assert.deepEqual(applied, { model: settings.model, mode: "default", ...(settings.thinking && { thought_level: settings.thinking }) });
    assert.equal(runtime().state, "idle");
    assert.equal(runtime().startup_mode, mode);
    assert.equal(responses.size, 2);
    if (settings.resume) return;

    const prompt = (text) => ({ sessionId, prompt: [{ type: "text", text }] });
    send("session/prompt", prompt("wait for permission"), 3);
    const turn = await eventually(() => runtime()?.state === "blocked" && runtime().turn);
    for (const [id, text] of [[4, "Use the updated instructions"], [5, "Keep the tool running"], [6, "decline steering"]]) {
      queuePrompt(cwd, text, text, { steer: true });
      await eventually(() => existsSync(sendLog) && readFileSync(sendLog, "utf8").includes(text));
      send("_session/steering", prompt(text), id);
      const result = await eventually(() => responses.get(id) ?? responses.get(3));
      assert.equal(responses.has(3), false, "the original Tern turn stays open during steering");
      assert.equal(runtime().turn, turn);
      assert.equal(runtime().state, "blocked");
      if (text !== "decline steering") {
        assert.equal(result.result.outcome, "injected");
        assert.equal(promptReceipt(cwd, text, { sentOnly: true }).text, text);
      } else {
        assert.equal(result.error.message, "Fixture declined steering");
        assert.equal(promptReceipt(cwd, text, { sentOnly: true }), null);
        assert.equal(promptReceipt(cwd, text).text, text);
      }
    }
    send("session/cancel", { sessionId });
    assert.equal((await reply(3)).result.stopReason, "cancelled");
    send("_session/steering", prompt("decline steering"), 7);
    assert.equal((await reply(7)).result.outcome, "promptRequired");
    send("session/prompt", prompt("decline steering"), 8);
    await reply(8);
    assert.equal(promptReceipt(cwd, "decline steering", { sentOnly: true }).text, "decline steering");
    assert.deepEqual(readTexts("steers.jsonl"), ["Use the updated instructions", "Keep the tool running", "decline steering"]);
    assert.deepEqual(readTexts("prompts.jsonl"), ["wait for permission", "decline steering"]);
  });
}

test("project layout and canonical entry point have no daemon dependency", (context) => {
  const temp = realpathSync(mkdtempSync("/tmp/tp-layout-"));
  context.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "workspace");
  const tp = (...args) => run(process.execPath, [command, "--root", root, ...args]);
  assert.match(tp("help"), /^TP \(Tern Project\)\n\ntp new /);
  assert.equal(tp("new", "sample", "--goal", "A goal containing # and ["), join(root, "sample"));
  const listing = tp("list", "--json");
  assert.deepEqual(JSON.parse(listing), [{ slug: "sample", name: "Sample", status: "active" }]);
  assert.equal(run(process.execPath, [join(base, "bin", "pp.mjs"), "--root", root, "list", "--json"]), listing);
  assert.ok(readFileSync(join(root, "sample", "AGENTS.md"), "utf8").includes(quote(join(base, "bin", "tp"))));
  assert.deepEqual(Object.keys(readJson(join(root, "sample", ".state", "project.json"))), ["owner", "schemaVersion", "status", "created"]);
  assert.match(readFileSync(join(root, "sample", "PROJECT.md"), "utf8"), /^goal = "A goal containing # and \["$/m);
  const sample = Project.open(root, "sample");
  const { paths } = JSON.parse(tp("context", "sample", "--json"));
  assert.deepEqual(paths, {
    coordinatorScratch: sample.path("agent", "scratch", "coordinator"),
    tasks: sample.path("agent", "records", "TASKS.md"),
    memory: sample.path("agent", "records", "MEMORY.md"),
    memoryDirectory: sample.path("agent", "records", "memory"),
  });
  for (const path of Object.values(paths)) assert.ok(existsSync(path));
  for (const file of ["TASKS.md", "MEMORY.md", "memory"]) renameSync(sample.recordPath(file), sample.path(file));
  rmSync(sample.agentPath("records"), { recursive: true });
  writeFileSync(sample.path("TASKS.md"), "# Tasks\n\n## Backlog\n\n- [ ] Legacy task\n");
  const legacy = JSON.parse(tp("context", "sample", "--json"));
  assert.equal(legacy.paths.tasks, sample.path("TASKS.md"));
  assert.equal(legacy.paths.memory, sample.path("MEMORY.md"));
  assert.match(legacy.tasks, /Legacy task/);
  assert.match(run(process.execPath, [command, "--root", root, "new", "sample"], { fail: true }), /exists/i);
  assert.equal(tp("new", "claude-only", "--coordinator-profile", "claude", "--thread-profile", "claude"), join(root, "claude-only"));
  const project = Project.open(root, "claude-only");
  assert.equal(project.read().settings.coordinator_profile, "claude");
  assert.equal(project.read().settings.thread_profile, "claude");
  tp("set", "claude-only", "thread_profile", "codex");
  assert.equal(project.read().settings.thread_profile, "codex");
  assert.match(run(process.execPath, [command, "--root", root, "set", "claude-only", "thread_profile", "unknown"], { fail: true }), /unknown local profile/);
});

test("Library groups resolved threads and preserves historical artifact paths", (context) => {
  const root = realpathSync(mkdtempSync("/tmp/tp-library-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const tp = (...args) => run(process.execPath, [command, "--root", root, ...args]);
  tp("new", "demo");
  const project = Project.open(root, "demo");
  const pr = "https://github.com/fixtures/example/pull/1";
  const archives = [
    ["t-0001", "worker-gpt", `PR: ${pr}`, "Work"],
    ["t-0002", "reviewer-claude", "", "Review"],
    ["t-0003", "research-gpt", "", "Research"],
    ["t-0004", "research-claude", `Reviewed-PR: ${pr}`, "Review"],
  ];
  for (const [id, profile, report, category] of archives) {
    const cwd = project.path("threads", id);
    const threadDir = join(cwd, ".paseo-project", `demo-${id}`);
    const library = join(threadDir, "library");
    mkdirSync(library, { recursive: true });
    writeFileSync(join(threadDir, "report.md"), `${report}\n\n## Report\n\nCompleted.\n`);
    writeFileSync(join(library, "result.txt"), id);
    writeJson(project.path("threads", `${id}.json`), {
      id, title: id, profile, status: "open", cwd, thread_dir: threadDir, directory: dirIdentity(cwd),
    });
    tp("thread", "resolve", "demo", id);
    assert.equal(readFileSync(project.path("library", category, id, "result.txt"), "utf8"), id);
    assert.equal(existsSync(project.path("library", id)), false);
  }

  const interrupted = "t-0004";
  for (const [id, , , category] of archives) {
    if (id === interrupted) symlinkSync(join(category, id), project.path("library", `.${id}.archive-link`), "dir");
    else renameSync(project.path("library", category, id), project.path("library", id));
  }
  assert.deepEqual(JSON.parse(tp("library", "organize", "demo")),
    archives.map(([id, , , category]) => join("library", category, id)));
  for (const [id, , , category] of archives) {
    assert.equal(readlinkSync(project.path("library", id)), join(category, id));
    assert.equal(readFileSync(project.path("library", id, "result.txt"), "utf8"), id);
  }
  assert.deepEqual(JSON.parse(tp("library", "organize", "demo")), []);
});

test("dashboard and ticker use the project launcher with mise", (context) => {
  const temp = realpathSync(mkdtempSync("/tmp/tp-launcher-"));
  context.after(() => rmSync(temp, { recursive: true, force: true }));
  const plugins = join(temp, "plugins");
  const root = join(temp, "projects");
  const tools = join(temp, "tools");
  const tern = join(temp, "tern");
  const launcher = join(base, "bin", "tp");
  const linked = join(tools, "linked-tp");
  const launch = { id: "fixture-coordinator", confirmed: true, ui: "acp" };
  for (const directory of [plugins, tools]) mkdirSync(directory);
  symlinkSync(launcher, linked);
  writeFileSync(join(tools, "node"), "#!/bin/sh\nexit 92\n", { mode: 0o755 });
  writeFileSync(join(tools, "mise"), `#!/bin/sh
test "$1" = --cd && test "$2" = ${quote(join(base, "."))} && test "$3 $4" = 'which node' || exit 1
printf '%s\\n' ${quote(process.execPath)}
`, { mode: 0o755 });
  writeFileSync(join(plugins, "tp-dashboard.path"), join(base, "tern-plugin"));
  const inventory = { sessions: [], panes: [{ pane: 1, args: [`tp-launch-${launch.id}`] }] };
  writeFileSync(tern, `#!/bin/sh
case "$*" in
  'plugin dir --json') printf '%s\\n' ${quote(JSON.stringify({ dir: plugins }))} ;;
  'inspect --json') printf '%s\\n' ${quote(JSON.stringify(inventory))} ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const env = { ...process.env, TP_TERN: tern, TERN_CONFIG_DIR: temp, PATH: `${tools}:/usr/bin:/bin` };
  const tp = (...args) => run(linked, ["--root", root, ...args], { env, cwd: temp });
  assert.equal(run(linked, ["--node", "-p", "process.cwd()"], { env, cwd: temp }), temp);

  tp("new", "demo");
  tp("dashboard", "install", "demo");
  const config = readJson(join(temp, "plugin-data", "tp-dashboard", "tp.json"));
  assert.equal(config.tp, launcher);
  assert.equal(config.node, undefined);
  assert.equal(JSON.parse(run(config.tp, ["--root", root, "dashboard", "demo", "--json"], { env })).project.slug, "demo");

  const project = Project.open(root, "demo");
  project.setCoordinator({ launch, profile: "codex" });
  const location = project.path(".state", "panes", launch.id);
  for (const folder of ["queue", "sent"]) mkdirSync(join(location, folder), { recursive: true });
  writeJson(join(location, "runtime.json"), { state: "idle" });
  const item = writeInbox(project, "thread-completion", "t-0001", "completed", "Fixture completion");
  tp("ticker", "tick", "demo");
  const receipt = readJson(join(location, "queue", `${sha256(`inbox:${hashIds([item])}`)}.json`));
  const [notice, followUp] = receipt.text.split("\n");
  assert.equal(notice, "[tp inbox] t-0001 completed");
  assert.ok([launcher, relative(project.dir, launcher)].some(path => followUp === `Run ${quote(path)} context`));
  const contextResult = run("/bin/sh", ["-c", `${followUp.slice("Run ".length)} --json`], { env, cwd: project.dir });
  assert.equal(JSON.parse(contextResult).slug, "demo");
  assert.ok(readFileSync(project.path("AGENTS.md"), "utf8").includes(quote(launcher)));
});

test("dashboard scopes threads, activity and Inbox to one project and leaves Inbox unread", (context) => {
  const root = realpathSync(mkdtempSync("/tmp/tp-dashboard-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, TP_TERN: "/usr/bin/false" };
  const tp = (...args) => run(process.execPath, [command, "--root", root, ...args], { env });
  assert.deepEqual(JSON.parse(tp("dashboard", "--json")).projects, []);
  for (const slug of ["sample", "paused", "archived", "broken"]) tp("new", slug);
  tp("pause", "paused");
  tp("archive", "archived");
  writeFileSync(join(root, "broken", "PROJECT.md"), "# Missing front matter\n");

  const project = Project.open(root, "sample");
  const pr = "https://github.com/fixtures/example/pull/1";
  writeJson(project.path("threads", "t-0001.json"), { id: "t-0001", title: "Open", profile: "research-gpt", status: "open", pr, pr_state: "OPEN" });
  writeJson(project.path("threads", "t-0002.json"), { id: "t-0002", title: "Done", status: "resolved", reviews: pr });
  const item = writeInbox(project, "report", "t-0001", "new report", "Review the report", "Report contents");
  const other = Project.open(root, "paused");
  writeJson(other.path("threads", "t-0001.json"), { id: "t-0001", title: "Other project", status: "open" });
  const otherItem = writeInbox(other, "report", "t-0001", "new report", "Other project's report", "Report contents");
  tp("activity", "note", "sample", "t-0001", "--text", "Sample conclusion");
  tp("activity", "note", "sample", "t-0002", "--text", "Review conclusion");
  tp("activity", "note", "paused", "t-0001", "--text", "Other conclusion");
  const { projects } = JSON.parse(tp("dashboard", "--json"));
  assert.deepEqual(projects.map(({ slug }) => slug), ["broken", "paused", "sample"]);
  assert.match(projects[0].error, /no front matter/);
  assert.equal(projects[1].status, "paused");
  assert.deepEqual(projects[2].threads, [
    { id: "t-0001", title: "Open", profile: "research-gpt", role: "researcher", group: "waiting-on-you", state: "unstarted", pr: { url: pr, state: "OPEN" } },
  ]);
  assert.deepEqual(projects[2].inbox, [{ id: item, summary: "Review the report" }]);
  assert.deepEqual(projects[2].activity.map(({ id, role, latest }) => `${id} ${role} ${latest.text}`).sort(), [
    "t-0001 researcher Sample conclusion", "t-0002 reviewer Review conclusion",
  ]);
  assert.equal(JSON.parse(tp("activity", "show", "sample", "t-0002")).role, "reviewer");
  assert.deepEqual(JSON.parse(tp("dashboard", "sample", "--json")).project, projects[2]);
  const scoped = JSON.parse(tp("dashboard", "paused", "--json")).project;
  assert.equal(scoped.threads[0].title, "Other project");
  assert.equal(scoped.threads[0].role, "worker");
  assert.deepEqual(scoped.inbox, [{ id: otherItem, summary: "Other project's report" }]);
  assert.deepEqual(scoped.activity.map(({ latest }) => latest.text), ["Other conclusion"]);
  assert.equal(existsSync(project.path(".state", "inbox-seen.json")), false);
  assert.equal(existsSync(other.path(".state", "inbox-seen.json")), false);
});

test("dashboard repository edits stay within the project and validate before writing", (context) => {
  const temp = realpathSync(mkdtempSync("/tmp/tp-dashboard-repos-"));
  context.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "workspace");
  const env = { ...process.env, TP_TERN: "/usr/bin/false" };
  const args = ["--root", root];
  const tp = (...argv) => run(process.execPath, [command, ...args, ...argv], { env });
  const [first, second, replacement] = ["first checkout", "second checkout", "replacement 代码"].map((name) => {
    const path = join(temp, name);
    mkdirSync(path);
    run("git", ["init", "-q", path]);
    return path;
  });
  tp("new", "demo", "--repo", first);
  tp("new", "other", "--repo", first);
  const repos = (slug = "demo") => JSON.parse(tp("dashboard", slug, "--json")).project.repos.map(({ path }) => path);
  const changeArgs = (action, ...paths) => ["set", "demo", `repos.${action}`, "--json", "--", ...paths];
  const change = (action, ...paths) => JSON.parse(tp(...changeArgs(action, ...paths))).repos.map(({ path }) => path);

  assert.deepEqual(repos(), [first]);
  assert.deepEqual(change("add", second), [first, second]);
  assert.deepEqual(change("add", second), [first, second]);
  const config = join(root, "demo", "PROJECT.md");
  const before = readFileSync(config, "utf8");
  for (const target of [second, join(temp, "missing")]) {
    run(process.execPath, [command, ...args, ...changeArgs("replace", first, target)], { env, fail: true });
    assert.equal(readFileSync(config, "utf8"), before);
  }
  assert.deepEqual(change("replace", first, replacement), [replacement, second]);
  assert.deepEqual(change("remove", second), [replacement]);
  assert.deepEqual(repos(), [replacement]);
  assert.deepEqual(repos("other"), [first]);
  assert.ok(existsSync(join(second, ".git")));
});

test("project activity files report versions and keeps questions and decisions after resolution", (context) => {
  const root = realpathSync(mkdtempSync("/tmp/tp-activity-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, TP_TERN: "/usr/bin/false" };
  const tp = (...args) => run(process.execPath, [command, "--root", root, ...args], { env });
  tp("new", "demo");
  const project = Project.open(root, "demo");
  const setReport = (id, title, report, date) => {
    const path = project.path("threads", `${id}.json`);
    writeFileSync(project.path("threads", `${id}.md`), report);
    writeJson(path, { ...readJson(path), id, title, status: "open", report_hash: sha256(report), last_report_change: date });
  };
  const first = "t-0001", second = "t-0002";
  const original = "## Report\n\nThe first check passed.\n\n## Next\n\n- Extend the check.";
  setReport(first, "First", original, "2026-01-01T12:00:00.000Z");
  setReport(second, "Second", "## Report\n\nThe second check passed.", "2026-01-01T12:01:00.000Z");
  const filed = writeInbox(project, "thread-state", first, "new report", "First check",
    "", `report:${sha256(original)}`);
  const replaced = writeInbox(project, "thread-state", first, "new report", "Prior report",
    "", `report:${sha256("Prior version")}`);
  const pr = writeInbox(project, "pr", second, "PR merged", "Merged");
  const urgent = writeInbox(project, "thread-state", first, "waiting on you", "Needs a decision");

  tp("ticker", "tick", "demo");
  tp("ticker", "tick", "demo");
  assert.deepEqual(pendingNudges(project).map(({ id }) => id), [urgent]);
  assert.equal(existsSync(project.path("inbox", "done", `${filed}.md`)), true);
  assert.equal(existsSync(project.path("inbox", `${replaced}.md`)), true);
  assert.equal(existsSync(project.path("inbox", `${pr}.md`)), true);
  assert.deepEqual(JSON.parse(tp("activity", "list", "demo")).map(({ id, latest, count }) => [id, latest.text, count]), [
    [second, "The second check passed.", 1], [first, "The first check passed.", 1],
  ]);

  setReport(first, "First", "## Report\n\nThe extended check passed.", "2026-01-01T12:02:00.000Z");
  tp("ticker", "tick", "demo");
  tp("activity", "pin", "demo", first, "--text", "Keep track of the rollout");
  tp("activity", "ask", "demo", first, "--text", "Should we roll it out?");
  const pinned = JSON.parse(tp("dashboard", "demo", "--json")).project.activity[0];
  assert.equal(pinned.id, first);
  assert.equal(pinned.focus, "Keep track of the rollout");
  assert.equal(pinned.question, "Should we roll it out?");

  const decision = ["activity", "decide", "demo", first, "--request-id", "rollout", "--text", "Roll it out on Monday."];
  tp(...decision);
  tp(...decision);
  tp("inbox", "done", "demo", urgent);
  tp("thread", "resolve", "demo", first);
  const history = JSON.parse(tp("activity", "show", "demo", first));
  assert.equal(history.status, "resolved");
  assert.equal(history.question, undefined);
  assert.equal(history.pinned, true);
  assert.deepEqual(history.entries.map(({ kind }) => kind), ["decision", "question", "report", "report"]);
  assert.equal(readFileSync(history.entries.at(-1).source, "utf8"), original);
  tp("activity", "unpin", "demo", first);
  const unpinned = JSON.parse(tp("activity", "show", "demo", first));
  assert.equal(unpinned.pinned, false);
  assert.equal(unpinned.focus, pinned.focus);
});

test("native profiles restrict dispatch and migrate saved agent settings", (context) => {
  const root = realpathSync(mkdtempSync("/tmp/tp-profiles-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const args = [command, "--root", root];
  const tp = (...input) => run(process.execPath, [...args, ...input]);
  const config = join(root, "config.json");
  writeJson(config, {
    native: true,
    profiles: {
      "worker-gpt": { provider: "codex/gpt-6.2-sol", thinking: "high" },
      fable: { provider: "claude/claude-fable-5-2[1m]", thinking: "high" },
      "manual-claude": { provider: "claude/claude-opus-5-5", mode: "default" },
    },
    defaults: { thread_profile: "worker-gpt", modes: { codex: "agent", claude: "auto", antigravity: "auto" } },
  });
  tp("new", "demo");
  const project = Project.open(root, "demo");
  const { profiles, settings } = project.read();
  assert.equal(settings.thread_profile, "worker-gpt");
  assert.deepEqual(["codex", "claude", "antigravity"].map((name) => profiles.get(name).mode), ["agent", "auto", "auto"]);
  assert.equal(profiles.get("fable").mode, "auto");
  assert.equal(profiles.get("manual-claude").mode, "default");
  assert.deepEqual(profileSettings(profiles, "worker-gpt", { agent: "codex", model: "group/worker-gpt" }), {
    agent: "codex", model: "gpt-6.2-sol", thinking: "high", mode: "agent", native: true,
  });
  assert.throws(() => profileSettings(profiles, "worker-gpt", { agent: "claude" }), /restart with --fresh/);
  tp("set", "demo", "coordinator_profile", "fable");
  tp("set", "demo", "coordinator_profiles", "fable");
  tp("set", "demo", "start_threads", "auto");
  assert.equal(project.read().settings.coordinator_profile, "fable");
  assert.deepEqual(project.read().settings.coordinator_profiles, ["fable"]);
  assert.equal(project.read().settings.start_threads, "auto");
  assert.match(run(process.execPath, [...args, "open", "demo", "--profile", "codex"], { fail: true }), /profile codex is not allowed for coordinators/);
  tp("set", "demo", "thread_profiles", "worker-gpt,fable");
  assert.match(run(process.execPath, [...args, "profile", "choose", "demo", "antigravity"], { fail: true }), /profile antigravity is not allowed for threads/);

  writeJson(config, { native: true, profiles: { gateway: { provider: "codex/group/worker-gpt" } } });
  assert.throws(() => project.read(), /gateway\.provider must specify a native model ID/);
});

test("direct account quota uses shared and model-specific limits", async () => {
  const reset = new Date(Math.floor(Date.now() / 1000) * 1000 + 604_800_000).toISOString();
  const claude = claudeUsageWindows({
    seven_day: { utilization: 55, resets_at: reset },
    seven_day_opus: { utilization: 40, resets_at: reset },
    limits: [
      { kind: "weekly_all", group: "weekly", percent: 45, resets_at: reset },
      { kind: "weekly_scoped", group: "weekly", percent: 103, resets_at: reset, scope: { model: { display_name: "Claude Fable 5.2" } } },
      { kind: "weekly_scoped", group: "weekly", percent: 100, scope: { surface: { display_name: "Cowork" } } },
    ],
  });
  assert.deepEqual(claude.map(({ name, remaining }) => [name, remaining]), [
    ["7 days", 55], ["7 days · Opus", 60], ["7 days · Claude Fable 5.2", 0],
  ]);
  const rate = (usedPercent) => ({ primary: { usedPercent, windowDurationMins: 10080, resetsAt: Date.parse(reset) / 1000 } });
  const codex = codexUsageWindows({ rateLimits: rate(65), rateLimitsByLimitId: {
    codex: rate(65), codex_gpt_6_2_astra: rate(100), code_review: rate(100),
  } });
  assert.deepEqual(codex, [
    { name: "7 days", remaining: 35, resetsAt: reset },
    { name: "7 days · gpt-6-2-astra", remaining: 0, resetsAt: reset },
  ]);
  const subscriptions = [{ provider: "claude", windows: claude }, { provider: "codex", windows: codex }];
  const opus = { name: "opus", model: "claude-opus-5-5[1m]", quota_provider: "claude" };
  const fable = { name: "fable", model: "claude-fable-5-2[1m]", quota_provider: "claude" };
  const sol = { name: "sol", model: "gpt-6.2-sol", quota_provider: "codex" };
  const astra = { name: "astra", model: "gpt-6.2-astra", quota_provider: "codex" };
  const choose = (...profiles) => chooseProfile(profiles, "sol", async ({ providers }) => ({
    sources: [{ subscriptions: subscriptions.filter(({ provider }) => providers.includes(provider)) }],
  }));
  assert.equal((await choose(fable, sol)).profile, "sol");
  assert.equal((await choose(opus, sol)).profile, "opus");
  assert.deepEqual(await choose(fable, astra), { profile: null, reason: "quota-exhausted" });
});

test("dashboard quota and dispatch use native Codex and the matching Antigravity pool", (context) => {
  const root = realpathSync(mkdtempSync("/tmp/tp-quota-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const codexQuota = join(root, "codex.json");
  const codex = join(root, "codex");
  const antigravity = join(root, "antigravity.json");
  const agy = join(root, "agy");
  const magpieCalled = join(root, "magpie-called");
  const env = {
    ...process.env, PATH: `${root}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: root,
    TP_CODEX: codex, TP_ANTIGRAVITY: agy, TP_FIXTURE_CODEX_QUOTA: codexQuota,
  };
  const tp = (...args) => run(process.execPath, [command, "--root", root, ...args], { env });
  writeFileSync(join(root, "magpie"), `#!/bin/sh
touch ${quote(magpieCalled)}
exit 1
`, { mode: 0o700 });
  writeFileSync(codex, `#!/bin/sh
exec ${quote(process.execPath)} ${quote(fileURLToPath(new URL("fixtures/codex.mjs", import.meta.url)))} "$@"
`, { mode: 0o700 });
  writeFileSync(agy, `#!/bin/sh
[ "$*" = 'usage --json' ] || exit 1
exec /bin/cat ${quote(antigravity)}
`, { mode: 0o700 });
  writeJson(join(root, "config.json"), { native: true, profiles: {
    neon: { provider: "antigravity/gemini-4-neon" },
    carbon: { provider: "antigravity/gemini-4-carbon" },
    "native-claude": { provider: "antigravity/claude-sonnet" },
  } });
  tp("new", "demo");
  const reset = new Date(Math.floor(Date.now() / 1000) * 1000 + 604_800_000).toISOString();
  writeJson(codexQuota, { rateLimits: {
    limitId: "codex", planType: "pro", primary: { usedPercent: 65, windowDurationMins: 10080, resetsAt: Date.parse(reset) / 1000 },
  } });
  const usage = (remaining) => writeJson(antigravity, { status: "SUCCESS", command: { data: { groups: [
    { name: "Gemini Models", buckets: [
      { id: "gemini-weekly", window: "weekly", remaining_fraction: remaining, reset_time: reset },
      { id: "gemini-5h", window: "5h", remaining_fraction: 0.9, reset_time: new Date(Date.now() + 18_000_000).toISOString() },
    ] },
    { name: "Claude and GPT models", buckets: [
      { id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
    ] },
  ] } } });
  usage(0.8);
  const { sources } = JSON.parse(tp("quota", "--json"));
  assert.deepEqual(sources.map(({ id }) => id), ["claude", "codex", "antigravity"]);
  assert.equal(sources[0].error, "unavailable");
  assert.equal(sources[1].subscriptions[0].windows[0].remaining, 35);
  const windows = sources[2].subscriptions[0].windows;
  assert.deepEqual(windows.map(({ name, group, remaining }) => [name, group, remaining]), [
    ["Weekly", "Gemini Models", 80], ["5 hours", "Gemini Models", 90], ["Weekly", "Claude and GPT models", 100],
  ]);
  assert.equal(windows[2].resetsAt, undefined);

  const choose = (...names) => JSON.parse(tp("profile", "choose", "demo", ...names));
  assert.deepEqual(choose("codex", "neon"), {
    profile: "neon", reason: "quota", provider: "antigravity", window: { name: "Weekly", remaining: 80, resetsAt: reset },
  });
  usage(0);
  assert.equal(choose("codex", "neon", "carbon").profile, "codex");
  assert.deepEqual(choose("neon", "carbon"), { profile: null, reason: "quota-exhausted" });
  assert.equal(choose("codex", "native-claude").profile, "native-claude");

  rmSync(codexQuota);
  usage(0.8);
  assert.equal(choose("codex", "carbon").profile, "carbon");
  rmSync(antigravity);
  assert.deepEqual(choose("neon", "codex"), { profile: "codex", reason: "quota-unavailable" });
  assert.equal(existsSync(magpieCalled), false);
});

// Since #7 Tern no longer owns launches: closing its pane or restarting its daemon leaves the
// Worker running, which this flow asserts the opposite of. test/real-tern-attach.test.mjs covers
// Tern with independent launches; worktree, PR, recovery and resolution flows run without Tern.
test("real Tern: native ACP dispatch, worktrees, recovery, PR follow-up and resolution", { skip: useTern ? "Tern-owned launches were replaced by attached views in #7" : true, timeout: 120_000 }, async (context) => {
  const temp = realpathSync(mkdtempSync("/tmp/tp-flow-"));
  const root = join(temp, "projects"), socket = join(temp, "sock"), config = join(temp, "config");
  const codex = join(temp, "codex-fixture"), gh = join(temp, "gh"), ghState = join(temp, "gh.json");
  const claude = join(temp, "claude-fixture");
  const codexAcp = join(temp, "codex-acp-fixture"), claudeAcp = join(temp, "claude-acp-fixture");
  const shim = join(temp, "tern-shim"), dropReply = join(temp, "drop-reply"), outage = join(temp, "outage");
  const keepBlock = join(temp, "keep-block");
  const expiredSession = join(temp, "expire-session");
  const ternBinary = run("/usr/bin/which", ["tern"]);
  const repo = join(temp, "repo with ' spaces");
  mkdirSync(config);
  mkdirSync(repo);
  writeFileSync(codex, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  writeFileSync(claude, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(legacyFixture)} "$@"\n`, { mode: 0o700 });
  const workerFixture = join(temp, "acp.mjs");
  writeFileSync(workerFixture, readFileSync(acpFixture));
  for (const [profile, program] of [["codex", codexAcp], ["claude", claudeAcp]]) {
    writeFileSync(program, `#!/bin/sh\nexport TP_FIXTURE_EXPIRED_SESSION=${quote(expiredSession)}\nexport TP_FIXTURE_CLI=${quote(join(base, "bin", "tp"))}\nexec ${quote(process.execPath)} ${quote(workerFixture)} ${profile} --auto-complete\n`, { mode: 0o700 });
  }
  writeFileSync(gh, `#!/bin/sh
case "$*" in
  'api user --jq .login') printf 'fixture\\n' ;;
  *'--json state -- '*) cat ${quote(join(temp, "reviewed.json"))} ;;
  'pr view '* ) cat ${quote(ghState)} ;;
  'pr list '* ) printf '[]\\n' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  writeFileSync(shim, `#!/bin/sh
if [ "$1" = inspect ] && [ -f ${quote(outage)} ]; then
  echo 'fixture: daemon unavailable' >&2
  exit 1
fi
if [ "$1" = new ] && [ -f ${quote(dropReply)} ]; then
  rm ${quote(dropReply)}
  ${quote(ternBinary)} "$@" >/dev/null || exit "$?"
  echo 'fixture: launch reply lost' >&2
  exit 123
fi
if [ "$1" = close ] && [ -f ${quote(keepBlock)} ]; then
  IFS= read -r block < ${quote(keepBlock)}
  if [ "$2" = "$block" ]; then exit 0; fi
fi
exec ${quote(ternBinary)} "$@"
`, { mode: 0o700 });
  const env = {
    ...process.env, TERN_DAEMON_SOCKET: socket, TERN_CONFIG_DIR: config, STENCIL_LOG_DIR: join(temp, "logs"),
    TERN_PANE: undefined, TERN_WINDOW_KEY: undefined,
    TP_CODEX: codex, TP_CLAUDE: claude, TP_CODEX_ACP: codexAcp, TP_CLAUDE_ACP: claudeAcp, TP_TERN: shim, PATH: `${temp}:${process.env.PATH}`,
  };
  const tern = (...args) => run("tern", args, { env });
  const tp = (args, input, fail) => run(process.execPath, [command, "--root", root, ...args], { env, input, fail });
  let daemon;
  async function startDaemon() {
    daemon = spawn("tern", ["daemon", "--socket", socket], { env, stdio: ["ignore", "ignore", "pipe"] });
    let daemonError = "";
    daemon.stderr.on("data", (chunk) => { daemonError += chunk; });
    await eventually(function daemonSocket() {
      if (daemon.exitCode !== null) assert.fail(daemonError);
      return existsSync(socket);
    });
  }
  context.after(async () => {
    if (existsSync(root)) spawnSync(process.execPath, [command, "--root", root, "ticker", "stop"], { env, timeout: 4000 });
    spawnSync("tern", ["daemon", "stop", "--socket", socket], { env, timeout: 4000 });
    if (daemon.exitCode === null && daemon.signalCode === null) {
      daemon.kill("SIGTERM");
      await once(daemon, "exit");
    }
    rmSync(temp, { force: true, recursive: true, maxRetries: 5 });
  });
  await startDaemon();
  const git = (...args) => run("git", ["-C", repo, ...args], { env });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(repo, "start.txt"), "base");
  git("add", "start.txt");
  git("commit", "-qm", "base");
  git("remote", "add", "origin", "https://github.com/fixtures/example.git");
  writeJson(join(temp, "reviewed.json"), { state: "OPEN" });
  tp(["new", "demo", "--repo", repo, "--goal", "Fixture goals"]);
  const project = Project.open(root, "demo");
  writeFileSync(project.recordPath("memory", "coordinator.md"), "Coordinator-only instructions.\n");
  // A new root defaults to the CLI frontend; this flow exercises the Tern executor.
  writeJson(join(root, "config.json"), {
    profiles: { "review-fixture": { provider: "claude/group/fixture-review", thinking: "high", mode: "bypassPermissions" } },
    defaults: { frontend: "tern" },
  });
  const opened = tp(["open", "demo"]);
  const coordinatorId = Number(/block (\d+)/.exec(opened)[1]);
  assert.ok(JSON.parse(tern("inspect", "--json")).sessions.some((session) => session.name.startsWith("tp-demo-")));
  assert.ok(JSON.parse(tp(["ticker", "status"])).pid);
  tp(["ticker", "stop"]);
  assert.equal(tp(["open", "demo", "--no-ticker"]), opened);
  const stateDir = join(root, "demo", ".state", "panes");
  assert.match(tp(["doctor", "demo", "--profile", "claude"]), /claude · .*claude-fixture/);
  const start = (title, key, extras = []) => JSON.parse(tp([
    "thread", "start", "demo", "--title", title, "--repo", repo, "--task-file", "-", "--request-id", key, "--json", ...extras,
  ], "Fixture task."));
  const first = start("First", "first");
  const tabName = (thread) => JSON.parse(tern("inspect", "--json")).sessions
    .flatMap((session) => session.tabs)
    .find((tab) => tab.blocks.some((block) => block.id === thread.launch.block))?.name;
  assert.equal(tabName(first), first.id);
  assert.match(first.branch, /^tp-demo-/);
  assert.equal(first.thread_dir, project.path("agent", "threads", first.id));
  assert.equal(existsSync(join(first.cwd, ".paseo-project")), false);
  const brief = readFileSync(join(first.thread_dir, "brief.md"), "utf8");
  assert.match(brief, /^# Demo · t-0001\n\n## Task\n\nFixture task\.\n\n## Thread workspace/m);
  const scratch = project.path("agent", "scratch", "threads", first.id);
  assert.ok(existsSync(scratch));
  for (const path of [first.cwd, join(first.thread_dir, "report.md"), join(first.thread_dir, "library"),
    join(first.thread_dir, "cleanup.json"), scratch,
    join(base, "skill", "THREAD.md"), project.path("PROJECT.md"), project.recordPath("MEMORY.md")]) {
    assert.ok(brief.includes(path));
  }
  assert.match(brief, /report --thread demo\/t-0001 --percent N/);
  assert.doesNotMatch(brief, /Coordinator-only instructions|Fixture goals|Write the project's standing instructions/);
  const retried = start("First", "first");
  assert.equal(first.cwd, retried.cwd);
  assert.equal(first.launch.block, retried.launch.block);
  assert.match(tp(["thread", "start", "demo", "--title", "Another", "--repo", repo, "--task-file", "-", "--request-id", "first"], "Changed", true), /different inputs/);
  assert.match(tp(["thread", "start", "demo", "--title", "First", "--repo", repo, "--task-file", "-", "--request-id", "first", "--profile", "claude"], "Fixture task.", true), /different inputs/);
  writeFileSync(project.recordPath("TASKS.md"), "# Tasks\n\n## Backlog\n\n- [ ] Review (review-fixture)\n");
  writeFileSync(dropReply, "");
  const reviewArgs = ["--from-task", "Review", "--reviews", "https://github.com/fixtures/example/pull/2"];
  let review = start("Review", "review", reviewArgs);
  assert.equal(tabName(review), review.id);
  assert.equal(review.profile, "review-fixture");
  assert.deepEqual(review.agent_settings, {
    agent: "claude", model: "group/fixture-review", thinking: "high", mode: "bypassPermissions",
  });
  assert.equal(start("Review", "review", reviewArgs).launch.block, review.launch.block);
  tp(["set", "demo", "thread_profile", "claude"]);
  assert.equal(start("First", "first").launch.block, first.launch.block);
  tp(["set", "demo", "thread_profile", "codex"]);
  assert.notEqual(first.cwd, review.cwd);
  assert.notEqual(first.launch.block, review.launch.block);
  assert.notEqual(coordinatorId, review.launch.block);
  const paneState = (thread, ...parts) => join(stateDir, thread.launch.id, ...parts);
  const runtime = (thread) => readJson(paneState(thread, "runtime.json"));
  const receivedText = (thread, filename) => {
    const pointer = thread.thread_dir && join(thread.thread_dir, "fixture-transcript");
    if (pointer && !existsSync(pointer)) return [];
    const file = pointer ? join(readFileSync(pointer, "utf8"), filename) : paneState(thread, filename);
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  };
  const prompts = (thread) => receivedText(thread, "prompts.jsonl");
  const steers = (thread) => receivedText(thread, "steers.jsonl");
  const delivered = (thread, key) => promptReceipt(paneState(thread), key, { sentOnly: true })?.text;
  await eventually(() => [first, review].every((thread) => prompts(thread).length === 1 && runtime(thread)?.state === "idle"));
  assert.equal(runtime(first).ui, "acp");
  assert.equal(runtime(review).ui, "acp");
  assert.equal(runtime(first).steering, true);
  assert.equal(runtime(review).steering, true);
  const pane = (thread) => String(thread.launch.block);
  for (const thread of [first, review]) {
    tp(["report", "--thread", `demo/${thread.id}`, "--percent", "90", "--activity", "Checking"]);
  }
  assert.equal(readFileSync(join(review.thread_dir, "library", "result.txt"), "utf8"), "Claude fixture output\n");

  tp(["thread", "prompt", "demo", first.id, "--text", "hold for steering"]);
  const activeTurn = await eventually(() => runtime(first)?.turn);
  const ordinary = "wait until idle";
  queuePrompt(paneState(first), ordinary, "ordinary");
  const next = "Check another result";
  tp(["thread", "next", "demo", first.id, "--add", next, "--line", "1", "--request-id", "next"]);
  await eventually(() => delivered(first, "next") === next);
  assert.deepEqual(steers(first), [next]);
  assert.equal(runtime(first).turn, activeTurn);
  assert.equal(delivered(first, "ordinary"), undefined);
  assert.equal(prompts(first).includes(next), false);
  const racing = "steer as turn ends";
  tp(["thread", "prompt", "demo", first.id, "--text", racing, "--request-id", "racing"]);
  await eventually(() => runtime(first)?.state === "idle" && delivered(first, "ordinary") && delivered(first, "racing"));
  assert.deepEqual(steers(first), [next, racing]);
  assert.equal(prompts(first).filter((text) => text === racing).length, 1);

  tp(["thread", "prompt", "demo", review.id, "--text", "wait for permission"]);
  await eventually(() => runtime(review)?.state === "blocked");
  const blockedTurn = runtime(review).turn;
  const multiline = "第一行\n\n第二行";
  const followup = ["thread", "prompt", "demo", review.id, "--request-id", "multiline", "--text", multiline];
  tp(followup);
  await eventually(() => delivered(review, "multiline") === multiline);
  tp(followup);
  assert.equal(runtime(review).turn, blockedTurn);
  assert.equal(runtime(review).state, "blocked");
  const declined = "decline steering";
  tp(["thread", "prompt", "demo", review.id, "--text", declined, "--request-id", "declined"]);
  await eventually(() => runtime(review)?.error === "Fixture declined steering");
  assert.equal(delivered(review, "declined"), undefined);
  tp(["thread", "stop", "demo", review.id]);
  await eventually(() => runtime(review)?.state === "idle" && delivered(review, "declined") === declined);
  assert.deepEqual(steers(review), [multiline, declined]);
  assert.equal(prompts(review).includes(multiline), false);
  assert.equal(prompts(review).filter((text) => text === declined).length, 1);

  const oldSession = runtime(review).session;
  const show = (thread) => JSON.parse(tp(["thread", "show", "demo", thread.id, "--json"]));
  const { steering, ...oldRuntime } = runtime(review);
  assert.equal(steering, true);
  writeJson(paneState(review, "runtime.json"), oldRuntime);
  const restarted = JSON.parse(tp(["thread", "restart", "demo", review.id, "--json"]));
  assert.equal(tabName(restarted), review.id);
  assert.notEqual(restarted.launch.block, review.launch.block);
  assert.equal(restarted.cwd, review.cwd);
  assert.equal(restarted.profile, "review-fixture");
  await eventually(() => runtime(restarted)?.state === "idle" && runtime(restarted)?.session);
  assert.equal(runtime(restarted).session, oldSession);
  assert.equal(readJson(join(stateDir, restarted.launch.id, "launch.json")).resume, oldSession);
  tern("close", pane(restarted));
  await eventually(() => show(restarted).live.ended);
  review = JSON.parse(tp(["thread", "restart", "demo", review.id, "--fresh", "--json"]));
  await eventually(() => runtime(review)?.state === "idle" && runtime(review)?.session);
  assert.notEqual(runtime(review).session, oldSession);

  const switched = tp(["open", "demo", "--profile", "claude", "--no-ticker"]);
  assert.notEqual(switched, opened);
  assert.equal(tp(["open", "demo", "--no-ticker"]), switched);
  const coordinator = readJson(join(root, "demo", ".state", "coordinator.json"));
  assert.equal(coordinator.profile, "claude");
  await eventually(() => runtime(coordinator)?.state === "idle" && runtime(coordinator)?.session);
  assert.equal(readJson(join(stateDir, coordinator.launch.id, "launch.json")).resume, undefined);
  tp(["coordinator", "prompt", "demo", "--text", "fixture follow-up"]);
  await eventually(() => prompts(coordinator).includes("fixture follow-up") && runtime(coordinator)?.state === "idle");

  const ownUrl = "https://github.com/fixtures/example/pull/1";
  const own = { state: "OPEN", reviewDecision: "REVIEW_REQUIRED", statusCheckRollup: [{ conclusion: "FAILURE", name: "CI" }],
    headRefName: first.branch, headRefOid: first.base, headRepository: { name: "example" }, headRepositoryOwner: { login: "fixtures" } };
  writeJson(ghState, own);
  const report = join(first.thread_dir, "report.md");
  writeFileSync(report, `PR: ${ownUrl}\n\n${readFileSync(report, "utf8")}`);
  const received = new Set(prompts(coordinator));
  const nudges = () => prompts(coordinator).filter((text) => text.startsWith("[tp inbox] ") && !received.has(text));
  tp(["ticker", "tick", "demo"]);
  const reportBoard = JSON.parse(tp(["board", "demo", "--json"]));
  assert.equal(reportBoard.coordinator.queued, 0);
  assert.ok(reportBoard.activity.some((card) => card.id === first.id && card.latest.kind === "report"));
  assert.ok(reportBoard.activity.some((card) => card.id === review.id && card.latest.kind === "report"));
  assert.deepEqual(nudges(), []);

  tp(["coordinator", "prompt", "demo", "--text", "wait for interrupt"]);
  await eventually(() => runtime(coordinator)?.turn && prompts(coordinator).includes("wait for interrupt"));
  const turn = runtime(coordinator).turn;
  for (const thread of [first, review]) {
    assert.equal(reportBoard.threads.find(({ id }) => id === thread.id).last_group, "ready-for-review");
    tp(["report", "--thread", `demo/${thread.id}`, "--percent", "100", "--activity", "Done"]);
  }
  tp(["ticker", "tick", "demo"]);
  tp(["ticker", "tick", "demo"]);
  const busyContext = JSON.parse(tp(["context", "demo", "--json"]));
  const busy = busyContext.coordinator;
  assert.equal(busy.state, "working");
  assert.equal(busy.queued, 0);
  assert.deepEqual(nudges(), []);
  const completionSubjects = (items) => items.filter(({ kind }) => kind === "thread-completion").map(({ subject }) => subject).sort();
  const completed = [first.id, review.id].sort();
  assert.deepEqual(completionSubjects(busyContext.inbox), completed);
  assert.deepEqual(completionSubjects(pendingNudges(project)), completed);
  interruptTurn(join(stateDir, coordinator.launch.id), turn);
  await eventually(() => runtime(coordinator)?.state === "idle");
  tp(["ticker", "tick", "demo"]);
  const completion = await eventually(() => nudges()[0]);
  for (const { id } of [first, review]) assert.ok(completion.split("\n")[0].includes(`${id} completed`), completion);
  await eventually(() => runtime(coordinator)?.state === "idle");

  writeInbox(project, "thread-state", review.id, "waiting on you", "Fixture approval");
  tp(["ticker", "tick", "demo"]);
  const nudge = await eventually(() => nudges()[1]);
  assert.equal(nudge.split("\n")[0], `[tp inbox] ${review.id} waiting on you`);
  const reminder = nudge.split("\n").at(-1);
  assert.match(reminder, /^Run .+ context$/);
  assert.doesNotMatch(reminder, / --root /);
  const readContext = `${reminder.slice("Run ".length)} --json`;
  const coordinatorContext = JSON.parse(run("/bin/sh", ["-c", readContext], { cwd: join(root, "demo"), env }));
  assert.equal(coordinatorContext.slug, "demo");
  await eventually(() => readFileSync(join(root, "demo", "threads", `${first.id}.task.md`), "utf8").includes("gh pr checks"));
  const queued = ["thread", "prompt", "demo", first.id, "--request-id", "followup", "--text", "wait for interrupt"];
  tp(queued);
  tp(queued);
  await eventually(() => runtime(first)?.turn && prompts(first).includes("wait for interrupt"));
  tp(["thread", "stop", "demo", first.id]);
  await eventually(() => runtime(first)?.state === "idle");
  assert.equal(prompts(first).filter((text) => text === "wait for interrupt").length, 1);
  assert.equal(readFileSync(join(root, "demo", "threads", `${first.id}.task.md`), "utf8").match(/wait for interrupt/g).length, 1);
  writeJson(ghState, { ...own, reviewDecision: "APPROVED", statusCheckRollup: [] });
  writeJson(join(temp, "reviewed.json"), { state: "CLOSED" });
  tp(["ticker", "tick", "demo"]);
  tp(["ticker", "tick", "demo"]);
  const board = JSON.parse(tp(["board", "demo", "--json"]));
  assert.equal(board.threads.find((thread) => thread.id === first.id).group, "landing");
  assert.equal(board.inbox.filter((item) => item.event === "reviewed PR closed").length, 1);
  assert.equal(board.threads.find((thread) => thread.id === review.id).reviewed_pr.state, "CLOSED");
  const keep = join(review.thread_dir, "cleanup.json");
  writeJson(keep, { keep: [{ path: ".", why: "fixture hold" }] });
  writeFileSync(join(review.thread_dir, "unarchived.log"), "ignored worktree file");
  const paneInventory = () => JSON.parse(tern("inspect", "--json"));
  const splitPane = (owner, direction) => JSON.parse(tern("split", String(owner), direction, "--cwd", temp,
    "--json", "--keep-open", "--", "/bin/sh", "-c", "while IFS= read -r line; do :; done")).block;
  const floatPane = (owner) => {
    const block = splitPane(owner, "down");
    tern("pip", String(block), "--over", String(owner), "--json");
    return block;
  };
  const neighborSplit = splitPane(first.launch.block, "right");
  const split = splitPane(review.launch.block, "right");
  const pip = floatPane(review.launch.block);
  const splitPip = floatPane(split);
  const reviewTab = paneInventory().sessions.flatMap(({ tabs }) => tabs)
    .find(({ blocks }) => blocks.some(({ id }) => id === review.launch.block));
  assert.equal(reviewTab.id, review.launch.tab);
  assert.deepEqual(reviewTab.blocks.map(({ id }) => id).sort(), [review.launch.block, split, pip, splitPip].sort());
  const reviewRecordFile = project.path("threads", `${review.id}.json`);
  const reviewRecord = readJson(reviewRecordFile);
  delete reviewRecord.launch.tab;
  writeJson(reviewRecordFile, reviewRecord);
  writeJson(join(temp, "reviewed.json"), { state: "MERGED" });
  writeFileSync(outage, "");
  tp(["ticker", "tick", "demo"]);
  assert.equal(JSON.parse(tp(["thread", "show", "demo", review.id, "--json"])).status, "open");
  rmSync(outage);
  tp(["ticker", "tick", "demo"]);
  const resolvedReview = show(review);
  assert.equal(resolvedReview.status, "resolved");
  const afterResolve = paneInventory();
  const paneIdsAfterResolve = afterResolve.panes.map(({ pane }) => pane);
  assert.deepEqual(paneIdsAfterResolve.filter((pane) => [review.launch.block, split, pip, splitPip].includes(pane)), []);
  assert.ok(afterResolve.sessions.every(({ tabs }) => tabs.every(({ id }) => id !== reviewTab.id)));
  assert.ok(paneIdsAfterResolve.includes(first.launch.block));
  assert.ok(paneIdsAfterResolve.includes(neighborSplit));
  assert.ok(paneIdsAfterResolve.includes(coordinator.launch.block));
  assert.equal(readFileSync(project.path("library", "Review", review.id, "result.txt"), "utf8"), "Claude fixture output\n");
  assert.match(resolvedReview.cleanup.blocked, /requested retention/);
  tp(["new", "dependent", "--repo", review.cwd]);
  rmSync(keep);
  const cleanupReview = ["thread", "cleanup", "demo", review.id];
  assert.match(JSON.parse(tp(cleanupReview)).blocked, /dependency uses this worktree/);
  tp(["set", "dependent", "repos.remove", review.cwd]);
  assert.equal(JSON.parse(tp([...cleanupReview, "--dry-run"])).gone, false);
  assert.ok(existsSync(review.cwd));
  tp(["ticker", "tick", "demo"]);
  assert.equal(show(review).cleanup.gone, true);
  assert.equal(existsSync(review.cwd), false);

  git("-C", first.cwd, "commit", "--allow-empty", "-qm", "Retained branch commit");
  const branchTip = git("rev-parse", first.branch);
  git("-C", first.cwd, "switch", "--quiet", "--detach");
  git("-C", first.cwd, "commit", "--allow-empty", "-qm", "Worktree-only commit");
  git("-C", first.cwd, "switch", "--quiet", first.branch);
  writeFileSync(join(first.cwd, "start.txt"), "uncommitted tracked edit");
  writeFileSync(join(first.cwd, "local-only.txt"), "untracked worktree file");
  const resolveFirst = ["thread", "resolve", "demo", first.id, "--json"];
  const cleanupFirst = ["thread", "cleanup", "demo", first.id];
  assert.match(tp(cleanupFirst, undefined, true), /resolve the thread before cleanup/);
  assert.match(tp([...resolveFirst, "--dry-run"], undefined, true), /thread cleanup --dry-run/);
  tern("pip", pane(first), "--over", String(neighborSplit), "--json");
  writeFileSync(keepBlock, `${neighborSplit}\n`);
  assert.match(tp(resolveFirst, undefined, true), /Tern block \d+ is still open/);
  assert.equal(show(first).status, "open");
  assert.ok(existsSync(first.cwd));
  rmSync(keepBlock);
  tern("close", pane(first));
  assert.ok(paneInventory().panes.some(({ pane }) => pane === neighborSplit));
  const resolved = JSON.parse(tp(resolveFirst));
  assert.equal(resolved.status, "resolved");
  assert.equal(resolved.cleanup.gone, true);
  assert.ok(paneInventory().panes.every(({ pane }) => pane !== neighborSplit));
  assert.equal(existsSync(first.cwd), false);
  const history = JSON.parse(tp(["activity", "show", "demo", first.id]));
  assert.equal(history.status, "resolved");
  assert.match(readFileSync(history.entries[0].source, "utf8"), /PR: https:\/\/github\.com\/fixtures\/example\/pull\/1/);
  assert.match(readFileSync(join(root, "demo", "threads", `${first.id}.md`), "utf8"), /PR: https:\/\/github\.com\/fixtures\/example\/pull\/1/);
  assert.equal(readFileSync(project.path("library", "Work", first.id, "result.txt"), "utf8"), "fixture output\n");
  assert.equal(JSON.parse(tp(cleanupFirst)).gone, true);
  assert.equal(readFileSync(join(repo, "start.txt"), "utf8"), "base");
  assert.equal(git("rev-parse", first.branch), branchTip);

  const bad = join(temp, "bad-cwd"), id = "missing-cwd-test";
  mkdirSync(bad);
  const launch = join(bad, "launch.json");
  writeJson(launch, { id, cwd: repo, identity: dirIdentity(repo), profile: "codex" });
  const result = JSON.parse(tern("new", "session", "bad-cwd", "--cwd", join(temp, "missing"), "--json", "--keep-open", "--",
    process.execPath, join(base, "bin", "acp-agent.mjs"), launch, `tp-launch-${id}`));
  await eventually(() => readJson(join(bad, "runtime.json"))?.ended);
  const denied = readJson(join(bad, "runtime.json"));
  assert.equal(denied.state, "error");
  assert.match(denied.error, /unexpected working directory/);
  assert.notEqual(result.block, first.launch.block);

  writeFileSync(project.path("routines", "test-reminder.md"), '+++\nschedule = "every 1m"\n+++\n\nTest reminder.\n');
  const at = Date.now();
  tick(project, { at });
  tick(project, { at: at + 60_001 });
  assert.equal(JSON.parse(tp(["inbox", "list", "demo"])).filter((item) => item.subject === "test-reminder").length, 1);

  tp(["new", "legacy"]);
  const legacy = Project.open(root, "legacy");
  const suffix = `legacy-${sha256(legacy.dir).slice(0, 10)}`;
  const legacySession = `pp-${suffix}`;
  const legacyId = "legacy-coordinator";
  const legacyLocation = legacy.path(".state", "panes", legacyId);
  for (const dir of ["queue", "sent"]) mkdirSync(join(legacyLocation, dir), { recursive: true });
  const legacyConfig = join(legacyLocation, "launch.json");
  writeJson(legacyConfig, { id: legacyId, cwd: legacy.dir, identity: dirIdentity(legacy.dir), program: claude, profile: "claude", title: "Legacy coordinator" });
  queuePrompt(legacyLocation, "Fixture legacy prompt", "launch");
  const legacyBlock = JSON.parse(tern("new", "session", legacySession, "--keep-open", "--cwd", legacy.dir, "--json", "--",
    "/usr/bin/env", "TERN_TSP=0", process.execPath, join(base, "bin", "agent.mjs"), legacyConfig, `tp-launch-${legacyId}`)).block;
  legacy.setCoordinator({ profile: "claude", launch: { id: legacyId, confirmed: true, block: legacyBlock } });
  const legacyRuntime = () => readJson(join(legacyLocation, "runtime.json"));
  const legacyProviderSession = await eventually(() => legacyRuntime()?.state === "idle" && legacyRuntime()?.session);
  tp(["open", "legacy", "--no-ticker"]);
  const legacySessions = JSON.parse(tern("inspect", "--json")).sessions.filter((session) => session.name.endsWith(suffix));
  assert.deepEqual(legacySessions.map((session) => session.name), [legacySession]);
  const legacyPane = legacy.path(".state", "panes", legacy.coordinator().launch.id);
  await eventually(() => readJson(join(legacyPane, "runtime.json"))?.state === "idle");
  assert.equal(legacy.coordinator().profile, "claude");
  assert.equal(readJson(join(legacyPane, "runtime.json")).session, legacyProviderSession);
  assert.equal(readJson(join(legacyPane, "runtime.json")).ui, "acp");
  legacy.lock(() => {
    const item = writeInbox(legacy, "routine", "reminder", "due", "Fixture reminder");
    const key = `inbox:${hashIds([item])}`;
    writeJson(join(legacyPane, "sent", `${sha256(key)}.json`), {
      text: "[pp inbox] routine reminder due\nRun pp context to read the inbox.", at: Date.now(),
    });
  });
  tp(["ticker", "tick", "legacy"]);

  const oldCoordinatorSession = runtime(coordinator).session;
  tp(["coordinator", "prompt", "demo", "--text", "wait for interrupt"]);
  await eventually(() => runtime(coordinator)?.turn && prompts(coordinator).includes("wait for interrupt"));
  const pending = "deliver after daemon restart";
  tp(["coordinator", "prompt", "demo", "--text", pending]);
  assert.equal(prompts(coordinator).includes(pending), false);
  const interrupted = start("Interrupted worker", "interrupted");
  const oldThreadSession = await eventually(() => runtime(interrupted)?.state === "idle" && runtime(interrupted).session);
  const worktreeGit = (...args) => run("git", ["-C", interrupted.cwd, ...args], { env });
  worktreeGit("checkout", "--detach", interrupted.base);
  writeFileSync(join(interrupted.cwd, "start.txt"), "working changes\n");
  tp(["thread", "prompt", "demo", interrupted.id, "--text", "wait for interrupt"]);
  await eventually(() => runtime(interrupted)?.turn && prompts(interrupted).includes("wait for interrupt"));
  const pendingThread = "continue thread after daemon restart";
  queuePrompt(paneState(interrupted), pendingThread, "pending-thread");
  assert.equal(prompts(interrupted).includes(pendingThread), false);
  const stopped = once(daemon, "exit");
  daemon.kill("SIGKILL");
  await stopped;
  rmSync(socket, { force: true });
  await startDaemon();
  const restored = JSON.parse(tp(["recover", "demo", "--json"]));
  assert.deepEqual(restored.map(({ id, resumed }) => [id, resumed]), [["coordinator", true], [interrupted.id, true]]);
  const recovered = readJson(join(root, "demo", ".state", "coordinator.json"));
  const recoveredThread = show(interrupted);
  assert.notEqual(recovered.launch.block, coordinator.launch.block);
  assert.notEqual(recoveredThread.launch.block, interrupted.launch.block);
  await eventually(() => runtime(recovered)?.state === "idle" && prompts(recovered).includes(pending));
  assert.equal(runtime(recovered).session, oldCoordinatorSession);
  assert.equal(recovered.profile, "claude");
  assert.equal(prompts(recovered).filter((text) => text === pending).length, 1);
  await eventually(() => runtime(recoveredThread)?.state === "idle" && prompts(recoveredThread).includes(pendingThread));
  assert.equal(runtime(recoveredThread).session, oldThreadSession);
  assert.equal(prompts(recoveredThread).filter((text) => text === pendingThread).length, 1);
  run("git", ["-C", interrupted.cwd, "symbolic-ref", "--quiet", "HEAD"], { env, fail: true });
  assert.equal(worktreeGit("rev-parse", "HEAD"), interrupted.base);
  assert.equal(readFileSync(join(interrupted.cwd, "start.txt"), "utf8"), "working changes\n");
  const repeated = JSON.parse(tp(["recover", "demo", "--json"]));
  assert.deepEqual(repeated.map(({ id, block, resumed }) => [id, block, resumed]), [
    ["coordinator", recovered.launch.block, undefined], [interrupted.id, recoveredThread.launch.block, undefined],
  ]);

  tp(["set", "demo", "lark", "true"]);
  tp(["set", "demo", "browser", "true"]);
  const standalone = JSON.parse(tp(["thread", "start", "demo", "--title", "Standalone", "--task-file", "-", "--json"], "Standalone fixture."));
  const standaloneLaunch = readJson(paneState(standalone, "launch.json"));
  assert.equal(standaloneLaunch.lark, true);
  assert.equal(standaloneLaunch.browser, true);
  assert.equal(standalone.lark, false);
  assert.equal(standalone.browser, false);
  tp(["set", "demo", "lark", "false"]);
  tp(["set", "demo", "browser", "false"]);
  assert.equal(standalone.cwd, project.path("agent", "scratch", "threads", standalone.id));
  assert.equal(standalone.thread_dir, project.path("agent", "threads", standalone.id));
  await eventually(() => runtime(standalone)?.state === "idle" && existsSync(join(standalone.thread_dir, "report.md")));
  writeFileSync(join(standalone.cwd, "working.log"), "Temporary output\n");
  const sharedSplit = splitPane(standalone.launch.block, "right");
  const standalonePip = floatPane(standalone.launch.block);
  tern("move", pane(recoveredThread), "right-of", pane(standalone), "--json");
  const otherPip = floatPane(recoveredThread.launch.block);
  const closed = JSON.parse(tp(["thread", "resolve", "demo", standalone.id, "--json"]));
  assert.equal(closed.status, "resolved");
  const sharedPanes = paneInventory().panes.map(({ pane }) => pane);
  assert.ok(!sharedPanes.includes(standalone.launch.block));
  assert.ok(!sharedPanes.includes(standalonePip));
  assert.ok([sharedSplit, recoveredThread.launch.block, otherPip].every((block) => sharedPanes.includes(block)));
  const archive = project.path("library", "Work", standalone.id);
  assert.equal(readFileSync(join(archive, "result.txt"), "utf8"), "fixture output\n");
  assert.equal(existsSync(join(archive, "working.log")), false);

  await context.test("deferred research preserves the thread and checks the requested commit", async () => {
    const research = start("Upstream research", "upstream-research");
    const session = await eventually(() => runtime(research)?.state === "idle" && runtime(research).session);
    const report = join(research.thread_dir, "report.md");
    const github = "https://github.com/fixtures/example/issues/42";
    writeFileSync(report, "## Report\n\nThe problem reproduces on the original release.\n");
    tp(["thread", "defer", "demo", research.id, "--github", github, "--base", research.base, "--text", "Run the fixture reproduction"]);
    const deferred = show(research);
    assert.equal(deferred.group, "deferred");
    assert.equal(deferred.live.block, undefined);
    assert.ok(!paneInventory().panes.some(({ pane: block }) => block === research.launch.block));
    assert.ok(existsSync(research.cwd));
    assert.match(tp(["thread", "restart", "demo", research.id], undefined, true), /use thread recheck/);
    assert.ok(!JSON.parse(tp(["recover", "demo", "--json"])).some(({ id }) => id === research.id));
    tp(["ticker", "tick", "demo"]);
    const summary = JSON.parse(tp(["dashboard", "demo", "--json"])).project.threads.find(({ id }) => id === research.id);
    assert.equal(summary.group, "deferred");
    assert.deepEqual(summary.research, { github, lastChecked: research.base });

    const repoGit = (...args) => run("git", ["-C", repo, ...args], { env });
    const researchGit = (...args) => run("git", ["-C", research.cwd, ...args], { env });
    repoGit("commit", "--allow-empty", "-m", "Bump the upstream fixture");
    const bumped = repoGit("rev-parse", "HEAD");
    const recheck = ["thread", "recheck", "demo", research.id, "--ref", bumped, "--json"];
    const localFile = join(research.cwd, "local-research.txt");
    writeFileSync(localFile, "preserve local work\n");
    assert.match(tp(recheck, undefined, true), /clean checkout/);
    assert.equal(readFileSync(localFile, "utf8"), "preserve local work\n");
    assert.equal(researchGit("rev-parse", "HEAD"), research.base);
    rmSync(localFile);
    const resumed = JSON.parse(tp(recheck));
    assert.equal(resumed.id, research.id);
    assert.equal(resumed.cwd, research.cwd);
    assert.equal(researchGit("rev-parse", "HEAD"), bumped);
    assert.equal(researchGit("rev-parse", research.branch), research.base);
    await eventually(() => runtime(resumed)?.state === "idle" && prompts(resumed).length === 1);
    assert.equal(runtime(resumed).session, session);
    assert.equal(JSON.parse(tp(recheck)).launch.id, resumed.launch.id);
    const recheckBrief = readFileSync(join(research.thread_dir, "brief.md"), "utf8");
    for (const value of [github, bumped, "Run the fixture reproduction"]) assert.ok(recheckBrief.includes(value));

    writeFileSync(report, `## Report\n\nStill reproducible at ${bumped}.\n`);
    tp(["thread", "defer", "demo", research.id]);
    const history = JSON.parse(tp(["activity", "show", "demo", research.id]));
    assert.ok(history.entries.some((entry) => entry.commit === bumped && entry.text.includes("Still reproducible")));
    assert.equal(show(research).research.last_checked, bumped);

    repoGit("commit", "--allow-empty", "-m", "Bump the upstream fixture again");
    const nextCommit = repoGit("rev-parse", "HEAD");
    writeFileSync(expiredSession, "");
    const fresh = JSON.parse(tp(["thread", "recheck", "demo", research.id, "--ref", nextCommit, "--json"]));
    rmSync(expiredSession);
    assert.equal(readJson(paneState(fresh, "launch.json")).resume, undefined);
    await eventually(() => runtime(fresh)?.state === "idle" && prompts(fresh).length === 1);
    assert.equal(fresh.id, research.id);
    assert.notEqual(runtime(fresh).session, session);
    assert.equal(researchGit("rev-parse", "HEAD"), nextCommit);
    const resolved = JSON.parse(tp(["thread", "resolve", "demo", research.id, "--json"]));
    assert.equal(resolved.status, "resolved");
    assert.equal(resolved.cleanup.gone, true);
  });
});

test("Tern's built-in chat controls for Claude and Codex", {
  skip: !useTern, timeout: 60_000,
}, async (context) => {
  const temp = realpathSync(mkdtempSync("/tmp/tp-chat-"));
  const control = join(temp, "control.sock");
  const ternBinary = run("/usr/bin/which", ["tern"]);
  const env = { ...process.env, TERN_CONFIG_DIR: join(temp, "config"), TERN_DAEMON_SOCKET: join(temp, "daemon.sock"),
    STENCIL_LOG_DIR: join(temp, "logs"), TERN_PANE: "", TERN_WINDOW_KEY: "", TMUX: "", STY: "", ZELLIJ: "",
  };
  const server = spawn("tern", ["serve", "--control", control], { env, cwd: temp, stdio: ["ignore", "ignore", "pipe"] });
  let serverError = "";
  server.stderr.on("data", (chunk) => { serverError += chunk; });
  context.after(async () => {
    if (existsSync(control)) spawnSync("tern", ["ctl", "--control", control, "quit"], { env, timeout: 5000 });
    if (server.exitCode === null && server.signalCode === null) {
      server.kill("SIGTERM");
      await once(server, "exit");
    }
    rmSync(temp, { force: true, recursive: true, maxRetries: 5 });
  });
  await eventually(function controlSocket() {
    if (server.exitCode !== null) assert.fail(serverError);
    return existsSync(control);
  });
  const ctl = (...args) => {
    const result = JSON.parse(run("tern", ["ctl", "--control", control, ...args], { env }));
    assert.equal(result.ok, true, `${args.join(" ")}: ${result.error}`);
    return result;
  };
  const tree = (selector) => ctl("tree", selector).nodes ?? [];
  const text = (selector) => tree(selector).map((node) => node.text).join("\n");
  const type = (value) => ctl("type", JSON.stringify(value));
  const findNamed = (node, name) => {
    if (!node || typeof node !== "object") return;
    if (name.test(node.name ?? "")) return node;
    for (const child of Object.values(node)) {
      const found = findNamed(child, name);
      if (found) return found;
    }
  };
  const accessible = (name) => findNamed(ctl("a11y"), name);
  const clickNamed = (name) => {
    const node = accessible(name);
    assert.ok(node, `missing native control ${name}`);
    const [left, top, width, height] = node.bounds;
    ctl("click", String(left + width / 2), String(top + height / 2));
  };
  ctl("size", "1280", "1200");
  async function ready(state, selector, word) {
    try {
      await eventually(() => {
        assert.notEqual(state(), "error");
        return state() === "idle" && text(selector).includes(word);
      });
    } catch (error) {
      throw new Error(`${state()} waiting for ${word}\n${text(selector)}\n${text(".sf-dock")}`, { cause: error });
    }
  }

  async function launch(profile, name, initialMode) {
    const cwd = join(temp, profile), native = join(cwd, "tern");
    const file = join(cwd, "launch.json"), id = `tp-launch-${profile}`;
    for (const dir of ["queue", "sent", "library", "tern"]) mkdirSync(join(cwd, dir), { recursive: true });
    writeJson(file, {
      id: profile, cwd, profile, identity: dirIdentity(cwd),
      adapter: { command: process.execPath, args: [acpFixture, profile], env: { INITIAL_AGENT_MODE: "workspace-write" } },
      tern: { command: ternBinary },
    });
    writeJson(join(native, "settings.json"), { agents: {
      custom: [{ id, name, command: process.execPath, args: [join(base, "bin", "acp-agent.mjs"), file, id] }],
      own_tools: [id],
    } });
    ctl("ready");
    const pane = ctl("state").focused.id;
    type(`cd ${quote(cwd)} && TERN_PANE=${pane} TERN_TSP=1 TERN_CONFIG_DIR=${quote(native)} exec ${quote(ternBinary)} acp ${id}`);
    ctl("key", "Enter");
    const runtime = () => readJson(join(cwd, "runtime.json"));
    const state = () => runtime()?.state;
    await ready(state, ".sf-dock", initialMode);
    assert.ok(text(".sf-dock").includes("Fixture model"));
    assert.equal(runtime().ui, "acp");
    type(`Read ${JSON.stringify(join(cwd, "brief.md"))} and perform the task.`);
    ctl("key", "Enter");
    await eventually(() => state() === "blocked" && accessible(/^Allow once$/) && accessible(/^Deny escape$/));
    return { cwd, state };
  }

  const claude = await launch("claude", "Claude Code", "Manual");
  clickNamed(/^Choose enter\b/);
  await eventually(() => claude.state() === "idle");
  assert.equal(readFileSync(join(claude.cwd, "library", "result.txt"), "utf8"), "Claude fixture output\n");
  type("消息第一行");
  ctl("key", "Shift+Enter");
  type("消息第二行");
  await eventually(() => text(".sf-editor").includes("消息第二行"));
  ctl("key", "Enter");
  const delivered = (cwd, expected) => readFileSync(join(cwd, "prompts.jsonl"), "utf8")
    .split("\n").includes(JSON.stringify(expected));
  await eventually(() => claude.state() === "idle" && delivered(claude.cwd, "消息第一行\n消息第二行"));
  type("ask a question");
  ctl("key", "Enter");
  await ready(claude.state, ".sf-main p", "Which format?");
  type("Summary");
  ctl("key", "Enter");
  await ready(claude.state, ".sf-main p", "Question answered");
  type("wait for interrupt");
  ctl("key", "Enter");
  await eventually(() => claude.state() === "working" && accessible(/^Stop esc$/));
  clickNamed(/^Stop esc$/);
  await ready(claude.state, ".sf-main p", "Fixture interrupted");
  assert.equal(accessible(/^Stop esc$/), undefined);

  ctl("tab", "new");
  const codex = await launch("codex", "Codex", "Workspace access");
  clickNamed(/^Deny escape$/);
  await eventually(() => codex.state() === "idle");
  assert.equal(existsSync(join(codex.cwd, "library", "result.txt")), false);
  assert.match(readFileSync(join(codex.cwd, "report.md"), "utf8"), /Denied in fixture/);
  clickNamed(/^Model: Fixture model\b/);
  await eventually(() => accessible(/^Another model$/));
  clickNamed(/^Another model$/);
  ctl("key", "Enter");
  await ready(codex.state, ".sf-dock", "Another model");
  ctl("key", "Shift+Tab");
  await ready(codex.state, ".sf-dock", "Plan");
});
