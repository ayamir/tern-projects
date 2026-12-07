import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const moduleURL = "https://example.invalid/org/sub.git";
export const modulePath = "vendor/pinned module";
export const moduleFile = "payload.txt";
export const moduleContents = "content from the pinned commit\n";

export function fixtureGit(repo: string, ...args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return execFileSync("git", ["-C", repo, "-c", "core.hooksPath=/dev/null", ...args], {
    encoding: "utf8", timeout: 5000,
    env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "" },
  }).replace(/\n$/, "");
}

function commit(repo: string, message: string): void {
  fixtureGit(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", message);
}

export function submoduleRepo(repo: string, origin = moduleURL): string {
  mkdirSync(repo);
  fixtureGit(repo, "init", "-q", "-b", "main");
  fixtureGit(repo, "remote", "add", "origin", origin);
  writeFileSync(join(repo, moduleFile), moduleContents);
  fixtureGit(repo, "add", moduleFile);
  commit(repo, "pin");
  const pin = fixtureGit(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, moduleFile), "content from a newer commit\n");
  fixtureGit(repo, "add", moduleFile);
  commit(repo, "newer tip");
  return pin;
}

// `gitlink` records the pin at another path than .gitmodules names; an empty one records none.
export interface FixtureModule { name: string; path: string; url: string; gitlink?: string | null }

export function commitGitlinks(repo: string, pin: string, modules: FixtureModule[] = [{ name: "fixture", path: modulePath, url: moduleURL }]): void {
  writeFileSync(join(repo, ".gitmodules"), modules.map(({ name, path, url }) =>
    `[submodule "${name}"]\n\tpath = ${JSON.stringify(path)}\n\turl = ${JSON.stringify(url)}\n`).join(""));
  fixtureGit(repo, "add", ".gitmodules");
  for (const { path, gitlink = path } of modules) {
    if (gitlink) fixtureGit(repo, "update-index", "--add", "--cacheinfo", "160000", pin, gitlink);
  }
  commit(repo, "record submodule pins");
}
