import { board } from "./presentation.ts";
import { list as listGates, summaryDerived, type Gate } from "../core/gate.ts";
import { now } from "../core/lib.ts";
import { listSlugs, Project } from "../core/project.ts";
import { validPrUrl } from "../core/pr.ts";
import { SNAPSHOT_VERSION } from "./snapshot.ts";
import { ROLES, threadRole } from "../core/roles.ts";
import { isOpen } from "../runtime/threads.ts";
import { checkGovernance, type GovernanceAlert } from "../core/doctor.ts";
import { listTracks, type BrokenTrack, type TrackView } from "../core/track-view.ts";
import type { ActivityCard } from "../core/activity.ts";
import type { FrontendListing } from "./registry.ts";
import type { ViewRef } from "./types.ts";
import type { DisplayedLive, ViewError } from "./presentation.ts";
import type { Interaction } from "../runtime/interactions.ts";
import type { BoardGroup, Progress } from "../core/thread.ts";
import type { ClaimRecord } from "../core/claims.ts";
import type { RepoEntry } from "../core/settings.ts";
import type { ThreadRole } from "../core/types.ts";

interface PullRequest { url: string; state?: string; review?: string; mergeCommit?: string; mergedAt?: string }
type Approval = Pick<Interaction, "id" | "kind" | "title" | "message" | "mode" | "options" | "schema">;
type DashboardView = Pick<ViewRef, "adapter" | "frontendId" | "endpointKey" | "viewId"> & { kind: "native-chat" };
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
  updated?: string;
  progress: Pick<Progress, "percent" | "activity"> | null | undefined; pr?: PullRequest; reviewedPr?: PullRequest;
  research: { github?: string; lastChecked?: string } | undefined;
}

// The JSON project a frontend dashboard renders.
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
  tracks?: (TrackView | BrokenTrack)[];
}

function pullRequest(url: string | undefined, state?: string, review?: string, mergeCommit?: string, mergedAt?: string): PullRequest | undefined {
  if (validPrUrl(url)) return { url, state, review, mergeCommit, mergedAt: mergedAt || undefined } as PullRequest;
}

// Tab colors, badges and labels, so a dashboard needs no role table of its own.
const roles = ROLES.map(({ id, label, color, priority, tone }) => ({ id, label, color, priority, tone }));

type BoardSource = (project: Project) => ReturnType<typeof board>;
type FrontendsSource = (project: Project) => Promise<{ frontends: DashboardFrontend[]; ternFrontend?: string }>;

// The latest of the times that parse, in the one format the dashboard compares and shows.
function latest(...stamps: (string | undefined)[]): string | undefined {
  const times = stamps.map((stamp) => Date.parse(stamp ?? "")).filter(Number.isFinite);
  if (times.length) return new Date(Math.max(...times)).toISOString();
}

function launch({ state, block, error, views = [], interactions = [] }: DisplayedLive): DashboardLaunch {
  return {
    state, block, error,
    interactions: (interactions as Interaction[]).map(({ id, kind, title, message, mode, options, schema }) => ({ id, kind, title, message, mode, options, schema })),
    views: views.map(({ adapter, frontendId, endpointKey, viewId }) => ({ adapter, frontendId, endpointKey, viewId, kind: "native-chat" })),
  };
}

async function projectSnapshot(project: Project, display: BoardSource, probe: FrontendsSource): Promise<DashboardProject> {
  const [data, hosts] = await Promise.all([display(project), probe(project)]);
  const { dispatcher } = data;
  const threads: DashboardThread[] = [], resolvedThreads: DashboardThread[] = [];
  for (const thread of data.threads) {
    const rows = isOpen(thread) ? threads : resolvedThreads;
    rows.push({
      id: thread.id, title: thread.title, profile: thread.profile, role: threadRole(thread),
      group: thread.group, ...launch(thread.live),
      ...(thread.interactive && { interactive: true, repo: thread.repo || undefined, branch: thread.branch || undefined }),
      progress: thread.progress && { percent: thread.progress.percent, activity: thread.progress.activity },
      // Not `thread.updated`: every save bumps it, ticker bookkeeping included.
      updated: latest(thread.progress?.at, thread.last_state_change, thread.last_report_change, thread.created),
      error: thread.error || thread.live.error || thread.sync_error,
      pr: pullRequest(thread.pr, thread.pr_state, thread.pr_review, thread.pr_merge_commit, thread.merged_at),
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
    wipLimit: data.settings.max_pending_gates,
    tracks: listTracks(project, data.threads),
  };
}

export async function snapshot(root: string, slug?: string, display: BoardSource = board, probe: FrontendsSource = async () => ({ frontends: [] })) {
  const unavailable = (slug: string, error: unknown): DashboardProject => ({
    slug, name: slug, error: (error as Error).message, threads: [], resolvedThreads: [], inbox: [], activity: [], viewErrors: [], frontends: [],
  });
  const read = async (project: Project, index = false): Promise<DashboardProject> => {
    // Read current files on every refresh.
    const governanceAlerts = checkGovernance(project);
    try { return { ...await projectSnapshot(project, display, probe), governanceAlerts }; }
    catch (error) {
      if (!index && !governanceAlerts.length) throw error;
      return { ...unavailable(project.slug, error), governanceAlerts };
    }
  };
  if (slug !== undefined) return { snapshotVersion: SNAPSHOT_VERSION, roles, project: await read(Project.open(root, slug)), updated: now() };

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
  return { snapshotVersion: SNAPSHOT_VERSION, roles, projects, updated: now() };
}
