import { sh } from "./lib.ts";
import { checkRetention } from "./reclamation.ts";
import { problem } from "./reclamation/directory.ts";
import { isOpen, list, pathExists } from "./thread-records.ts";
import type { Project } from "./project.ts";
import type { DirectoryCleanup, ThreadRecord } from "./types.ts";

export type RemoteBranchCleanup = DirectoryCleanup & { thread?: string };

const githubOriginPattern = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/i;

function parseGithubRepo(url: string): string | undefined {
  const match = githubOriginPattern.exec(url.trim());
  return match?.[1];
}

function listRemoteHeads(repo: string): { heads?: Set<string>; blocked?: string } {
  const result = sh(["git", "-C", repo, "ls-remote", "--heads", "origin"], undefined, undefined, { timeout: 20_000 });
  if (!result.ok) return { blocked: `cannot inspect remote origin: ${result.out.trim() || `exit ${result.code}`}` };
  const heads = new Set<string>();
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /\trefs\/heads\/(.+)$/.exec(line);
    if (match) heads.add(match[1]);
  }
  return { heads };
}

function listOpenGithubPrHeads(ghRepo: string): { heads?: Set<string>; blocked?: string } {
  const result = sh(
    ["gh", "pr", "list", "--repo", ghRepo, "--state", "open", "--limit", "200", "--json", "headRefName"],
    undefined,
    undefined,
    { timeout: 20_000 },
  );
  if (!result.ok) return { blocked: `cannot verify open PRs on ${ghRepo}: ${result.out.trim() || `exit ${result.code}`}` };
  try {
    const rows = JSON.parse(result.stdout) as Array<{ headRefName?: unknown }>;
    const heads = new Set<string>();
    for (const row of rows) {
      if (typeof row?.headRefName === "string" && row.headRefName) heads.add(row.headRefName);
    }
    return { heads };
  } catch (error) {
    return { blocked: `invalid gh pr list output for ${ghRepo}: ${problem(error)}` };
  }
}

export function sweepResolvedRemoteBranches(
  project: Project,
  { preview = false, ignoreKeep = false } = {},
): RemoteBranchCleanup[] {
  const threads = list(project);
  const openRefs = new Set<string>();
  for (const thread of threads) {
    if (isOpen(thread) && thread.repo && thread.branch) {
      openRefs.add(`${thread.repo}\0${thread.branch}`);
    }
  }

  const byRepo = new Map<string, Map<string, ThreadRecord>>();
  for (const thread of threads) {
    if (isOpen(thread)) continue;
    if (!thread.repo || !thread.branch || !thread.branch.startsWith("tp-")) continue;
    if (openRefs.has(`${thread.repo}\0${thread.branch}`)) continue;
    if (!pathExists(thread.repo)?.isDirectory()) continue;
    let branches = byRepo.get(thread.repo);
    if (!branches) {
      branches = new Map();
      byRepo.set(thread.repo, branches);
    }
    if (!branches.has(thread.branch)) branches.set(thread.branch, thread);
  }

  const results: RemoteBranchCleanup[] = [];
  for (const [repo, candidates] of byRepo) {
    const origin = sh(["git", "-C", repo, "remote", "get-url", "origin"], undefined, undefined, { timeout: 10_000 });
    if (!origin.ok || !origin.stdout.trim()) continue;
    const originUrl = origin.stdout.trim();
    const ghRepo = parseGithubRepo(originUrl);
    const label = ghRepo ?? repo;

    const remote = listRemoteHeads(repo);
    if (remote.blocked) {
      for (const [branch, thread] of candidates) {
        results.push({ path: `${label}:${branch}`, thread: thread.id, blocked: remote.blocked });
      }
      continue;
    }

    const existing = [...candidates.entries()].filter(([branch]) => remote.heads!.has(branch));
    if (existing.length === 0) continue;

    const openPrs = ghRepo ? listOpenGithubPrHeads(ghRepo) : undefined;
    for (const [branch, thread] of existing) {
      const path = `${label}:${branch}`;
      try {
        checkRetention(thread, ignoreKeep);
      } catch (error) {
        results.push({ path, thread: thread.id, blocked: problem(error) });
        continue;
      }
      if (!openPrs && thread.pr_state === "OPEN") {
        results.push({ path, thread: thread.id, blocked: "PR is still open" });
        continue;
      }
      if (openPrs?.blocked) {
        results.push({ path, thread: thread.id, blocked: openPrs.blocked });
        continue;
      }
      if (openPrs?.heads?.has(branch)) {
        results.push({ path, thread: thread.id, blocked: "an open PR still uses this branch" });
        continue;
      }
      if (preview) {
        results.push({ path, thread: thread.id });
        continue;
      }
      const deleted = sh(["git", "-C", repo, "push", "origin", "--delete", "--", `refs/heads/${branch}`], undefined, undefined, { timeout: 30_000 });
      if (!deleted.ok) {
        results.push({ path, thread: thread.id, error: deleted.out.trim() || `git push --delete exited ${deleted.code}` });
      } else {
        results.push({ path, thread: thread.id });
      }
    }
  }
  return results;
}
