import { board } from "./frontends/presentation.ts";
import { now } from "./lib.ts";
import { listSlugs, Project } from "./project.ts";
import { validPrUrl } from "./pr.ts";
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

function pullRequest(url: string | undefined, state?: string, review?: string): PullRequest | undefined {
  if (validPrUrl(url)) return { url, state, review } as PullRequest;
}

type BoardSource = (project: Project) => ReturnType<typeof board>;

async function projectSnapshot(project: Project, display: BoardSource): Promise<DashboardProject> {
  const data = await display(project);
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

export async function snapshot(root: string, slug?: string, display: BoardSource = board): Promise<{ project: DashboardProject; updated: string } | { projects: DashboardProject[]; updated: string }> {
  if (slug !== undefined) return { project: await projectSnapshot(Project.open(root, slug), display), updated: now() };

  const projects: DashboardProject[] = [];
  for (const slug of listSlugs(root)) {
    try {
      const project = Project.open(root, slug);
      if (project.status === "archived") continue;
      projects.push(await projectSnapshot(project, display));
    } catch (error) {
      projects.push({ slug, name: slug, error: (error as Error).message, threads: [], inbox: [], activity: [] });
    }
  }
  return { projects, updated: now() };
}
