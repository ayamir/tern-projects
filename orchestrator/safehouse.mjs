import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { executable } from "./config.mjs";
import { REPO, sh } from "./lib.mjs";

function dockerHost(home) {
  const dir = join(home, ".colima", "chipos-linux-x64");
  // Colima persists --mount none as null. An empty array enables its default writable HOME.
  if (!/^mounts: null\s*$/m.test(readFileSync(join(dir, "colima.yaml"), "utf8"))) {
    throw new Error("chipos-linux-x64 requires colima start chipos-linux-x64 --mount none");
  }
  const mounts = sh([executable("colima"), "ssh", "-p", "chipos-linux-x64", "--", "findmnt", "-rn", "-o", "FSTYPE"], home, undefined, { timeout: 10000 });
  if (!mounts.ok || !mounts.stdout.trim() || /^(?:9p|virtiofs|(?:fuse\.)?sshfs)$/m.test(mounts.stdout)) {
    throw new Error("cannot grant Docker access: chipos-linux-x64 must be running without host directory mounts");
  }
  return "unix://" + join(dir, "docker.sock");
}

export function safehouseExecutable() {
  if (process.platform !== "darwin") throw new Error("TP worker threads require Agent Safehouse on macOS");
  return executable("safehouse");
}

export function sandboxWorker(config, projectDir, env) {
  const command = safehouseExecutable();
  const home = realpathSync(homedir());
  const writable = [config.cwd, ...(config.additionalDirectories ?? [])];
  for (const path of writable) {
    if (path !== realpathSync(path) || path.includes(":") || path === "/" || path === home || home.startsWith(path + sep)) {
      throw new Error(`unsafe Safehouse write grant: ${path}`);
    }
  }
  if (!["codex", "claude", "antigravity"].includes(config.profile)) throw new Error("unsupported sandbox agent");
  // Do not inherit machine-level policy grants or shell startup hooks.
  const launcherEnv = {};
  for (const key of ["HOME", "USER", "LOGNAME", "TMPDIR", "PATH", "LANG", "LC_ALL", "TERM", "SHELL"]) {
    if (env[key] !== undefined) launcherEnv[key] = env[key];
  }
  const adapterKeys = new Set(Object.keys(config.adapter.env ?? {}));
  const pass = Object.keys(env).filter(key => adapterKeys.has(key)
    || (config.profile === "claude" && /^(?:CLAUDE_CODE_|ANTHROPIC_)/.test(key))
    || (config.profile === "codex" && /^(?:CODEX_|MODEL_PROVIDER$)/.test(key)));
  for (const key of pass) launcherEnv[key] = env[key];
  if (config.docker === true) {
    launcherEnv.DOCKER_HOST = dockerHost(home);
    launcherEnv.DOCKER_CONFIG = join(config.brief ? dirname(config.brief) : config.cwd, ".docker");
    pass.push("DOCKER_HOST", "DOCKER_CONFIG");
  }
  const runtimePaths = ["bin", "orchestrator", "skill", "node_modules", "mise.toml", "package.json"].map(part => join(REPO, part));
  const readonly = [...runtimePaths, projectDir, dirname(process.execPath), config.adapter.command, config.program].filter(Boolean);
  if (readonly.some(path => path.includes(":"))) throw new Error("Safehouse path grants cannot contain a colon");
  const args = [
    `--workdir=${config.cwd}`, "--trust-workdir-config=false", "--enable=keychain",
    `--add-dirs-ro=${readonly.join(":")}`,
    ...(writable.length > 1 ? [`--add-dirs=${writable.slice(1).join(":")}`] : []),
    `--append-profile=${join(REPO, "sandbox", config.profile + ".sb")}`,
    `--append-profile=${join(REPO, "sandbox", "worker.sb")}`,
    ...(config.docker === true ? [`--append-profile=${join(REPO, "sandbox", "chipos-docker.sb")}`] : []),
    ...(pass.length ? [`--env-pass=${pass.join(",")}`] : []),
    "--", config.adapter.command, ...config.adapter.args,
  ];
  return { command, args, env: launcherEnv };
}
