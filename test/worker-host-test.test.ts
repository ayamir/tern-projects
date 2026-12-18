import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { sandboxWorker, withWorkerSandbox } from "../orchestrator/safehouse.ts";
import { prepareTestRuntime, type TestRuntime } from "../orchestrator/test-runtime.ts";
import { hostTest, validateHostTest, type HostTestRequest } from "../orchestrator/worker-host-test.ts";
import { grantInstructions, resolveWorkerGrant, workerGrants } from "../orchestrator/worker-permissions.ts";
import { startWorkerServices, type WorkerServices } from "../orchestrator/worker-services.ts";
import type { LaunchConfig } from "../orchestrator/types.ts";

const mac = process.platform === "darwin";
const cli = fileURLToPath(new URL("../bin/host-test-tools/tp-host-test", import.meta.url));
const exec = promisify(execFile);
const gone = (pid: number) => { try { process.kill(-pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; } };
// How execFile rejects when the command exits nonzero.
type ExecFailure = Error & { code: number; stdout: string; stderr: string };
// Launch fields of an explicit local_test_runtime grant.
const HOST = { testRuntime: true, hostTest: true };
const failure = (error: unknown) => error as ExecFailure;
const mise = spawnSync("mise", ["--version"]).status === 0;

// Posts one host-test request and returns the response without reading it.
const post = (env: Record<string, string>, body: HostTestRequest) => new Promise<IncomingMessage>((resolve, reject) => {
  request({
    hostname: "127.0.0.1", port: env.TP_SERVICE_PORT, method: "POST", agent: false,
    headers: { authorization: "Bearer " + env.TP_SERVICE_TOKEN, "content-type": "application/json" },
  }, resolve).once("error", reject).end(JSON.stringify({ action: "host-test", ...body }));
});

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "tp-host-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, "work"), dir = join(root, "run");
  const runtime = { dir, chiposHome: join(dir, "chipos-home"), hostHome: join(dir, "host-test-home") };
  for (const path of [work, runtime.chiposHome, runtime.hostHome]) mkdirSync(path, { recursive: true });
  return { root, work, runtime, roots: [work, dir] };
}

test("host test requests stay inside the launch's writable directories and environment allowlist", (t) => {
  const { root, work, roots } = fixture(t);
  const outside = join(root, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(work, "escape"));
  // Dangling links could later be created to point anywhere.
  symlinkSync(join(outside, "later"), join(work, "dangling"));
  symlinkSync(join(root, "missing/later"), join(work, "dangling-dir"));
  const ok = { args: ["/usr/bin/true"], cwd: work };
  assert.equal(validateHostTest({ ...ok, cwd: join(work, ".") }, roots).cwd, work);
  assert.deepEqual(validateHostTest({ ...ok, env: { NODE_OPTIONS: "--no-warnings", CHIPOS_HOME: join(work, "new/home") } }, roots).env,
    { NODE_OPTIONS: "--no-warnings", CHIPOS_HOME: join(work, "new/home") });
  for (const request of [
    { ...ok, cwd: outside }, { ...ok, cwd: join(work, "escape") }, { ...ok, cwd: join(work, "../outside") }, { ...ok, cwd: "work" },
    { ...ok, args: [] }, { ...ok, args: [""] }, { ...ok, args: ["true", "a\0b"] }, { ...ok, args: "true" },
    { ...ok, env: { HOME: "/Users/someone" } }, { ...ok, env: { GH_TOKEN: "x" } }, { ...ok, env: { SSH_AUTH_SOCK: "/tmp/agent" } },
    { ...ok, env: { CHIPOS_HOME: join(work, "escape/chipos") } }, { ...ok, env: { CODEX_HOME: "relative" } },
    { ...ok, env: { CHIPOS_HOME: join(work, "dangling") } }, { ...ok, env: { CODEX_HOME: join(work, "dangling-dir/codex") } },
    { ...ok, timeout: 0 }, { ...ok, timeout: 3601 }, { ...ok, timeout: "60" },
  ] as HostTestRequest[]) assert.throws(() => validateHostTest(request, roots), /^Error: tp-host-test:/, JSON.stringify(request));
});

const goPaths = ["GATEWAY_RUNTIME_BUNDLE", "GATEWAY_RUNTIME_ARCHIVE", "GOCACHE", "GOMODCACHE", "GOTMPDIR"];
const goScalars = { CHIPOS_GATEWAY_VERSION: "v1.2.3-test", CGO_ENABLED: "0", GOOS: "darwin", GOARCH: "arm64", GOTOOLCHAIN: "go1.27.4+auto", GOPROXY: "https://proxy.golang.org,direct" };

test("Gateway and Go environment reaches the host child unchanged", async t => {
  const { work, runtime, roots } = fixture(t);
  const env = { ...Object.fromEntries(goPaths.map((key) => [key, join(work, key, "new")])), ...goScalars };
  const services = await startWorkerServices(HOST, { hostTestRoots: roots, hostTestRuntime: runtime });
  t.after(() => services.close());
  const { stdout } = await exec(cli, [...Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    process.execPath, "-e", "console.log(JSON.stringify(process.env))"], { cwd: work, env: { ...process.env, ...services.env } });
  const seen = JSON.parse(stdout);
  for (const [key, value] of Object.entries(env)) assert.equal(seen[key], value, key);
  assert.equal(seen.HOME, runtime.hostHome);
});

test("Gateway and Go overrides retain path and credential boundaries", t => {
  const { work, roots } = fixture(t);
  symlinkSync(homedir(), join(work, "escape"));
  symlinkSync(join(work, "missing"), join(work, "dangling"));
  const request = { args: ["true"], cwd: work };
  for (const key of goPaths) {
    for (const value of ["/etc", homedir(), "relative", join(work, "escape/cache"), join(work, "dangling/cache"), "x\0y"]) {
      assert.throws(() => validateHostTest({ ...request, env: { [key]: value } }, roots), /tp-host-test:/, `${key}: ${value}`);
    }
  }
  for (const key of Object.keys(goScalars)) {
    assert.throws(() => validateHostTest({ ...request, env: { [key]: "/etc/escape" } }, roots), /invalid value/);
    assert.throws(() => validateHostTest({ ...request, env: { [key]: "x\0y" } }, roots), /invalid value/);
  }
  for (const value of ["https://user:secret@proxy.example", "file:///etc", "https://proxy.example?token=secret"]) {
    assert.throws(() => validateHostTest({ ...request, env: { GOPROXY: value } }, roots), /invalid value/);
  }
  for (const key of ["GH_TOKEN", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "HOME", "SSH_AUTH_SOCK", "TP_SERVICE_TOKEN"]) {
    assert.throws(() => validateHostTest({ ...request, env: { [key]: "secret" } }, roots), /is not allowed/);
  }
});

test("tp-host-test streams output and status from a private host HOME without host credentials", { skip: !mac }, async t => {
  const { work, runtime, roots } = fixture(t);
  const secrets = { GH_TOKEN: "gh-secret", ANTHROPIC_API_KEY: "a-secret", OPENAI_API_KEY: "o-secret", SSH_AUTH_SOCK: "/tmp/agent.sock" };
  const saved = Object.fromEntries(Object.keys(secrets).map(key => [key, process.env[key]]));
  Object.assign(process.env, secrets);
  t.after(() => { for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value; });
  const services = await startWorkerServices(HOST, { hostTestRoots: roots, hostTestRuntime: runtime });
  t.after(() => services.close());
  const env = { ...process.env, ...services.env };
  const run = (args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => exec(cli, args, { cwd: work, env, encoding: "utf8", maxBuffer: 1 << 24, ...options });

  const script = `const { homedir } = require("node:os");
    process.stdout.write(JSON.stringify({ home: homedir(), env: process.env, cwd: process.cwd() }));
    process.stderr.write("diagnostic\\n".repeat(3));
    process.exitCode = 7;`;
  const error = failure(await run(["--env", "NODE_OPTIONS=--no-deprecation", "--", process.execPath, "-e", script]).catch((error: unknown) => error));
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
    // Only tp-ide-test --native-codex takes the private Gateway ports.
    [["--env", "GW_DEV_DATA_PORT=40000", "/usr/bin/true"], /environment variable GW_DEV_DATA_PORT is not allowed/],
  ] as const) await assert.rejects(run([...args]), (error: ExecFailure) => error.code === 1 && message.test(error.stderr));
  await assert.rejects(run(["/usr/bin/true"], { cwd: "/" }), (error: ExecFailure) => error.code === 1 && /outside this thread's writable directories/.test(error.stderr));
  await assert.rejects(run([]), (error: ExecFailure) => error.code === 1 && /usage: tp-host-test/.test(error.stderr));

  const plain = await startWorkerServices({}, { hostTestRoots: roots, hostTestRuntime: runtime });
  t.after(() => plain.close());
  await assert.rejects(run(["/usr/bin/true"], { env: { ...process.env, ...plain.env } }), (error: ExecFailure) => error.code === 1 && /access denied/.test(error.stderr));
});

test("only an explicit local_test_runtime grant opens host test execution", { skip: !mac }, async t => {
  const { work, runtime, roots } = fixture(t);
  for (const [name, config, status] of [
    ["IDE test workflow", workerGrants({ ide_test_runtime: true }, { repo: "/projects/ide-dsh" }), 403],
    ["release packaging workflow", workerGrants({ release_packaging: true }, { repo: "/projects/global_script" }), 403],
    ["local_test_runtime", workerGrants({ local_test_runtime: true }, {}), 200],
  ] as const) {
    assert.equal(config.testRuntime, true, name);
    assert.equal(config.hostTest, status === 200, name);
    const services = await startWorkerServices(config, { hostTestRoots: roots, hostTestRuntime: runtime });
    try {
      const response = await post(services.env, { args: ["/usr/bin/true"], cwd: work });
      assert.equal(response.statusCode, status, name);
      response.resume();
      await once(response, "end");
    } finally { await services.close(); }
  }
});

test("a timed out command fails even when it exits 0 after SIGTERM", { skip: !mac }, async t => {
  const { work, runtime, roots } = fixture(t);
  const services = await startWorkerServices(HOST, { hostTestRoots: roots, hostTestRuntime: runtime });
  t.after(() => services.close());
  const error = failure(await exec(cli, ["--timeout", "1", "/bin/sh", "-c", "trap 'exit 0' TERM; sleep 30 & wait"], {
    cwd: work, env: { ...process.env, ...services.env }, encoding: "utf8",
  }).catch((error: unknown) => error));
  assert.equal(error.code, 124, error.stderr);
  assert.match(error.stderr, /timed out after 1s/);
});

test("a request and the service end only after the whole process group is gone", { skip: !mac }, async t => {
  const { work, runtime, roots } = fixture(t);
  const services = await startWorkerServices(HOST, { hostTestRoots: roots, hostTestRuntime: runtime });
  t.after(() => services.close());
  const env = { ...process.env, ...services.env };
  // The grandchild closes its output and ignores SIGTERM, so only SIGKILL ends it.
  const orphan = `(trap '' TERM; exec sleep 60) </dev/null >/dev/null 2>&1 &`;
  const { stdout } = await exec(cli, ["/bin/sh", "-c", `${orphan} echo $$`], { cwd: work, env, encoding: "utf8" });
  assert.ok(gone(Number(stdout)), "a grandchild outlived its request");

  const client = spawn(cli, ["/bin/sh", "-c", `trap '' TERM; ${orphan} echo $$; wait`], { cwd: work, env, stdio: ["ignore", "pipe", "ignore"] });
  const [data] = await once(client.stdout, "data");
  const group = Number((data as Buffer).toString());
  assert.ok(!gone(group));
  await services.close();
  assert.ok(gone(group), "a grandchild outlived services.close()");
  client.kill("SIGKILL");
});

test("a process group that survives SIGKILL fails the request and keeps the launch's runtime", { skip: !mac }, async t => {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "tp-host-leak-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const runtime = prepareTestRuntime(cwd);
  t.after(() => rmSync(runtime.dir, { recursive: true, force: true }));
  // A probe that never sees the group empty stands in for a member this user cannot kill.
  const kill = (pid: number, name?: NodeJS.Signals | number) => {
    try { process.kill(pid, name); } catch {}
    return true;
  };
  const services = await startWorkerServices(HOST, { hostTestRoots: [cwd, runtime.dir], hostTestRuntime: runtime, hostTestOptions: { kill } });
  const error = failure(await exec(cli, ["/usr/bin/true"], { cwd, env: { ...process.env, ...services.env }, encoding: "utf8" }).catch((error: unknown) => error));
  assert.equal(error.code, 125, error.stderr);
  assert.match(error.stderr, /process group \d+ survived SIGKILL; its runtime is kept/);
  const closed = await services.close();
  assert.equal(closed.leaked.length, 1);
  assert.equal(runtime.close(closed), false);
  assert.ok(existsSync(runtime.hostHome), "the runtime of a surviving process group was removed");
  assert.equal(runtime.close(), true);
  assert.equal(existsSync(runtime.dir), false);
});

test("a group that survives SIGKILL while holding the pipes is reported at the end of the grace periods", { skip: !mac }, async t => {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "tp-host-stuck-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const runtime = prepareTestRuntime(cwd);
  t.after(() => rmSync(runtime.dir, { recursive: true, force: true }));
  // Group signals fail with EPERM, as for a member this user cannot kill; the real command keeps its pipes for 8s.
  const kill = (pid: number, name?: NodeJS.Signals | number) => {
    if (pid < 0) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    return process.kill(pid, name);
  };
  const services = await startWorkerServices(HOST, { hostTestRoots: [cwd, runtime.dir], hostTestRuntime: runtime, hostTestOptions: { kill } });
  let started = Date.now();
  const error = failure(await exec(cli, ["--timeout", "1", "/bin/sleep", "8"], { cwd, env: { ...process.env, ...services.env }, encoding: "utf8" }).catch((error: unknown) => error));
  const elapsed = Date.now() - started;
  const pid = Number(error.stderr?.match(/process group (\d+) survived/)?.[1]);
  t.after(() => { try { process.kill(pid, "SIGKILL"); } catch {} });
  t.diagnostic(`request returned after ${elapsed}ms`);
  assert.equal(error.code, 125, error.stderr);
  assert.ok(elapsed >= 4500 && elapsed < 7000, `request returned after ${elapsed}ms instead of after the grace periods`);
  started = Date.now();
  const closed = await services.close();
  t.diagnostic(`services.close() returned after ${Date.now() - started}ms`);
  assert.ok(Date.now() - started < 1000);
  assert.deepEqual(closed.leaked, [pid]);
  assert.equal(runtime.close(closed), false);
  assert.ok(existsSync(runtime.hostHome), "the runtime of a surviving process group was removed");
  assert.ok(!gone(pid), "the stand-in command should still be running");
});

test("only a launch with the explicit hostTest grant finds tp-host-test on PATH", { skip: !mac }, (t) => {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "tp-host-path-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, ".nvmrc"), "24.18.0\n");
  const git = (...args: string[]) => spawnSync("/usr/bin/git", args, { cwd });
  git("init", "-q");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
  const runtime = { dir: cwd, policy: join(cwd, "test-runtime.sb"), chiposHome: join(cwd, "chipos-home"), instanceId: "instance" } as Partial<TestRuntime> as TestRuntime;
  const services = { env: { TP_SERVICE_PORT: "1", TP_SERVICE_TOKEN: "t" } } as Partial<WorkerServices> as WorkerServices;
  const env = { PATH: "/usr/bin:/bin", DEVELOPER_DIR: spawnSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8" }).stdout.trim() };
  const base: LaunchConfig = { cwd, profile: "claude", adapter: { command: "/usr/bin/true", args: [] } };
  const found = (launch: { env: NodeJS.ProcessEnv }, command: string) => spawnSync("/bin/sh", ["-c", `command -v ${command}`], { env: { PATH: launch.env.PATH } }).status === 0;
  const ideGrant = workerGrants({ ide_test_runtime: true }, { repo: "/projects/ide-dsh" });
  // The test runtime an IDE or release workflow implies, without the explicit grant.
  const derived = sandboxWorker({ ...base, ...ideGrant, ideTest: false }, cwd, env, undefined, runtime);
  assert.ok(found(derived, "ps") && !found(derived, "tp-host-test"), "derived test runtime");
  // The IDE launch reads the host's build caches, which a Safehouse thread cannot.
  if (spawnSync("/bin/test", ["-r", join(homedir(), "Library/Caches")]).status === 0) {
    const ide = sandboxWorker({ ...base, ...ideGrant, gatewayRepo: cwd }, cwd, env, undefined, runtime);
    assert.ok(found(ide, "ps") && !found(ide, "tp-host-test"), "IDE-only launch");
  } else t.diagnostic("IDE-only launch not built: host build caches are unreadable here");
  const local = sandboxWorker({ ...base, ...workerGrants({ local_test_runtime: true }, {}) }, cwd, env, services, runtime);
  assert.ok(found(local, "ps") && found(local, "tp-host-test"), "local_test_runtime launch");
  const resolved = spawnSync("/bin/sh", ["-c", "command -v tp-host-test"], { env: { PATH: local.env.PATH }, encoding: "utf8" }).stdout.trim();
  assert.equal(resolved, cli);
  assert.equal(spawnSync("/bin/test", ["-x", resolved]).status, 0);
});

test("a slow tp-host-test client holds back the command's output without losing bytes", { skip: !mac }, async t => {
  const { work, runtime, roots } = fixture(t);
  const services = await startWorkerServices(HOST, { hostTestRoots: roots, hostTestRuntime: runtime });
  t.after(() => services.close());
  const marker = join(work, "written"), size = 16 << 20;
  const script = `const data = Buffer.alloc(${size});
    for (let i = 0; i < data.length; i++) data[i] = i % 251;
    process.stdout.write(data, () => require("node:fs").writeFileSync(${JSON.stringify(marker)}, ""));`;
  const response = await post(services.env, { args: [process.execPath, "-e", script], cwd: work });
  assert.equal(response.statusCode, 200);
  response.pause();
  await sleep(1500);
  // Socket and pipe buffers hold far less than 16 MiB, so the command is still blocked on output.
  assert.equal(existsSync(marker), false, "the service buffered the output of a client that read nothing");
  const chunks: Buffer[] = [];
  let status;
  for await (const line of createInterface({ input: response, crlfDelay: Infinity })) {
    const message = JSON.parse(line);
    if (message.stdout) chunks.push(Buffer.from(message.stdout, "base64"));
    else if (message.stderr === undefined) status = message;
  }
  assert.deepEqual(status, { code: 0 });
  const output = Buffer.concat(chunks);
  assert.equal(output.length, size);
  assert.ok(output.every((byte, index) => byte === index % 251), "output bytes changed");
  assert.ok(existsSync(marker));
});

test("host tests do not load the host account's mise configuration", { skip: !mac || !mise }, async t => {
  const { root, work, runtime, roots } = fixture(t);
  const home = join(root, "host-home");
  mkdirSync(join(home, ".config/mise"), { recursive: true });
  writeFileSync(join(home, ".config/mise/config.toml"), '[env]\nTP_HOST_MISE_SECRET = "leaked"\n');
  // The host account's own mise would export the variable.
  const direct = spawnSync("mise", ["env", "--json"], { cwd: work, encoding: "utf8", env: { PATH: process.env.PATH, HOME: home } });
  assert.equal(JSON.parse(direct.stdout).TP_HOST_MISE_SECRET, "leaked", direct.stderr);

  let stdout = "", stderr = "";
  const result = await hostTest({ args: ["mise", "env", "--json"], cwd: work }, roots, runtime, {
    environment: { home }, write: (name, data) => { name === "stdout" ? stdout += data : stderr += data; },
  });
  assert.deepEqual(result, { code: 0 }, stderr);
  assert.equal(JSON.parse(stdout).TP_HOST_MISE_SECRET, undefined);
});

test("interrupting tp-host-test or closing the service kills the host command's process group", { skip: !mac }, async t => {
  const { work, runtime, roots } = fixture(t);
  const services = await startWorkerServices(HOST, { hostTestRoots: roots, hostTestRuntime: runtime });
  t.after(() => services.close());
  const start = () => {
    const client = spawn(cli, ["/bin/sh", "-c", "trap '' TERM; sleep 60 & sleep 60 & echo $$; wait"], {
      cwd: work, env: { ...process.env, ...services.env }, stdio: ["ignore", "pipe", "ignore"],
    });
    return once(client.stdout, "data").then(([data]) => ({ client, group: Number((data as Buffer).toString().trim()) }));
  };
  const reaped = async (group: number) => {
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
  assert.ok(gone(second.group));
  second.client.kill("SIGKILL");
});

test("a local test runtime launch gets a private CHIPOS_HOME and its host test service, and removes its state", { skip: !mac }, async t => {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "tp-chipos-home-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const runtime = prepareTestRuntime(cwd);
  t.after(() => rmSync(runtime.dir, { recursive: true, force: true }));
  for (const path of [runtime.chiposHome, runtime.hostHome]) {
    assert.equal(statSync(path).mode & 0o777, 0o700);
    assert.ok(path.startsWith(runtime.dir + "/"));
  }
  const config: LaunchConfig = { cwd, profile: "claude", ...HOST, adapter: { command: "/usr/bin/true", args: [] } };
  // Without the explicit grant the launch neither needs nor gets the host test service.
  const derived = sandboxWorker({ ...config, hostTest: false }, cwd, process.env, undefined, runtime);
  assert.equal(derived.env.CHIPOS_HOME, runtime.chiposHome);
  assert.equal(derived.env.TP_SERVICE_PORT, undefined);
  assert.throws(() => sandboxWorker(config, cwd, process.env, undefined, runtime), /Worker tool service is unavailable/);
  const launch = sandboxWorker(config, cwd, process.env, { env: { TP_SERVICE_PORT: "1", TP_SERVICE_TOKEN: "t" } } as Partial<WorkerServices> as WorkerServices, runtime);
  assert.equal(launch.env.CHIPOS_HOME, runtime.chiposHome);
  const passed = launch.args.find((arg) => arg.startsWith("--env-pass="))!.slice("--env-pass=".length).split(",");
  for (const key of ["CHIPOS_HOME", "TP_SERVICE_PORT", "TP_SERVICE_TOKEN"]) assert.ok(passed.includes(key), key);
  // Tools leave caches, including read-only directories, in the private state.
  mkdirSync(join(runtime.hostHome, ".cache/tool/pkg"), { recursive: true });
  writeFileSync(join(runtime.hostHome, ".cache/tool/pkg/data"), "cache");
  writeFileSync(join(runtime.chiposHome, "config.json"), "{}");
  chmodSync(join(runtime.hostHome, ".cache/tool/pkg"), 0o500);
  runtime.close();
  assert.equal(existsSync(runtime.dir), false);

  let dir: string | undefined;
  const location = join(cwd, "launch");
  mkdirSync(location);
  await withWorkerSandbox(config, location, process.env, async launch => {
    dir = launch.env.TP_TEST_RUNTIME_DIR!;
    assert.equal(launch.env.CHIPOS_HOME, join(dir, "chipos-home"));
    const { stdout } = await exec(cli, ["/bin/sh", "-c", 'mkdir -p "$HOME/.cache" && printf "%s %s" "$HOME" "$CHIPOS_HOME"'], { cwd, env: { ...process.env, ...launch.env } });
    assert.equal(stdout, `${join(dir, "host-test-home")} ${join(dir, "chipos-home")}`);
  });
  assert.equal(existsSync(dir!), false);
});

test("the local test runtime grant revision and brief introduce tp-host-test", () => {
  assert.equal(workerGrants({ local_test_runtime: true }, {}).testRuntimeVersion, 4);
  const instructions = grantInstructions(resolveWorkerGrant({ local_test_runtime: true }, {})).join("\n");
  assert.match(instructions, /tp-host-test/);
  assert.match(instructions, /sandbox-exec/);
  const ide = grantInstructions(resolveWorkerGrant({ ide_test_runtime: true }, { repo: "/projects/ide-dsh" }, { legacy: true, bind: false })).join("\n");
  assert.doesNotMatch(ide, /tp-host-test/);
});

test("private host environment finds the installed Go toolchain", { skip: !mac }, async t => {
  const { work, runtime, roots } = fixture(t);
  let stdout = "", stderr = "";
  const result = await hostTest({ args: ["go", "version"], cwd: work }, roots, runtime, {
    write: (name, data) => { name === "stdout" ? stdout += data : stderr += data; },
  });
  assert.deepEqual(result, { code: 0 }, stderr);
  assert.match(stdout, /go version go\d+\./);
  t.diagnostic(stdout.trim());
});
