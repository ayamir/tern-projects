import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { executable } from "./config.ts";
import { requireActive } from "./frontends.ts";
import { board } from "./frontends/presentation.ts";
import { REPO, TP_LAUNCHER, now, readText, sh, writeJson } from "./lib.ts";
import { listSlugs, Project } from "./project.ts";
import { validPrUrl } from "./pr.ts";
import { connection, sessionNames } from "./frontends/tern-host.ts";
import { threadRole } from "./thread-role.ts";
import { isOpen } from "./threads.ts";
import type { ActivityCard } from "./activity.ts";
import type { BoardGroup, Progress } from "./thread-records.ts";
import type { RepoEntry } from "./project.ts";
import type { ThreadRole } from "./types.ts";

interface PullRequest { url: string; state?: string; review?: string }

// One project as the Tern dashboard plugin reads it (tern-plugin/).
export interface DashboardProject {
  slug: string;
  name: string;
  status?: string;
  repos?: RepoEntry[];
  error?: string;
  warning?: string;
  coordinator?: { state: string; profile: string; block?: number };
  threads: {
    id: string; title: string; profile?: string; role: ThreadRole; group: BoardGroup; state: string; block?: number;
    progress: Pick<Progress, "percent" | "activity"> | null | undefined; error?: string; pr?: PullRequest; reviewedPr?: PullRequest;
    research: { github?: string; lastChecked?: string } | undefined;
  }[];
  inbox: { id: string; summary: string }[];
  activity: ActivityCard[];
}

const plugin = "tp-dashboard";

function pullRequest(url: string | undefined, state?: string, review?: string): PullRequest | undefined {
  if (validPrUrl(url)) return { url, state, review } as PullRequest;
}

function projectSnapshot(project: Project): DashboardProject {
  const data = board(project);
  const { state, profile, block } = data.coordinator;
  return {
    slug: project.slug, name: project.displayName(data.settings), status: data.status, repos: data.settings.repos,
    coordinator: { state, profile, block },
    warning: data.ternError || data.coordinator.error || undefined,
    threads: data.threads.filter(isOpen).map((thread) => ({
      id: thread.id, title: thread.title, profile: thread.profile, role: threadRole(thread),
      group: thread.group, state: thread.live.state, block: thread.live.block,
      progress: thread.progress && { percent: thread.progress.percent, activity: thread.progress.activity },
      error: thread.error || thread.live.error || thread.sync_error,
      pr: pullRequest(thread.pr, thread.pr_state, thread.pr_review),
      reviewedPr: pullRequest(thread.reviewed_pr?.url || thread.reviews, thread.reviewed_pr?.state),
      research: thread.research && { github: thread.research.github, lastChecked: thread.research.last_checked ?? thread.research.baseline },
    })),
    inbox: data.inbox.map(({ id, summary }) => ({ id, summary })),
    activity: data.activity,
  };
}

export function snapshot(root: string, slug?: string): { project: DashboardProject; updated: string } | { projects: DashboardProject[]; updated: string } {
  if (slug !== undefined) return { project: projectSnapshot(Project.open(root, slug)), updated: now() };

  const projects: DashboardProject[] = [];
  for (const slug of listSlugs(root)) {
    try {
      const project = Project.open(root, slug);
      if (project.status === "archived") continue;
      projects.push(projectSnapshot(project));
    } catch (error) {
      projects.push({ slug, name: slug, error: (error as Error).message, threads: [], inbox: [], activity: [] });
    }
  }
  return { projects, updated: now() };
}

// Installs the dashboard into the Tern instance TP uses: the project's own endpoint when one is
// given, otherwise the active Tern frontend's, falling back to the caller's environment.
export function install(root: string, slug?: string): void {
  const { settings } = requireActive(root, "tern");
  const project = slug === undefined ? undefined : Project.open(root, slug);
  const quickProject = project && { dir: project.dir, sessions: sessionNames(project) };
  const tern = executable(process.env.TP_TERN || "tern");
  const endpoint = project ? connection(project) : { socket: settings.socket, configDir: settings.config_dir };
  const env = {
    TERN_CONFIG_DIR: endpoint.configDir || process.env.TERN_CONFIG_DIR || undefined,
    TERN_DAEMON_SOCKET: endpoint.socket || process.env.TERN_DAEMON_SOCKET || undefined,
  };
  const location = sh([tern, "plugin", "dir", "--json"], undefined, undefined, { env });
  if (!location.ok) throw new Error(location.out);
  const { dir } = JSON.parse(location.stdout) as { dir: string };
  const source = join(REPO, "tern-plugin");
  if (readText(join(dir, `${plugin}.path`)).trim() !== source) {
    const linked = sh([tern, "plugin", "link", source, "--json"], undefined, undefined, { timeout: 65_000, env });
    if (!linked.ok) throw new Error(linked.out);
    if (linked.stderr.trim()) console.error(linked.stderr.trim());
  }
  const state = process.platform === "linux" && !env.TERN_CONFIG_DIR
    ? join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "tern")
    : dirname(dir);
  const data = join(state, "plugin-data", plugin);
  mkdirSync(data, { recursive: true });
  writeJson(join(data, "tp.json"), { tp: TP_LAUNCHER, tern, root, quickProject }, true);
}
