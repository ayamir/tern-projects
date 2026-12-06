import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepareTestRuntime } from "../orchestrator/test-runtime.mjs";
import { sandboxWorker, withWorkerSandbox } from "../orchestrator/safehouse.mjs";
import { startWorkerServices } from "../orchestrator/worker-services.mjs";

test("local test runtime permits private Unix sockets and reports the real worker process", {
  skip: process.platform !== "darwin" || process.env.TP_REAL_TERN !== "1",
}, t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tp-runtime-test-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const runtime = prepareTestRuntime(cwd);
  t.after(() => rmSync(runtime.dir, { recursive: true, force: true }));
  const script = [
    'ps -axo pid=,args= | awk -v pid=$$ \'$1 == pid && /runtime-probe/ { found=1 } END {exit !found}\'',
    'cd "$TMPDIR"',
    'python3 -c \'import socket,os; s=socket.socket(socket.AF_UNIX); s.bind("in.sock"); s.listen(); c=socket.socket(socket.AF_UNIX); c.connect("in.sock"); s.accept(); os.unlink("in.sock")\'',
    'cd "$1"',
    'if python3 -c \'import socket; socket.socket(socket.AF_UNIX).bind("outside.sock")\'; then exit 1; fi',
  ].join("\n");
  const adapter = { command: "/bin/sh", args: ["-ec", script, "runtime-probe", cwd] };
  const launch = sandboxWorker({ cwd, adapter, profile: "claude", testRuntime: true }, cwd, process.env, undefined, runtime);
  const result = spawnSync(launch.command, launch.args, { cwd, env: launch.env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Operation not permitted/);
});

test("an adapter failure releases the worker's test directory and tool service", {
  skip: process.platform !== "darwin" || process.env.TP_REAL_TERN !== "1",
}, async t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tp-launch-test-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const config = { cwd, profile: "claude", browser: true, testRuntime: true, adapter: { command: "/usr/bin/true", args: [] } };
  let dir, url;
  await assert.rejects(withWorkerSandbox(config, cwd, process.env, async launch => {
    dir = launch.args.find(arg => arg.startsWith("TMPDIR=")).slice("TMPDIR=".length);
    url = "http://127.0.0.1:" + launch.env.TP_SERVICE_PORT;
    assert.equal(existsSync(dir), true);
    assert.equal((await fetch(url)).status, 403);
    throw new Error("adapter failed");
  }), /adapter failed/);
  assert.equal(existsSync(dir), false);
  await assert.rejects(fetch(url));
});

test("browser service requires the thread token and accepts only supported browser operations", async t => {
  const service = await startWorkerServices({ browser: true });
  t.after(() => service.close());
  const url = "http://127.0.0.1:" + service.env.TP_SERVICE_PORT;
  async function request(action, args, token = service.env.TP_SERVICE_TOKEN) {
    const res = await fetch(url, { method: "POST", redirect: "error",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ action, args }),
    });
    await res.text();
    return res.status;
  }
  assert.equal(await request("snapshot", [], "wrong-thread"), 403);
  assert.equal(await request("nodejs", ["console.log(1)"]), 400);
  assert.equal(await request("open", ["file:///"]), 400);
  assert.equal(await request("ssh-connect", []), 400);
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
  function run(docker, args) {
    const config = { docker, cwd, profile: "codex", adapter: { command: "/bin/sh", args: ["-c", 'exec docker "$@"', "probe", ...args] } };
    const launch = sandboxWorker(config, cwd, process.env);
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

test("IDE acceptance runtime survives dev-private PATH ordering and launches a renderer", {
  skip: process.platform !== "darwin" || !process.env.TP_TEST_IDE_ROOT || !process.env.TP_TEST_GATEWAY_REPO,
}, t => {
  const cwd = realpathSync(process.env.TP_TEST_IDE_ROOT);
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
    gatewayRepo: realpathSync(process.env.TP_TEST_GATEWAY_REPO),
    adapter: { command: "/usr/bin/env", args: ["tp-ide-test", "/bin/sh", "-ec", script] } };
  const launch = sandboxWorker(config, location, process.env, undefined, runtime);
  const result = spawnSync(launch.command, launch.args, { cwd, env: launch.env, encoding: "utf8", timeout: 90000 });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /TP renderer result 42/);
});
