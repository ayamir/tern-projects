import { lstatSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { sh } from "../lib.ts";

const invalidPathText = /[\x00-\x1f\x7f�]/;

// A registered project repository that may hold a submodule's objects; its path is checked here.
export interface SubmoduleSource { path?: unknown }

interface DeclaredSubmodule { path: string; url: string | null | undefined; origin: string | undefined }

function offlineGit(cwd: string, args: string[], { localTransfer = false }: { localTransfer?: boolean } = {}): string | undefined {
  const env: Record<string, string | undefined> = Object.fromEntries(Object.keys(process.env).filter((key) => key.startsWith("GIT_")).map((key) => [key, undefined]));
  const result = sh(["git", "--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], cwd, undefined, {
    env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: localTransfer ? "file" : "", GIT_TERMINAL_PROMPT: "0" },
    timeout: localTransfer || args[0] === "checkout" ? 60_000 : 5000,
  });
  if (result.ok && !result.stdout.includes("�")) return result.stdout;
}

function originKey(url: string | null | undefined): string | undefined {
  if (!url || invalidPathText.test(url)) return;
  if (isAbsolute(url)) return url;
  const scp = /^([\w.-]+@(?:\[[\da-f:.]+\]|[\w.-]+)):([^/].*)$/i.exec(url);
  const remote = /^(https|ssh):\/\/([^/\\?#\s]+)(\/[^\\?#]+)$/i.exec(scp ? `ssh://${scp[1]}/${scp[2]}` : url);
  if (!remote) return;
  const [, scheme, authority, pathname] = remote;
  let parsed: URL;
  try { parsed = new URL(`${scheme}://${authority}`); } catch { return; }
  if (!parsed.hostname || parsed.password || (parsed.protocol === "https:" && parsed.username)) return;
  const path = pathname.replace(/\/+$/, "").replace(/\.git$/, "");
  if (!path || path.endsWith("/")) return;
  const port = parsed.protocol === "ssh:" && parsed.port === "22" ? "" : parsed.port;
  return `${parsed.hostname.toLowerCase()}${port ? `:${port}` : ""}${path}`;
}

function validSubmodulePath(path: string | null | undefined): path is string {
  return !!path && !isAbsolute(path) && !invalidPathText.test(path) && !path.includes("\\") &&
    path.split("/").every((part) => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

function declaredSubmodules(root: string): DeclaredSubmodule[] {
  try {
    if (!lstatSync(join(root, ".gitmodules"), { throwIfNoEntry: false })?.isFile()) return [];
  } catch { return []; }
  const entries = offlineGit(root, ["config", "--file", ".gitmodules", "--no-includes", "--null", "--get-regexp", "^submodule\\..*\\.(path|url)$"]);
  if (!entries?.endsWith("\0")) return [];
  const sections = new Map<string, { path?: string | null; url?: string | null }>();
  for (const entry of entries.slice(0, -1).split("\0")) {
    const newline = entry.indexOf("\n");
    const key = newline < 0 ? entry : entry.slice(0, newline);
    const [, name, field] = /^submodule\.(.+)\.(path|url)$/.exec(key) ?? [];
    if (!name) continue;
    const section = sections.get(name) ?? {};
    section[field as "path" | "url"] = Object.hasOwn(section, field) || newline < 0 ? null : entry.slice(newline + 1);
    sections.set(name, section);
  }
  const paths = new Map<string, string | null | undefined>();
  for (const { path, url } of sections.values()) {
    if (validSubmodulePath(path)) paths.set(path, paths.has(path) ? null : url);
  }
  return [...paths].map(([path, url]) => ({ path, url, origin: originKey(url) })).filter(({ origin }) => origin);
}

function matchingRepositories(repos: readonly SubmoduleSource[], origins: Set<string | undefined>): Map<string | undefined, string | null> {
  const matches = new Map<string | undefined, string | null>();
  for (const { path } of repos) {
    if (typeof path !== "string" || !isAbsolute(path) || invalidPathText.test(path)) continue;
    const urls = offlineGit(path, ["config", "--local", "--no-includes", "--null", "--get-all", "remote.origin.url"]);
    // Git uses the first configured URL for fetch. Compare its declared value before any URL rewrites.
    const origin = originKey(urls?.split("\0", 1)[0]);
    if (!origins.has(origin) || offlineGit(path, ["rev-parse", "--show-toplevel"]) !== `${path}\n`) continue;
    matches.set(origin, matches.has(origin) ? null : path);
  }
  return matches;
}

function emptyCheckout(root: string, path: string): string | undefined {
  try {
    let target = root;
    for (const part of path.split("/")) {
      target = join(target, part);
      if (!lstatSync(target).isDirectory()) return;
    }
    if (readdirSync(target).length === 0) return target;
  } catch { /* The gitlink directory was not checked out or cannot be inspected. */ }
}

function pinnedCommit(root: string, path: string): string | undefined {
  const row = offlineGit(root, ["--literal-pathspecs", "ls-tree", "-z", "HEAD", "--", path]);
  const tab = row?.indexOf("\t") ?? -1;
  if (tab < 0 || row!.slice(tab + 1) !== `${path}\0`) return;
  return /^160000 commit ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(row!.slice(0, tab))?.[1];
}

function populate(root: string, registration: string, { path, url }: DeclaredSubmodule, source: string, target: string, pin: string): void {
  try {
    // Stage under this worktree's registration so retries never expose an incomplete checkout.
    const staging = mkdtempSync(join(registration, "tp-submodule-"));
    try {
      const format = pin.length === 40 ? "sha1" : "sha256";
      if (offlineGit(staging, ["init", "--quiet", "--template=", `--object-format=${format}`]) === undefined) return;
      // The local transport copies objects (and shallow metadata) without saving the source path.
      if (offlineGit(staging, ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head",
        "--no-auto-maintenance", "--update-shallow", "--", source, pin], { localTransfer: true }) === undefined) return;
      if (offlineGit(staging, ["checkout", "--quiet", "--detach", "--no-recurse-submodules", pin]) === undefined) return;
      if (offlineGit(staging, ["remote", "add", "origin", url as string]) === undefined) return;
      if (emptyCheckout(root, path) === target) renameSync(staging, target);
    } finally { rmSync(staging, { recursive: true, force: true }); }
  } catch { /* Prefilling is optional and an unsuccessful transfer leaves the gitlink directory alone. */ }
}

export function prefillSubmodules(root: string, registration: string, repos: readonly SubmoduleSource[]): void {
  if (!repos.length) return;
  const modules = declaredSubmodules(root);
  if (!modules.length) return;
  const matches = matchingRepositories(repos, new Set(modules.map(({ origin }) => origin)));
  for (const module of modules) {
    const source = matches.get(module.origin);
    if (!source) continue;
    const target = emptyCheckout(root, module.path);
    if (!target) continue;
    const pin = pinnedCommit(root, module.path);
    if (!pin || offlineGit(source, ["rev-parse", "--verify", `${pin}^{commit}`]) !== `${pin}\n`) continue;
    populate(root, registration, module, source, target, pin);
  }
}
