import { randomUUID } from "node:crypto";
import {
  accessSync, chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync,
  type BigIntStats,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { writeAtomic } from "../lib.ts";
import { canonicalDirectory } from "../reclamation/directory.ts";
import { checkConfig, reloadConfig, sidebarConfigPath, socketInstance, type HerdrHost } from "./herdr-host.ts";
import { sidebarConfig } from "./herdr-sidebar.ts";
import { serialized } from "./view-bindings.ts";

const identity = (stat: BigIntStats) => [stat.dev, stat.ino, stat.ctimeNs];

function writableFile(path: string): BigIntStats | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1n || Number(stat.uid) !== process.getuid?.() || (stat.mode & 0o222n) === 0n) {
    throw new Error(`Expected a writable, user-owned regular file without links at ${path}`);
  }
  accessSync(path, constants.R_OK | constants.W_OK);
  return stat;
}

function readConfig(path: string, before: BigIntStats | undefined): string {
  if (!before) return "";
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!isDeepStrictEqual(identity(before), identity(fstatSync(fd, { bigint: true })))) throw new Error(`Herdr config changed at ${path}`);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
  } finally { closeSync(fd); }
}

export async function configureSidebar(host: HerdrHost): Promise<string> {
  const path = await sidebarConfigPath(host.path);
  if (resolve(path) !== path || /[\p{Cc}\p{Cf}]/u.test(path)) throw new Error("HERDR_CONFIG_PATH must be a canonical absolute file path");
  const parent = dirname(path);
  const directory = () => {
    const stat = canonicalDirectory(parent);
    if (!stat || Number(stat.uid) !== process.getuid?.() || (stat.mode & 0o022n) !== 0n) {
      throw new Error(`Expected a user-owned, writable Herdr configuration directory at ${parent}`);
    }
    accessSync(parent, constants.W_OK | constants.X_OK);
    return [stat.dev, stat.ino];
  };
  const parentId = directory();
  return serialized(parent, async () => {
    if (!isDeepStrictEqual(parentId, directory())) throw new Error("Herdr config directory changed");
    const before = writableFile(path), original = readConfig(path, before);
    const updated = sidebarConfig(original);
    const backup = `${path}.tp-backup`;
    if (updated !== original) {
      if (before) writableFile(backup);
      const candidate = join(parent, `.tp-sidebar-${randomUUID()}.toml`);
      try {
        writeFileSync(candidate, updated, { flag: "wx", mode: 0o600, flush: true });
        await checkConfig(candidate);
        const after = writableFile(path);
        if (!isDeepStrictEqual(parentId, directory()) || !isDeepStrictEqual(before && identity(before), after && identity(after))) {
          throw new Error(`Herdr config changed while preparing the update at ${path}`);
        }
        if (socketInstance(host.path) !== host.instance) throw new Error("Herdr server changed while preparing the configuration");
        if (before) {
          writableFile(backup);
          writeAtomic(backup, original, true);
          chmodSync(candidate, Number(before.mode & 0o777n));
        }
        renameSync(candidate, path);
        const fd = openSync(parent, "r");
        try { fsyncSync(fd); } finally { closeSync(fd); }
      } finally { rmSync(candidate, { force: true }); }
    }
    const saved = updated === original ? `TP sidebar rules are already configured in ${path}.`
      : `TP sidebar rules written to ${path}.${before ? ` Backup saved at ${backup}.` : ""}`;
    try {
      await reloadConfig(host);
      return `${saved} Herdr reloaded its config.`;
    } catch (error) {
      return `${saved} Herdr config reload failed (${(error as Error).message}). Reload the selected session with herdr server reload-config.`;
    }
  }, ".tp-sidebar.lock");
}
