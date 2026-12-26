import fs from "node:fs";
import { spawnSync, type StdioOptions } from "node:child_process";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { AdoptedGitIdentity, CreatedGitIdentity, WorkingCopyRecord } from "../types.ts";

export type DisposalAction = "preview-resolved" | "remove-resolved" | "check-resolved";

export interface DisposalRequest {
  action: DisposalAction;
  w: WorkingCopyRecord;
  expected?: string;
  dependencies: string[];
  estimate?: boolean;
}

// `gone` with the repository identity on success; `blocked` before any removal was tried,
// `error` once it was.
export interface DisposalOutcome {
  gone?: boolean;
  repository?: string;
  blocked?: string;
  error?: string;
  bytes?: number;
}

interface RegistryRow { path: string; fields: string[] }
type GitRun = (args: string[], reason: string) => string;

const stat = (path: string): fs.BigIntStats | undefined => fs.lstatSync(path, { throwIfNoEntry: false, bigint: true });
export const inside = (path: string, root: string): boolean => path === root || path.startsWith(root === "/" ? root : root + "/");
const realpath = fs.realpathSync.native;
const canonical = (path: string): boolean => realpath(path) === path;
const fileId = (st: fs.BigIntStats): string => `${st.dev}:${st.ino}`;
const validFileId = (id: unknown): id is string => typeof id === "string" && /^\d+:\d+$/.test(id);
const fail: (message: string) => never = (message) => { throw new Error(message); };

export function sameCreatedIdentity(saved: CreatedGitIdentity, observed: CreatedGitIdentity): boolean {
  if (saved.git_dir !== observed.git_dir || !validFileId(saved.directory) || !validFileId(saved.registration)) return false;
  const [savedDirDevice, savedDirInode] = saved.directory.split(":");
  const [savedRegDevice, savedRegInode] = saved.registration.split(":");
  const [dirDevice, dirInode] = observed.directory.split(":");
  const [regDevice, regInode] = observed.registration.split(":");
  return savedDirInode === dirInode && savedRegInode === regInode &&
    (savedDirDevice === savedRegDevice) === (dirDevice === regDevice);
}

function identify(path: string, st: fs.BigIntStats | undefined, directory: boolean, adopted: unknown): string {
  if (!(directory ? st?.isDirectory() : st?.isFile()) || !canonical(path) || (adopted && st!.birthtimeNs <= 0n)) {
    fail(`worktree identity could not be verified at ${path}`);
  }
  return adopted ? `${fileId(st!)}:${st!.birthtimeNs}` : fileId(st!);
}

function link(path: string): string {
  const st = stat(path);
  if (!st?.isFile() || st.size > 16_384n || !canonical(path)) fail(`unsafe Git registration file: ${path}`);
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || fileId(opened) !== fileId(st!)) fail(`Git registration changed: ${path}`);
    const buffer = Buffer.alloc(16_385);
    const size = fs.readSync(fd, buffer);
    const text = buffer.subarray(0, size).toString().replace(/\n$/, "");
    if (size === buffer.length || /[\0\r\n�]/.test(text)) fail(`invalid Git registration file: ${path}`);
    return text;
  } finally { fs.closeSync(fd); }
}

export function canonicalPrefix(path: string): string {
  if (!isAbsolute(path)) fail(`dependency path is not absolute: ${path}`);
  return stat(path) ? realpath(path) : join(canonicalPrefix(dirname(path)), basename(path));
}

const linkedPath = (dir: string, target: string): string => realpath(isAbsolute(target) ? target : `${dir}/${target}`);

function registry(git: GitRun): RegistryRow[] {
  const listing = git(["worktree", "list", "--porcelain", "-z"], "cannot inspect Git worktree registry");
  if (!listing.endsWith("\0\0")) fail("malformed Git worktree registry");
  return listing.slice(0, -2).split("\0\0").map((row) => {
    const [entry, ...fields] = row.split("\0");
    if (!entry.startsWith("worktree /") || !fields.length) fail("malformed Git worktree registry");
    return { path: entry.slice(9), fields };
  });
}

export function checkMounts(roots: string[], kind = "worktree"): void {
  const linux = process.platform === "linux";
  if (!linux && process.platform !== "darwin") fail(`${kind} mount inspection is unavailable on this platform`);
  const mounted = spawnSync(linux ? "findmnt" : "mount", linux ? ["--list", "--noheadings", "--raw", "--output", "TARGET"] : [],
    { encoding: "utf8", timeout: 5000 });
  if (mounted.status !== 0 || mounted.stderr || !mounted.stdout?.endsWith("\n")) fail(`${kind} mount inspection failed`);
  for (const line of mounted.stdout.slice(0, -1).split("\n")) {
    const mount = linux
      ? Buffer.from(Buffer.from(line).toString("latin1").replace(/\\x([\da-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))), "latin1").toString()
      : /^[^\n]+? on (\/[^\n]*?) \([^()]*\)$/.exec(line)?.[1];
    if (!mount || !isAbsolute(mount) || /[\0\r\n�]/.test(mount) || (!linux && mount.includes(" on "))) fail(`${kind} mount inspection returned an ambiguous path`);
    if (roots.some((root) => inside(resolve(mount), root) || inside(canonicalPrefix(mount), root))) fail(`${kind} contains a mount: ${mount}`);
  }
}

export function worktreeDisposal({ action, w, expected, dependencies, estimate }: DisposalRequest, { remote = false, stdio }: { remote?: boolean; stdio?: StdioOptions } = {}): DisposalOutcome {
  let attempted = false;
  try {
    if (!["preview-resolved", "remove-resolved", "check-resolved"].includes(action)) fail("invalid worktree cleanup action");
    const { path, source, nonce, adoption } = w;
    const identity = w.identity as AdoptedGitIdentity;
    const gd = identity.git_dir, common = dirname(dirname(gd));
    if (![path, source, gd].every((p) => isAbsolute(p) && resolve(p) === p && !/[\0\r\n�]/.test(p)) ||
        path === "/" || dirname(gd) !== join(common, "worktrees") || inside(source, path) || inside(common, path) || inside(path, common) ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(nonce)) fail("unsupported worktree registration");
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    Object.assign(env, { GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" });
    const git: GitRun = (args, reason) => {
      const result = spawnSync("git", ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
        { cwd: source, env, stdio, encoding: "utf8", timeout: 45_000, maxBuffer: 4 * 1024 * 1024 });
      if (result.status !== 0 || result.error || result.stderr || result.stdout.includes("�")) fail(`${reason}: ${result.error?.message || result.stderr?.trim() || "Git failed"}`);
      return result.stdout;
    };
    const sourceIdentity = () => {
      if (!canonical(source) || git(["rev-parse", "--path-format=absolute", "--git-common-dir"], "cannot verify source repository") !== `${common}\n`) fail("source repository does not match registration");
      return identify(common, stat(common), true, adoption);
    };
    const repository = sourceIdentity();
    if ((expected && expected !== repository) || (adoption && identity.repository !== repository)) fail("backend repository identity changed");
    const roots = [path, gd];
    const absent = (rows: RegistryRow[]): boolean => !stat(path) && !stat(gd) && !rows.some((r) => r.path === path);
    const verify = (rows: RegistryRow[]): { directory: string | undefined; registration: string } => {
      const directoryStat = stat(path);
      const registration = identify(gd, stat(gd), true, adoption);
      const directory = directoryStat && identify(path, directoryStat, true, adoption);
      const matches = adoption ? registration === identity.registration && (!directory || directory === identity.directory)
        : directory ? sameCreatedIdentity(identity, { git_dir: gd, directory, registration })
          : validFileId(identity.registration) && identity.registration.split(":")[1] === registration.split(":")[1];
      if (!matches || link(join(gd, "gitdir")) !== join(path, ".git") || linkedPath(gd, link(join(gd, "commondir"))) !== common ||
          (!adoption && link(join(gd, "pp-working-copy")) !== nonce)) fail(`worktree identity does not match at ${path}`);
      if (directory) {
        const dotGit = join(path, ".git"), pointer = /^gitdir: (.+)$/.exec(link(dotGit));
        if (!pointer || linkedPath(path, pointer[1]) !== gd || (adoption && identify(dotGit, stat(dotGit), false, true) !== identity.link)) {
          fail(`worktree identity could not be verified at ${path}`);
        }
      }
      const target = rows.slice(1).filter((r) => r.path === path);
      if (target.length !== 1 || rows[0].path === path || target[0].fields.some((field) => /^locked( |$)/.test(field))) fail("worktree registration is missing, ambiguous or locked");
      return { directory, registration };
    };
    const dispose = (): DisposalOutcome => {
      const rows = registry(git);
      if (absent(rows)) return { gone: true, repository };
      if (action === "check-resolved") return { gone: false, repository };
      const original = verify(rows);
      const preview = action === "preview-resolved";
      const checked = preview ? rows : registry(git);
      for (const dependency of [...dependencies, source, ...checked.filter((row) => row.path !== path).map((row) => row.path)]) {
        if (roots.some((root) => inside(resolve(dependency), root) || inside(canonicalPrefix(dependency), root))) fail(`dependency uses this worktree: ${dependency}`);
      }
      // After the reference check, so a reference is reported even where host mounts are unreadable.
      checkMounts(roots);
      const size = estimate && spawnSync("du", ["-skx", "--", path, gd], { stdio, encoding: "utf8", timeout: 5000 });
      const bytes = size && size.status === 0 ? size.stdout.trim().split("\n").reduce((total, line) => total + Number(line.split(/\s+/, 1)[0]) * 1024, 0) : undefined;
      const stats = bytes === undefined ? {} : { bytes };
      if (preview) return { gone: false, repository, ...stats };
      const current = verify(checked);
      if (current.directory !== original.directory || current.registration !== original.registration || sourceIdentity() !== repository) fail("worktree identity changed during disposal");
      attempted = true;
      // One --force permits removal with initialized submodules and keeps Git's lock check.
      git(["worktree", "remove", "--force", "--", path], "backend worktree removal failed");
      if (sourceIdentity() !== repository || !absent(registry(git))) fail("backend removal could not be verified");
      return { gone: true, repository, ...stats };
    };
    if (!remote || action !== "remove-resolved") return dispose();
    const lock = join(common, `pp-disposal-${nonce}.lock`);
    try { fs.mkdirSync(lock, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") fail("SSH removal lease is still present; previous remote operation may be in progress");
      throw error;
    }
    const lease = fileId(stat(lock)!);
    try { return dispose(); }
    finally {
      const current = stat(lock);
      if (current?.isDirectory() && fileId(current) === lease) fs.rmdirSync(lock);
    }
  } catch (error) {
    return { [attempted ? "error" : "blocked"]: (error as Error).message.slice(0, 4096) };
  }
}

if (process.argv[1] === "pp-git-disposal") {
  const input = Buffer.alloc(1024 * 1024);
  let size = 0, count: number;
  while (size < input.length && (count = fs.readSync(0, input, size, input.length - size, null))) size += count;
  if (size === input.length) fail("SSH cleanup request exceeded its budget");
  process.stdout.write(JSON.stringify(worktreeDisposal(JSON.parse(input.subarray(0, size).toString()) as DisposalRequest, { remote: true })));
}
