import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { executable, safehouseExecutable } from "./config.ts";
import { REPO, sh, type ShellResult } from "./lib.ts";
import { pathsOverlap, protectedReleasePath } from "./release-paths.ts";
import { prepareReleasePackaging, type ReleasePackaging } from "./release-runtime.ts";
import { prepareTestRuntime, ideRuntimeInputs, type RuntimeInputs, type TestRuntime } from "./test-runtime.ts";
import { observeWorkerFailure, startWorkerServices, type WorkerServices } from "./worker-services.ts";
import { dockerInstanceName, grantedLaunch } from "./worker-permissions.ts";
import type { LaunchConfig } from "./types.ts";

// The checked Docker daemon a worker may reach and the Seatbelt rules for its one socket.
export interface DockerAccess {
  host: string;
  policy: string;
}

// The Safehouse command line that runs a worker's ACP adapter.
export interface SandboxLaunch {
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
}

type Env = Record<string, string | undefined>;
type FindMounts = (name: string) => ShellResult;
type PrepareRelease = (config: LaunchConfig, home: string, env: Env, dockerHost: undefined, outside: string[]) => ReleasePackaging;

export { prepareTestRuntime };

function checkedInstance(instance: unknown): string {
  if (typeof instance !== "string" || !dockerInstanceName.test(instance)) throw new Error(`invalid Colima instance name: ${JSON.stringify(instance)}`);
  return instance;
}

export function dockerHost(home: string, instance: string, findMounts: FindMounts = (name) =>
  sh([executable("colima"), "ssh", "-p", name, "--", "findmnt", "-rn", "-o", "FSTYPE"], home, undefined, { timeout: 10000 })) {
  const dir = join(home, ".colima", checkedInstance(instance));
  // Colima persists --mount none as null. An empty array enables its default writable HOME.
  if (!/^mounts: null\s*$/m.test(readFileSync(join(dir, "colima.yaml"), "utf8"))) {
    throw new Error(`${instance} requires colima start ${instance} --mount none`);
  }
  const mounts = findMounts(instance);
  if (!mounts.ok || !mounts.stdout.trim() || /^(?:9p|virtiofs|(?:fuse\.)?sshfs)$/m.test(mounts.stdout)) {
    throw new Error(`cannot grant Docker access: ${instance} must be running without host directory mounts`);
  }
  return "unix://" + join(dir, "docker.sock");
}

// Seatbelt rules for the one forwarded Docker API socket of the granted instance.
export function dockerPolicy(instance: string): string {
  const socket = `/.colima/${checkedInstance(instance)}/docker.sock`;
  return [
    ";; Grant access to the single forwarded Docker API socket.",
    `(allow file-read* (home-literal "${socket}"))`,
    `(allow network-outbound (remote unix-socket (path-literal (string-append HOME_DIR "${socket}"))))`, "",
  ].join("\n");
}

// Writes the socket policy of this launch's one instance into its host-owned launch directory.
function writeDockerPolicy(location: string, instance: string | undefined): string {
  const policy = join(location, "docker.sb");
  writeFileSync(policy, dockerPolicy(instance as string), { mode: 0o600 });
  return policy;
}

// Checks the granted instance and writes its policy. Launches recorded before grant records used chipos-linux-x64.
export function workerDocker(config: Pick<LaunchConfig, "dockerInstance">, home: string, location: string, findMounts?: FindMounts): DockerAccess {
  const instance = config.dockerInstance ?? "chipos-linux-x64";
  return { host: dockerHost(home, instance, findMounts), policy: writeDockerPolicy(location, instance) };
}

function workerWritableDirectories(config: LaunchConfig, home: string, releaseWorkDir: string | undefined): string[] {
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

// Read-only grants every worker gets, before capability-specific inputs.
const baseReadonly = (config: LaunchConfig, projectDir: string): string[] => [
  ...["bin", "orchestrator", "skill", "node_modules", "mise.toml", "package.json"].map(part => join(REPO, part)),
  projectDir, dirname(process.execPath), config.adapter.command, config.program,
].filter(Boolean) as string[];

export function sandboxWorker(config: LaunchConfig, projectDir: string, env: Env, services?: WorkerServices, runtime?: TestRuntime,
  release?: ReleasePackaging, dockerAccess?: DockerAccess, ide?: RuntimeInputs): SandboxLaunch {
  const command = safehouseExecutable();
  const home = realpathSync.native(homedir());
  const releasePackaging = config.releasePackaging === true;
  const testRuntime = config.testRuntime || releasePackaging;
  const tern = testRuntime ? runtime?.tern : undefined;
  const docker = config.docker === true && !releasePackaging;
  if (releasePackaging && (!release || !dockerAccess)) throw new Error("missing release packaging runtime");
  const writable = workerWritableDirectories(config, home, releasePackaging ? release!.workDir : undefined);
  if (!["codex", "claude", "antigravity"].includes(config.profile as string)) throw new Error("unsupported sandbox agent");
  // Do not inherit machine-level policy grants or shell startup hooks.
  const launcherEnv: Env = {};
  for (const key of ["HOME", "USER", "LOGNAME", "TMPDIR", "PATH", "LANG", "LC_ALL", "TERM", "SHELL"]) {
    if (env[key] !== undefined) launcherEnv[key] = env[key];
  }
  const adapterKeys = new Set(Object.keys(config.adapter.env ?? {}));
  const pass = Object.keys(env).filter(key => adapterKeys.has(key)
    || (config.profile === "claude" && /^(?:CLAUDE_CODE_|ANTHROPIC_)/.test(key))
    || (config.profile === "codex" && /^(?:CODEX_|MODEL_PROVIDER$)/.test(key)));
  for (const key of pass) launcherEnv[key] = env[key];
  if (docker) {
    if (!dockerAccess) throw new Error("missing checked Docker instance");
    launcherEnv.DOCKER_HOST = dockerAccess.host;
    launcherEnv.DOCKER_CONFIG = join(config.brief ? dirname(config.brief) : config.cwd, ".docker");
    pass.push("DOCKER_HOST", "DOCKER_CONFIG");
  }
  if (config.browser || config.internalSsh || releasePackaging || config.hostTest) {
    if (!services) throw new Error("Worker tool service is unavailable");
    launcherEnv.PATH = [config.browser && join(REPO, "bin/worker-tools"), config.internalSsh && join(REPO, "bin/ssh-tools"),
      config.hostTest && join(REPO, "bin/host-test-tools"), launcherEnv.PATH].filter(Boolean).join(":");
    Object.assign(launcherEnv, services.env);
    pass.push(...Object.keys(services.env));
  }
  if (testRuntime) {
    if (!runtime) throw new Error("missing test runtime");
    launcherEnv.PATH = [join(REPO, "bin/runtime-tools"), runtime.tools, tern && dirname(tern.binary), launcherEnv.PATH]
      .filter(Boolean).join(":");
    launcherEnv.TMPDIR = launcherEnv.TP_TEST_RUNTIME_DIR = runtime.dir;
    // Keep ChipOS tools away from the host account's ~/.chipos.
    launcherEnv.CHIPOS_HOME = runtime.chiposHome;
    pass.push("TMPDIR", "TP_TEST_RUNTIME_DIR", "CHIPOS_HOME");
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
  const readonly = [...baseReadonly(config, projectDir), ...(tern?.readonly ?? [])];
  if (config.ideTest) {
    const inputs = ide ?? ideRuntimeInputs(config, home, runtime!.instanceId, env);
    readonly.push(...inputs.readonly);
    Object.assign(launcherEnv, inputs.env);
    pass.push(...Object.keys(inputs.env));
  }
  if (releasePackaging) {
    const writableRoots = [...writable, runtime!.dir];
    if (release!.readonly.some(input => writableRoots.some(dir => pathsOverlap(dir, input)))) {
      throw new Error("release packaging read-only inputs overlap a writable directory");
    }
    if (writable.slice(0, -1).some(dir => pathsOverlap(dir, release!.workspaceRoot))) {
      throw new Error("release packaging workspace overlaps another writable directory");
    }
    // Containers can write the whole workspace root, so it must not reach anything the worker only reads.
    if (readonly.some(path => pathsOverlap(path, release!.workspaceRoot))) {
      throw new Error("release packaging workspace overlaps a read-only directory");
    }
    readonly.push(...release!.readonly);
    Object.assign(launcherEnv, release!.env);
    delete launcherEnv.DOCKER_CONTEXT;
    pass.push(...Object.keys(release!.env));
    launcherEnv.PATH = [join(REPO, "bin/packaging-tools"), release!.nodeBin, launcherEnv.PATH].filter(Boolean).join(":");
  }
  if (readonly.some(path => path.includes(":"))) throw new Error("Safehouse path grants cannot contain a colon");
  const features = config.ideTest || tern ? "keychain,electron" : "keychain";
  const args = [
    `--workdir=${config.cwd}`, "--trust-workdir-config=false", `--enable=${features}`,
    `--add-dirs-ro=${readonly.join(":")}`,
    ...(writable.length > 1 ? [`--add-dirs=${writable.slice(1).join(":")}`] : []),
    `--append-profile=${join(REPO, "sandbox", config.profile + ".sb")}`,
    `--append-profile=${join(REPO, "sandbox", "worker.sb")}`,
    ...(config.lark === true ? [`--append-profile=${join(REPO, "sandbox", "lark.sb")}`] : []),
    ...(testRuntime ? [`--append-profile=${runtime!.policy}`] : []),
    ...(config.browser === true ? [`--append-profile=${join(REPO, "sandbox", "ego-skill.sb")}`] : []),
    ...(config.internalSsh === true ? [`--append-profile=${services!.sshPolicy}`] : []),
    ...(docker || releasePackaging ? [`--append-profile=${dockerAccess!.policy}`] : []),
    ...(pass.length ? [`--env-pass=${pass.join(",")}`] : []),
    "--", ...(testRuntime ? ["/usr/bin/env", `TMPDIR=${runtime!.dir}`] : []), config.adapter.command, ...config.adapter.args,
  ];
  return { command, args, env: launcherEnv };
}

// Keep per-launch host resources alive until the adapter exits. The capabilities come from the
// launch's grant record; a failed check rejects the launch, which never runs outside Safehouse.
export async function withWorkerSandbox<T>(config: LaunchConfig, location: string, env: Env, run: (launch: SandboxLaunch) => Promise<T> | T,
  prepareRelease: PrepareRelease = prepareReleasePackaging): Promise<T> {
  let services: WorkerServices | undefined, runtime: TestRuntime | undefined;
  let step: "grant" | "release" | "docker" | "test_runtime" | "workspace" | "services" | "run" = "grant";
  try {
    config = grantedLaunch(config);
    const home = realpathSync.native(homedir());
    const projectDir = resolve(location, "../../..");
    step = "release";
    const release = config.releasePackaging === true ? prepareRelease(config, home, env, undefined,
      [...baseReadonly(config, projectDir), config.cwd, ...(config.additionalDirectories ?? [])]) : undefined;
    step = "docker";
    const docker = release ? { host: release.env.DOCKER_HOST as string, policy: writeDockerPolicy(location, config.releaseInstance) }
      : config.docker === true ? workerDocker(config, home, location) : undefined;
    step = "test_runtime";
    if (config.testRuntime || release) runtime = prepareTestRuntime(location, config.ideTest ? config.cwd : undefined, release?.policy);
    step = "workspace";
    const ide = config.ideTest ? ideRuntimeInputs(config, home, runtime!.instanceId, env) : undefined;
    if (config.browser || config.internalSsh || config.hostTest || release) {
      const roots = config.browser || config.hostTest || release ? workerWritableDirectories(config, home, release?.workDir) : [];
      if (runtime && roots.length) roots.push(runtime.dir);
      step = "services";
      services = await startWorkerServices(config, {
        uploadRoots: roots, hdiutilRoots: roots, hdiutilOptions: { developerDir: release?.env.DEVELOPER_DIR },
        hostTestRoots: roots, hostTestRuntime: runtime,
        // tp-ide-test --native-codex runs TP's wrapper outside Seatbelt with this host-resolved IDE runtime.
        hostTestIde: ide && Object.fromEntries(Object.entries({ ...ide.env, TP_TEST_CODEX_BIN: runtime?.codexBin, TP_IDE_NATIVE: "1" })
          .filter((entry): entry is [string, string] => entry[1] !== undefined)),
      });
    }
    step = "workspace";
    const launch = sandboxWorker(config, projectDir, env, services, runtime, release, docker, ide);
    step = "run";
    return await run(launch);
  } catch (error) {
    // Adapter errors have a separate source. Keep the original exception and cleanup path.
    if (step !== "run") observeWorkerFailure("preflight", step === "grant" || step === "services" ? "unknown" : step,
      step === "test_runtime" || step === "services" ? "environment_init" : "capability_denied", error);
    throw error;
  } finally {
    let closed: { leaked: number[] } | undefined;
    try { closed = await services?.close(); } finally { runtime?.close(closed); }
  }
}
