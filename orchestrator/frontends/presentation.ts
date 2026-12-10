// View lookup and the compatibility fields that the CLI and dashboard display.
import * as interactions from "../interactions.ts";
import * as launches from "../launches.ts";
import * as runs from "../runs.ts";
import * as snapshot from "../snapshot.ts";
import * as records from "../thread-records.ts";
import { reportText } from "../threads.ts";
import type { AttachedView, LaunchTarget, Owner, ViewObservation, ViewRef } from "./contract.ts";
import type { Project } from "../project.ts";
import type { Board, EventPage } from "../snapshot.ts";
import type { BoardGroup, ThreadRow } from "../thread-records.ts";
import type { LaunchRecord, LiveState, ThreadRecord } from "../types.ts";

export type DisplayedLive = LiveState & { block?: number; views?: readonly ViewRef[] };
interface DisplayedThread extends ThreadRow {
  live: DisplayedLive;
}

interface LegacyBoard extends Board {
  coordinator: DisplayedLive & { profile: string };
  threads: DisplayedThread[];
  ternError?: string;
  viewErrors?: readonly ViewError[];
}

interface ViewError { adapter: string; message: string }

const ownerKey = (owner: Owner): string => owner.kind === "thread" ? owner.id : owner.kind;

export interface ViewSource {
  adapter: string;
  read(targets: readonly LaunchTarget[]): ViewObservation | Promise<ViewObservation>;
}

export function launchTarget(project: Project, owner: Owner, launch: LaunchRecord): LaunchTarget {
  return { root: project.root, project: project.slug, owner, launchId: launch.id };
}

function ternBlock(view: ViewRef): number | undefined {
  if (view.adapter !== "tern") return;
  const block = Number(view.locator.block);
  if (Number.isSafeInteger(block) && block > 0) return block;
}

export function viewLabel(view: ViewRef): string {
  const block = ternBlock(view);
  return block === undefined ? `${view.adapter} view ${view.viewId}` : `Tern block ${block}`;
}

export function attachReceipt({ view, reused, receipt }: AttachedView) {
  const block = ternBlock(view);
  return { ...(receipt ?? view), reused, ...(block !== undefined && { block }) };
}

function projection(project: Project, sources: readonly ViewSource[]) {
  const execution = launches.observer(project);
  const targets: LaunchTarget[] = [];
  const blocks = new Map<string, number>();
  const viewRefs = new Map<string, ViewRef[]>();
  const viewErrors: ViewError[] = [];
  return {
    observe(launch: LaunchRecord | null | undefined, owner: Owner): LiveState {
      const { live, pane } = execution.observe(launch);
      if (pane) blocks.set(ownerKey(owner), pane.block);
      if (runs.owns(launch)) targets.push(launchTarget(project, owner, launch));
      return live;
    },
    async collect() {
      if (!targets.length) return;
      for (const { adapter, result } of await Promise.all(sources.map(async (source) => ({ adapter: source.adapter, result: await source.read(targets) })))) {
        if (result.error) viewErrors.push({ adapter, message: result.error });
        for (const view of result.views) {
          const key = ownerKey(view.target.owner);
          const block = ternBlock(view);
          if (block !== undefined) blocks.set(key, block);
          const refs = viewRefs.get(key) ?? [];
          refs.push(view);
          viewRefs.set(key, refs);
        }
      }
    },
    display<State extends LiveState>(live: State, owner: Owner): State & DisplayedLive {
      const key = ownerKey(owner);
      const block = blocks.get(key);
      const views = viewRefs.get(key);
      return { ...live, ...(block !== undefined && { block }), ...(views && { views }) };
    },
    get ternError() {
      if (sources.some(({ adapter }) => adapter === "tern")) return execution.legacyProbe?.error ?? viewErrors.find(({ adapter }) => adapter === "tern")?.message;
    },
    viewErrors,
  };
}

// The shared read model is built from execution first. Views only supply display coordinates.
export async function board(project: Project, { seen = false, views = [] }: { seen?: boolean; views?: readonly ViewSource[] } = {}): Promise<LegacyBoard> {
  const projected = projection(project, views);
  const data = snapshot.board(project, { seen, observe: projected.observe });
  await projected.collect();
  const coordinator = projected.display(data.coordinator, { kind: "coordinator" });
  const threads = data.threads.map((row) => ({ ...row, live: projected.display(row.live, { kind: "thread", id: row.id }) }));
  const { ternError, viewErrors } = projected;
  return { ...data, coordinator, threads, ...(ternError !== undefined && { ternError }), ...(viewErrors.length && { viewErrors }) };
}

export async function threadRow(project: Project, thread: ThreadRecord, views: readonly ViewSource[] = []): Promise<DisplayedThread> {
  const projected = projection(project, views);
  const row = records.row(project, thread, projected.observe);
  await projected.collect();
  return { ...row, live: projected.display(row.live, { kind: "thread", id: thread.id }) };
}

export async function events(project: Project, thread: ThreadRecord, cursor?: string, views?: readonly ViewSource[]): Promise<EventPage> {
  const page = snapshot.events(project, thread.launch, cursor, () => undefined);
  if (!page.reset) return page;
  return { ...page, snapshot: { thread: await threadRow(project, thread, views), report: reportText(project, thread) } };
}

const otherViews = (live: DisplayedLive) => (live.views ?? []).filter((view) => view.adapter !== "tern").map((view) => " · " + viewLabel(view)).join("");

export function renderBoard(data: LegacyBoard, details = false): string {
  const lines = [
    `# ${data.settings.name || data.slug} · ${data.status}`,
    ...(data.settings.goal ? [`Goal: ${data.settings.goal}`] : []),
    `Coordinator: ${data.coordinator.profile} · ${data.coordinator.state}${data.coordinator.block ? ` · block ${data.coordinator.block}` : ""}${otherViews(data.coordinator)}`,
    ...(data.coordinator.interactions ?? []).map((request) => `  ${interactions.line(request as interactions.Interaction)}`),
    ...(data.ternError ? [`Tern: ${data.ternError}`] : []),
    ...(data.viewErrors ?? []).filter(({ adapter }) => adapter !== "tern").map(({ adapter, message }) => adapter + ": " + message),
  ];
  if (details) lines.push(
    `Commands: ${data.command}`,
    `Default worker: ${data.settings.thread_profile} · dispatch: ${data.settings.start_threads} · cap ${data.settings.max_parallel_threads}`,
    ...(data.settings.coordinator_profiles.length ? [`Coordinator profiles: ${data.settings.coordinator_profiles.join(", ")}`] : []),
    `Repositories: ${data.settings.repos.map((repo) => repo.path).join(", ") || "(none)"}`,
    "", "## Profiles",
    ...data.profiles.map(({ name, provider, description }) => `- ${name}: ${provider}${description ? ` · ${description}` : ""}`),
    `For equally suitable profiles, run ${data.command} profile choose ${data.slug} PROFILE PROFILE to compare quota before dispatch.`,
    "", "## Agent files",
    `- Coordinator scratch \`${data.paths.coordinatorScratch}\``,
    `- Task list \`${data.paths.tasks}\``,
    `- Memory index \`${data.paths.memory}\``,
    `- Memory directory \`${data.paths.memoryDirectory}\``,
    "", "## Instructions", data.instructions, "", "## Memory", data.memory, "", "## Tasks", data.tasks,
  );
  for (const [key, label] of Object.entries(records.GROUPS)) {
    const rows = data.threads.filter((thread) => thread.group === (key as BoardGroup));
    if (!rows.length) continue;
    lines.push("", `## ${label}`);
    for (const thread of rows) {
      const locator = (thread.live.block ? ` · block ${thread.live.block}` : "") + otherViews(thread.live);
      const progress = thread.progress ? ` · ${thread.progress.percent}% ${thread.progress.activity}` : "";
      const pr = thread.pr ? ` · PR ${thread.pr_state}: ${thread.pr}` : "";
      lines.push(`- ${thread.id} ${thread.title} · ${thread.profile ?? "codex"} · ${thread.live.state}${locator}${progress}${pr}`);
      if (records.isDeferred(thread)) {
        const { github, baseline, last_checked } = thread.research!;
        lines.push(`  GitHub: ${github} · Last checked: ${last_checked ?? baseline}`);
      }
      for (const request of thread.live.interactions ?? []) lines.push(`  ${interactions.line(request as interactions.Interaction)}`);
      if (thread.error || thread.live.error || thread.sync_error) lines.push(`  ${thread.error || thread.live.error || thread.sync_error}`);
      if (thread.cleanup?.blocked || thread.cleanup?.error) lines.push(`  Cleanup: ${thread.cleanup.blocked || thread.cleanup.error}`);
      for (const [index, next] of thread.next.entries()) lines.push(`  ${index + 1}. ${next}`);
    }
  }
  lines.push("", "## Inbox");
  for (const item of data.inbox) lines.push(`- ${item.id} ${item.summary}${details && item.body ? `\n${item.body}` : ""}`);
  if (details) {
    lines.push("", "## Project activity",
      `Stay on the user's current question. Use \`${data.command} activity list ${data.slug}\` when they ask for recent updates.`,
      `Use \`activity show ${data.slug} THREAD\` for history. Record new conclusions, open questions and user decisions with \`activity note\`, \`activity ask\` and \`activity decide\` before replying.`,
      `When the user wants to keep a question visible, use \`activity pin ${data.slug} THREAD --text QUESTION\`.`);
    for (const card of data.activity.filter((card) => card.pinned || card.question)) {
      lines.push(`- ${card.id} ${card.title}${card.pinned ? " (pinned)" : ""}`);
      if (card.focus) lines.push(`  Focus: ${card.focus}`);
      if (card.question) lines.push(`  Pending decision: ${card.question}`);
    }
    lines.push("", "## Routines");
    for (const routine of data.routines.routines) lines.push(`- ${routine.name} · ${routine.scheduleText}${routine.enabled ? "" : " · disabled"}`);
  }
  return lines.join("\n");
}
