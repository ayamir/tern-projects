// The frontends the CLI knows, and the views it opens, lists and closes for a launch.
import { readJson } from "../core/lib.ts";
import { Project, prefix } from "../core/project.ts";
import * as threads from "../runtime/threads.ts";
import { cliAdapter } from "../frontends/cli.ts";
import { ternAdapter } from "../frontends/tern.ts";
import * as presentation from "../frontends/presentation.ts";
import * as runs from "../runtime/runs.ts";
import { createRegistry, requireOperation } from "../frontends/registry.ts";
import type { SessionUpdate } from "../core/acp.ts";
import type { FrontendListing, FrontendSelection } from "../frontends/registry.ts";
import type { FrontendAdapter, FrontendSettings, LaunchTarget } from "../frontends/types.ts";
import type { Owner } from "../core/types.ts";
import type { AfterRunClose } from "../runtime/launches.ts";
import type { Delivery } from "../runtime/prompt-queue.ts";
import type { EventPage } from "../frontends/snapshot.ts";
import type { LaunchConfig, LaunchRecord, LiveState, ThreadRecord } from "../core/types.ts";
import { nice, type Args } from "./options.ts";

export const adapters: readonly FrontendAdapter<FrontendSettings>[] = [cliAdapter, ternAdapter];

export const frontends = createRegistry(adapters);

export const frontendLine = ({ id, adapter, available, reason, operations, default: preferred, version }: FrontendListing) =>
  `${id} · ${available ? "available" : "unavailable"}${reason ? ` · ${reason}` : ""} · adapter ${adapter}${version ? ` ${version}` : ""}${preferred ? " · default" : ""}${operations.length ? ` · ${operations.join(", ")}` : ""}`;

export const viewSources = ({ adapter, context }: FrontendSelection): presentation.ViewSource[] =>
  adapter.listViews ? [{ adapter: adapter.id, frontendId: context.frontendId, read: (targets) => adapter.listViews!(context, targets) }] : [];

export function ternViews(project: Project): presentation.ViewSource[] {
  const frontend = frontends.active(project.root, ternAdapter.id, project.slug);
  return frontend ? viewSources(frontend) : [];
}

export function displayViews(project: Project, requested?: string): presentation.ViewSource[] {
  if (requested !== undefined) return viewSources(frontends.configured(project.root, requested, project.slug, { allowDisabled: true }));
  return ternViews(project);
}

export const recordedViewSources = adapters.flatMap((adapter): presentation.ViewSource[] => adapter.listViews
  ? [{ adapter: adapter.id, read: (targets) => adapter.listViews!(undefined, targets) }] : []);

export const board = (project: Project, seen = false, frontend?: string) => presentation.board(project, { seen, views: displayViews(project, frontend) });

export function dashboardEndpoint(root: string, requested?: string, project?: string): FrontendSelection | undefined {
  if (requested === undefined) return frontends.active(root, ternAdapter.id, project);
  const selected = frontends.configured(root, requested, project, { allowDisabled: true });
  if (selected.adapter !== ternAdapter) throw new Error("dashboard --frontend selects a Tern endpoint for block IDs");
  return selected;
}

// After a launch is confirmed, a view that cannot be opened is reported with the command that
// retries it (`retry`: the tp arguments after the root); the launch keeps running.
export async function attachView(selected: FrontendSelection, project: Project, owner: Owner, launch: LaunchRecord | null | undefined,
    retry: string, { bestEffort = false } = {}) {
  if (!launch || !selected.probe?.operations.includes("attach-view") || !selected.adapter.attachView) return {};
  try {
    const attached = await selected.adapter.attachView(selected.context, presentation.launchTarget(project, owner, launch));
    return { view: presentation.attachReceipt(attached) };
  }
  catch (error) {
    if (!bestEffort) process.exitCode = 1;
    return { viewError: `${(error as Error).message}; the launch keeps running, retry with: ${prefix(project.root)} ${retry} --frontend ${selected.id}` };
  }
}

// Explicit lifecycle commands clean up registered views after execution has ended.
export const detach: AfterRunClose = (project, launch, { withAttachments = false }) => {
  const binding = readJson<LaunchConfig>(runs.runPath(project, launch.id, "launch.json"))?.binding;
  const owner: Owner | undefined = binding?.thread ? { kind: "thread", id: binding.thread }
    : binding?.dispatcher === project.slug ? { kind: "dispatcher" }
    : binding?.coordinator ? { kind: "coordinator" } : undefined;
  if (!owner) return;
  const target = presentation.launchTarget(project, owner, launch);
  for (const adapter of adapters) adapter.closeLaunchBeforeCommit?.(target, { withAttachments, skipOffline: true });
};

export function historicalViewTarget(project: Project, ownerId: string | undefined, launchId: string): LaunchTarget {
  if (!ownerId || !runs.runIdPattern.test(launchId)) throw new Error("--launch-id requires an owner and an independent launch ID");
  const config = readJson<{ id?: string; binding?: { thread?: string; coordinator?: string } }>(runs.runPath(project, launchId, "launch.json"));
  const owner: Owner = ownerId === "coordinator" ? { kind: "coordinator" } : { kind: "thread", id: ownerId };
  const matches = owner.kind === "thread" ? config?.binding?.thread === owner.id : config?.binding?.coordinator === project.slug;
  if (!matches || config?.id !== launchId) throw new Error("launch does not belong to this view target");
  return { root: project.root, project: project.slug, owner, launchId };
}

export const threadRetry = (project: Project, id: string) => `thread attach ${project.slug} ${id}`;

// A thread as the CLI shows it: its record, maybe its board row and the view it opened.
export type ShownThread = ThreadRecord & { view?: ReturnType<typeof presentation.attachReceipt>; viewError?: string; live?: { block?: number } };

export function showThread(thread: ShownThread, json: boolean | undefined) {
  const block = thread.view?.block ?? thread.live?.block;
  if (json) nice({ ...thread, quiet: thread.quiet === true });
  else console.log(`${thread.id} · ${thread.title} · ${thread.profile ?? "codex"} · ${thread.status}${!threads.isDeferred(thread) && block ? ` · Tern block ${block}` : ""}\n${thread.cwd}`);
  if (!json && thread.interactive) console.log(["手工会话", thread.repo || "独立目录", thread.branch].filter(Boolean).join(" · "));
  if (!json && thread.quiet === true) console.log("Quiet: on");
  if (!json && thread.viewError) console.error(thread.viewError);
}

export async function attachStartedThread(selected: FrontendSelection, project: Project, started: ThreadRecord): Promise<ShownThread> {
  if (!threads.isOpen(started) || threads.isDeferred(started)) return started;
  return { ...started, ...await attachView(selected, project, { kind: "thread", id: started.id }, started.launch, threadRetry(project, started.id)) };
}

export async function attachOpenThreads(selected: FrontendSelection, project: Project) {
  const attached: ({ id: string; launchId: string; state: LiveState["state"] } & Awaited<ReturnType<typeof attachView>>)[] = [];
  if (!selected.probe?.operations.includes("attach-view") || !selected.adapter.attachView) return attached;
  for (const { id, status, launch } of threads.list(project)) {
    if (status !== "open" || !launch) continue;
    const { state } = runs.live(project, launch);
    if (!["starting", "working", "blocked", "idle"].includes(state)) continue;
    const result = await attachView(selected, project, { kind: "thread", id }, launch, threadRetry(project, id), { bestEffort: true });
    attached.push({ id, launchId: launch.id, state, ...result });
  }
  return attached;
}

// Acceptance by the client and completion of its turn are shown separately.
export const deliveryLine = ({ key, state, completed, error }: Delivery) => [key, state,
  completed && `turn ${completed.error ? `failed: ${completed.error}` : completed.stopReason ?? "ended"}`, error].filter(Boolean).join(" · ");

export function showEvents({ reset, launchId, cursor, events }: EventPage) {
  if (reset) console.log(reset.reason === "launch" ? `New launch ${launchId}; the earlier report and thread state are kept.` : `Cursor is older than the retained events; replaying from the snapshot.`);
  for (const { message } of events) {
    const text = message.method === "session/update" && (message.params as SessionUpdate | undefined)?.update?.content?.text;
    if (text) process.stdout.write(text);
  }
  console.log(`\ncursor ${cursor}`);
}

export async function viewCommand(project: Project, action: string, ownerId: string | undefined, args: Args) {
  const selected = args.frontend === undefined ? undefined : frontends.configured(project.root, args.frontend, project.slug, { allowDisabled: true });
  if (selected) requireOperation(selected, action === "close" ? "close-view" : "list-views");
  const targets: LaunchTarget[] = [];
  if (args["launch-id"] !== undefined) targets.push(historicalViewTarget(project, ownerId, args["launch-id"]));
  else {
    if (!ownerId || ownerId === "coordinator") {
      const launch = project.coordinator()?.launch;
      if (launch) targets.push(presentation.launchTarget(project, { kind: "coordinator" }, launch));
    }
    const items = !ownerId ? threads.list(project) : ownerId === "coordinator" ? [] : [threads.load(project, ownerId)];
    for (const { id, launch } of items) {
      if (launch) targets.push(presentation.launchTarget(project, { kind: "thread", id }, launch));
    }
  }
  const views = [];
  for (const adapter of selected ? [selected.adapter] : adapters) {
    if (!adapter.listViews || (action === "close" && !adapter.closeView)) continue;
    const { views: found, error } = await adapter.listViews(selected?.context, targets, {
      recorded: true,
    });
    if (error) console.error(error);
    for (const view of found) {
      if (action === "close") await adapter.closeView?.(view, { withAttachments: true });
      views.push(view);
    }
  }
  if (args.json) nice(views);
  else for (const view of views) {
    const owner = view.target.owner.kind === "thread" ? view.target.owner.id : "coordinator";
    console.log(`${action === "close" ? "closed · " : ""}${owner} · ${view.frontendId} · ${presentation.viewLabel(view)}`);
  }
}
