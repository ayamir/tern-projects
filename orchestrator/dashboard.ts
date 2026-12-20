import { board } from "./frontends/presentation.ts";
import { DEFAULT_WIP_LIMIT, list as listGates, summaryDerived, type Gate } from "./gates.ts";
import { now } from "./lib.ts";
import { listSlugs, Project } from "./project.ts";
import { validPrUrl } from "./pr.ts";
import { SNAPSHOT_VERSION } from "./snapshot.ts";
import { threadRole } from "./thread-role.ts";
import { isOpen } from "./threads.ts";
import { checkGovernance, type GovernanceAlert } from "./watcher/governance.ts";
import type { ActivityCard } from "./activity.ts";
import type { FrontendListing } from "./frontends.ts";
import type { ViewRef } from "./frontends/contract.ts";
import type { DisplayedLive, ViewError } from "./frontends/presentation.ts";
import type { Interaction } from "./interactions.ts";
import type { BoardGroup, Progress } from "./thread-records.ts";
import type { ClaimRecord } from "./claims.ts";
import type { RepoEntry } from "./project.ts";
import type { ThreadRole } from "./types.ts";

interface PullRequest { url: string; state?: string; review?: string }
type Approval = Pick<Interaction, "id" | "kind" | "title" | "message" | "mode" | "options" | "schema">;
type DashboardView = Pick<ViewRef, "adapter" | "frontendId" | "endpointKey" | "viewId"> & { kind: "terminal" | "native-chat" };
export type DashboardFrontend = Omit<FrontendListing, "settings">;
interface DashboardLaunch {
  state: string;
  block?: number;
  error?: string;
  interactions: Approval[];
  views: DashboardView[];
}
interface DashboardThread extends DashboardLaunch {
  id: string; title: string; profile?: string; role: ThreadRole; group: BoardGroup;
  interactive?: boolean; repo?: string; branch?: string;
  progress: Pick<Progress, "percent" | "activity"> | null | undefined; pr?: PullRequest; reviewedPr?: PullRequest;
  research: { github?: string; lastChecked?: string } | undefined;
}

// The same JSON project goes to the Tern, Paseo and Herdr dashboards.
export interface DashboardProject {
  slug: string;
  name: string;
  goal?: string;
  status?: string;
  repos?: RepoEntry[];
  error?: string;
  warning?: string;
  ternError?: string;
  ternFrontend?: string;
  viewErrors: readonly ViewError[];
  frontends: readonly DashboardFrontend[];
  coordinator?: DashboardLaunch & { profile: string };
  dispatcher?: { enabled: boolean; profile?: string; state: string; block?: number };
  threads: DashboardThread[];
  resolvedThreads: DashboardThread[];
  inbox: { id: string; summary: string; body: string }[];
  activity: ActivityCard[];
  governanceAlerts?: GovernanceAlert[];
  pendingGates?: (Gate & { summaryDerived?: boolean })[];
  claims?: ClaimRecord[];
  wipLimit?: number;
}

function pullRequest(url: string | undefined, state?: string, review?: string): PullRequest | undefined {
  if (validPrUrl(url)) return { url, state, review } as PullRequest;
}

type BoardSource = (project: Project) => ReturnType<typeof board>;
type FrontendsSource = (project: Project) => Promise<{ frontends: DashboardFrontend[]; ternFrontend?: string }>;

function launch({ state, block, error, views = [], interactions = [] }: DisplayedLive): DashboardLaunch {
  return {
    state, block, error,
    interactions: (interactions as Interaction[]).map(({ id, kind, title, message, mode, options, schema }) => ({ id, kind, title, message, mode, options, schema })),
    views: views.map(({ adapter, frontendId, endpointKey, viewId, locator }) => ({
      adapter, frontendId, endpointKey, viewId, kind: adapter === "tern" || locator.agent ? "native-chat" : "terminal",
    })),
  };
}

async function projectSnapshot(project: Project, display: BoardSource, probe: FrontendsSource): Promise<DashboardProject> {
  const [data, hosts] = await Promise.all([display(project), probe(project)]);
  const { dispatcher } = data;
  const limit = data.settings.governance_max_pending_gates;
  const threads: DashboardThread[] = [], resolvedThreads: DashboardThread[] = [];
  for (const thread of data.threads) {
    const rows = isOpen(thread) ? threads : resolvedThreads;
    rows.push({
      id: thread.id, title: thread.title, profile: thread.profile, role: threadRole(thread),
      group: thread.group, ...launch(thread.live),
      ...(thread.interactive && { interactive: true, repo: thread.repo || undefined, branch: thread.branch || undefined }),
      progress: thread.progress && { percent: thread.progress.percent, activity: thread.progress.activity },
      error: thread.error || thread.live.error || thread.sync_error,
      pr: pullRequest(thread.pr, thread.pr_state, thread.pr_review),
      reviewedPr: pullRequest(thread.reviewed_pr?.url || thread.reviews, thread.reviewed_pr?.state),
      research: thread.research && { github: thread.research.github, lastChecked: thread.research.last_checked ?? thread.research.baseline },
    });
  }
  return {
    slug: project.slug, name: project.displayName(data.settings), status: data.status, repos: data.settings.repos,
    goal: data.settings.goal,
    coordinator: { ...launch(data.coordinator), profile: data.coordinator.profile },
    ...(dispatcher && { dispatcher: { enabled: dispatcher.enabled, profile: dispatcher.profile, state: dispatcher.state, block: dispatcher.block } }),
    warning: data.ternError || data.coordinator.error || undefined,
    ternError: data.ternError, viewErrors: data.viewErrors ?? [], ...hosts,
    threads, resolvedThreads,
    inbox: data.inbox.map(({ id, summary, body }) => ({ id, summary, body })),
    activity: data.activity,
    pendingGates: listGates(project).map((gate) => summaryDerived(gate) ? { ...gate, summaryDerived: true } : gate),
    ...(data.claims?.length && { claims: data.claims }),
    wipLimit: typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 0 ? limit : DEFAULT_WIP_LIMIT,
  };
}

export async function snapshot(root: string, slug?: string, display: BoardSource = board, probe: FrontendsSource = async () => ({ frontends: [] })) {
  const unavailable = (slug: string, error: unknown): DashboardProject => ({
    slug, name: slug, error: (error as Error).message, threads: [], resolvedThreads: [], inbox: [], activity: [], viewErrors: [], frontends: [],
  });
  const read = async (project: Project, index = false): Promise<DashboardProject> => {
    // Read current files on every explicit refresh, even during a Watcher shutdown or between cycles.
    const governanceAlerts = checkGovernance(project);
    try { return { ...await projectSnapshot(project, display, probe), governanceAlerts }; }
    catch (error) {
      if (!index && !governanceAlerts.length) throw error;
      return { ...unavailable(project.slug, error), governanceAlerts };
    }
  };
  if (slug !== undefined) return { snapshotVersion: SNAPSHOT_VERSION, project: await read(Project.open(root, slug)), updated: now() };

  const projects: DashboardProject[] = [];
  for (const slug of listSlugs(root)) {
    try {
      const project = Project.open(root, slug);
      if (project.status === "archived") continue;
      projects.push(await read(project, true));
    } catch (error) {
      projects.push(unavailable(slug, error));
    }
  }
  return { snapshotVersion: SNAPSHOT_VERSION, projects, updated: now() };
}
