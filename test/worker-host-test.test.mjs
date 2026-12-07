import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { sandboxWorker, withWorkerSandbox } from "../orchestrator/safehouse.mjs";
import { prepareTestRuntime } from "../orchestrator/test-runtime.mjs";
import { validateHostTest } from "../orchestrator/worker-host-test.mjs";
import { grantInstructions, resolveWorkerGrant, workerGrants } from "../orchestrator/worker-permissions.mjs";
import { startWorkerServices } from "../orchestrator/worker-services.mjs";

const mac = process.platform === "darwin";
const cli = fileURLToPath(new URL("../bin/runtime-tools/tp-host-test", import.meta.url));
const exec = promisify(execFile);
const gone = pid => { try { process.kill(-pid, 0); return false; } catch (error) { return error.code === "ESRCH"; } };

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "tp-host-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, "work"), dir = join(root, "run");
  const runtime = { dir, chiposHome: join(dir, "chipos-home"), hostHome: join(dir, "host-test-home") };
  for (const path of [work, runtime.chiposHome, runtime.hostHome]) mkdirSync(path, { recursive: true });
  return { root, work, runtime, roots: [work, dir] };
}

test("host test requests stay inside the launch's writable directories and environment allowlist", t => {
  const { root, work, roots } = fixture(t);
  const outside = join(root, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(work, "escape"));
  const ok = { args: ["/usr/bin/true"], cwd: work };
  assert.equal(validateHostTest({ ...ok, cwd: join(work, ".") }, roots).cwd, work);
  assert.deepEqual(validateHostTest({ ...ok, env: { NODE_OPTIONS: "--no-warnings", CHIPOS_HOME: join(work, "new/home") } }, roots).env,
    { NODE_OPTIONS: "--no-warnings", CHIPOS_HOME: join(work, "new/home") });
  for (const request of [
    { ...ok, cwd: outside }, { ...ok, cwd: join(work, "escape") }, { ...ok, cwd: join(work, "../outside") }, { ...ok, cwd: "work" },
    { ...ok, args: [] }, { ...ok, args: [""] }, { ...ok, args: ["true", "a\0b"] }, { ...ok, args: "true" },
    { ...ok, env: { HOME: "/Users/someone" } }, { ...ok, env: { GH_TOKEN: "x" } }, { ...ok, env: { SSH_AUTH_SOCK: "/tmp/agent" } },
    { ...ok, env: { CHIPOS_HOME: join(work, "escape/chipos") } }, { ...ok, env: { CODEX_HOME: "relative" } },
    { ...ok, timeout: 0 }, { ...ok, timeout: 3601 }, { ...ok, timeout: "60" },
  ]) assert.throws(() => validateHostTest(request, roots), /^Error: tp-host-test:/, JSON.stringify(request));
});

test("tp-host-test streams output and status from a private host HOME without host credentials", { skip: !mac }, async t => {
  const { work, runtime, roots } = fixture(t);
  const secrets = { GH_TOKEN: "gh-secret", ANTHROPIC_API_KEY: "a-secret", OPENAI_API_KEY: "o-secret", SSH_AUTH_SOCK: "/tmp/agent.sock" };
  const saved = Object.fromEntries(Object.keys(secrets).map(key => [key, process.env[key]]));
  Object.assign(process.env, secrets);
  t.after(() => { for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value; });
  const services = await startWorkerServices({ testRuntime: true }, { hostTestRoots: roots, hostTestRuntime: runtime });
  t.after(() => services.close());
  const env = { ...process.env, ...services.env };
  const run = (args, options = {}) => exec(cli, args, { cwd: work, env, encoding: "utf8", maxBuffer: 1 << 24, ...options });

  const script = `const { homedir } = require("node:os");
    process.stdout.write(JSON.stringify({ home: homedir(), env: process.env, cwd: process.cwd() }));
    process.stderr.write("diagnostic\\n".repeat(3));
    process.exitCode = 7;`;
  const error = await run(["--env", "NODE_OPTIONS=--no-deprecation", "--", process.execPath, "-e", script]).catch(error => error);
  assert.equal(error.code, 7, error.stderr);
  assert.equal(error.stderr, "diagnostic\n".repeat(3));
  const seen = JSON.parse(error.stdout);
  assert.equal(seen.home, runtime.hostHome);
  assert.equal(seen.cwd, work);
  assert.equal(seen.env.HOME, runtime.hostHome);
  assert.equal(seen.env.TMPDIR, runtime.dir);
  assert.equal(seen.env.CHIPOS_HOME, runtime.chiposHome);
  assert.equal(seen.env.NODE_OPTIONS, "--no-deprecation");
  for (const key of Object.keys(secrets)) assert.equal(seen.env[key], undefined, key);
  assert.equal(seen.env.TP_SERVICE_TOKEN, undefined);

  const large = await run([process.execPath, "-e", "process.stdout.write('x'.repeat(3 << 20))"]);
  assert.equal(large.stdout.length, 3 << 20);

  for (const [args, message] of [
    [["--env", "HOME=/Users/real", "/usr/bin/true"], /environment variable HOME is not allowed/],
    [["--env", "GH_TOKEN=x", "/usr/bin/true"], /environment variable GH_TOKEN is not allowed/],
  ]) await assert.rejects(run(args), error => error.code === 1 && message.test(error.stderr));
  await assert.rejects(run(["/usr/bin/true"], { cwd: "/" }), error => error.code === 1 && /outside this thread's writable directories/.test(error.stderr));
  await assert.rejects(run([]), error => error.code === 1 && /usage: tp-host-test/.test(error.stderr));

  const plain = await startWorkerServices({}, { hostTestRoots: roots, hostTestRuntime: runtime });
  t.after(() => plain.close());
  await assert.rejects(run(["/usr/bin/true"], { env: { ...process.env, ...plain.env } }), error => error.code === 1 && /access denied/.test(error.stderr));
});

test("interrupting tp-host-test or closing the service kills the host command's process group", { skip: !mac }, async t => {
  const { work, runtime, roots } = fixture(t);
  const services = await startWorkerServices({ testRuntime: true }, { hostTestRoots: roots, hostTestRuntime: runtime });
  t.after(() => services.close());
  const start = () => {
    const client = spawn(cli, ["/bin/sh", "-c", "trap '' TERM; sleep 60 & sleep 60 & echo $$; wait"], {
      cwd: work, env: { ...process.env, ...services.env }, stdio: ["ignore", "pipe", "ignore"],
    });
    return once(client.stdout, "data").then(([data]) => ({ client, group: Number(data.toString().trim()) }));
  };
  const reaped = async group => {
    for (const deadline = Date.now() + 10000; !gone(group) && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(gone(group), `process group ${group} survived`);
  };

  const first = await start();
  assert.ok(!gone(first.group));
  first.client.kill("SIGTERM");
  const [code] = await once(first.client, "exit");
  assert.equal(code, 143);
  await reaped(first.group);

  const second = await start();
  await services.close();
  await reaped(second.group);
  second.client.kill("SIGKILL");
});

test("a local test runtime launch gets a private CHIPOS_HOME and its host test service", { skip: !mac }, async t => {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "tp-chipos-home-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const runtime = prepareTestRuntime(cwd);
  t.after(() => rmSync(runtime.dir, { recursive: true, force: true }));
  for (const path of [runtime.chiposHome, runtime.hostHome]) {
    assert.equal(statSync(path).mode & 0o777, 0o700);
    assert.ok(path.startsWith(runtime.dir + "/"));
  }
  const config = { cwd, profile: "claude", testRuntime: true, adapter: { command: "/usr/bin/true", args: [] } };
  assert.throws(() => sandboxWorker(config, cwd, process.env, undefined, runtime), /Worker tool service is unavailable/);
  const launch = sandboxWorker(config, cwd, process.env, { env: { TP_SERVICE_PORT: "1", TP_SERVICE_TOKEN: "t" } }, runtime);
  assert.equal(launch.env.CHIPOS_HOME, runtime.chiposHome);
  const passed = launch.args.find(arg => arg.startsWith("--env-pass=")).slice("--env-pass=".length).split(",");
  for (const key of ["CHIPOS_HOME", "TP_SERVICE_PORT", "TP_SERVICE_TOKEN"]) assert.ok(passed.includes(key), key);
  runtime.close();
  assert.equal(existsSync(runtime.dir), false);

  let dir;
  const location = join(cwd, "launch");
  mkdirSync(location);
  await withWorkerSandbox(config, location, process.env, async launch => {
    dir = launch.env.TP_TEST_RUNTIME_DIR;
    assert.equal(launch.env.CHIPOS_HOME, join(dir, "chipos-home"));
    const { stdout } = await exec(cli, ["/bin/sh", "-c", 'printf "%s %s" "$HOME" "$CHIPOS_HOME"'], { cwd, env: { ...process.env, ...launch.env } });
    assert.equal(stdout, `${join(dir, "host-test-home")} ${join(dir, "chipos-home")}`);
  });
  assert.equal(existsSync(dir), false);
});

test("the local test runtime grant revision and brief introduce tp-host-test", () => {
  assert.equal(workerGrants({ local_test_runtime: true }, {}).testRuntimeVersion, 3);
  const instructions = grantInstructions(resolveWorkerGrant({ local_test_runtime: true }, {})).join("\n");
  assert.match(instructions, /tp-host-test/);
  assert.match(instructions, /sandbox-exec/);
});
