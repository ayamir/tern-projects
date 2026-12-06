import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const wrapper = fileURLToPath(new URL("../bin/runtime-tools/tp-ide-test", import.meta.url));

test("tp-ide-test pairs private Gateway config with the IDE ports and reuses the fixture", {
  skip: process.platform !== "darwin",
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-ide-fixture-")));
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
  const git = (...args) => execFileSync("git", args, { cwd: gateway, env: gitEnv, encoding: "utf8" });
  git("init", "-q");
  writeFileSync(join(gateway, "source"), "gateway fixture");
  git("add", "source");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "gateway fixture");
  const commit = git("rev-parse", "HEAD").trim();
  const env = {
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
  const requested = String(listener.address().port);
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
});

test("Apple developer grants accept only canonical toolchain installations", async () => {
  const { developerRuntimeInputs } = await import("../orchestrator/test-runtime.mjs");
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
  const { ideRuntimeInputs } = await import("../orchestrator/test-runtime.mjs");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-toolchain-inputs-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, ".nvmrc"), "24.18.0\n");
  const git = (...args) => execFileSync("/usr/bin/git", args, { cwd: root });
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
