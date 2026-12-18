import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import type { AddressInfo } from "node:net";
import { stopLaunchTmux } from "../orchestrator/worker-host-test.ts";
import { startWorkerServices } from "../orchestrator/worker-services.ts";
import type { RepoEntry } from "../orchestrator/project.ts";
import type { WorkerSettings } from "../orchestrator/worker-permissions.ts";

const wrapper = fileURLToPath(new URL("../bin/runtime-tools/tp-ide-test", import.meta.url));
const hostCli = fileURLToPath(new URL("../bin/host-test-tools/tp-host-test", import.meta.url));

test("tp-ide-test pairs private Gateway config with the IDE ports and reuses the fixture", {
  skip: process.platform !== "darwin",
}, async t => {
  // tmux sockets under the launch must fit in sun_path.
  const root = realpathSync(mkdtempSync(join(tmpdir().length < 40 ? tmpdir() : "/private/tmp", "tpi-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gateway = join(root, "gateway");
  const ide = join(root, "ide-dsh");
  const host = join(root, "host");
  const node = join(root, "pinned-node");
  const launch = join(root, "launch");
  const codex = join(root, "installed-codex");
  for (const dir of [gateway, ide, node + "/bin", launch, host + "/.vscode-oss-dev/extensions", host + "/.codex"]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(ide, ".nvmrc"), "24.18.0\n");
  writeFileSync(join(ide, "package.json"), '{"packageManager":"pnpm@10.34.5"}');
  writeFileSync(join(host, ".vscode-oss-dev/extensions/control.json"), '{"sample":"disabled"}');
  writeFileSync(join(host, ".codex/auth.json"), "synthetic fixture");
  symlinkSync(process.execPath, join(node, "bin/node"));
  writeFileSync(join(node, "bin/corepack"), "");
  writeFileSync(codex, `#!/bin/sh
    set -eu
    test "$TMPDIR" = "$TP_TEST_RUNTIME_DIR/codex-tmp"
    test "$CODEX_HOME" = "$HOME/.codex"
    printf 'codex fixture\n'
  `, { mode: 0o700 });

  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: gateway, env: gitEnv, encoding: "utf8" });
  git("init", "-q");
  writeFileSync(join(gateway, "source"), "gateway fixture");
  git("add", "source");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "gateway fixture");
  const commit = git("rev-parse", "HEAD").trim();
  const env: NodeJS.ProcessEnv = {
    ...gitEnv, TMPDIR: join(launch, "unwanted-override"), TP_TEST_RUNTIME_DIR: launch,
    TP_IDE_ROOT: ide, TP_IDE_NODE: node, TP_IDE_HOST_HOME: host,
    DEVELOPER_DIR: "/Library/Developer/CommandLineTools",
    TP_GATEWAY_OBJECTS: join(gateway, ".git/objects"), TP_GATEWAY_COMMIT: commit, TP_TEST_CODEX_BIN: codex,
    CHIPOS_GATEWAY_RUNTIME: "/shared/runtime",
    GW_DEV_DATA_PORT: "", GW_DEV_MGMT_PORT: "", CODEX_HOME: join(host, ".codex"),
  };
  delete env.CODEX_BINARY;
  delete env.NATIVE_CODEX_BINARY;
  const run = (extra = {}) => spawnSync(wrapper, ["/bin/sh", "-ec", `
    export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
    export PATH="$HOME/.local/share/mise/installs/node/$(cat "$TP_IDE_ROOT/.nvmrc")/bin:$PATH"
    test "$DEVELOPER_DIR" = "/Library/Developer/CommandLineTools"
    test "$TMPDIR" = "$TP_TEST_RUNTIME_DIR"
    test "$HOME" = "$TMPDIR/ide-test/home"
    test "$CODEX_HOME" = "$HOME/.codex"
    test ! -e "$CODEX_HOME/auth.json"
    test ! -e "$HOME/.vscode-oss-dev/extensions/control.json"
    test -z "$CHIPOS_GATEWAY_RUNTIME"
    test "$(codex --version)" = "codex fixture"
    test "$(CODEX_HOME="$TMPDIR/ambient" "$CODEX_BINARY" --version)" = "codex fixture"
    test "$("$NATIVE_CODEX_BINARY" --version)" = "codex fixture"
    test "$(cat "$CHIPOS_GATEWAY_REPO/source")" = "gateway fixture"
    printf '%s %s\n' "$GW_DEV_DATA_PORT" "$GW_DEV_MGMT_PORT"
  `], { cwd: ide, env: { ...env, ...extra }, encoding: "utf8", timeout: 10000 });

  const reserved = run({ GW_DEV_DATA_PORT: "8080" });
  assert.equal(reserved.status, 1);
  assert.match(reserved.stderr, /shared Gateway port/);
  assert.equal(existsSync(join(launch, "ide-test")), false);
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => listener.close());
  const requested = String((listener.address() as AddressInfo).port);
  const busy = run({ GW_DEV_MGMT_PORT: requested });
  assert.equal(busy.status, 1);
  assert.match(busy.stderr, /cannot allocate GW_DEV_MGMT_PORT/);
  const closed = once(listener, "close");
  listener.close();
  await closed;

  const first = run({ GW_DEV_MGMT_PORT: requested });
  assert.equal(first.status, 0, first.stderr);
  const [data, management] = first.stdout.trim().split(" ");
  assert.equal(management, requested);
  assert.ok(![management, "8080", "28081", "0"].includes(data));
  const config = join(launch, "ide-test/chipos-gateway/Runtime/RuntimeConfig/runtime.json");
  const settings = JSON.parse(readFileSync(config, "utf8"));
  assert.equal(settings.data_listen, "127.0.0.1:" + data);
  assert.equal(settings.management_listen, "127.0.0.1:" + management);
  assert.equal(statSync(config).mode & 0o777, 0o600);

  const second = run();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, first.stdout);
  const changed = run({ GW_DEV_MGMT_PORT: data });
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /GW_DEV_MGMT_PORT is already assigned/);

  // --native-codex reaches the same fixture through the host test service. The IDE runtime is the
  // host's; the request carries only the command and allowlisted variables.
  const runtime = { dir: launch, chiposHome: join(launch, "chipos-home"), hostHome: join(launch, "host-test-home"), codexBin: codex, codexHome: join(launch, "codex-home") };
  const ideEnv = Object.fromEntries(["TP_IDE_ROOT", "TP_IDE_NODE", "TP_IDE_HOST_HOME", "DEVELOPER_DIR", "TP_GATEWAY_OBJECTS", "TP_GATEWAY_COMMIT", "TP_TEST_CODEX_BIN"]
    .map(key => [key, env[key] as string]));
  const native = (grants: object, hostTestIde: Record<string, string> | undefined, args: string[], extra = {}) => startWorkerServices(
    { hostTest: true, ideTest: true, ...grants }, { hostTestRoots: [ide, launch], hostTestRuntime: runtime, hostTestIde },
  ).then(async services => {
    try {
      return await promisify(execFile)(wrapper, ["--native-codex", ...args], {
        cwd: ide, encoding: "utf8", env: { ...env, ...extra, ...services.env, PATH: `${join(hostCli, "..")}:${join(process.execPath, "..")}:/usr/bin:/bin` } })
        .catch((error: { code: number; stdout: string; stderr: string }) => error);
    } finally { await services.close(); }
  });
  const nativeIde = { ...ideEnv, TP_IDE_NATIVE: "1" };
  const shellCheck = ["/bin/sh", "-ec", `test -z "$\{ELECTRON_DISABLE_SANDBOX:-}" && test -z "$\{TP_SERVICE_TOKEN:-}" && test "$HOME" = "$TP_TEST_RUNTIME_DIR/ide-test/home" && test "$NATIVE_CODEX_BINARY" = "$TP_TEST_CODEX_BIN" && test "$CODEX_BINARY" = "$TP_TEST_CODEX_BIN" && test "$(PATH="$HOME/.local/bin:$PATH" CODEX_HOME="$TP_IDE_HOST_HOME/.codex" codex --version)" = "codex fixture" && printf '%s %s\\n' "$GW_DEV_DATA_PORT" "$GW_DEV_MGMT_PORT"`];
  const reused = await native({}, nativeIde, shellCheck);
  assert.equal(reused.stdout, first.stdout, (reused as { stderr: string }).stderr);
  // Ports pass the allowlist, and a conflicting one is still refused by the shared wrapper.
  const conflict = await native({}, nativeIde, ["--env", `GW_DEV_MGMT_PORT=${data}`, "/usr/bin/true"]);
  assert.match((conflict as { stderr: string }).stderr, /GW_DEV_MGMT_PORT is already assigned/);
  // Paths that choose the IDE runtime are not request variables.
  const injected = await native({}, nativeIde, ["--env", "TP_IDE_ROOT=/tmp", "/usr/bin/true"]);
  assert.match((injected as { stderr: string }).stderr, /environment variable TP_IDE_ROOT is not allowed/);
  // Missing either grant adds nothing: no host run without ideTest, no service without hostTest.
  for (const [grants, ideRuntime] of [[{ ideTest: false }, nativeIde], [{}, undefined]] as const) {
    const denied = await native(grants, ideRuntime, ["/usr/bin/true"]);
    assert.match((denied as { stderr: string }).stderr, /needs both ide_test_runtime and local_test_runtime/);
  }
  const noHost = spawnSync(wrapper, ["--native-codex", "/usr/bin/true"], { cwd: ide, env: { ...env, TP_SERVICE_PORT: "" }, encoding: "utf8" });
  assert.equal(noHost.status, 1);
  assert.match(noHost.stderr, /needs local_test_runtime as well as ide_test_runtime/);
  const noIde = spawnSync(wrapper, ["--native-codex", "/usr/bin/true"], { cwd: ide, env: { ...env, TP_GATEWAY_COMMIT: "" }, encoding: "utf8" });
  assert.match(noIde.stderr, /enable ide_test_runtime/);

  // Each mode has its own tmux server. Only dev-private.sh is refused, and only while the other
  // mode's server has a session for this IDE checkout; unrelated sessions and helpers still run.
  const tmux = (dir: string, ...args: string[]) => spawnSync("tmux", args, { env: { ...process.env, TMUX_TMPDIR: dir, TMUX: "" }, encoding: "utf8" });
  const devPrivate = join(ide, "scripts/dev-private.sh");
  mkdirSync(join(ide, "scripts"));
  writeFileSync(devPrivate, "#!/bin/sh\necho started \"$TMUX_TMPDIR\"\n", { mode: 0o700 });
  if (tmux(launch, "-V").status === 0) {
    for (const [dir, start, other] of [
      [launch, () => native({}, nativeIde, [devPrivate]), "tp-ide-test"],
      [join(launch, "native-tmux"), async () => spawnSync(wrapper, [devPrivate], { cwd: ide, env, encoding: "utf8" }), "tp-ide-test --native-codex"],
    ] as const) {
      assert.equal(tmux(dir, "new-session", "-d", "-s", "unrelated", "-c", launch, "sleep 60").status, 0);
      try {
        const unrelated = (await start()) as { stdout: string; stderr: string };
        assert.match(unrelated.stdout, /started/, unrelated.stderr);
        assert.equal(tmux(dir, "new-session", "-d", "-s", "ide", "-c", ide, "sleep 60").status, 0);
        const conflict = (await start()) as { stdout: string; stderr: string };
        assert.match(conflict.stderr, new RegExp(`already running under \`${other}\`; stop it with \`${other} scripts/dev-private-down.sh\``));
        assert.equal(run().status, 0, "helpers keep working while the other mode runs the IDE");
      } finally { tmux(dir, "kill-server"); }
    }
    assert.equal(run().status, 0);
  }
});

test("the launch's tmux server is stopped only through its own socket", { skip: process.platform !== "darwin" || spawnSync("tmux", ["-V"]).status !== 0 }, async t => {
  const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "tmx-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const own = join(root, "own"), other = join(root, "other"), linked = join(root, "linked");
  for (const dir of [own, other, linked]) mkdirSync(dir);
  const tmux = (dir: string, ...args: string[]) => spawnSync("tmux", args, { env: { ...process.env, TMUX_TMPDIR: dir, TMUX: "" }, encoding: "utf8" });
  for (const dir of [own, other]) assert.equal(tmux(dir, "new-session", "-d", "-s", "probe", "sleep 60").status, 0);
  t.after(() => { for (const dir of [own, other]) tmux(dir, "kill-server"); });
  // A worker-made link to another server's socket directory is not followed.
  symlinkSync(join(other, `tmux-${process.getuid!()}`), join(linked, `tmux-${process.getuid!()}`));
  assert.equal(stopLaunchTmux(linked), false);
  assert.equal(tmux(other, "has-session", "-t", "probe").status, 0);
  assert.equal(stopLaunchTmux(join(root, "missing")), false);
  assert.equal(stopLaunchTmux(own), true);
  assert.notEqual(tmux(own, "has-session", "-t", "probe").status, 0);
  assert.equal(tmux(other, "has-session", "-t", "probe").status, 0);
});

test("Apple developer grants accept only canonical toolchain installations", async () => {
  const { developerRuntimeInputs } = await import("../orchestrator/test-runtime.ts");
  for (const selected of ["/Library/Developer/CommandLineTools",
    "/Applications/Xcode.app/Contents/Developer", "/Applications/Xcode-beta.app/Contents/Developer"]) {
    const inputs = developerRuntimeInputs(selected, path => path);
    assert.equal(inputs.env.DEVELOPER_DIR, selected);
    assert.deepEqual(inputs.readonly, [selected.includes(".app/") ? selected.split("/Contents/")[0] : selected]);
    assert.throws(() => developerRuntimeInputs(selected, () => "/private/sensitive"), /redirect/);
  }
  for (const selected of [undefined, "", "/", "/Users/test", "/Library/Developer",
    "/Library/Developer/CommandLineTools: /Users/test", "/Library/Developer/CommandLineTools/..",
    "/Applications/Other.app/Contents/Developer", "/Library/Developer/CommandLineTools/"]) {
    assert.throws(() => developerRuntimeInputs(selected, () => { throw new Error("must not resolve invalid input"); }), /unsupported/);
  }
  assert.throws(() => developerRuntimeInputs("/Library/Developer/CommandLineTools", () => {
    throw Object.assign(new Error("missing installation"), { code: "ENOENT" });
  }), { code: "ENOENT" });
});

test("IDE runtime includes the selected toolchain as read-only and exports DEVELOPER_DIR", {
  skip: process.platform !== "darwin",
}, async t => {
  const { ideRuntimeInputs } = await import("../orchestrator/test-runtime.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-toolchain-inputs-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, ".nvmrc"), "24.18.0\n");
  const git = (...args: string[]) => execFileSync("/usr/bin/git", args, { cwd: root });
  git("init", "-q");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
  const selected = execFileSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8" }).trim();
  const inputs = ideRuntimeInputs({ cwd: root, gatewayRepo: root }, root, "instance", { DEVELOPER_DIR: selected });
  assert.equal(inputs.env.DEVELOPER_DIR, selected);
  assert.ok(inputs.readonly.includes(selected.includes(".app/") ? selected.split("/Contents/")[0] : selected));
  assert.equal(inputs.env.TP_IDE_NODE, join(root, ".local/share/mise/installs/node/24.18.0"));
  assert.equal(inputs.env.TP_IDE_INSTANCE, "instance");
  assert.throws(() => ideRuntimeInputs({ cwd: root, gatewayRepo: root }, root, "instance", { DEVELOPER_DIR: root }), /unsupported/);
});

// #10: the IDE workflow selects its Gateway by registered repository ID, never by directory name.
test("#10-1 IDE tests bind the Gateway by repos.id; same-named and renamed checkouts stay distinct", async t => {
  const { launchGrants, resolveWorkerGrant } = await import("../orchestrator/worker-permissions.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-ide-gateway-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = (...parts: string[]) => {
    const path = join(root, ...parts);
    mkdirSync(path, { recursive: true });
    execFileSync("git", ["init", "-q", path]);
    return path;
  };
  const gatewayA = repo("a", "chipos-gateway"), gatewayB = repo("b", "chipos-gateway");
  const editor = repo("custom-editor"), service = repo("custom-svc"), ideDsh = repo("ide-dsh");
  const workflow = (gateway: string): WorkerSettings & { repos: RepoEntry[] } => ({
    ide_test_runtime: true,
    repos: [{ id: "ide", path: editor }, { id: "gw-a", path: gatewayA }, { id: "gw-b", path: gatewayB }, { id: "svc", path: service }],
    resources: [{ id: "gateway-objects", kind: "git-objects-read", repo: gateway }],
    workflows: [{ id: "ide-check", capability: "ide-test", repo: "ide", inputs: ["gateway-objects"] }],
  });
  const ide = (settings: WorkerSettings, repoPath: string, legacy = false) => resolveWorkerGrant(settings, { repo: repoPath }, { legacy });

  for (const [id, path] of [["gw-a", gatewayA], ["gw-b", gatewayB], ["svc", service]]) {
    const grant = ide(workflow(id), editor);
    assert.deepEqual(Object.keys(grant.capabilities).sort(), ["ideTest", "testRuntime"]);
    assert.deepEqual(grant.resources.map(({ repo, path }) => [repo, path]), [[id, path]]);
    assert.equal(launchGrants(grant).gatewayRepo, path);
  }
  assert.notEqual(ide(workflow("gw-a"), editor).fingerprint, ide(workflow("gw-b"), editor).fingerprint);
  // The workflow applies only in its own repository, even one named like the IDE.
  assert.deepEqual(ide({ ...workflow("gw-a"), repos: [...workflow("gw-a").repos, { id: "dsh", path: ideDsh }] }, ideDsh).capabilities, {});

  // Ordinary projects get no IDE toolchain or Gateway objects, whatever their directories are called.
  const plain = { ide_test_runtime: true, repos: [{ path: ideDsh }, { path: gatewayA }] };
  for (const settings of [plain, { ...workflow("gw-a"), ide_test_runtime: false }, { repos: plain.repos }]) {
    const grant = ide(settings, settings === plain ? ideDsh : editor);
    assert.equal(grant.capabilities.ideTest, undefined);
    assert.equal(launchGrants(grant).gatewayRepo, undefined);
    assert.deepEqual(grant.resources, []);
  }

  // The pre-registry name rule stays for one chipos-gateway but refuses to guess between two.
  assert.equal(launchGrants(ide(plain, ideDsh, true)).gatewayRepo, gatewayA);
  assert.throws(() => ide({ ...plain, repos: [...plain.repos, { path: gatewayB }] }, ideDsh, true),
    /are all named chipos-gateway; give the Gateway a repos.id and declare an ide-test \[\[workflows\]\]/);
});
