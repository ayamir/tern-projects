import { accessSync, constants, lstatSync, mkdtempSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parse } from "yaml";
import { executable } from "./config.ts";
import { sh, type ShellResult } from "./lib.ts";
import { pathsOverlap, protectedReleasePath } from "./release-paths.ts";
import { hostBuildCaches, pinnedNodeDirectory, selectedDeveloperRuntime } from "./test-runtime.ts";
import { dockerInstanceName, releaseInputVariable } from "./worker-permissions.ts";
import type { LaunchConfig } from "./types.ts";

// A checked release packaging launch: its private work directory under the workspace root,
// the pinned Node, read-only inputs, extra Seatbelt rules and the packaging environment.
export interface ReleasePackaging {
  workDir: string;
  workspaceRoot: string;
  nodeBin: string;
  readonly: string[];
  policy: string[];
  env: Record<string, string | undefined>;
}

export type ReleaseDockerHost = (home: string, instance: string | undefined, workspaceRoot: string) => string;

const sharedFilesystems = ["virtiofs", "9p", "sshfs", "fuse.sshfs"];
const cacheKeys: Record<string, string> = {
  nodeGyp: "TP_RELEASE_NODE_GYP_CACHE",
  electron: "TP_RELEASE_ELECTRON_CACHE",
  pnpm: "TP_RELEASE_COREPACK_PNPM_CACHE",
};

const subpath = (path: string) => `(subpath ${JSON.stringify(path)})`;
const literal = (path: string) => `(literal ${JSON.stringify(path)})`;

// What the thread's own worktree writes to commit and push when its repository is also a read-only
// input. Safehouse grants a worktree the whole common Git directory, and the input rule keeps only
// these paths of it. They come from the host's record, not from files the worker can edit.
function ownGitWrites({ cwd, workingCopy }: LaunchConfig, repos: string[]) {
  if (workingCopy?.path !== cwd || !workingCopy.identity) return;
  const gitDir = workingCopy.identity.git_dir;
  const common = dirname(dirname(gitDir));
  if (!repos.some(repo => pathsOverlap(repo, common))) return;
  // git push also moves the branch's tracking ref on origin.
  const refs = [`refs/heads/${workingCopy.branch}`, `refs/remotes/origin/${workingCopy.branch}`];
  // A commit takes packed-refs.lock while dropping pseudo refs. packed-refs itself stays read-only.
  const files = ["packed-refs.lock", ...refs.flatMap(ref => [ref, `${ref}.lock`, `logs/${ref}`])];
  // Ref packing prunes empty directories; the next update has to create them again.
  const directories = new Set<string>();
  for (const file of files) for (let dir = dirname(file); dir !== "."; dir = dirname(dir)) directories.add(dir);
  return {
    writable: [subpath(gitDir), subpath(join(common, "objects")), ...files.map(file => literal(join(common, file)))],
    directories: [...directories].map(dir => literal(join(common, dir))),
  };
}

export function validateReleaseColimaConfig(yaml: string, workspaceRoot: string, canonicalize: (path: string) => string = resolve, instance = "release"): void {
  const invalid = `${instance} colima.yaml must mount only ${workspaceRoot} with writable: true`;
  let valid;
  try {
    const mounts = parse(yaml)?.mounts;
    // Packaging writes its artifacts through this mount, so it must be explicitly writable.
    valid = Array.isArray(mounts) && mounts.length > 0 && mounts.every((mount: { location?: unknown; writable?: unknown } | null) =>
      typeof mount?.location === "string" && isAbsolute(mount.location) && canonicalize(mount.location) === workspaceRoot
      && mount.writable === true
    );
  } catch (error) {
    throw new Error(invalid, { cause: error });
  }
  if (!valid) throw new Error(invalid);
}

export function validateReleaseMounts(output: string, workspaceRoot: string, instance = "release"): void {
  const invalid = `${instance} must be running with only ${workspaceRoot} shared from the host`;
  let workspace = false;
  let rosetta = false;
  for (const row of output.trim().split(/\r?\n/)) {
    const fields = row.trim().split(/\s+/);
    if (fields.length !== 4 || !sharedFilesystems.includes(fields[1])) throw new Error(invalid);
    const target = fields[0].replace(/\\x([\da-f]{2})/gi, (_: string, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    if (!rosetta && target === "/mnt/lima-rosetta" && fields[2] === "vz-rosetta") rosetta = true;
    else if (!workspace && target === workspaceRoot) {
      if (!fields[3].split(",").includes("rw")) throw new Error(`${instance} mounts ${workspaceRoot} read-only; packaging needs it writable`);
      workspace = true;
    } else throw new Error(invalid);
  }
  if (!workspace) throw new Error(invalid);
}

// Both the saved Colima config and the running guest must share only the workspace root.
export function releaseDockerHost(home: string, instance: unknown, workspaceRoot: string, findMounts: (args: string[]) => ShellResult = args =>
  sh([executable("colima"), ...args], home, undefined, { timeout: 10000, env: { COLIMA_HOME: join(home, ".colima") } })) {
  if (typeof instance !== "string" || !dockerInstanceName.test(instance)) throw new Error(`invalid Colima instance name: ${JSON.stringify(instance)}`);
  const directory = join(home, ".colima", instance);
  const yaml = readFileSync(join(directory, "colima.yaml"), "utf8");
  validateReleaseColimaConfig(yaml, workspaceRoot, realpathSync.native as (path: string) => string, instance);
  const mounts = findMounts(["ssh", "-p", instance, "--", "findmnt", "-rn", "-t", sharedFilesystems.join(","), "-o", "TARGET,FSTYPE,SOURCE,OPTIONS"]);
  if (!mounts.ok) throw new Error(`cannot grant Docker access: ${instance} live mount check failed`);
  validateReleaseMounts(mounts.stdout, workspaceRoot, instance);
  return "unix://" + join(directory, "docker.sock");
}

function canonicalDirectory(path: string): boolean {
  return !/[\x00-\x1f\x7f:]/.test(path) && realpathSync.native(path) === path && lstatSync(path).isDirectory();
}

// Inputs, instance and workspace root come from the launch grant (grantedLaunch). `outside` lists
// the other directories the worker reads or writes. Every check runs before anything is created.
export function prepareReleasePackaging(config: LaunchConfig, home: string, env: Record<string, string | undefined>, dockerHost: ReleaseDockerHost = releaseDockerHost, outside: string[] = []): ReleasePackaging {
  const inputs = Object.entries(config.releaseInputs ?? {});
  const repos = inputs.map(([, path]) => path);
  if (!repos.length || !config.releaseNode || !repos.includes(config.releaseNode)) throw new Error("release packaging requires its granted inputs");
  if (repos.some(path => !canonicalDirectory(path) || protectedReleasePath(path, home))) {
    throw new Error("unsafe release repository path");
  }
  const workspaceRoot = config.releaseWorkspace;
  if (typeof workspaceRoot !== "string" || !isAbsolute(workspaceRoot) || !canonicalDirectory(workspaceRoot)
    || protectedReleasePath(workspaceRoot, home)) {
    throw new Error(`unsafe release workspace root: ${workspaceRoot}`);
  }
  const threadId = config.title;
  if (!/^t-\d{4,}$/.test(threadId ?? "")) throw new Error("release_packaging requires a thread ID such as t-0001");

  const developer = selectedDeveloperRuntime(env);
  if (!lstatSync(join(config.releaseNode, ".nvmrc"), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`expected the first release input's own .nvmrc in ${config.releaseNode}`);
  }
  const nodeDir = pinnedNodeDirectory(config.releaseNode, home);
  const nodeBin = join(nodeDir, "bin");
  const node = join(nodeBin, "node");
  if (!canonicalDirectory(nodeDir) || !statSync(node).isFile() || realpathSync.native(node) !== node) {
    throw new Error(`expected the pinned Node installation at ${nodeDir}`);
  }
  accessSync(node, constants.X_OK);
  const caches = Object.entries(hostBuildCaches(home)).filter(([, path]) => {
    try { return canonicalDirectory(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  });
  const readonly = [...developer.readonly, nodeDir, ...repos, ...caches.map(([, path]) => path)];
  // The instance mounts the whole root writable into every container, so it may neither contain nor
  // lie inside anything else the worker reaches.
  const overlap = [...readonly, ...outside].find(path => pathsOverlap(path, workspaceRoot));
  if (overlap) throw new Error(`unsafe release workspace root: ${workspaceRoot} overlaps ${overlap}`);
  const host = dockerHost(home, config.releaseInstance, workspaceRoot);
  // One fresh directory per launch: restarts, parallel launches and other projects never share it.
  const workDir = mkdtempSync(join(workspaceRoot, `${threadId}-`));
  if (!canonicalDirectory(workDir) || (lstatSync(workDir).mode & 0o077)) {
    throw new Error(`expected a private release workspace at ${workDir}`);
  }
  const own = ownGitWrites(config, repos);
  const inputFilters = readonly.map(subpath).join(" ");
  return {
    workDir, workspaceRoot, nodeBin, readonly,
    policy: [
      ...(own ? [
        `(deny file-write* (require-all (require-any ${inputFilters}) (require-not (require-any ${own.writable.join(" ")}))))`,
        `(allow file-write-create (require-all (vnode-type DIRECTORY) (require-any ${own.directories.join(" ")})))`,
      ] : [`(deny file-write* ${inputFilters})`]),
      `(deny file-write* (require-all ${subpath(workspaceRoot)} (require-not ${subpath(workDir)})))`,
    ],
    env: {
      ...developer.env,
      ...Object.fromEntries(caches.map(([name, path]) => [cacheKeys[name], path])),
      TP_RELEASE_WORKSPACE: workDir,
      ...Object.fromEntries(inputs.map(([slot, path]) => [releaseInputVariable(slot), path])),
      DOCKER_HOST: host,
      DOCKER_CONFIG: join(config.brief ? dirname(config.brief) : config.cwd, ".docker"),
      CHIPOS_DOCKER_CONTEXT: "default",
      CHIPOS_REH_DOCKER_CONTEXT_LINUX_X64: "default",
      CHIPOS_REH_CONTAINER_RUNTIME: "docker",
    },
  };
}
