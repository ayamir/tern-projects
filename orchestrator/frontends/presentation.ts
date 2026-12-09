// View lookup and the compatibility fields that the CLI and dashboard display.
import * as interactions from "../interactions.ts";
import * as launches from "../launches.ts";
import * as runs from "../runs.ts";
import * as snapshot from "../snapshot.ts";
import * as tern from "../tern.ts";
import * as records from "../thread-records.ts";
import { reportText } from "../threads.ts";
import type { Owner } from "./contract.ts";
import type { Project } from "../project.ts";
import type { Board, EventPage } from "../snapshot.ts";
import type { BoardGroup, ThreadRow } from "../thread-records.ts";
import type { LaunchRecord, LiveState, ThreadRecord } from "../types.ts";

export type DisplayedLive = LiveState & { block?: number };
interface DisplayedThread extends ThreadRow {
  live: DisplayedLive;
}

interface LegacyBoard extends Board {
  coordinator: DisplayedLive & { profile: string };
  threads: DisplayedThread[];
  ternError?: string;
}

const ownerKey = (owner: Owner): string => owner.kind === "thread" ? owner.id : owner.kind;

function projection(project: Project) {
  const execution = launches.observer(project);
  const views = tern.viewObserver(project);
  const targets = new Map<string, { launch: LaunchRecord; paneBlock?: number }>();
  let viewError: string | undefined;
  return {
    observe(launch: LaunchRecord | null | undefined, owner: Owner): LiveState {
      const { live, pane } = execution.observe(launch);
      if (launch) targets.set(ownerKey(owner), { launch, paneBlock: pane?.block });
      return live;
    },
    display<State extends LiveState>(live: State, owner: Owner): State & { block?: number } {
      const target = targets.get(ownerKey(owner));
      if (!target) return live;
      let block = target.paneBlock;
      if (views && runs.owns(target.launch)) {
        const result = views({ root: project.root, project: project.slug, owner, launchId: target.launch.id });
        viewError ??= result.error;
        const locator = result.views[0]?.locator.block;
        if (locator) block = Number(locator);
      }
      return block === undefined ? live : { ...live, block };
    },
    get ternError() { return views && (execution.legacyProbe?.error ?? viewError); },
  };
}

// The shared read model is built from execution first. Views only supply display coordinates.
export function board(project: Project, { seen = false }: { seen?: boolean } = {}): LegacyBoard {
  const projected = projection(project);
  const data = snapshot.board(project, { seen, observe: projected.observe });
  const coordinator = projected.display(data.coordinator, { kind: "coordinator" });
  const threads = data.threads.map((row) => ({ ...row, live: projected.display(row.live, { kind: "thread", id: row.id }) }));
  const { ternError } = projected;
  return { ...data, coordinator, threads, ...(ternError !== undefined && { ternError }) };
}

export function threadRow(project: Project, thread: ThreadRecord): DisplayedThread {
  const projected = projection(project);
  const row = records.row(project, thread, projected.observe);
  return { ...row, live: projected.display(row.live, { kind: "thread", id: thread.id }) };
}

export function events(project: Project, thread: ThreadRecord, cursor?: string): EventPage {
  return snapshot.events(project, thread.launch, cursor, () => ({ thread: threadRow(project, thread), report: reportText(project, thread) }));
}

export function renderBoard(data: LegacyBoard, details = false): string {
  const lines = [
    `# ${data.settings.name || data.slug} · ${data.status}`,
    ...(data.settings.goal ? [`Goal: ${data.settings.goal}`] : []),
    `Coordinator: ${data.coordinator.profile} · ${data.coordinator.state}${data.coordinator.block ? ` · block ${data.coordinator.block}` : ""}`,
    ...(data.coordinator.interactions ?? []).map((request) => `  ${interactions.line(request as interactions.Interaction)}`),
    ...(data.ternError ? [`Tern: ${data.ternError}`] : []),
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
      const locator = thread.live.block ? ` · block ${thread.live.block}` : "";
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
