import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { readJson, writeJson } from "../orchestrator/lib.ts";
import { dirIdentity } from "../orchestrator/working-copy.ts";
import { base, eventually, fixture } from "./fixtures/runs.ts";
import type { AcpMessage } from "../orchestrator/acp-client.ts";
import type { ThreadRow } from "../orchestrator/thread-records.ts";
import type { LaunchConfig, LaunchRecord } from "../orchestrator/types.ts";

type Shown = ThreadRow & { launch: LaunchRecord; report: string };
type Run = ReturnType<typeof fixture>;
const start = (request = "first") => ["thread", "start", "alpha", "--title", "排查宿主环境", "--task-file", "-", "--request-id", request];
const show = (run: Run, id: string) => run.json<Shown>(["thread", "show", "alpha", id]);
const idle = (run: Run, id: string) => eventually(() => { const row = show(run, id); return row.live.state === "idle" && row; });
const launch = (run: Run, row: Shown) => readJson<LaunchConfig>(join(run.root, "alpha", ".state", "runs", row.launch.id, "launch.json"))!;

test("显式 --unsandboxed 持久化 none，直接启动并完成报告、进度与重新连接", async (context) => {
  const run = fixture(context);
  run.tp(["new", "alpha"]);
  const started = run.json<Shown>([...start(), "--unsandboxed"], { input: "检查宿主环境。" });
  const row = await idle(run, started.id);
  assert.equal(row.sandbox, "none");
  const config = launch(run, row);
  assert.equal(config.sandbox, "none");
  assert.equal(config.cwd, row.cwd);
  assert.deepEqual(config.additionalDirectories, [row.thread_dir]);
  assert.match(readFileSync(config.brief!, "utf8"), /unsandboxed/);
  assert.match(row.report, /Approved in fixture/);
  assert.equal(row.progress!.percent, 90);
  assert.equal(readFileSync(join(row.thread_dir, "library", "result.txt"), "utf8"), "fixture output\n");
  assert.equal(existsSync(run.sandboxLog), false, "无沙箱启动不应调用 Safehouse");
  const attached = run.json<{ thread: Shown; report: string }>(["thread", "attach", "alpha", row.id, "--frontend", "cli"]);
  assert.equal(attached.thread.launch.id, row.launch.id);
  assert.equal(attached.report, row.report);
});

test("restart 保留原模式，显式开关在原线程双向切换，冲突开关不写记录", async (context) => {
  const run = fixture(context);
  run.tp(["new", "alpha"]);
  const started = run.json<Shown>(start(), { input: "保持线程与会话。" });
  let row = await idle(run, started.id);
  const original = [row.cwd, row.branch, row.thread_dir, row.live.session];
  const restart = (...flags: string[]) => run.json<Shown>(["thread", "restart", "alpha", row.id, ...flags]);
  const record = () => readFileSync(join(run.root, "alpha", "threads", `${row.id}.json`), "utf8");
  const before = record(), runs = run.runDirs("alpha");
  assert.match(run.fail(["thread", "restart", "alpha", row.id, "--unsandboxed", "--sandboxed"]).stderr, /不能同时/);
  assert.equal(record(), before);
  assert.deepEqual(run.runDirs("alpha"), runs);
  const first = row.launch.id;
  row = restart("--unsandboxed");
  assert.equal(row.sandbox, "none");
  assert.notEqual(row.launch.id, first, "空闲启动也必须真正切换模式");
  assert.equal(launch(run, row).sandbox, "none");
  assert.equal(launch(run, row).resume, original[3]);
  row = await idle(run, row.id);
  assert.deepEqual([row.cwd, row.branch, row.thread_dir, row.live.session], original);
  assert.equal(restart().sandbox, "none");
  row = restart("--fresh");
  assert.equal(row.sandbox, "none");
  assert.equal(launch(run, row).sandbox, "none");
  row = await idle(run, row.id);
  const unsandboxed = row.launch.id;
  row = restart("--sandboxed");
  assert.notEqual(row.launch.id, unsandboxed);
  assert.equal(row.sandbox, "safehouse");
  assert.equal(launch(run, row).sandbox, "safehouse");
  assert.doesNotMatch(readFileSync(launch(run, row).brief!, "utf8"), /unsandboxed/);
  row = await idle(run, row.id);
  assert.equal(restart().sandbox, "safehouse");
});

test("show 的文本与 JSON 明示 unsandboxed，旧线程缺字段时展示 safehouse", async (context) => {
  const run = fixture(context);
  run.tp(["new", "alpha"]);
  const started = run.json<Shown>([...start(), "--unsandboxed"], { input: "展示运行模式。" });
  await idle(run, started.id);
  assert.match(run.tp(["thread", "show", "alpha", started.id]), /Sandbox: none.*unsandboxed/);
  assert.equal(run.json<{ unsandboxed: boolean }>(["thread", "show", "alpha", started.id]).unsandboxed, true);
  const legacy = run.json<Shown>(start("legacy"), { input: "展示旧版默认记录。" });
  await idle(run, legacy.id);
  const recordPath = join(run.root, "alpha", "threads", `${legacy.id}.json`);
  const record = readJson<Shown>(recordPath)!;
  delete record.sandbox;
  writeJson(recordPath, record);
  assert.equal(show(run, legacy.id).sandbox, "safehouse");
  assert.equal(run.json<{ unsandboxed: boolean }>(["thread", "show", "alpha", legacy.id]).unsandboxed, false);
  assert.match(run.tp(["thread", "show", "alpha", legacy.id]), /Sandbox: safehouse/);
});

for (const role of ["worker", "reviewer", "researcher"]) {
  test(`${role} 默认持久化 safehouse，并通过 Safehouse 完成任务`, async (context) => {
    const run = fixture(context);
    run.tp(["new", "alpha"]);
    const started = run.json<Shown>([...start(), "--role", role], { input: "默认仍须使用沙箱。" });
    const row = await idle(run, started.id);
    assert.equal(row.sandbox, "safehouse");
    assert.equal(readJson<Shown>(join(run.root, "alpha", "threads", `${row.id}.json`))!.sandbox, "safehouse");
    assert.equal(launch(run, row).sandbox, "safehouse");
    assert.match(readFileSync(run.sandboxLog, "utf8"), /sandbox\/worker\.sb/);
  });
}

test("无沙箱不要求 Safehouse 或专用服务，并允许宿主目录包含冒号", async (context) => {
  const run = fixture(context);
  const repo = run.repo("host:repo");
  run.tp(["new", "alpha", "--repo", repo]);
  for (const setting of ["local_test_runtime", "browser", "internal_server_ssh"]) run.tp(["set", "alpha", setting, "true"]);
  renameSync(join(run.tools, "safehouse"), join(run.tools, "disabled-safehouse"));
  const env = { PATH: [run.tools, "/usr/bin", "/bin"].join(delimiter) };
  const started = run.json<Shown>([...start(), "--kind", "checkout", "--repo", repo, "--unsandboxed"], { input: "直接使用宿主目录。", env });
  const row = await idle(run, started.id);
  assert.equal(row.cwd, repo);
  assert.equal(row.sandbox, "none");
  assert.equal(existsSync(run.sandboxLog), false);
  assert.match(row.report, /Approved in fixture/);
  assert.doesNotMatch(readFileSync(launch(run, row).brief!, "utf8"), /tp-host-test|tp-ide-test|read-only release and private Codex state/);
  const restarted = run.json<Shown>(["thread", "restart", "alpha", row.id, "--fresh"], { env });
  await idle(run, row.id);
  assert.equal(launch(run, restarted).sandbox, "none");
  const before = readFileSync(join(run.root, "alpha", "threads", `${row.id}.json`), "utf8");
  assert.match(run.fail(["thread", "restart", "alpha", row.id, "--sandboxed"], { env }).stderr, /executable not found: safehouse/);
  assert.equal(readFileSync(join(run.root, "alpha", "threads", `${row.id}.json`), "utf8"), before);
  assert.match(run.fail(start("default"), { input: "仍要求 Safehouse。", env }).stderr, /executable not found: safehouse/);
});

test("启动请求将无沙箱模式计入去重，重放不同模式的同一请求 ID 被拒绝", async (context) => {
  const run = fixture(context);
  run.tp(["new", "alpha"]);
  const input = "同一任务的显式模式不能被忽略。";
  const first = run.json<Shown>(start(), { input });
  assert.match(run.fail([...start(), "--unsandboxed"], { input }).stderr, /different inputs/);
  const noRequest = start().slice(0, -2);
  const second = run.json<Shown>([...noRequest, "--unsandboxed"], { input });
  assert.notEqual(second.id, first.id);
  assert.equal(second.sandbox, "none");
  assert.equal(run.json<Shown>([...noRequest, "--unsandboxed"], { input }).id, second.id);
});

test("忙碌时切换先拒绝且保留记录，--revoke 结束原启动后才应用模式", async (context) => {
  const run = fixture(context);
  run.tp(["new", "alpha"]);
  const started = run.json<Shown>(start(), { input: "等待切换。" });
  await idle(run, started.id);
  run.tp(["thread", "prompt", "alpha", started.id, "--text", "hold for steering"]);
  await eventually(() => show(run, started.id).live.state === "working");
  const record = () => readFileSync(join(run.root, "alpha", "threads", `${started.id}.json`), "utf8");
  const before = record();
  assert.match(run.fail(["thread", "restart", "alpha", started.id, "--unsandboxed"]).stderr, /--revoke/);
  assert.equal(record(), before);
  const restarted = run.json<Shown>(["thread", "restart", "alpha", started.id, "--unsandboxed", "--revoke"]);
  assert.notEqual(restarted.launch.id, started.launch.id);
  assert.equal(restarted.sandbox, "none");
  assert.equal(launch(run, restarted).sandbox, "none");
});

// Run the real ACP relay at its native frontend boundary. The adapter records only synthetic
// environment values and requests fs/terminal access; it never reads the user's SSH state.
for (const { name, sandbox, brief, sandboxed } of [
  { name: "旧启动有 brief、无 sandbox", brief: true, sandboxed: true },
  { name: "显式 safehouse、无 brief", sandbox: "safehouse", brief: false, sandboxed: true },
  { name: "显式 none 覆盖 brief", sandbox: "none", brief: true, sandboxed: false },
  { name: "协调者无 brief、无 sandbox", brief: false, sandboxed: false },
] as const) {
  test(`ACP ${name}：实际启动、能力声明及 fs/terminal 转发符合模式`, async (context) => {
    const run = fixture(context);
    const cwd = join(run.temp, "relay");
    mkdirSync(cwd);
    const adapter = join(cwd, "adapter.mjs"), observed = join(cwd, "observed.json");
    if (brief) writeFileSync(join(cwd, "brief.md"), "检查启动模式。\n");
    writeFileSync(adapter, `
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const emit = (frame) => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
const replies = [];
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    writeFileSync('observed.json', JSON.stringify({ capabilities: message.params.clientCapabilities,
      marker: process.env.TP_UNSANDBOXED_PROBE, ssh: process.env.SSH_AUTH_SOCK }));
    emit({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  } else if (message.method === 'session/prompt') {
    emit({ id: 'fs', method: 'fs/read_text_file', params: { sessionId: 'fixture', path: '/tmp/fixture-file' } });
    emit({ id: 'terminal', method: 'terminal/create', params: { sessionId: 'fixture', command: 'true' } });
  } else if (!message.method) {
    replies.push(message);
    writeFileSync('replies.json', JSON.stringify(replies));
  }
});
`);
    const config = join(cwd, "launch.json");
    writeJson(config, { id: "fixture", cwd, identity: dirIdentity(cwd), profile: "codex", sandbox,
      ...(brief && { brief: join(cwd, "brief.md") }), adapter: { command: process.execPath, args: [adapter] } });
    const child = spawn(process.execPath, [join(base, "bin", "acp-agent.ts"), config, "tp-launch-fixture"], {
      cwd, env: { ...run.env, TERN_PANE: "1", TP_UNSANDBOXED_PROBE: "host-marker", SSH_AUTH_SOCK: "/tmp/fixture-ssh.sock" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const closed = once(child, "close");
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    context.after(async () => { child.stdin.end(); child.kill("SIGTERM"); await closed; });
    const frames: AcpMessage[] = [];
    createInterface({ input: child.stdout }).on("line", (line) => frames.push(JSON.parse(line)));
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: "initialize", method: "initialize", params: {
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
    } }) + "\n");
    await eventually(() => { assert.equal(child.exitCode, null, stderr); return frames.some(({ id }) => id === "initialize"); });
    const got = readJson<{ capabilities: object; marker?: string; ssh?: string }>(observed)!;
    assert.deepEqual(got.capabilities, sandboxed ? { fs: {}, terminal: false } : { fs: { readTextFile: true, writeTextFile: true }, terminal: true });
    assert.equal(got.marker, sandboxed ? undefined : "host-marker");
    assert.equal(got.ssh, sandboxed ? undefined : "/tmp/fixture-ssh.sock");
    assert.equal(existsSync(run.sandboxLog), sandboxed);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: "prompt", method: "session/prompt", params: { sessionId: "fixture", prompt: [{ type: "text", text: "probe" }] } }) + "\n");
    if (sandboxed) {
      const replies = await eventually(() => { const value = readJson<AcpMessage[]>(join(cwd, "replies.json"), []); return value.length === 2 && value; });
      assert.deepEqual(replies.map(({ id, error }) => [id, error?.code]), [["fs", -32601], ["terminal", -32601]]);
      assert.equal(frames.some(({ method }) => method?.startsWith("fs/") || method?.startsWith("terminal/")), false);
    } else {
      await eventually(() => frames.some(({ method }) => method === "terminal/create"));
      assert.equal(frames.some(({ method }) => method === "fs/read_text_file"), true);
    }
  });
}
