import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { executable } from "./config.mjs";
import { REPO, sh } from "./lib.mjs";
import { pathsOverlap, prepareReleasePackaging, protectedReleasePath } from "./release-runtime.mjs";
import { prepareTestRuntime, ideRuntimeInputs } from "./test-runtime.mjs";
import { startWorkerServices } from "./worker-services.mjs";
import { grantedLaunch } from "./worker-permissions.mjs";

export { prepareTestRuntime };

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

function workerWritableDirectories(config, home, releaseWorkDir) {
  const writable = [config.cwd, ...(config.additionalDirectories ?? []), ...(releaseWorkDir ? [releaseWorkDir] : [])];
  for (const path of writable) {
    if (path !== realpathSync(path) || path.includes(":") || path === "/" || path === home || home.startsWith(path + sep)) {
      throw new Error(`unsafe Safehouse write grant: ${path}`);
    }
    if (releaseWorkDir && protectedReleasePath(realpathSync.native(path), home)) {
      throw new Error(`unsafe release packaging write grant: ${path}`);
    }
  }
  return writable;
}

export function sandboxWorker(config, projectDir, env, services, runtime, release) {
  const command = safehouseExecutable();
  const home = realpathSync.native(homedir());
  const releasePackaging = config.releasePackaging === true;
  const testRuntime = config.testRuntime || releasePackaging;
  const docker = config.docker === true && !releasePackaging;
  if (releasePackaging && !release) throw new Error("missing release packaging runtime");
  const writable = workerWritableDirectories(config, home, releasePackaging ? release.workDir : undefined);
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
  if (docker) {
    launcherEnv.DOCKER_HOST = dockerHost(home);
    launcherEnv.DOCKER_CONFIG = join(config.brief ? dirname(config.brief) : config.cwd, ".docker");
    pass.push("DOCKER_HOST", "DOCKER_CONFIG");
  }
  if (config.browser || config.internalSsh || releasePackaging) {
    if (!services) throw new Error("Worker tool service is unavailable");
    launcherEnv.PATH = [config.browser && join(REPO, "bin/worker-tools"), config.internalSsh && join(REPO, "bin/ssh-tools"), launcherEnv.PATH].filter(Boolean).join(":");
    Object.assign(launcherEnv, services.env);
    pass.push(...Object.keys(services.env));
  }
  const runtimePaths = ["bin", "orchestrator", "skill", "node_modules", "mise.toml", "package.json"].map(part => join(REPO, part));
  if (testRuntime) {
    if (!runtime) throw new Error("missing test runtime");
    launcherEnv.PATH = [join(REPO, "bin/runtime-tools"), runtime.tools, launcherEnv.PATH].filter(Boolean).join(":");
    launcherEnv.TMPDIR = launcherEnv.TP_TEST_RUNTIME_DIR = runtime.dir;
    pass.push("TMPDIR", "TP_TEST_RUNTIME_DIR");
    if (runtime.codexBin) {
      launcherEnv.TP_TEST_CODEX_BIN = runtime.codexBin;
      launcherEnv.TP_TEST_CODEX_HOME = runtime.codexHome;
      pass.push("TP_TEST_CODEX_BIN", "TP_TEST_CODEX_HOME");
      // The native Codex adapter still needs its own login and session state.
      if (config.profile !== "codex") {
        launcherEnv.CODEX_HOME = runtime.codexHome;
        pass.push("CODEX_HOME");
      }
    }
  }
  const readonly = [...runtimePaths, projectDir, dirname(process.execPath), config.adapter.command, config.program].filter(Boolean);
  if (config.ideTest) {
    const inputs = ideRuntimeInputs(config, home, runtime.instanceId, env);
    readonly.push(...inputs.readonly);
    Object.assign(launcherEnv, inputs.env);
    pass.push(...Object.keys(inputs.env));
  }
  if (releasePackaging) {
    const writableRoots = [...writable, runtime.dir];
    if (release.readonly.some(input => writableRoots.some(dir => pathsOverlap(dir, input)))) {
      throw new Error("release packaging read-only inputs overlap a writable directory");
    }
    if (writable.slice(0, -1).some(dir => pathsOverlap(dir, dirname(release.workDir)))) {
      throw new Error("release packaging workspace overlaps another writable directory");
    }
    readonly.push(...release.readonly);
    Object.assign(launcherEnv, release.env);
    delete launcherEnv.DOCKER_CONTEXT;
    pass.push(...Object.keys(release.env));
    launcherEnv.PATH = [join(REPO, "bin/packaging-tools"), release.nodeBin, launcherEnv.PATH].filter(Boolean).join(":");
  }
  if (readonly.some(path => path.includes(":"))) throw new Error("Safehouse path grants cannot contain a colon");
  const args = [
    `--workdir=${config.cwd}`, "--trust-workdir-config=false", config.ideTest ? "--enable=keychain,electron" : "--enable=keychain",
    `--add-dirs-ro=${readonly.join(":")}`,
    ...(writable.length > 1 ? [`--add-dirs=${writable.slice(1).join(":")}`] : []),
    `--append-profile=${join(REPO, "sandbox", config.profile + ".sb")}`,
    `--append-profile=${join(REPO, "sandbox", "worker.sb")}`,
    ...(config.lark === true ? [`--append-profile=${join(REPO, "sandbox", "lark.sb")}`] : []),
    ...(testRuntime ? [`--append-profile=${runtime.policy}`] : []),
    ...(config.browser === true ? [`--append-profile=${join(REPO, "sandbox", "ego-skill.sb")}`] : []),
    ...(config.internalSsh === true ? [`--append-profile=${services.sshPolicy}`] : []),
    ...(docker ? [`--append-profile=${join(REPO, "sandbox", "chipos-docker.sb")}`] : []),
    ...(releasePackaging ? [`--append-profile=${join(REPO, "sandbox", "chipos-release-docker.sb")}`] : []),
    ...(pass.length ? [`--env-pass=${pass.join(",")}`] : []),
    "--", ...(testRuntime ? ["/usr/bin/env", `TMPDIR=${runtime.dir}`] : []), config.adapter.command, ...config.adapter.args,
  ];
  return { command, args, env: launcherEnv };
}

// Keep per-launch host resources alive until the adapter exits. The capabilities come from the
// launch's grant record; a failed check rejects the launch, which never runs outside Safehouse.
export async function withWorkerSandbox(config, location, env, run, prepareRelease = prepareReleasePackaging) {
  let services, runtime;
  try {
    config = grantedLaunch(config);
    const home = realpathSync.native(homedir());
    const release = config.releasePackaging === true ? prepareRelease(config, home, env) : undefined;
    if (config.testRuntime || release) runtime = prepareTestRuntime(location, config.ideTest ? config.cwd : undefined, release?.policy);
    if (config.browser || config.internalSsh || release) {
      const roots = config.browser || release ? workerWritableDirectories(config, home, release?.workDir) : [];
      if (runtime && roots.length) roots.push(runtime.dir);
      services = await startWorkerServices(config, {
        uploadRoots: roots, hdiutilRoots: roots, hdiutilOptions: { developerDir: release?.env.DEVELOPER_DIR },
      });
    }
    const launch = sandboxWorker(config, resolve(location, "../../.."), env, services, runtime, release);
    return await run(launch);
  } finally {
    try { await services?.close(); } finally { runtime?.close(); }
  }
}
