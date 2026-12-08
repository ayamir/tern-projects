import { lstatSync, realpathSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { agentAdapter, agentExecutable, profileSettings, requireAllowedProfile } from "./config.ts";
import { prefix } from "./project.ts";
import * as launches from "./launches.ts";
import * as runs from "./runs.ts";
import * as tern from "./tern.ts";
import * as frontends from "./frontends.ts";
import * as interactions from "./interactions.ts";
import * as snapshot from "./snapshot.ts";
import * as threads from "./threads.ts";
import type { Project } from "./project.ts";
import type { Board } from "./snapshot.ts";
import type { BoardGroup } from "./thread-records.ts";
import type { Interaction } from "./interactions.ts";
import type { TernView } from "./tern.ts";
import type { CoordinatorRecord, LaunchRecord, LiveState, ThreadRecord } from "./types.ts";

// One coordinator or thread launch in a recover() result.
export interface RecoverResult {
  id: string;
  launchId?: string;
  previousLaunchId?: string;
  state: string;
  outcome?: string;
  block?: number;
  reason?: string;
  error?: string;
  resumed?: boolean;
  opening?: boolean;
  launch?: LaunchRecord | null;
}

// The legacy board JSON: the snapshot plus Tern's error while a Tern frontend is enabled.
export type LegacyBoard = Board & { ternError?: string };

type LaunchError = Error & { older?: boolean; busy?: boolean; pending?: boolean; state?: string };

const active: string[] = ["starting", "working", "blocked", "idle"];

// Opens or reuses the project's coordinator as an independent launch, started outside the root
// lock. A frontend attaches its own view afterwards.
export function open(project: Project, fresh = false, requested?: string): { record: CoordinatorRecord; status: LiveState } {
  const opened = project.lock(() => openIntent(project, fresh, requested));
  settle(project, opened.record!.launch);
  const record = project.coordinator()!;
  // An independent launch is observed until its session opened, as recover() does.
  const status: LiveState = runs.owns(record.launch) ? runs.ready(project, record.launch, {
    fresh: `${prefix(project.root)} open ${project.slug} --fresh`, check: `${prefix(project.root)} board ${project.slug}`,
  }) : launches.observer(project).live(record.launch);
  return { record, status };
}

function settle(project: Project, launch: LaunchRecord | null | undefined): void {
  runs.settle(project, launch, () => project.coordinator(), (record, change) => project.setCoordinator({ ...record, ...change }), "coordinator");
}

// The locked part of open(). An independent launch it records still needs settle().
function openIntent(project: Project, fresh: boolean, requested?: string): { record: CoordinatorRecord | null; status?: LiveState } {
  if (project.status === "archived") throw new Error("project is archived");
  const record = project.coordinator();
  const previousProfile = record?.profile ?? "codex";
  const { settings, profiles } = project.read();
  const allowed = settings.coordinator_profiles;
  const reuse = !fresh && record && (!allowed.length || allowed.includes(previousProfile));
  const profile = requireAllowedProfile(settings, "coordinator", requested ?? (reuse ? previousProfile : settings.coordinator_profile));
  const resume = !fresh && profile === previousProfile;
  const observer = launches.observer(project);
  const status = observer.live(record?.launch);
  // An idle legacy launch hands over to an independent run once its runner confirms it exited.
  const migrate = !runs.owns(record?.launch) && status.state === "idle";
  if (active.includes(status.state) && !migrate && resume) return { record, status };
  if (status.state === "uncertain") throw new Error(`coordinator launch is unconfirmed${status.reason ? ` (${status.reason})` : ""}; check it before retrying`);
  if (status.state === "unknown") throw new Error(`coordinator launch cannot be observed${observer.error ? ` (${observer.error})` : ""}; check it before retrying`);
  // Whatever profile open would pick now, only --fresh may replace a launch that left no session.
  if (!fresh && record?.launch && status.ended && !status.session) {
    throw new Error(`launch ${record.launch.id} has no saved session to resume; run ${prefix(project.root)} open ${project.slug} --fresh to open a new one`);
  }
  // A running turn is never cut short: --fresh or another profile waits for it to finish.
  if (active.includes(status.state) && status.state !== "idle") {
    throw new Error(`wait for the ${previousProfile} coordinator to finish its current turn before opening ${profile}`);
  }
  const agentSettings = profileSettings(profiles, profile, resume ? record?.agent_settings : undefined);
  const { agent, ...options } = agentSettings;
  const program = agentExecutable(agent);
  agentAdapter(agent, program, options.mode);
  const cwd = realpathSync(project.dir);
  if (cwd !== project.dir || !lstatSync(project.dir).isDirectory()) throw new Error("project directory changed");
  // An idle launch is ended only if its runner still finds itself idle.
  if (record) {
    try { launches.close(project, record.launch, { ifIdle: status.state === "idle" }); }
    catch (error) {
      if ((error as LaunchError).older) throw new Error(`${(error as LaunchError).message}, then run ${prefix(project.root)} open ${project.slug} once it has exited`);
      throw (error as LaunchError).busy ? new Error(`${(error as LaunchError).message}. Wait for its turn to finish, then retry`) : error;
    }
  }
  const command = prefix(project.root);
  const save = (next: LaunchRecord) => project.setCoordinator({ launch: next, profile, agent_settings: agentSettings });
  const launchOptions = {
    ...options,
    title: `${project.displayName(settings)} · coordinator`, cwd, profile: agent, program,
    resume: resume ? status.session : undefined,
    original: resume ? status.session_config : undefined,
    fresh_from: !resume && record?.launch ? { launch: record.launch.id, session: status.session } : undefined,
    previous: resume ? record?.launch : undefined,
    previousLocation: resume && record?.launch ? launches.location(project, record.launch) : undefined,
    prompt: `Read the project coordinator instructions by running ${command} skill. Then run ${command} context ${project.slug} and follow those instructions.`,
  };
  const launch = runs.dispatch(project, save, { ...launchOptions, binding: { coordinator: project.slug } });
  return { record: { launch, profile } };
}

// For each coordinator and open thread launch: its last verifiable state and what recovery did.
// outcome is running, unstarted, started or confirmed (an unconfirmed independent launch),
// restarted (an ended launch resumed), needs_reconcile (state unverifiable; slot kept) or error.
export async function recover(project: Project): Promise<Omit<RecoverResult, "launch">[]> {
  const results = project.lock(() => {
    if (project.status !== "active") throw new Error("recovery needs an active project");
    const observer = launches.observer(project);
    const record = project.coordinator();
    const targets: { id: string; launch: LaunchRecord | null | undefined; reopen: () => LaunchRecord }[] = [
      {
        id: "coordinator", launch: record?.launch,
        reopen: () => openIntent(project, false, record!.profile ?? "codex").record!.launch!,
      },
      ...threads.list(project).filter((thread) => threads.isOpen(thread) && !threads.isDeferred(thread) && thread.launch).map((thread) => ({
        id: thread.id, launch: thread.launch, reopen: () => threads.restartIntent(project, thread.id).launch!,
      })),
    ];
    return targets.map(({ id, launch, reopen }): RecoverResult => {
      const launchId = launch?.id;
      try {
        const status = observer.live(launch);
        if (runs.owns(launch) && !launch.confirmed && !status.ended && status.state !== "uncertain") {
          return { id, launchId, state: status.state, launch, outcome: status.pid ? "confirmed" : "started" };
        }
        // A runner still opening its session is observed below like one recovery starts.
        if (runs.owns(launch) && status.state === "starting") return { id, launchId, state: status.state, launch, outcome: "running", opening: true };
        if (!launch || active.includes(status.state)) return { id, launchId, state: status.state, block: status.block, outcome: launch ? "running" : "unstarted" };
        if (["uncertain", "unknown"].includes(status.state)) {
          return { id, launchId, state: status.state, outcome: "needs_reconcile", reason: status.reason ?? observer.error ?? "the launch could not be verified" };
        }
        if (!status.ended) throw new Error(`could not confirm the previous agent exited (${status.state})`);
        if (!status.session) throw new Error("previous agent has no saved session");
        const next = reopen();
        return { id, launchId: next.id, previousLaunchId: launchId, state: "starting", block: next.block, launch: next, outcome: "restarted" };
      } catch (error) { return { id, launchId, state: "error", outcome: "error", error: (error as Error).message }; }
    });
  });

  // Independent launches are started and confirmed outside the lock, then observed until their
  // session opened: one that ended first (a session not resumed as recorded, a crashed adapter) failed.
  const command = prefix(project.root);
  for (const result of results.filter(({ launch, opening }) => runs.owns(launch) && (opening || !launch.confirmed))) {
    try {
      if (result.opening) delete result.opening;
      else if (result.id === "coordinator") settle(project, result.launch);
      else threads.settle(project, { id: result.id, launch: result.launch } as ThreadRecord);
    } catch (error) {
      Object.assign(result, { state: "uncertain", outcome: "needs_reconcile", reason: (error as Error).message });
      continue;
    }
    try {
      const fresh = result.id === "coordinator" ? `${command} open ${project.slug} --fresh` : `${command} thread restart ${project.slug} ${result.id} --fresh`;
      Object.assign(result, { state: runs.ready(project, result.launch!, { fresh, check: `${command} recover ${project.slug}` }).state });
    } catch (error) {
      // Still opening or unverifiable: unconfirmed, left running; ended: failed.
      Object.assign(result, (error as LaunchError).pending ? { state: (error as LaunchError).state ?? "starting", outcome: "needs_reconcile", reason: (error as LaunchError).message }
        : { state: "error", outcome: "error", error: (error as LaunchError).message });
    }
  }
  let pending = results.filter(({ launch }) => launch && !runs.owns(launch));
  const deadline = Date.now() + 15_000;
  while (pending.length) {
    let view: TernView;
    try { view = tern.inspect(project); }
    catch (error) {
      for (const result of pending) Object.assign(result, { state: "error", outcome: "error", error: (error as Error).message });
      break;
    }
    for (const result of pending) {
      try {
        const { state, block, error } = tern.live(project, result.launch, view);
        Object.assign(result, {
          state, block,
          resumed: active.includes(state) && state !== "starting" ? true : undefined,
          error: error || (active.includes(state) ? undefined : `agent ${state} during recovery`),
        });
      } catch (error) { Object.assign(result, { state: "error", error: (error as Error).message }); }
    }
    pending = pending.filter(({ state }) => state === "starting");
    if (!pending.length || Date.now() >= deadline) break;
    await sleep(250);
  }
  return results.map(({ launch, ...result }) => result);
}

export function prompt(project: Project, text: string, key?: string, options?: { steer?: boolean }): void {
  return project.lock(() => {
    const record = project.coordinator();
    if (!record) throw new Error("open the coordinator first");
    launches.queue(project, record.launch!, text, key, undefined, options);
  });
}

// Legacy board/dashboard JSON: the frontend-independent snapshot with independent runs and,
// when a frontend uses the Tern adapter, Tern live states plus ternError. Tern is only
// inspected when a Tern launch is shown.
export function board(project: Project, { seen = false }: { seen?: boolean } = {}): LegacyBoard {
  const observer = launches.observer(project, undefined, { views: true });
  const data = snapshot.board(project, { seen, observe: observer.live });
  return frontends.active(project.root, "tern") ? { ...data, ternError: observer.error } : data;
}

export function renderBoard(data: LegacyBoard, details = false): string {
  const lines = [
    `# ${data.settings.name || data.slug} · ${data.status}`,
    ...(data.settings.goal ? [`Goal: ${data.settings.goal}`] : []),
    `Coordinator: ${data.coordinator.profile} · ${data.coordinator.state}${data.coordinator.block ? ` · block ${data.coordinator.block}` : ""}`,
    ...(data.coordinator.interactions ?? []).map((request) => `  ${interactions.line(request as Interaction)}`),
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
  for (const [key, label] of Object.entries(threads.GROUPS)) {
    const rows = data.threads.filter((thread) => thread.group === (key as BoardGroup));
    if (!rows.length) continue;
    lines.push("", `## ${label}`);
    for (const thread of rows) {
      const locator = thread.live.block ? ` · block ${thread.live.block}` : "";
      const progress = thread.progress ? ` · ${thread.progress.percent}% ${thread.progress.activity}` : "";
      const pr = thread.pr ? ` · PR ${thread.pr_state}: ${thread.pr}` : "";
      lines.push(`- ${thread.id} ${thread.title} · ${thread.profile ?? "codex"} · ${thread.live.state}${locator}${progress}${pr}`);
      if (threads.isDeferred(thread)) {
        const { github, baseline, last_checked } = thread.research!;
        lines.push(`  GitHub: ${github} · Last checked: ${last_checked ?? baseline}`);
      }
      for (const request of thread.live.interactions ?? []) lines.push(`  ${interactions.line(request as Interaction)}`);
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
