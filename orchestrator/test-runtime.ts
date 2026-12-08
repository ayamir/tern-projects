import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { executable } from "./config.ts";
import { git, REPO } from "./lib.ts";
import type { LaunchConfig } from "./types.ts";

// Read-only toolchain grants plus the environment that selects them.
export interface RuntimeInputs {
  readonly: string[];
  env: Record<string, string | undefined>;
}

// The host's standalone Codex CLI exposed read-only to a worker.
export interface CodexRuntime {
  binary: string;
  policy: string[];
}

// The installed Tern app exposed to a worker for offscreen screenshots.
export interface TernRuntime {
  binary: string;
  readonly: string[];
  policy: string[];
}

// A launch's private test runtime: its short TMPDIR, Seatbelt policy file and optional tools.
export interface TestRuntime {
  dir: string;
  policy: string;
  instanceId: string | undefined;
  tools: string | undefined;
  codexBin: string | undefined;
  codexHome: string | undefined;
  chiposHome: string;
  hostHome: string;
  tern: TernRuntime | undefined;
  // Whether the runtime directory was removed; it is kept while leaked process groups may use it.
  close(closed?: { leaked?: number[] }): boolean;
}

type FileProbes = { canonicalize?: (path: string) => string; stat?: (path: string) => { isFile(): boolean }; access?: (path: string, mode?: number) => void };

export function codexRuntimeInputs(home: string): CodexRuntime | undefined {
  const cli = join(home, ".local/bin/codex");
  let binary;
  try {
    binary = realpathSync(cli);
    if (!statSync(binary).isFile()) return;
    accessSync(binary, constants.X_OK);
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes((error as NodeJS.ErrnoException).code!)) return;
    throw error;
  }
  const standalone = join(home, ".codex/packages/standalone");
  const release = dirname(dirname(binary));
  if (binary !== cli && (binary !== join(release, "bin/codex") ||
      ![standalone, join(standalone, "releases")].includes(dirname(release)) ||
      !/^v?\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(basename(release)))) return;

  const literal = (path: string) => `(literal ${JSON.stringify(path)})`;
  const paths = [literal(cli), literal(binary)];
  const ancestors = new Set<string>();
  for (const file of [cli, binary]) {
    for (let dir = dirname(file); dir !== home; dir = dirname(dir)) ancestors.add(literal(dir));
  }
  if (binary !== cli) {
    paths.push(`(subpath ${JSON.stringify(release)})`);
    ancestors.add(literal(join(standalone, "current")));
  }
  return { binary, policy: [
    // Dynamic directory grants also allow listing every ancestor.
    `(allow file-read-metadata ${[...ancestors].join(" ")})`,
    `(allow file-read* ${paths.join(" ")})`,
    `(deny file-write* ${paths.join(" ")})`,
  ] };
}

export function ternRuntimeInputs(selected: unknown = process.env.TP_TERN, {
  canonicalize = realpathSync.native, stat = statSync, access = accessSync,
}: FileProbes = {}): TernRuntime | undefined {
  if (!selected) {
    try { selected = executable("tern"); } catch { return; }
  }
  if (typeof selected !== "string" || !isAbsolute(selected) || selected.includes("\0")) return;

  const app = "/Applications/Tern.app";
  const binary = join(app, "Contents/MacOS/tern");
  try {
    if (canonicalize(selected) !== binary || canonicalize(app) !== app || !stat(binary).isFile()) return;
    access(binary, constants.X_OK);
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes((error as NodeJS.ErrnoException).code!)) return;
    throw error;
  }

  // 只授权包内的真实路径，PATH 中原有的符号链接及其目录无需额外授权。
  return { binary, readonly: [app], policy: [
    `(deny file-write* (subpath ${JSON.stringify(app)}))`,
    '(deny file-read* file-write* (home-subpath "/Library/Application Support/Tern") (home-subpath "/.config/tern"))',
    '(deny network-outbound (remote unix-socket (path-literal (string-append HOME_DIR "/Library/Application Support/Tern/daemon.sock"))))',
  ] };
}

// Removes a directory this launch created, including read-only trees left by tool caches.
function removeTree(path: string): void {
  try { rmSync(path, { recursive: true, force: true }); } catch (error) {
    if (!["EACCES", "EPERM", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code!)) throw error;
    execFileSync("/bin/chmod", ["-RP", "u+rwx", path]);
    rmSync(path, { recursive: true, force: true });
  }
}

export function prepareTestRuntime(location: string, ideRoot?: string, extraPolicy: string[] = []): TestRuntime {
  const codex = codexRuntimeInputs(realpathSync(homedir()));
  const tern = ternRuntimeInputs();
  const dir = mkdtempSync("/private/tmp/tp-run-");
  const tools = codex && join(REPO, "bin/runtime-tools/helpers");
  const codexHome = codex && join(dir, "codex-home");
  const chiposHome = join(dir, "chipos-home");
  // HOME of commands that tp-host-test runs outside Seatbelt.
  const hostHome = join(dir, "host-test-home");
  const policy = join(location, "test-runtime.sb");
  const socketPath = `(path-regex #"^(/private)?${dir.slice("/private".length)}/")`;
  // ChipOS uses /tmp on Darwin regardless of TMPDIR. Its explicit instance
  // option requires the private profile directory to already exist.
  const instanceId = ideRoot ? randomUUID() : undefined;
  const instanceRoot = instanceId && `/tmp/chipos-dev-${instanceId}`;
  const mainSocket = `(path-regex #"^(/private)?${instanceRoot}/user/[0-9.]+-main[.]sock$")`;
  let ownsInstance = false;
  // Called after every worker and host test process of the launch has exited. The mkdtemp
  // directory and all private state in it belong to this launch alone. It is kept while a
  // host test process group that survived SIGKILL may still use it.
  function close({ leaked = [] }: { leaked?: number[] } = {}): boolean {
    if (leaked.length) {
      console.error(`test runtime ${dir} kept: host test process groups ${leaked.join(", ")} survived SIGKILL`);
      return false;
    }
    removeTree(dir);
    if (ownsInstance) {
      try { rmdirSync(instanceRoot!); } catch (error) {
        if (!["ENOENT", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code!)) throw error;
      }
    }
    return true;
  }
  try {
    for (const path of [chiposHome, hostHome]) mkdirSync(path, { mode: 0o700 });
    if (codex) {
      mkdirSync(codexHome!, { mode: 0o700 });
    }
    if (instanceRoot) {
      mkdirSync(instanceRoot, { mode: 0o700 });
      ownsInstance = true;
    }
    writeFileSync(policy, [
      `(allow network-bind network-inbound (local unix-socket ${socketPath}))`,
      `(allow network-outbound (remote unix-socket ${socketPath}))`,
      ...(codex?.policy ?? []),
      ...(ideRoot ? [
        `(allow network-bind network-inbound (local unix-socket ${mainSocket}))`,
        `(allow network-outbound (remote unix-socket ${mainSocket}))`,
        `(allow file-issue-extension (require-all (extension-class "com.apple.app-sandbox.read") (subpath ${JSON.stringify(join(ideRoot, ".build/electron/ChipOS.app"))})))`,
        String.raw`(allow mach-register mach-lookup (global-name-regex #"^com\.chipos\.code\.MachPortRendezvousServer\.[0-9]+$"))`,
      ] : []),
      ...extraPolicy,
      ...(tern?.policy ?? []),
    ].join("\n"), { flag: "wx", mode: 0o600 });
  } catch (error) {
    close();
    throw error;
  }
  return { dir, policy, instanceId, tools, codexBin: codex?.binary, codexHome, chiposHome, hostHome, tern, close };
}

// Accept only conventional Apple installations; never turn an ambient variable
// into a general host read grant. Resolve on the host before entering Safehouse.
export function developerRuntimeInputs(selected: unknown, canonicalize: (path: string) => string = realpathSync): RuntimeInputs {
  const clt = "/Library/Developer/CommandLineTools";
  if (typeof selected !== "string" || !(
    selected === clt || /^\/Applications\/Xcode(?:-beta)?[.]app\/Contents\/Developer$/.test(selected)
  )) throw new Error("unsupported Apple developer directory");
  const root = selected === clt ? selected : dirname(dirname(selected));
  if (canonicalize(selected) !== selected || canonicalize(root) !== root) {
    throw new Error("Apple developer directory must not redirect outside its toolchain");
  }
  return { readonly: [root], env: { DEVELOPER_DIR: selected } };
}

export function selectedDeveloperRuntime(env: Record<string, string | undefined>): RuntimeInputs {
  const selected = env.DEVELOPER_DIR ?? execFileSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8", timeout: 5000 }).trim();
  return developerRuntimeInputs(selected);
}

export function pinnedNodeDirectory(repo: string, home: string): string {
  const version = readFileSync(join(repo, ".nvmrc"), "utf8").trim();
  if (!/^v?\d+\.\d+\.\d+$/.test(version)) throw new Error("expected an exact Node version in .nvmrc");
  return join(home, ".local/share/mise/installs/node", version.replace(/^v/, ""));
}

export function hostBuildCaches(home: string): { nodeGyp: string; electron: string; pnpm: string } {
  return {
    nodeGyp: join(home, "Library/Caches/node-gyp"),
    electron: join(home, "Library/Caches/electron"),
    pnpm: join(home, ".cache/node/corepack/v1/pnpm"),
  };
}

export function ideRuntimeInputs(config: Pick<LaunchConfig, "cwd" | "gatewayRepo">, home: string, instanceId: string | undefined, env: Record<string, string | undefined> = process.env): RuntimeInputs {
  const developer = selectedDeveloperRuntime(env);
  const nodeDir = pinnedNodeDirectory(config.cwd, home);
  const objectDir = join(config.gatewayRepo as string, ".git/objects");
  if (realpathSync(objectDir) !== objectDir) throw new Error("expected the registered Gateway checkout's own Git object store");
  const commit = git(config.gatewayRepo as string, "rev-parse", "--verify", "HEAD^{commit}");
  const inputs = [nodeDir, ...Object.values(hostBuildCaches(home))];
  return {
    readonly: [...developer.readonly, objectDir, ...inputs.filter(path => existsSync(path) && realpathSync(path) === path)],
    env: { ...developer.env, TP_IDE_ROOT: config.cwd, TP_IDE_NODE: nodeDir, TP_IDE_HOST_HOME: home,
      TP_GATEWAY_OBJECTS: objectDir, TP_GATEWAY_COMMIT: commit, TP_IDE_INSTANCE: instanceId },
  };
}
