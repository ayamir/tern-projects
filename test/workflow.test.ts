import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { agentAdapter, profileSettings } from "../orchestrator/config.ts";
import { chooseProfile, claudeUsageWindows, codexUsageWindows } from "../orchestrator/quota.ts";
import { quote, readJson, sha256, writeJson } from "../orchestrator/lib.ts";
import { hashIds, pendingNudges, write as writeInbox } from "../orchestrator/inbox.ts";
import { promptReceipt, queuePrompt } from "../orchestrator/prompt-queue.ts";
import { dirIdentity } from "../orchestrator/working-copy.ts";
import { tick } from "../orchestrator/ticker.ts";
import { Project } from "../orchestrator/project.ts";
import type { QuotaCandidate, QuotaSource, QuotaWindow } from "../orchestrator/quota.ts";
import type { AcpMessage, SessionResult, TurnResult } from "../orchestrator/acp-client.ts";
import type { ActivityCard } from "../orchestrator/activity.ts";
import type { DashboardProject } from "../orchestrator/dashboard.ts";
import type { RuntimeRecord } from "../orchestrator/types.ts";

interface ConfigOption { id: string; currentValue: string }
// A node of Tern's control tree or accessibility tree.
interface UiNode { name?: string; text?: string; bounds: [number, number, number, number] }

const base = fileURLToPath(new URL("..", import.meta.url));
const command = join(base, "bin", "tp.ts");
const acpFixture = fileURLToPath(new URL("fixtures/acp.ts", import.meta.url));
const useTern = process.env.TP_REAL_TERN === "1";

interface RunOptions { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; fail?: boolean }

function run(program: string, args: string[], { cwd, env = process.env, input, fail = false }: RunOptions = {}): string {
  const result = spawnSync(program, args, { cwd, env, input, encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status === 0, !fail, `${program} ${args.join(" ")}\n${result.stdout}${result.stderr}${result.error ?? ""}`);
  if (!fail && result.stderr.includes(" demo/")) console.error(result.stderr.trim());
  return fail ? result.stderr : result.stdout.trim();
}

async function eventually<T>(check: () => T, timeout = 9000): Promise<NonNullable<T>> {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const result = check();
    if (result) return result as NonNullable<T>;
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
  const runner = spawn(process.execPath, [join(base, "bin", "acp-agent.ts"), config, "tp-launch-receipt"], {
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
  const request = (id: number, method: string, params: unknown) => runner.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  const runtime = () => readJson<RuntimeRecord>(join(cwd, "runtime.json"));
  request(1, "session/new", { cwd });
  const sessionId = await eventually(() => runtime()?.state === "idle" && runtime()!.session);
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
    const runner = spawn(process.execPath, [join(base, "bin", "acp-agent.ts"), config, "tp-launch-mode"], {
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
    let reply: AcpMessage | undefined;
    responses.on("line", (line) => {
      const message = JSON.parse(line);
      if (message.id === 1) reply = message;
    });
    const configOptions = [{ configId: "mode", value: "plan" }, { configId: "model", value: "fixture-model" }];
    const settings = { env, apiKeyHelper: "/bad/gateway-key-helper" };
    const params = { cwd, sessionId, configOptions, _meta: { claudeCode: { options: { env, settings } } } };
    runner.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/load", params })}\n`);
    const { result } = await eventually(() => reply, 3500) as { result: { sessionId: string; configOptions: ConfigOption[] } };
    assert.equal(result.sessionId, sessionId);
    assert.equal(result.configOptions.find(({ id }: ConfigOption) => id === "mode")!.currentValue, mode);
    assert.equal(result.configOptions.find(({ id }: ConfigOption) => id === "model")!.currentValue, native ? "another-model" : "fixture-model");
    assert.equal(readJson<RuntimeRecord>(join(cwd, "runtime.json"))!.startup_mode, mode);
  });
}

for (const settings of [
  { title: "configures a new Antigravity session and steers during permission wait", model: "another-model", thinking: "high" },
  { title: "restores the Orchestrator model without a thinking option", model: "gemini-pro-orchestrator", resume: "original-session" },
] as { title: string; model: string; thinking?: string; resume?: string }[]) {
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
    const runner = spawn(process.execPath, [join(base, "bin", "acp-agent.ts"), config, "tp-launch-antigravity"], {
      cwd, env: { ...process.env, TERN_PANE: "1", TERN_CONFIG_DIR: native }, stdio: ["pipe", "pipe", "inherit"],
    });
    const responses = new Map<number, AcpMessage>();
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
    const send = (method: string, params: unknown, id?: number) => runner.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const reply = (id: number) => eventually(() => responses.get(id));
    const runtime = () => readJson<RuntimeRecord>(join(cwd, "runtime.json"));
    const readTexts = (file: string) => readFileSync(join(cwd, file), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    send("initialize", { protocolVersion: 1 }, 1);
    assert.deepEqual(((await reply(1)).result as SessionResult)._meta, { antigravity: { tier: true }, steering: { supported: true } });
    send(settings.resume ? "session/resume" : "session/new", { cwd, sessionId: settings.resume }, 2);
    const { sessionId, configOptions } = (await reply(2)).result as { sessionId: string; configOptions: ConfigOption[] };
    if (settings.resume) assert.equal(sessionId, settings.resume);
    const applied = Object.fromEntries(configOptions.map(({ id, currentValue }: ConfigOption) => [id, currentValue]));
    assert.deepEqual(applied, { model: settings.model, mode: "default", ...(settings.thinking && { thought_level: settings.thinking }) });
    assert.equal(runtime()!.state, "idle");
    assert.equal(runtime()!.startup_mode, mode);
    assert.equal(responses.size, 2);
    if (settings.resume) return;

    const prompt = (text: string) => ({ sessionId, prompt: [{ type: "text", text }] });
    send("session/prompt", prompt("wait for permission"), 3);
    const turn = await eventually(() => runtime()?.state === "blocked" && runtime()!.turn);
    for (const [id, text] of [[4, "Use the updated instructions"], [5, "Keep the tool running"], [6, "decline steering"]] as [number, string][]) {
      queuePrompt(cwd, text, text, { steer: true });
      await eventually(() => existsSync(sendLog) && readFileSync(sendLog, "utf8").includes(text));
      send("_session/steering", prompt(text), id);
      const result = await eventually(() => responses.get(id) ?? responses.get(3));
      assert.equal(responses.has(3), false, "the original Tern turn stays open during steering");
      assert.equal(runtime()!.turn, turn);
      assert.equal(runtime()!.state, "blocked");
      if (text !== "decline steering") {
        assert.equal((result.result as TurnResult).outcome, "injected");
        assert.equal(promptReceipt(cwd, text, { sentOnly: true })!.text, text);
      } else {
        assert.equal(result.error!.message, "Fixture declined steering");
        assert.equal(promptReceipt(cwd, text, { sentOnly: true }), null);
        assert.equal(promptReceipt(cwd, text)!.text, text);
      }
    }
    send("session/cancel", { sessionId });
    assert.equal(((await reply(3)).result as TurnResult).stopReason, "cancelled");
    send("_session/steering", prompt("decline steering"), 7);
    assert.equal(((await reply(7)).result as TurnResult).outcome, "promptRequired");
    send("session/prompt", prompt("decline steering"), 8);
    await reply(8);
    assert.equal(promptReceipt(cwd, "decline steering", { sentOnly: true })!.text, "decline steering");
    assert.deepEqual(readTexts("steers.jsonl"), ["Use the updated instructions", "Keep the tool running", "decline steering"]);
    assert.deepEqual(readTexts("prompts.jsonl"), ["wait for permission", "decline steering"]);
  });
}

test("project layout and canonical entry point have no daemon dependency", (context) => {
  const temp = realpathSync(mkdtempSync("/tmp/tp-layout-"));
  context.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "workspace");
  const tp = (...args: string[]) => run(process.execPath, [command, "--root", root, ...args]);
  assert.match(tp("help"), /^TP \(Tern Project\)\n\ntp new /);
  assert.equal(tp("new", "sample", "--goal", "A goal containing # and ["), join(root, "sample"));
  const listing = tp("list", "--json");
  assert.deepEqual(JSON.parse(listing), [{ slug: "sample", name: "Sample", status: "active" }]);
  assert.ok(readFileSync(join(root, "sample", "AGENTS.md"), "utf8").includes(quote(join(base, "bin", "tp"))));
  assert.deepEqual(Object.keys(readJson<object>(join(root, "sample", ".state", "project.json"))!), ["owner", "schemaVersion", "status", "created"]);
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
  const tp = (...args: string[]) => run(process.execPath, [command, "--root", root, ...args]);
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
  const tp = (...args: string[]) => run(linked, ["--root", root, ...args], { env, cwd: temp });
  assert.equal(run(linked, ["--node", "-p", "process.cwd()"], { env, cwd: temp }), temp);

  tp("new", "demo");
  tp("dashboard", "install", "demo");
  const config = readJson<{ tp: string; node?: string }>(join(temp, "plugin-data", "tp-dashboard", "tp.json"))!;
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
  const receipt = readJson<{ text: string }>(join(location, "queue", `${sha256(`inbox:${hashIds([item])}`)}.json`))!;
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
  const tp = (...args: string[]) => run(process.execPath, [command, "--root", root, ...args], { env });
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
  const { projects }: { projects: DashboardProject[] } = JSON.parse(tp("dashboard", "--json"));
  assert.deepEqual(projects.map(({ slug }) => slug), ["broken", "paused", "sample"]);
  assert.match(projects[0].error!, /no front matter/);
  assert.equal(projects[1].status, "paused");
  assert.deepEqual(projects[2].threads, [
    { id: "t-0001", title: "Open", profile: "research-gpt", role: "researcher", group: "waiting-on-you", state: "unstarted",
      pr: { url: pr, state: "OPEN" }, interactions: [], views: [] },
  ]);
  assert.deepEqual(projects[2].resolvedThreads.map(({ id }) => id), ["t-0002"]);
  assert.deepEqual(projects[2].inbox, [{ id: item, summary: "Review the report", body: "Report contents" }]);
  assert.deepEqual(projects[2].activity.map(({ id, role, latest }) => `${id} ${role} ${latest!.text}`).sort(), [
    "t-0001 researcher Sample conclusion", "t-0002 reviewer Review conclusion",
  ]);
  assert.equal(JSON.parse(tp("activity", "show", "sample", "t-0002")).role, "reviewer");
  assert.deepEqual(JSON.parse(tp("dashboard", "sample", "--json")).project, projects[2]);
  const scoped: DashboardProject = JSON.parse(tp("dashboard", "paused", "--json")).project;
  assert.equal(scoped.threads[0].title, "Other project");
  assert.equal(scoped.threads[0].role, "worker");
  assert.deepEqual(scoped.inbox, [{ id: otherItem, summary: "Other project's report", body: "Report contents" }]);
  assert.deepEqual(scoped.activity.map(({ latest }) => latest!.text), ["Other conclusion"]);
  assert.equal(existsSync(project.path(".state", "inbox-seen.json")), false);
  assert.equal(existsSync(other.path(".state", "inbox-seen.json")), false);
});

test("dashboard repository edits stay within the project and validate before writing", (context) => {
  const temp = realpathSync(mkdtempSync("/tmp/tp-dashboard-repos-"));
  context.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "workspace");
  const env = { ...process.env, TP_TERN: "/usr/bin/false" };
  const args = ["--root", root];
  const tp = (...argv: string[]) => run(process.execPath, [command, ...args, ...argv], { env });
  const [first, second, replacement] = ["first checkout", "second checkout", "replacement 代码"].map((name) => {
    const path = join(temp, name);
    mkdirSync(path);
    run("git", ["init", "-q", path]);
    return path;
  });
  tp("new", "demo", "--repo", first);
  tp("new", "other", "--repo", first);
  const repos = (slug = "demo"): string[] => JSON.parse(tp("dashboard", slug, "--json")).project.repos.map(({ path }: { path: string }) => path);
  const changeArgs = (action: string, ...paths: string[]) => ["set", "demo", `repos.${action}`, "--json", "--", ...paths];
  const change = (action: string, ...paths: string[]): string[] => JSON.parse(tp(...changeArgs(action, ...paths))).repos.map(({ path }: { path: string }) => path);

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
  const tp = (...args: string[]) => run(process.execPath, [command, "--root", root, ...args], { env });
  tp("new", "demo");
  const project = Project.open(root, "demo");
  const setReport = (id: string, title: string, report: string, date: string) => {
    const path = project.path("threads", `${id}.json`);
    writeFileSync(project.path("threads", `${id}.md`), report);
    writeJson(path, { ...readJson<object>(path), id, title, status: "open", report_hash: sha256(report), last_report_change: date });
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
  assert.deepEqual(JSON.parse(tp("activity", "list", "demo")).map(({ id, latest, count }: ActivityCard) => [id, latest!.text, count]), [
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
  assert.deepEqual(history.entries.map(({ kind }: { kind: string }) => kind), ["decision", "question", "report", "report"]);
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
  const tp = (...input: string[]) => run(process.execPath, [...args, ...input]);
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
  assert.deepEqual(["codex", "claude", "antigravity"].map((name) => profiles.get(name)!.mode), ["agent", "auto", "auto"]);
  assert.equal(profiles.get("fable")!.mode, "auto");
  assert.equal(profiles.get("manual-claude")!.mode, "default");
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
  const rate = (usedPercent: number) => ({ primary: { usedPercent, windowDurationMins: 10080, resetsAt: Date.parse(reset) / 1000 } });
  const codex = codexUsageWindows({ rateLimits: rate(65), rateLimitsByLimitId: {
    codex: rate(65), codex_gpt_6_2_astra: rate(100), code_review: rate(100),
  } });
  assert.deepEqual(codex, [
    { name: "7 days", remaining: 35, resetsAt: reset },
    { name: "7 days · gpt-6-2-astra", remaining: 0, resetsAt: reset },
  ]);
  const subscriptions: { provider: string; windows: QuotaWindow[] }[] = [{ provider: "claude", windows: claude }, { provider: "codex", windows: codex }];
  const opus = { name: "opus", model: "claude-opus-5-5[1m]", quota_provider: "claude" };
  const fable = { name: "fable", model: "claude-fable-5-2[1m]", quota_provider: "claude" };
  const sol = { name: "sol", model: "gpt-6.2-sol", quota_provider: "codex" };
  const astra = { name: "astra", model: "gpt-6.2-astra", quota_provider: "codex" };
  const choose = (...profiles: QuotaCandidate[]) => chooseProfile(profiles, "sol", async ({ providers }) => ({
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
  const tp = (...args: string[]) => run(process.execPath, [command, "--root", root, ...args], { env });
  writeFileSync(join(root, "magpie"), `#!/bin/sh
touch ${quote(magpieCalled)}
exit 1
`, { mode: 0o700 });
  writeFileSync(codex, `#!/bin/sh
exec ${quote(process.execPath)} ${quote(fileURLToPath(new URL("fixtures/codex.ts", import.meta.url)))} "$@"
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
  const usage = (remaining: number) => writeJson(antigravity, { status: "SUCCESS", command: { data: { groups: [
    { name: "Gemini Models", buckets: [
      { id: "gemini-weekly", window: "weekly", remaining_fraction: remaining, reset_time: reset },
      { id: "gemini-5h", window: "5h", remaining_fraction: 0.9, reset_time: new Date(Date.now() + 18_000_000).toISOString() },
    ] },
    { name: "Claude and GPT models", buckets: [
      { id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
    ] },
  ] } } });
  usage(0.8);
  const { sources }: { sources: QuotaSource[] } = JSON.parse(tp("quota", "--json"));
  assert.deepEqual(sources.map(({ id }) => id), ["claude", "codex", "antigravity"]);
  assert.equal(sources[0].error, "unavailable");
  assert.equal(sources[1].subscriptions[0].windows[0].remaining, 35);
  const windows = sources[2].subscriptions[0].windows;
  assert.deepEqual(windows.map(({ name, group, remaining }) => [name, group, remaining]), [
    ["Weekly", "Gemini Models", 80], ["5 hours", "Gemini Models", 90], ["Weekly", "Claude and GPT models", 100],
  ]);
  assert.equal(windows[2].resetsAt, undefined);

  const choose = (...names: string[]) => JSON.parse(tp("profile", "choose", "demo", ...names));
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
// Worker running, which this flow asserts the opposite of. test/real-tern-attach.test.ts covers
// Tern with independent launches; worktree, PR, recovery and resolution flows run without Tern.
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
  const ctl = (...args: string[]) => {
    const result = JSON.parse(run("tern", ["ctl", "--control", control, ...args], { env }));
    assert.equal(result.ok, true, `${args.join(" ")}: ${result.error}`);
    return result;
  };
  const tree = (selector: string): UiNode[] => ctl("tree", selector).nodes ?? [];
  const text = (selector: string) => tree(selector).map((node) => node.text).join("\n");
  const type = (value: string) => ctl("type", JSON.stringify(value));
  const findNamed = (node: unknown, name: RegExp): UiNode | undefined => {
    if (!node || typeof node !== "object") return;
    if (name.test((node as UiNode).name ?? "")) return node as UiNode;
    for (const child of Object.values(node)) {
      const found: UiNode | undefined = findNamed(child, name);
      if (found) return found;
    }
  };
  const accessible = (name: RegExp) => findNamed(ctl("a11y"), name);
  const allowOnce = /^Allow once(?: enter)?$/;
  const clickNamed = (name: RegExp) => {
    const node = accessible(name);
    assert.ok(node, `missing native control ${name}`);
    const [left, top, width, height] = node!.bounds;
    ctl("click", String(left + width / 2), String(top + height / 2));
  };
  ctl("size", "1280", "1200");
  async function ready(state: () => string | undefined, selector: string, word: string) {
    try {
      await eventually(() => {
        assert.notEqual(state(), "error");
        return state() === "idle" && text(selector).includes(word);
      });
    } catch (error) {
      throw new Error(`${state()} waiting for ${word}\n${text(selector)}\n${text(".sf-dock")}`, { cause: error });
    }
  }

  async function launch(profile: string, name: string, initialMode: string) {
    const cwd = join(temp, profile), native = join(cwd, "tern");
    const file = join(cwd, "launch.json"), id = `tp-launch-${profile}`;
    for (const dir of ["queue", "sent", "library", "tern"]) mkdirSync(join(cwd, dir), { recursive: true });
    writeJson(file, {
      id: profile, cwd, profile, identity: dirIdentity(cwd),
      adapter: { command: process.execPath, args: [acpFixture, profile], env: { INITIAL_AGENT_MODE: "workspace-write" } },
      tern: { command: ternBinary },
    });
    writeJson(join(native, "settings.json"), { agents: {
      custom: [{ id, name, command: process.execPath, args: [join(base, "bin", "acp-agent.ts"), file, id] }],
      own_tools: [id],
    } });
    ctl("ready");
    const pane = ctl("state").focused.id;
    type(`cd ${quote(cwd)} && TERN_PANE=${pane} TERN_TSP=1 TERN_CONFIG_DIR=${quote(native)} exec ${quote(ternBinary)} acp ${id}`);
    ctl("key", "Enter");
    const runtime = () => readJson<RuntimeRecord>(join(cwd, "runtime.json"));
    const state = () => runtime()?.state;
    await ready(state, ".sf-dock", initialMode);
    assert.ok(text(".sf-dock").includes("Fixture model"));
    assert.equal(runtime()!.ui, "acp");
    type(`Read ${JSON.stringify(join(cwd, "brief.md"))} and perform the task.`);
    ctl("key", "Enter");
    await eventually(() => state() === "blocked" && accessible(allowOnce) && accessible(/^Deny escape$/));
    return { cwd, state };
  }

  const claude = await launch("claude", "Claude Code", "Manual");
  const choose = /^Choose enter\b/;
  clickNamed(accessible(choose) ? choose : allowOnce);
  await eventually(() => claude.state() === "idle");
  assert.equal(readFileSync(join(claude.cwd, "library", "result.txt"), "utf8"), "Claude fixture output\n");
  type("消息第一行");
  ctl("key", "Shift+Enter");
  type("消息第二行");
  await eventually(() => text(".sf-editor").includes("消息第二行"));
  ctl("key", "Enter");
  const delivered = (cwd: string, expected: string) => readFileSync(join(cwd, "prompts.jsonl"), "utf8")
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
  clickNamed(/^Mode: Workspace access\b/);
  await eventually(() => accessible(/^Plan$/));
  clickNamed(/^Plan$/);
  ctl("key", "Enter");
  await ready(codex.state, ".sf-dock", "Plan");
});
