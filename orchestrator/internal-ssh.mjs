import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { REPO } from "./lib.mjs";

const run = promisify(execFile);
const target = "internal-server";

export function internalSsh() {
  const dir = mkdtempSync(join(homedir(), ".ssh", "tp-worker-"));
  const socket = join(dir, "ctl");
  const config = join(dir, "config");
  const policy = join(dir, "socket.sb");
  const control = ["-S", socket];
  const helper = join(REPO, "bin/ssh-tools/connect.mjs");
  const quoted = value => "'" + value.replaceAll("'", "'\\''") + "'";
  writeFileSync(config, [
    `Match originalhost ${target} exec "${quoted(process.execPath)} ${quoted(helper)}"`,
    `  ControlPath "${socket}"`,
    `Host ${target}`,
    "  ProxyCommand /usr/bin/false",
    "  BatchMode yes",
    "Host *", "  Include ~/.ssh/config", "  Include /etc/ssh/ssh_config", "",
  ].join("\n"), { mode: 0o600 });
  writeFileSync(policy, [
    `(allow file-read* (literal ${JSON.stringify(config)}) (literal ${JSON.stringify(socket)}))`,
    `(allow network-outbound (remote unix-socket (path-literal ${JSON.stringify(socket)})))`,
  ].join("\n"), { mode: 0o600 });
  let connecting;
  async function connect() {
    if (existsSync(socket)) {
      try { await run("/usr/bin/ssh", [...control, "-O", "check", target]); return; } catch {}
    }
    await run("/usr/bin/ssh", [...control, "-MNf", "-o", "ControlPersist=10m", "-o", "BatchMode=yes",
      "-o", "ForwardAgent=no", "-o", "ForwardX11=no", "-o", "PermitLocalCommand=no", "-o", "ClearAllForwardings=yes",
      "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10", target], { cwd: homedir(), timeout: 20000 });
  }
  return {
    config, policy,
    connect() { return connecting ??= connect().finally(() => { connecting = null; }); },
    async close() {
      await connecting?.catch(() => {});
      if (existsSync(socket)) await run("/usr/bin/ssh", [...control, "-O", "exit", target], { timeout: 3000 }).catch(() => {});
      for (const file of [config, policy, socket]) rmSync(file, { force: true });
      rmdirSync(dir);
    },
  };
}
