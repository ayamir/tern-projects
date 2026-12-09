import { spawnSync } from "node:child_process";
import {
  accessSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readdirSync, realpathSync,
  rmdirSync, statSync, unlinkSync, type BigIntStats,
} from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkMounts } from "../git-disposal.ts";
import { lifecycleStdio } from "../lifecycle-lock.ts";
import type { DirectoryCleanup } from "../types.ts";

const modulePath = fileURLToPath(import.meta.url);
const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const identity = (value: BigIntStats): string => `${value.dev}:${value.ino}`;
export const problem = (error: unknown): string => (error as Error).message.slice(0, 4096);

export function canonicalDirectory(path: string): BigIntStats | undefined {
  if (!isAbsolute(path) || resolve(path) !== path || path === "/" || /[\x00-\x1f\x7f�]/.test(path)) {
    throw new Error(`unsafe directory path: ${JSON.stringify(path)}`);
  }
  const directory = stat(path);
  if (directory && (!directory.isDirectory() || realpathSync.native(path) !== path)) {
    throw new Error(`expected a canonical directory without symbolic links: ${path}`);
  }
  return directory;
}

export const names = (root: string): string[] => canonicalDirectory(root) ? readdirSync(root).sort() : [];

export function reclaimDirectory(root: string, path: string, preview: boolean, authorize: () => void): DirectoryCleanup {
  try {
    if (dirname(path) !== root) throw new Error(`expected a direct child of ${root}`);
    const parent = canonicalDirectory(root);
    const target = parent && canonicalDirectory(path);
    if (!target) return { path, gone: true };
    authorize();
    checkMounts([path], "directory");
    accessSync(root, constants.W_OK | constants.X_OK);
    const result = spawnSync(process.execPath, [modulePath, "--reclaim-directory", path, identity(parent), identity(target), preview ? "preview" : "remove"],
      { encoding: "utf8", stdio: lifecycleStdio() });
    if (result.status !== 0 || result.error) return { path, error: result.error?.message ?? (result.stderr.trim() || "directory removal worker exited") };
    return { path, ...JSON.parse(result.stdout) as Omit<DirectoryCleanup, "path"> };
  } catch (error) { return { path, blocked: problem(error) }; }
}

function checkIdentity(path: string, expected: BigIntStats): void {
  const current = stat(path);
  if (!current || identity(current) !== identity(expected)) throw new Error(`directory entry changed: ${path}`);
}

// Unlinking a file only needs write permission on its parent. Never chmod a link to an
// inode that another directory can use. Open before chmod so a swapped symlink is safe.
function writable(path: string, entry: BigIntStats): void {
  if (entry.mode & 0o200n || !entry.isDirectory() && !(entry.isFile() && entry.nlink === 1n)) return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = fstatSync(fd, { bigint: true });
    if (identity(current) !== identity(entry)) throw new Error(`directory entry changed: ${path}`);
    if (current.isDirectory() || current.nlink === 1n) fchmodSync(fd, Number((current.mode & 0o7777n) | 0o200n));
  } finally { closeSync(fd); }
}

// The worker traverses relative to its current directory. It checks the inode after every
// chdir and on return to the parent, so a replaced ancestor cannot redirect chmod or unlink.
function walk(name: string, parent: BigIntStats, remove: boolean): number {
  const entry = lstatSync(name, { bigint: true });
  if (entry.dev !== parent.dev) throw new Error(`directory contains a mount: ${resolve(name)}`);
  let bytes = entry.isDirectory() || entry.nlink === 1n ? Number(entry.blocks) * 512 : 0;
  if (entry.isDirectory()) {
    process.chdir(name);
    checkIdentity(".", entry);
    if (remove) writable(".", entry);
    for (const child of readdirSync(".", { encoding: "buffer" })) {
      const leaf = child.toString();
      if (!Buffer.from(leaf).equals(child)) throw new Error(`directory contains a non-UTF-8 name: ${process.cwd()}`);
      bytes += walk(leaf, entry, remove);
    }
    process.chdir("..");
    checkIdentity(".", parent);
  }
  if (remove) {
    checkIdentity(name, entry);
    if (entry.isDirectory()) rmdirSync(name);
    else { writable(name, entry); unlinkSync(name); }
  }
  return bytes;
}

function dispose(path: string, parentId: string, targetId: string, preview: boolean): Omit<DirectoryCleanup, "path"> {
  let attempted = false;
  try {
    const root = dirname(path), name = basename(path);
    process.chdir(root);
    const parent = statSync(".", { bigint: true });
    const target = () => {
      const current = stat(name);
      if (!current?.isDirectory() || identity(current) !== targetId || identity(parent) !== parentId || process.cwd() !== root) {
        throw new Error(`directory identity changed: ${path}`);
      }
    };
    target();
    const bytes = walk(name, parent, false);
    if (preview) return { gone: false, bytes };
    checkMounts([path], "directory");
    target();
    attempted = true;
    walk(name, parent, true);
    if (stat(name)) throw new Error(`directory was replaced during removal: ${path}`);
    return { gone: true, bytes };
  } catch (error) { return { [attempted ? "error" : "blocked"]: problem(error) }; }
}

if (process.argv[1] === modulePath && process.argv[2] === "--reclaim-directory") {
  const [, , , path, parent, target, mode] = process.argv;
  process.stdout.write(JSON.stringify(dispose(path, parent, target, mode === "preview")));
}
