import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sandboxWorker } from "../orchestrator/safehouse.mjs";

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
