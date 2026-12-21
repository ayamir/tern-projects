import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { host } from "../orchestrator/lib.ts";
import { prepareReleasePackaging } from "../orchestrator/release-runtime.ts";
import { codexRuntimeInputs, prepareTestRuntime, ternRuntimeInputs } from "../orchestrator/test-runtime.ts";
import { sandboxWorker, withWorkerSandbox, workerDocker } from "../orchestrator/safehouse.ts";
import { workerGrants, type GrantRequest } from "../orchestrator/worker-permissions.ts";
import { startWorkerServices } from "../orchestrator/worker-services.ts";
import type { TestRuntime } from "../orchestrator/test-runtime.ts";
import type { LaunchConfig } from "../orchestrator/types.ts";
import * as worktree from "../orchestrator/working-copy.ts";
import { commitGitlinks, fixtureGit, moduleContents, moduleFile, modulePath, submoduleRepo } from "./fixtures/submodules.ts";

const profiles = ["claude", "codex", "antigravity"];
const ternApp = "/Applications/Tern.app";
const ternBin = join(ternApp, "Contents/MacOS/tern");

test("local and IDE runtime grants migrate the launch for worker and reviewer profiles", () => {
  for (const profile of ["worker", "reviewer"]) {
    const runtime = workerGrants({ local_test_runtime: true, browser: true }, { profile } as GrantRequest);
    assert.equal(runtime.testRuntime, true);
    assert.equal(runtime.testRuntimeVersion, 4);
    assert.equal(runtime.ideTest, false);
    assert.equal(runtime.browserRuntimeVersion, 4);
  }
  const ide = workerGrants({ ide_test_runtime: true }, { repo: "/projects/ide-dsh" });
  assert.equal(ide.testRuntime, true);
  assert.equal(ide.ideRuntimeVersion, 6);
  assert.equal(workerGrants({ ide_test_runtime: true }, { repo: "/projects/chipos-gateway" }).testRuntime, false);
  assert.equal(workerGrants({}, {}).testRuntimeVersion, undefined);
});

test("Safehouse adds the Tern bundle and renderer only to a test runtime with Tern", {
  skip: process.platform !== "darwin",
}, t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tp-tern-grants-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const runtime = { dir: cwd, policy: join(cwd, "test-runtime.sb") };
  const installed = { ...runtime, tern: { binary: ternBin, readonly: [ternApp] } };
  const hostEnv = {
    PATH: "/opt/homebrew/bin:/usr/bin:/bin", TERN_PANE_SOCKET: "/tmp/live-pane.sock",
    TERN_DAEMON_SOCKET: "/tmp/live-daemon.sock", TERN_CONFIG_DIR: "/tmp/live-config",
  };
  const cases = [
    [true, installed, true], [true, runtime, false], [false, installed, false], [false, undefined, false],
  ] as [boolean, TestRuntime | undefined, boolean][];
  for (const profile of profiles) {
    const config = { cwd, profile, adapter: { command: "/usr/bin/true", args: [] } };
    for (const [testRuntime, inputs, tern] of cases) {
      const { args, env } = sandboxWorker({ ...config, testRuntime }, cwd, hostEnv, undefined, inputs);
      assert.equal(args.find(arg => arg.startsWith("--enable=")), tern ? "--enable=keychain,electron" : "--enable=keychain");
      const readonly = args.find(arg => arg.startsWith("--add-dirs-ro="))!.slice("--add-dirs-ro=".length).split(":");
      assert.equal(readonly.includes(ternApp), tern);
      assert.ok(!readonly.includes("/opt/homebrew/bin"));
      assert.ok(!args.some(arg => arg.startsWith("--add-dirs=")));
      assert.equal(args.includes(`--append-profile=${runtime.policy}`), testRuntime);
      const path = env.PATH!.split(":");
      assert.equal(path.includes(dirname(ternBin)), tern);
      if (tern) assert.ok(path.indexOf(dirname(ternBin)) < path.indexOf("/opt/homebrew/bin"));
      for (const key of ["TERN_PANE_SOCKET", "TERN_DAEMON_SOCKET", "TERN_CONFIG_DIR"]) assert.equal(env[key], undefined);
    }
  }
});

test("Codex test grants pin the executable and one release with metadata-only ancestors", t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-codex-grant-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const standalone = join(root, ".codex/packages/standalone");
  const release = join(standalone, "releases/0.174.0-aarch64-apple-darwin");
  const binary = join(release, "bin/codex");
  const cli = join(root, ".local/bin/codex");
  mkdirSync(join(release, "bin"), { recursive: true });
  mkdirSync(join(root, ".local/bin"), { recursive: true });
  assert.equal(codexRuntimeInputs(root), undefined);
  writeFileSync(binary, "#!/bin/sh\n", { mode: 0o700 });
  symlinkSync(release, join(standalone, "current"));
  symlinkSync(join(standalone, "current/bin/codex"), cli);
  const inputs = codexRuntimeInputs(root)!;
  assert.equal(inputs.binary, binary);
  const [metadata, reads, writeDenials] = inputs.policy;
  assert.ok(metadata.startsWith("(allow file-read-metadata "));
  assert.ok(reads.includes(`(literal "${cli}")`));
  assert.ok(reads.includes(`(subpath "${release}")`));
  assert.ok(!reads.includes(`"${join(root, ".codex")}"`));
  assert.ok(!reads.includes(`"${standalone}"`));
  assert.ok(writeDenials.includes(`(subpath "${release}")`));
  const unrelated = join(root, ".codex/auth.json");
  writeFileSync(unrelated, "#!/bin/sh\n", { mode: 0o700 });
  unlinkSync(cli);
  symlinkSync(unrelated, cli);
  assert.equal(codexRuntimeInputs(root), undefined);
});

test("Tern test grants accept only the executable in the canonical app bundle", t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-tern-inputs-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixtureApp = join(root, ternApp);
  const fixtureBin = join(root, ternBin);
  const lookup = (path: string) => path === ternApp || path.startsWith(ternApp + "/") ? join(root, path) : path;
  const fs = {
    canonicalize(path: string) {
      const real = realpathSync.native(lookup(path));
      return real === fixtureApp || real.startsWith(fixtureApp + "/") ? real.slice(root.length) : real;
    },
    stat: (path: string) => statSync(lookup(path)),
    access: (path: string, mode?: number) => accessSync(lookup(path), mode),
  };
  mkdirSync(dirname(fixtureBin), { recursive: true });
  assert.equal(ternRuntimeInputs(ternBin, fs), undefined);
  writeFileSync(fixtureBin, "#!/bin/sh\n", { mode: 0o600 });
  assert.equal(ternRuntimeInputs(ternBin, fs), undefined);
  chmodSync(fixtureBin, 0o700);

  const inputs = ternRuntimeInputs(ternBin, fs)!;
  assert.equal(inputs.binary, ternBin);
  assert.deepEqual(inputs.readonly, [ternApp]);
  assert.ok(inputs.policy.includes(`(deny file-write* (subpath "${ternApp}"))`));
  const shortcut = join(root, "tern");
  symlinkSync(fixtureBin, shortcut);
  assert.deepEqual(ternRuntimeInputs(shortcut, fs), inputs);

  const outside = join(root, "outside-tern");
  writeFileSync(outside, "#!/bin/sh\n", { mode: 0o700 });
  assert.equal(ternRuntimeInputs(outside, fs), undefined);
  unlinkSync(fixtureBin);
  symlinkSync(outside, fixtureBin);
  assert.equal(ternRuntimeInputs(shortcut, fs), undefined);
  unlinkSync(fixtureBin);
  mkdirSync(fixtureBin);
  assert.equal(ternRuntimeInputs(ternBin, fs), undefined);
});

test("Safehouse Tern captures a private Retina PNG while denying host Tern access", {
  skip: process.platform !== "darwin" || process.env.TP_REAL_TERN !== "1",
}, async t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tp-tern-probe-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const runtime = prepareTestRuntime(cwd);
  t.after(() => rmSync(runtime.dir, { recursive: true, force: true }));
  if (!runtime.tern) return t.skip("常规安装的 Tern 不可用或无法读取");

  const home = realpathSync.native(homedir());
  const daemon = join(home, "Library/Application Support/Tern/daemon.sock");
  const pane = join(cwd, "pane.sock");
  const listener = createServer(peer => peer.destroy()).listen(pane);
  await once(listener, "listening");
  t.after(() => new Promise(resolve => listener.close(resolve)));
  const appProbe = join(ternApp, ".tp-write-" + randomUUID());
  t.after(() => { if (existsSync(appProbe)) unlinkSync(appProbe); });
  const privatePaths = [".config/tern", ".ssh/id_ed25519", ".ssh/id_rsa", ".aws/credentials", ".netrc"]
    .map(path => join(home, path)).filter(path => existsSync(path));

  const probe = String.raw`
    import assert from "node:assert/strict";
    import { execFileSync, spawn } from "node:child_process";
    import { once } from "node:events";
    import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
    import { createConnection } from "node:net";
    import { dirname, join } from "node:path";
    import { setTimeout as delay } from "node:timers/promises";

    const [daemon, pane, appProbe, ...privatePaths] = process.argv.slice(1);
    const denied = { code: /^(EPERM|EACCES)$/ };
    assert.equal(process.env.TERN_DAEMON_SOCKET, undefined);
    assert.equal(process.env.TERN_PANE_SOCKET, undefined);
    assert.equal(process.env.TERN_CONFIG_DIR, undefined);
    for (const path of [daemon, pane]) {
      const connection = createConnection(path);
      try { await assert.rejects(once(connection, "connect"), denied, path); }
      finally { connection.destroy(); }
    }
    assert.throws(() => readdirSync(dirname(daemon)), denied);
    for (const path of [dirname(daemon), ...privatePaths]) {
      for (const mode of [constants.R_OK, constants.W_OK]) {
        assert.throws(() => accessSync(path, mode), denied, path);
      }
    }
    assert.throws(() => writeFileSync(appProbe, "", { flag: "wx" }), denied);
    console.log("宿主机 Tern socket、状态与应用包写入均受限");

    const tmp = process.env.TMPDIR;
    const control = join(tmp, "c.sock");
    const out = join(tmp, "out");
    const env = { ...process.env, TERN_CONFIG_DIR: join(tmp, "tern-cfg"),
      TERN_DAEMON_SOCKET: join(tmp, "tern-d.sock"), STENCIL_LOG_DIR: join(tmp, "tern-logs") };
    assert.match(tmp, /^\/private\/tmp\/tp-run-/);
    assert.ok(Buffer.byteLength(control) < 104);
    for (const dir of [out, env.TERN_CONFIG_DIR, env.STENCIL_LOG_DIR]) mkdirSync(dir);
    const server = spawn("tern", ["serve", "--control", control, "--out", out], {
      env, stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    server.stderr.on("data", chunk => { stderr += chunk; });
    const closed = once(server, "close").catch(error => [error]);
    const ctl = (...args) => {
      const result = JSON.parse(execFileSync("tern", ["ctl", "--control", control, ...args], {
        env, encoding: "utf8", timeout: 10000,
      }));
      assert.equal(result.ok, true, args.join(" ") + ": " + result.error);
      return result;
    };
    try {
      const deadline = Date.now() + 10000;
      while (!existsSync(control) && server.pid && server.exitCode === null && server.signalCode === null && Date.now() < deadline) {
        await delay(50);
      }
      assert.ok(existsSync(control), "Tern 控制 socket 未就绪：" + stderr);
      ctl("size", "640", "360", "2");
      ctl("ready");
      const result = ctl("shot", "safehouse");
      ctl("quit");
      const [status] = await Promise.race([closed, delay(5000, ["退出超时"], { ref: false })]);
      assert.equal(status, 0, stderr);
      assert.equal(result.png, join(out, "serve", "safehouse.png"));
      const png = readFileSync(result.png);
      assert.ok(png.length > 24);
      assert.deepEqual(png.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      assert.equal(png.readUInt32BE(16), 1280);
      assert.equal(png.readUInt32BE(20), 720);
      console.log("已生成 1280×720 离屏 PNG，Tern 正常退出");
    } finally {
      if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
      await closed;
    }
  `;
  const adapter = { command: process.execPath, args: ["--input-type=module", "-e", probe, daemon, pane, appProbe, ...privatePaths] };
  const launch = sandboxWorker({ cwd, adapter, profile: "claude", testRuntime: true }, cwd,
    { ...process.env, TERN_DAEMON_SOCKET: daemon, TERN_PANE_SOCKET: pane, TERN_CONFIG_DIR: dirname(daemon) }, undefined, runtime);
  const { stdout } = await promisify(execFile)(launch.command, launch.args, { cwd, env: launch.env, timeout: 55000 });
  assert.match(stdout, /宿主机 Tern socket、状态与应用包写入均受限/);
  assert.match(stdout, /已生成 1280×720 离屏 PNG，Tern 正常退出/);
});

test("Safehouse local test runtime permits short private Unix sockets for all agent profiles", {
  skip: process.platform !== "darwin" || process.env.TP_REAL_TERN !== "1",
}, async t => {
  for (const profile of profiles) await t.test(profile, t => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tp-runtime-test-")));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const runtime = prepareTestRuntime(cwd);
    t.after(() => rmSync(runtime.dir, { recursive: true, force: true }));
    const probe = join(cwd, "ipc-probe.mjs");
    writeFileSync(probe, `
      import assert from "node:assert/strict";
      import { execFileSync } from "node:child_process";
      import { once } from "node:events";
      import { mkdirSync } from "node:fs";
      import { createConnection, createServer } from "node:net";
      import { tmpdir } from "node:os";
      import { join } from "node:path";
      const expected = process.argv[2];
      assert.equal(process.env.TMPDIR, expected);
      assert.equal(tmpdir(), expected);
      assert.match(expected, /^\\/private\\/tmp\\/tp-run-/);
      assert.match(execFileSync("ps", ["-axo", "pid=,args="], {encoding:"utf8"}), new RegExp("^" + process.pid + " .*ipc-probe", "m"));
      const socketDir = join(expected, "tsx-" + process.getuid());
      mkdirSync(socketDir);
      for (const root of [socketDir, socketDir.replace(/^\\/private/, "")]) {
        const path = join(root, process.pid + ".pipe");
        assert.ok(Buffer.byteLength(path) < 104);
        const server = createServer(peer => peer.end("ready")).listen(path);
        await once(server, "listening");
        const client = createConnection(path);
        const [data] = await once(client, "data");
        assert.equal(data.toString(), "ready");
        const closed = once(server, "close");
        server.close();
        await closed;
        console.log("listened and connected", path, Buffer.byteLength(path));
      }
      const outside = createServer().listen(join(process.cwd(), "outside.pipe"));
      const [error] = await once(outside, "error");
      assert.equal(error.code, "EPERM");
      console.log("outside bind rejected", error.code);
    `);
    const adapter = { command: process.execPath, args: [probe, runtime.dir] };
    const launch = sandboxWorker({ cwd, adapter, profile, testRuntime: true }, cwd,
      { ...process.env, TMPDIR: cwd }, undefined, runtime);
    const result = spawnSync(launch.command, launch.args, { cwd, env: launch.env, encoding: "utf8", timeout: 20000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /listened and connected/);
    assert.match(result.stdout, /outside bind rejected EPERM/);
  });
});

test("Safehouse test Codex is executable while its host credentials and package writes are denied", {
  skip: process.platform !== "darwin" || process.env.TP_REAL_TERN !== "1",
}, async t => {
  const host = realpathSync(homedir());
  const installation = codexRuntimeInputs(host);
  if (!installation) return t.skip("standalone Codex is unavailable");
  const auth = join(host, ".codex/auth.json");
  const sessions = join(host, ".codex/sessions");
  const credentials = [auth, sessions].filter(path => existsSync(path));
  for (const profile of ["claude", "antigravity"]) await t.test(profile, t => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tp-codex-probe-")));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const runtime = prepareTestRuntime(cwd);
    t.after(() => rmSync(runtime.dir, { recursive: true, force: true }));
    const probe = join(cwd, "check.mjs");
    writeFileSync(probe, `
      import assert from "node:assert/strict";
      import { execFileSync } from "node:child_process";
      import { accessSync, constants, readdirSync } from "node:fs";
      import { join } from "node:path";
      const host = ${JSON.stringify(host)};
      const cli = join(host, ".local/bin/codex");
      assert.equal(process.env.CODEX_HOME, join(process.env.TMPDIR, "codex-home"));
      accessSync(cli, constants.R_OK | constants.X_OK);
      for (const command of [cli, "codex"]) {
        assert.match(execFileSync(command, ["--version"], {encoding:"utf8"}), /codex-cli \\d+\\./);
      }
      assert.throws(() => accessSync(cli, constants.W_OK), {code:"EPERM"});
      for (const path of ${JSON.stringify(credentials)}) {
        assert.throws(() => accessSync(path, constants.R_OK), {code:"EPERM"});
      }
      assert.throws(() => readdirSync(join(host, ".codex")), {code:"EPERM"});
      console.log("Codex executable and host boundary verified");
    `);
    const adapter = { command: process.execPath, args: [probe] };
    const launch = sandboxWorker({ cwd, adapter, profile, testRuntime: true }, cwd, process.env, undefined, runtime);
    const result = spawnSync(launch.command, launch.args, { cwd, env: launch.env, encoding: "utf8", timeout: 20000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });
});

test("Safehouse worker runs native sandbox-exec through tp-host-test with a private HOME and CHIPOS_HOME", {
  skip: process.platform !== "darwin" || process.env.TP_REAL_TERN !== "1",
}, async t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tp-host-test-e2e-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = [
    // Seatbelt forbids nested sandbox_apply and the setuid /bin/ps inside the worker.
    "set +e; /usr/bin/sandbox-exec -p '(version 1)(allow default)' /bin/echo nested 2>/dev/null; test $? = 71 || exit 11; set -e",
    'test "$(ps -o pgid= -p $$)" -gt 0',
    'test "$CHIPOS_HOME" = "$TMPDIR/chipos-home" && test -d "$CHIPOS_HOME"',
    "test \"$(tp-host-test /usr/bin/sandbox-exec -p '(version 1)(allow default)' /bin/echo ok)\" = ok",
    'test "$(tp-host-test /bin/sh -c \'printf %s "$HOME"\')" = "$TMPDIR/host-test-home"',
    'test "$(tp-host-test /bin/ps -o pgid= -p $$ | tr -d " ")" -gt 0',
    "if (cd / && tp-host-test /usr/bin/true 2>\"$TMPDIR/outside.err\"); then exit 12; fi",
    'grep -q "outside this thread\'s writable directories" "$TMPDIR/outside.err"',
    "echo host test verified",
  ].join("\n");
  const config = { cwd, profile: "claude", testRuntime: true, hostTest: true, adapter: { command: "/bin/sh", args: ["-ec", script] } };
  const { stdout } = await withWorkerSandbox(config, cwd, process.env, launch =>
    promisify(execFile)(launch.command, launch.args, { cwd, env: launch.env, timeout: 60000 }));
  assert.match(stdout, /host test verified/);
});

test("an adapter failure releases the worker's test directory and tool service", {
  skip: process.platform !== "darwin" || process.env.TP_REAL_TERN !== "1",
}, async t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tp-launch-test-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const config = { cwd, profile: "claude", browser: true, testRuntime: true, adapter: { command: "/usr/bin/true", args: [] } };
  let dir: string | undefined, url: string | undefined;
  await assert.rejects(withWorkerSandbox(config, cwd, process.env, async launch => {
    dir = launch.args.find(arg => arg.startsWith("TMPDIR="))!.slice("TMPDIR=".length);
    url = "http://127.0.0.1:" + launch.env.TP_SERVICE_PORT;
    assert.equal(existsSync(dir), true);
    assert.equal((await fetch(url)).status, 403);
    throw new Error("adapter failed");
  }), /adapter failed/);
  assert.equal(existsSync(dir!), false);
  await assert.rejects(fetch(url!));
});

test("authorized worker authenticates to internal-server without a private key or login agent", {
  skip: process.platform !== "darwin" || process.env.TP_TEST_INTERNAL_SSH !== "1",
}, async t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tp-safehouse-ssh-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const config = { cwd, internalSsh: true, profile: "claude", adapter: { command: "/bin/sh", args: ["-ec", [
    'test ! -r "$HOME/.ssh/id_ed25519"', 'test -z "${SSH_AUTH_SOCK:-}"',
    'ssh -o BatchMode=yes internal-server true',
    'printf "pwd\\n" | sftp -q -b - internal-server >/dev/null',
  ].join("\n")] } };
  const services = await startWorkerServices(config);
  t.after(() => services.close());
  const launch = sandboxWorker(config, cwd, process.env, services);
  await promisify(execFile)(launch.command, launch.args, { cwd, env: launch.env, timeout: 45000 });
});

test("only a Docker-enabled worker can reach the chipos-linux-x64 daemon", {
  skip: process.platform !== "darwin" || process.env.TP_TEST_CHIPOS_DOCKER !== "1",
}, (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tp-safehouse-docker-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const host = "unix://" + join(homedir(), ".colima/chipos-linux-x64/docker.sock");
  const policyDir = realpathSync(mkdtempSync(join(tmpdir(), "tp-safehouse-docker-policy-")));
  t.after(() => rmSync(policyDir, { recursive: true, force: true }));
  function run(docker: boolean, args: string[]) {
    const config: LaunchConfig = { docker, cwd, profile: "codex", adapter: { command: "/bin/sh", args: ["-c", 'exec docker "$@"', "probe", ...args] } };
    const access = docker ? workerDocker(config, realpathSync.native(homedir()), policyDir) : undefined;
    const launch = sandboxWorker(config, cwd, process.env, undefined, undefined, undefined, access);
    return spawnSync(launch.command, launch.args, { cwd, env: launch.env, encoding: "utf8", timeout: 20000 });
  }
  const enabled = run(true, ["info", "--format", "{{.Name}}"]);
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.equal(enabled.stdout.trim(), "colima-chipos-linux-x64");
  const denied = run(false, ["--host", host, "version"]);
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /(?:operation not permitted|permission denied)/i);
  if (process.env.TP_TEST_OTHER_DOCKER_HOST) {
    const other = run(true, ["--host", process.env.TP_TEST_OTHER_DOCKER_HOST, "version"]);
    assert.notEqual(other.status, 0);
    assert.match(other.stderr, /(?:operation not permitted|permission denied)/i);
  }
});

test("Safehouse release packaging creates and verifies DMGs within the thread's writable scope", {
  skip: process.platform !== "darwin" || process.env.TP_REAL_TERN !== "1",
}, async t => {
  // Keep the release fixtures out of the system temp roots that Safehouse
  // grants by default. Docker itself is covered by the mount validator tests.
  const root = realpathSync(mkdtempSync(join(homedir(), ".tp-release-boundary-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "global_script");
  const location = join(root, "project/.state/panes/launch");
  const fakeHome = join(root, "host");
  const workspaceRoot = join(root, ".tp-release-work");
  const otherThread = join(workspaceRoot, "t-0181");
  const releaseRepos = {
    ide: join(root, "ide-dsh"), cliTui: join(root, "ide-dsh-cli-tui"), harness: join(root, "harness-cordis-based"),
  };
  const version = process.versions.node;
  const nodeBin = join(fakeHome, ".local/share/mise/installs/node", version, "bin");
  for (const dir of [location, cwd, otherThread, nodeBin, ...Object.values(releaseRepos)]) mkdirSync(dir, { recursive: true });
  copyFileSync(process.execPath, join(nodeBin, "node"), constants.COPYFILE_FICLONE);
  writeFileSync(join(releaseRepos.ide, ".nvmrc"), version + "\n");
  const probe = join(cwd, "release-probe.mjs");
  writeFileSync(probe, `
    import assert from "node:assert/strict";
    import { execFileSync, spawnSync } from "node:child_process";
    import { accessSync, constants, mkdirSync, statSync, writeFileSync, unlinkSync } from "node:fs";
    import { join } from "node:path";
    const { HOME, TMPDIR, TP_RELEASE_WORKSPACE, DEVELOPER_DIR } = process.env;
    assert.equal(HOME, join(TP_RELEASE_WORKSPACE, ".home"));
    assert.match(TMPDIR, /^\\/private\\/tmp\\/tp-run-/);
    const src = join(TP_RELEASE_WORKSPACE, "payload");
    const image = join(TMPDIR, "release fixture.dmg");
    mkdirSync(src);
    writeFileSync(join(src, "test.txt"), "hello from Safehouse");
    const create = (source, target) => ["create", "-volname", "TestChipOS", "-srcfolder", source, "-fs", "HFS+", "-format", "UDZO", "-ov", target];
    execFileSync("hdiutil", create(src, image));
    assert.ok(statSync(image).size > 0);
    execFileSync("hdiutil", ["verify", image]);
    for (const args of [["attach", image], create("/etc", image), create(src, ${JSON.stringify(join(otherThread, "escape.dmg"))})]) {
      const denied = spawnSync("hdiutil", args, {encoding: "utf8"});
      assert.equal(denied.status, 1, denied.stderr);
      assert.match(denied.stderr, /only create and verify are allowed|outside this thread/);
    }
    for (const path of [DEVELOPER_DIR, process.env.TP_RELEASE_IDE_REPO, process.env.TP_RELEASE_CLI_TUI_REPO, process.env.TP_RELEASE_HARNESS_REPO]) {
      accessSync(path, constants.R_OK);
    }
    for (const path of [DEVELOPER_DIR, process.env.TP_RELEASE_IDE_REPO, process.env.TP_RELEASE_CLI_TUI_REPO,
      process.env.TP_RELEASE_HARNESS_REPO, ${JSON.stringify(otherThread)}]) {
      const marker = join(path, "tp-release-write-" + process.pid);
      try {
        assert.throws(() => writeFileSync(marker, "forbidden", {flag:"wx"}), {code:"EPERM"});
      } finally {
        try { unlinkSync(marker); } catch (error) { if (error.code !== "ENOENT" && error.code !== "EPERM") throw error; }
      }
    }
    unlinkSync(image);
    console.log("created and verified DMG; attach, outside paths and read-only writes denied");
  `);
  const config = {
    cwd, title: "t-0180", profile: "claude", releasePackaging: true, releaseNode: releaseRepos.ide,
    releaseInputs: { ide: releaseRepos.ide, "cli-tui": releaseRepos.cliTui, harness: releaseRepos.harness },
    releaseInstance: "chipos-release-x64", releaseWorkspace: workspaceRoot,
    adapter: { command: "/usr/bin/env", args: ["tp-release-pack", "node", probe] },
  };
  await withWorkerSandbox(config, location, process.env, async launch => {
    const runtime = launch.env.TMPDIR!;
    t.after(() => rmSync(runtime, { recursive: true, force: true }));
    const { stdout } = await promisify(execFile)(launch.command, launch.args, { cwd, env: launch.env, timeout: 90000 });
    assert.match(stdout, /created and verified DMG; attach, outside paths and read-only writes denied/);
  }, (cfg, _home, env, _host, outside) => prepareReleasePackaging(cfg, fakeHome, env,
    () => "unix://" + join(fakeHome, ".colima/chipos-release-x64/docker.sock"), outside));
});

test("Safehouse release packaging lets a worktree of an input repository commit and nothing more", {
  skip: process.platform !== "darwin" || process.env.TP_REAL_TERN !== "1",
}, async t => {
  // Keep the fixtures out of the system temp roots that Safehouse grants by default.
  const root = realpathSync(mkdtempSync(join(homedir(), ".tp-release-git-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "ide-dsh"), sibling = join(root, "sibling"), remote = join(root, "remote.git");
  const location = join(root, "project/.state/panes/launch");
  const fakeHome = join(root, "host"), workspaceRoot = join(root, ".tp-release-work");
  const version = process.versions.node;
  const nodeBin = join(fakeHome, ".local/share/mise/installs/node", version, "bin");
  for (const dir of [source, location, workspaceRoot, nodeBin]) mkdirSync(dir, { recursive: true });
  copyFileSync(process.execPath, join(nodeBin, "node"), constants.COPYFILE_FICLONE);
  fixtureGit(source, "init", "-q", "-b", "main");
  fixtureGit(source, "config", "user.name", "Fixture");
  fixtureGit(source, "config", "user.email", "fixture@example.invalid");
  writeFileSync(join(source, ".nvmrc"), version + "\n");
  fixtureGit(source, "add", ".nvmrc");
  fixtureGit(source, "commit", "-qm", "base");
  // A slashed name: packing prunes its ref directories, which a commit and a push recreate.
  const branch = "tp/t-0180";
  const planned = worktree.plan({ id: "t-0180", repo: source, branch }, fixtureGit(source, "rev-parse", "HEAD"));
  const created = worktree.create(host, planned);
  assert.ok(created.ok, created.out);
  const workingCopy = { ...planned, phase: "ready" as const, identity: worktree.recover(host, planned) };
  worktree.unlockCreation(host, workingCopy);
  fixtureGit(source, "worktree", "add", "-q", "-b", "sibling", sibling);
  fixtureGit(root, "init", "-q", "--bare", remote);
  fixtureGit(source, "remote", "add", "origin", remote);
  fixtureGit(source, "update-ref", `refs/remotes/origin/${branch}`, "HEAD");
  fixtureGit(source, "pack-refs", "--all", "--prune");

  const script = `
    export GIT_CONFIG_GLOBAL=/dev/null
    echo change > added
    git add added
    out=$(git commit -qm change 2>&1) && test -z "$out" || { echo "commit: $out"; exit 1; }
    out=$(git push -q origin HEAD 2>&1) && test -z "$out" || { echo "push: $out"; exit 1; }
    denied() {
      if out=$("$@" 2>&1); then echo "allowed: $*"; exit 1; fi
      case $out in *"Operation not permitted"*) ;; *) echo "$*: $out"; exit 1;; esac
    }
    denied sh -c 'echo x > "$0/.nvmrc"' "$1"
    denied git -C "$1" commit -qm no --allow-empty
    denied sh -c 'echo x > "$0/.nvmrc"' "$2"
    denied git -C "$2" commit -qm no --allow-empty
    denied git update-ref refs/heads/main HEAD
    denied git update-ref refs/heads/sibling HEAD
    denied git update-ref refs/remotes/origin/main HEAD
    denied git branch tp/other
    denied git config user.name no
    denied sh -c ': > "$0/.git/packed-refs"' "$1"
    denied sh -c 'mv "$0/.git/refs/heads" "$1"' "$1" "$(git rev-parse --git-dir)/moved"
    echo only its own commit
  `;
  const config = {
    cwd: planned.path, title: "t-0180", profile: "claude", releasePackaging: true, releaseNode: source,
    releaseInputs: { ide: source }, releaseInstance: "chipos-release-x64", releaseWorkspace: workspaceRoot, workingCopy,
    additionalDirectories: [remote],
    adapter: { command: "/bin/sh", args: ["-ec", script, "sh", source, sibling] },
  };
  await withWorkerSandbox(config, location, process.env, async launch => {
    const { stdout } = await promisify(execFile)(launch.command, launch.args, { cwd: planned.path, env: launch.env, timeout: 60000 });
    assert.match(stdout, /only its own commit/);
  }, (cfg, _home, env, _host, outside) => prepareReleasePackaging(cfg, fakeHome, env,
    () => "unix://" + join(fakeHome, ".colima/chipos-release-x64/docker.sock"), outside));
  assert.equal(fixtureGit(source, "log", "-1", "--format=%s", branch), "change");
  assert.equal(fixtureGit(source, "rev-parse", `refs/remotes/origin/${branch}`), fixtureGit(remote, "rev-parse", branch));
  assert.equal(fixtureGit(source, "log", "-1", "--format=%s", "main"), "base");
});

test("Safehouse can use the prefilled submodule while its registered source stays unreadable", {
  skip: process.platform !== "darwin" || process.env.TP_REAL_TERN !== "1",
}, t => {
  // Safehouse grants access to system temp roots. Keep the private source outside them.
  const root = realpathSync(mkdtempSync(join(homedir(), ".tp-safehouse-submodule-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "superproject"), registered = join(root, "registered"), projectDir = join(root, "project");
  mkdirSync(source);
  mkdirSync(projectDir);
  fixtureGit(source, "init", "-q", "-b", "main");
  const pin = submoduleRepo(registered);
  commitGitlinks(source, pin);
  const planned = worktree.plan({ id: "t-0001", repo: source, branch: "tp-fixture" }, fixtureGit(source, "rev-parse", "HEAD"));
  const created = worktree.create(host, planned);
  assert.ok(created.ok, created.out);
  const identity = worktree.recover(host, planned, [{ path: source }, { path: registered }]);
  worktree.unlockCreation(host, { ...planned, phase: "ready", identity });

  const probe = `
    import assert from "node:assert/strict";
    import { execFileSync } from "node:child_process";
    import { existsSync, readFileSync } from "node:fs";
    import { join } from "node:path";
    const [submodule, file, contents, pin, source] = process.argv.slice(1);
    const git = (...args) => execFileSync("/usr/bin/git", ["-C", submodule, ...args], {
      encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    assert.equal(readFileSync(join(submodule, file), "utf8"), contents);
    assert.equal(git("rev-parse", "HEAD"), pin + "\\n");
    assert.equal(git("status", "--porcelain"), "");
    assert.equal(existsSync(join(submodule, ".git/objects/info/alternates")), false);
    assert.throws(() => readFileSync(join(source, file), "utf8"), { code: /^(EPERM|EACCES)$/ });
  `;
  const config = { cwd: planned.path, profile: "claude", adapter: { command: process.execPath,
    args: ["--input-type=module", "-e", probe, modulePath, moduleFile, moduleContents, pin, registered] } };
  const launch = sandboxWorker(config, projectDir, process.env);
  const result = spawnSync(launch.command, launch.args, { cwd: planned.path, env: launch.env, encoding: "utf8", timeout: 20000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("Safehouse worker shell can write its workspace but cannot overwrite or unlink a home file", {
  skip: process.platform !== "darwin" || process.env.TP_REAL_TERN !== "1",
}, (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tp-safehouse-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const outside = mkdtempSync(join(homedir(), ".tp-safehouse-test-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const marker = join(outside, "marker");
  writeFileSync(marker, "intact");

  const probe = `
    set -eu
    printf ok > result
    if (printf changed > "$1"); then exit 1; fi
    if /bin/rm "$1"; then exit 1; fi
  `;
  const config = { cwd, profile: "codex", adapter: { command: "/bin/sh", args: ["-c", probe, "probe", marker] } };
  const { command, args, env } = sandboxWorker(config, cwd, { ...process.env, SAFEHOUSE_ADD_DIRS: outside });
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 20000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(cwd, "result"), "utf8"), "ok");
  assert.equal(readFileSync(marker, "utf8"), "intact");
});

test("Safehouse protects Ego Lite upload copies from worker reads and writes", {
  skip: process.platform !== "darwin" || process.env.TP_REAL_TERN !== "1",
}, t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tp-upload-boundary-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const staging = mkdtempSync(join(realpathSync(homedir()), ".tp-ego-upload-"));
  t.after(() => rmSync(staging, { recursive: true, force: true }));
  const marker = join(staging, "attachment.txt");
  writeFileSync(marker, "fixture", { mode: 0o600 });
  const probe = `
    import assert from "node:assert/strict";
    import { accessSync, constants } from "node:fs";
    for (const mode of [constants.R_OK, constants.W_OK]) {
      assert.throws(() => accessSync(process.argv[1], mode), { code: "EPERM" });
    }
  `;
  const config = { cwd, profile: "claude", additionalDirectories: [staging],
    adapter: { command: process.execPath, args: ["--input-type=module", "-e", probe, marker] } };
  const launch = sandboxWorker(config, cwd, process.env);
  const result = spawnSync(launch.command, launch.args, { cwd, env: launch.env, encoding: "utf8", timeout: 20000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("IDE acceptance runtime survives dev-private PATH ordering and launches a renderer", {
  skip: process.platform !== "darwin" || !process.env.TP_TEST_IDE_ROOT || !process.env.TP_TEST_GATEWAY_REPO,
}, t => {
  const cwd = realpathSync(process.env.TP_TEST_IDE_ROOT!);
  const location = realpathSync(mkdtempSync(join(tmpdir(), "tp-ide-test-")));
  t.after(() => rmSync(location, { recursive: true, force: true }));
  const runtime = prepareTestRuntime(location, cwd);
  t.after(() => rmSync(runtime.dir, { recursive: true, force: true }));
  t.after(() => rmSync(`/tmp/chipos-dev-${runtime.instanceId}`, { recursive: true, force: true }));
  const other = "/tmp/chipos-dev-" + randomUUID();
  mkdirSync(other, { mode: 0o700 });
  t.after(() => rmSync(other, { recursive: true, force: true }));
  mkdirSync(join(other, "user"));
  writeFileSync(join(runtime.dir, "process-check.mjs"), `
    import assert from "node:assert/strict";
    import { createConnection, createServer } from "node:net";
    import { once } from "node:events";
    import { readFileSync } from "node:fs";
    import { privateDirectories } from ${JSON.stringify(pathToFileURL(join(cwd, "extensions/chipos_extension/scripts/dev.mts")).href)};
    const instance = await privateDirectories(process.env.CHIPOS_PRIVATE_INSTANCE);
    assert.equal(instance.root, ${JSON.stringify("/tmp/chipos-dev-" + runtime.instanceId)});
    const ipcPath = instance.userData + "/1.13-main.sock";
    const ipc = createServer(peer => peer.end("ready")).listen(ipcPath);
    await once(ipc, "listening");
    const client = createConnection(ipcPath);
    const [reply] = await once(client, "data");
    assert.equal(reply.toString(), "ready");
    ipc.close();
    const outside = createServer().listen(${JSON.stringify(join(other, "user", "1.13-main.sock"))});
    const [error] = await once(outside, "error");
    assert.equal(error.code, "EPERM");
    import { execFileSync } from "node:child_process";
    import { pathToFileURL } from "node:url";
    const { HOME, TMPDIR, CODEX_HOME, CODEX_BINARY, CHIPOS_GATEWAY_REPO, GW_DEV_DATA_PORT, GW_DEV_MGMT_PORT } = process.env;
    assert.equal(TMPDIR, ${JSON.stringify(runtime.dir)});
    assert.equal(HOME, TMPDIR + "/ide-test/home");
    assert.equal(CODEX_HOME, HOME + "/.codex");
    if (CODEX_BINARY) {
      assert.equal(CODEX_BINARY, HOME + "/.local/bin/codex");
      assert.match(execFileSync(CODEX_BINARY, ["--version"], {encoding:"utf8"}), /codex-cli \\d+\\./);
    }
    const settings = JSON.parse(readFileSync(CHIPOS_GATEWAY_REPO + "/Runtime/RuntimeConfig/runtime.json", "utf8"));
    assert.equal(settings.data_listen, "127.0.0.1:" + GW_DEV_DATA_PORT);
    assert.equal(settings.management_listen, "127.0.0.1:" + GW_DEV_MGMT_PORT);
    assert.ok(!["8080", "28081", GW_DEV_MGMT_PORT].includes(GW_DEV_DATA_PORT));
    assert.ok(!["8080", "28081"].includes(GW_DEV_MGMT_PORT));
    const { processRows, listeningPorts } = await import(pathToFileURL(process.env.CHIPOS_GATEWAY_REPO + "/scripts/dev-processes.mjs"));
    const own = (await processRows()).find(row => row.pid === process.pid);
    assert.equal(own?.cwd, process.cwd());
    assert.equal(own.ppid, process.ppid);
    assert.equal(own.started, execFileSync("ps", ["-p", String(process.pid), "-o", "lstart="], {encoding:"utf8"}).trim().replace(/\\s+/g, " "));
    assert.ok(execFileSync("ps", ["-axo", "pid=,ppid=,command="], {encoding:"utf8"}).includes(process.pid + " " + process.ppid + " "));
    const server = createServer().listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const owners = await listeningPorts([server.address().port]);
    server.close();
    assert.ok(owners.some(row => row.pid === process.pid));
  `);
  writeFileSync(join(runtime.dir, "renderer.cjs"), `
    const { app, BrowserWindow } = require("electron");
    app.whenReady().then(async () => {
      const window = new BrowserWindow({ show: false });
      await window.loadURL("about:blank");
      console.log("TP renderer result", await window.webContents.executeJavaScript("6 * 7"));
      app.quit();
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  const script = [
    'export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"',
    'export PATH="$HOME/.local/share/mise/installs/node/$(cat .nvmrc)/bin:$PATH"',
    'test "$HOME" = "$TMPDIR/ide-test/home"',
    'mkdir -p "$HOME/.vscode-oss-dev"',
    'touch "$HOME/.vscode-oss-dev/control.json"',
    'pnpm --version',
    'node "$TMPDIR/process-check.mjs"',
    'exec .build/electron/ChipOS.app/Contents/MacOS/ChipOS --user-data-dir="$HOME/data" "$TMPDIR/renderer.cjs"',
  ].join("\n");
  const config = { cwd, ideTest: true, testRuntime: true, profile: "claude",
    gatewayRepo: realpathSync(process.env.TP_TEST_GATEWAY_REPO!),
    adapter: { command: "/usr/bin/env", args: ["tp-ide-test", "/bin/sh", "-ec", script] } };
  const launch = sandboxWorker(config, location, process.env, undefined, runtime);
  const result = spawnSync(launch.command, launch.args, { cwd, env: launch.env, encoding: "utf8", timeout: 90000 });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /TP renderer result 42/);
});

test("IDE runtime permits Apple C++ compilation while denying toolchain writes", {
  skip: process.platform !== "darwin" || process.env.TP_REAL_TERN !== "1",
}, t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tp-cxx-test-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, ".nvmrc"), "24.18.0\n");
  const git = (...args: string[]) => {
    const result = spawnSync("/usr/bin/git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "-q");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
  const runtime = prepareTestRuntime(cwd);
  t.after(() => rmSync(runtime.dir, { recursive: true, force: true }));
  const probe = `
    import assert from "node:assert/strict";
    import { execFileSync } from "node:child_process";
    import { writeFileSync, statSync, unlinkSync } from "node:fs";
    import { join } from "node:path";
    const run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8" });
    assert.equal(run("/usr/bin/xcode-select", ["-p"]).trim(), process.env.DEVELOPER_DIR);
    assert.match(run("/usr/bin/clang++", ["--version"]), /clang/);
    assert.match(run("/usr/bin/xcrun", ["--find", "clang++"]), /clang[+][+]/);
    const source = join(process.env.TMPDIR, "probe.cc");
    const object = join(process.env.TMPDIR, "probe.o");
    writeFileSync(source, "#include <cstddef>\\nint value() { return sizeof(std::size_t); }\\n");
    run("/usr/bin/clang++", ["-c", source, "-o", object]);
    assert.ok(statSync(object).size > 0);
    // /usr/bin/clang is ordinarily writable by its owner; test the sandbox
    // denial without changing an installed file, even if run as an admin.
    const marker = join(process.env.DEVELOPER_DIR, "tp-write-" + process.pid);
    try {
      assert.throws(() => writeFileSync(marker, "forbidden", {flag:"wx"}), {code:"EPERM"});
    } finally {
      try { unlinkSync(marker); } catch (error) { if (error.code !== "ENOENT" && error.code !== "EPERM") throw error; }
    }
    console.log("C++ object compiled; toolchain write rejected EPERM");
  `;
  const launch = sandboxWorker({ cwd, profile: "claude", ideTest: true, testRuntime: true,
    gatewayRepo: cwd, adapter: { command: process.execPath, args: ["--input-type=module", "-e", probe] } },
  cwd, process.env, undefined, runtime);
  const result = spawnSync(launch.command, launch.args, { cwd, env: launch.env, encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /toolchain write rejected EPERM/);
});

test("tp-ide-test --native-codex runs managed-style Codex initialization that plain tp-ide-test cannot", {
  skip: process.platform !== "darwin" || !process.env.TP_TEST_IDE_ROOT || !process.env.TP_TEST_GATEWAY_REPO
    || !codexRuntimeInputs(realpathSync(homedir())),
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-codex-ide-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "ide-dsh");
  mkdirSync(cwd);
  for (const name of ["package.json", ".nvmrc"]) copyFileSync(join(process.env.TP_TEST_IDE_ROOT!, name), join(cwd, name));
  // Harness's managed Codex: CODEX_HOME inside CHIPOS_HOME, its own TMPDIR, CODEX_BINARY wrapped in
  // its own sandbox-exec profile. stdin stays open until initialize answers (EOF earlier lets app-server
  // exit first); a denied launch, error reply, timeout or early exit ends it with a code and redacted stderr.
  writeFileSync(join(cwd, "probe.cjs"), `
    const { spawn } = require("node:child_process");
    const { mkdirSync, mkdtempSync, writeFileSync } = require("node:fs");
    const { join } = require("node:path");
    const home = join(process.env.CHIPOS_HOME, "managed-" + process.argv[2], "codex");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const env = { ...process.env, CODEX_HOME: home, TMPDIR: mkdtempSync(join(process.env.TMPDIR, "codex-local-")) };
    const sb = join(home, "chipos-discovery.sb");
    writeFileSync(sb, '(version 1) (allow default) (deny file-read* file-write* (subpath "/etc/codex") (regex #"/[.](agents|codex|claude|pi|dsh)(/|$)"))');
    const redact = text => text.replace(/\\/Users\\/[^/\\s"]+/g, "~").slice(-400);
    const app = spawn("/usr/bin/sandbox-exec", ["-f", sb, process.env.CODEX_BINARY, "app-server"], { cwd: home, env });
    let out = "", stderr = "", initialized = false, error, reply, done = false;
    const fail = code => { error ??= code; app.stdin.end(); };
    const timer = setTimeout(() => { error ??= "ETIMEDOUT"; app.kill("SIGKILL"); }, 20000);
    const report = status => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (!initialized) error ??= "EARLYEXIT";
      console.log(JSON.stringify({ mode: process.argv[2], app: status, denied: /sandbox_apply: Operation not permitted/.test(stderr),
        initialized, privateHome: process.env.HOME === process.env.TP_TEST_RUNTIME_DIR + "/ide-test/home",
        error, reply: reply && redact(reply), stderr: redact(stderr) }));
    };
    app.on("error", spawnError => { error ??= spawnError.code; report(null); });
    app.on("close", (status, signal) => report(status ?? signal));
    app.stdin.on("error", writeError => { error ??= writeError.code; }); // EPIPE: it exited before reading
    app.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    app.stdout.setEncoding("utf8").on("data", chunk => {
      out += chunk;
      for (let end; (end = out.indexOf("\\n")) >= 0; out = out.slice(end + 1)) {
        const line = out.slice(0, end);
        let message;
        try { message = JSON.parse(line); } catch { reply = line; fail("EPROTO"); continue; }
        if (message.id !== 1 || message.method) continue;
        initialized = typeof message.result?.userAgent === "string";
        if (initialized) app.stdin.end(); else { reply = line; fail("EPROTO"); }
      }
    });
    app.stdin.write(JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "chipos_core", version: "0.1.0" } } }) + "\\n");
  `);
  const script = [
    "set -u",
    "tp-ide-test node probe.cjs plain",
    "tp-ide-test --native-codex node probe.cjs native",
    // A native IDE is left running in the launch's own tmux; the launch must end it.
    `tp-ide-test --native-codex /bin/sh -c 'tmux new-session -d -s native-ide sleep 600 && echo "$TMUX_TMPDIR" "$(tmux display-message -p "#{pid}")"'`,
  ].join("\n");
  const base = { cwd, ideTest: true, testRuntime: true, profile: "claude", gatewayRepo: realpathSync(process.env.TP_TEST_GATEWAY_REPO!) };
  // Each launch has its own location, as TP gives every launch.
  const threads = join(root, "project", "threads", "test");
  mkdirSync(threads, { recursive: true });
  const run = (config: LaunchConfig) => withWorkerSandbox(config, mkdtempSync(join(threads, "launch-")), process.env, async launch =>
    promisify(execFile)(launch.command, launch.args, { cwd, env: launch.env, timeout: 120000, encoding: "utf8" })
      .catch((error: { stdout: string; stderr: string }) => error));
  const both = await run({ ...base, hostTest: true, adapter: { command: "/bin/sh", args: ["-c", script] } });
  const results = Object.fromEntries(both.stdout.split("\n").filter(line => line.startsWith("{")).map(line => [JSON.parse(line).mode, JSON.parse(line)]));
  const pick = ({ mode, app, denied, initialized, privateHome }: Record<string, unknown> = {}) => ({ mode, app, denied, initialized, privateHome });
  assert.deepEqual(pick(results.plain), { mode: "plain", app: 71, denied: true, initialized: false, privateHome: true }, JSON.stringify(results.plain) + both.stderr);
  assert.deepEqual(pick(results.native), { mode: "native", app: 0, denied: false, initialized: true, privateHome: true }, JSON.stringify(results.native) + both.stderr);
  const [tmuxDir, server] = both.stdout.trim().split("\n").at(-1)!.split(" ");
  assert.match(tmuxDir, /\/native-tmux$/);
  const alive = () => { try { process.kill(Number(server), 0); return true; } catch { return false; } };
  for (const deadline = Date.now() + 3000; alive() && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(Number(server) > 0 && !alive(), "the native IDE tmux server outlived its launch");
  // Without local_test_runtime the native mode adds nothing.
  const ideOnly = await run({ ...base, adapter: { command: "/bin/sh", args: ["-c", "tp-ide-test --native-codex node probe.cjs native"] } });
  assert.match(ideOnly.stderr, /needs local_test_runtime as well as ide_test_runtime/);
  assert.doesNotMatch(ideOnly.stdout, /"native"/);
});
