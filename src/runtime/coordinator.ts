import { lstatSync, realpathSync } from "node:fs";
import { profileSettings, requireAllowedProfile } from "../core/config.ts";
import { readText, sh } from "../core/lib.ts";
import { agentAdapter, agentExecutable } from "./adapters/index.ts";
import * as dispatcher from "./dispatcher.ts";
import { prefix, runIdPattern } from "../core/project.ts";
import * as launches from "./launches.ts";
import * as runs from "./runs.ts";
import * as threads from "./threads.ts";
import type { AfterRunClose, LaunchPromptOptions } from "./launches.ts";
import type { Project } from "../core/project.ts";
import type { CoordinatorRecord, LaunchRecord, LiveState, ThreadRecord } from "../core/types.ts";

// One project agent or thread launch in a recover() result.
export interface RecoverResult {
  id: string;
  launchId?: string;
  previousLaunchId?: string;
  state: string;
  outcome?: string;
  reason?: string;
  error?: string;
  resumed?: boolean;
  opening?: boolean;
  launch?: LaunchRecord | null;
}

type LaunchError = Error & { busy?: boolean; pending?: boolean; state?: string };

const active: string[] = ["starting", "working", "blocked", "idle"];

// Use the nearest runner: a coordinator can start another agent before its own CLI call exits.
export function ownsCaller(project: Project): boolean {
  const launch = project.coordinator()?.launch;
  if (!launch) return false;
  const pid = Number(readText(runs.runPath(project, launch.id, "started")));
  if (!pid) return false;
  const listing = sh(["ps", "-axww", "-o", "pid=,ppid=,command="], undefined, undefined, { timeout: 2000 });
  if (!listing.ok) throw new Error(`could not identify the activity caller with ps: ${listing.stderr.trim() || listing.code}`);
  const parents = new Map<number, { parent: number; marker?: string }>();
  for (const row of listing.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(row);
    if (!match) continue;
    const [, child, parent, command] = match;
    const marker = / tp-launch-(\S+)$/.exec(command)?.[1];
    parents.set(Number(child), { parent: Number(parent), marker });
  }
  for (let child = process.ppid; child > 1;) {
    const ancestor = parents.get(child);
    if (!ancestor) break;
    if (ancestor.marker && runIdPattern.test(ancestor.marker)) return child === pid && ancestor.marker === launch.id;
    child = ancestor.parent;
  }
  return false;
}

// Opens or reuses the project's coordinator, started outside the project lock. A frontend attaches its own view afterwards.
export function open(project: Project, fresh = false, requested?: string, afterRunClose?: AfterRunClose): { record: CoordinatorRecord; live: LiveState } {
  return start(project, "open", fresh, requested, afterRunClose);
}

export function restart(project: Project, fresh = false, requested?: string, afterRunClose?: AfterRunClose): { record: CoordinatorRecord; live: LiveState } {
  return start(project, "restart", fresh, requested, afterRunClose);
}

type Command = "open" | "restart";
const commandFor = (project: Project, action: Command) => `${prefix(project.root)} ${action === "open" ? "open" : "coordinator restart"} ${project.slug}`;

function start(project: Project, action: Command, fresh: boolean, requested?: string, afterRunClose?: AfterRunClose): { record: CoordinatorRecord; live: LiveState } {
  const launch = project.lock(() => openIntent(project, fresh, requested, afterRunClose, action));
  settle(project, launch);
  const record = project.coordinator();
  if (record?.launch?.id !== launch.id) throw new Error("coordinator launch changed before it was ready");
  // Observed until its session opened, as recover() does.
  const live = runs.ready(project, record.launch, {
    fresh: `${commandFor(project, action)} --fresh`, check: `${prefix(project.root)} board ${project.slug}`,
  });
  return { record, live };
}

function settle(project: Project, launch: LaunchRecord | null | undefined): void {
  runs.settle(project, launch, () => project.coordinator(), (record, change) => project.setCoordinator({ ...record, ...change }), "coordinator");
}

// The locked part of open(). A launch it records still needs settle().
function openIntent(project: Project, fresh: boolean, requested?: string, afterRunClose?: AfterRunClose, action: Command = "open"): LaunchRecord {
  if (project.status === "archived") throw new Error("project is archived");
  const record = project.coordinator();
  const previousProfile = record?.profile ?? "codex";
  const { settings, profiles } = project.read();
  const allowed = settings.coordinator_profiles;
  const reuse = !fresh && record && (!allowed.length || allowed.includes(previousProfile));
  const keepProfile = action === "restart" ? record : reuse;
  const profile = requireAllowedProfile(settings, "coordinator", requested ?? (keepProfile ? previousProfile : settings.coordinator_profile));
  const resume = !fresh && profile === previousProfile;
  const status = runs.live(project, record?.launch);
  if (action === "open" && record?.launch && active.includes(status.state) && resume) return record.launch;
  if (status.state === "uncertain") throw new Error(`coordinator launch is unconfirmed${status.reason ? ` (${status.reason})` : ""}; check it before retrying`);
  // A running turn is never cut short: --fresh or another profile waits for it to finish.
  if (active.includes(status.state) && status.state !== "idle") {
    throw new Error(`the ${previousProfile} coordinator is ${status.state}; wait for its current turn to finish before retrying`);
  }
  if (action === "restart" && record?.launch && status.state !== "idle" && !status.ended) {
    throw new Error(`Could not confirm coordinator launch ${record.launch.id} stopped (${status.state}). Check it before retrying.`);
  }
  const retry = commandFor(project, action);
  if (record?.launch && !status.session && (status.ended || (action === "restart" && status.state === "idle")) &&
      (resume || (action === "open" && !fresh))) {
    throw new Error(`launch ${record.launch.id} has no saved session to resume; run ${retry} --fresh to open a new one`);
  }
  const agentSettings = profileSettings(profiles, profile, resume ? record?.agent_settings : undefined);
  const { agent, ...options } = agentSettings;
  const program = agentExecutable(agent);
  agentAdapter(agent, program, options.mode);
  const cwd = realpathSync(project.dir);
  if (cwd !== project.dir || !lstatSync(project.dir).isDirectory()) throw new Error("project directory changed");
  // An idle launch is ended only if its runner still finds itself idle.
  if (record) {
    try { launches.close(project, record.launch, { ifIdle: status.state === "idle" }, afterRunClose); }
    catch (error) {
      throw (error as LaunchError).busy ? new Error(`${(error as LaunchError).message}. Wait for its turn to finish, then retry`) : error;
    }
  }
  const saved = action === "restart" && status.state === "idle" ? runs.live(project, record?.launch) : status;
  const command = prefix(project.root);
  const save = (next: LaunchRecord) => project.setCoordinator({ launch: next, profile, agent_settings: agentSettings });
  return runs.dispatch(project, save, {
    ...options, binding: { coordinator: project.slug },
    title: `${project.displayName(settings)} · coordinator`, cwd, profile: agent, profile_name: profile, program,
    resume: resume ? saved.session : undefined,
    original: resume ? saved.session_config : undefined,
    fresh_from: !resume && record?.launch ? { launch: record.launch.id, session: saved.session } : undefined,
    previous: resume ? record?.launch : undefined,
    previousLocation: resume && record?.launch ? launches.location(project, record.launch) : undefined,
    prompt: `Read the project coordinator instructions by running ${command} skill. Then run ${command} context ${project.slug} --active and follow those instructions.`,
  });
}

// For the coordinator, enabled dispatcher and open threads: observed state and recovery result.
// outcome is running, unstarted, started or confirmed (an unconfirmed launch),
// restarted (an ended launch resumed), needs_reconcile (state unverifiable; slot kept) or error.
export function recover(project: Project, afterRunClose?: AfterRunClose): Omit<RecoverResult, "launch">[] {
  const results = project.lock(() => {
    if (project.status !== "active") throw new Error("recovery needs an active project");
    const record = project.coordinator();
    const dispatch = project.dispatcher();
    const targets: { id: string; launch: LaunchRecord | null | undefined; reopen: () => LaunchRecord }[] = [
      {
        id: "coordinator", launch: record?.launch,
        reopen: () => openIntent(project, false, record!.profile ?? "codex", afterRunClose),
      },
      ...(dispatch?.enabled ? [{
        id: "dispatcher", launch: dispatch.launch,
        reopen: () => dispatcher.startIntent(project, { ifEnabled: true, afterRunClose }),
      }] : []),
      ...threads.list(project).filter((thread) => threads.isOpen(thread) && !threads.isDeferred(thread) && thread.launch).map((thread) => ({
        id: thread.id, launch: thread.launch, reopen: () => threads.restartIntent(project, thread.id, false, {}, afterRunClose).launch!,
      })),
    ];
    return targets.map(({ id, launch, reopen }): RecoverResult => {
      const launchId = launch?.id;
      try {
        const status = runs.live(project, launch);
        if (launch) {
          if (!launch.confirmed && !status.ended && status.state !== "uncertain") {
            return { id, launchId, state: status.state, launch, outcome: status.pid ? "confirmed" : "started" };
          }
          // A runner still opening its session is observed below like one recovery starts.
          if (status.state === "starting") return { id, launchId, state: status.state, launch, outcome: "running", opening: true };
        }
        if (!launch || active.includes(status.state)) return { id, launchId, state: status.state, outcome: launch ? "running" : "unstarted" };
        if (status.state === "uncertain") {
          return { id, launchId, state: status.state, outcome: "needs_reconcile", reason: status.reason ?? "the launch could not be verified" };
        }
        if (!status.ended) throw new Error(`could not confirm the previous agent exited (${status.state})`);
        if (!status.session && id !== "dispatcher") throw new Error("previous agent has no saved session");
        const next = reopen();
        return { id, launchId: next.id, previousLaunchId: launchId, state: "starting", launch: next, outcome: "restarted" };
      } catch (error) { return { id, launchId, state: "error", outcome: "error", error: (error as Error).message }; }
    });
  });

  // Launches are started and confirmed outside the lock, then observed until their
  // session opened: one that ended first (a session not resumed as recorded, a crashed adapter) failed.
  const command = prefix(project.root);
  for (const result of results.filter(({ launch, opening }) => launch && (opening || !launch.confirmed))) {
    try {
      if (result.opening) delete result.opening;
      else if (result.id === "coordinator") settle(project, result.launch);
      else if (result.id === "dispatcher") dispatcher.settle(project, result.launch);
      else threads.settle(project, { id: result.id, launch: result.launch } as ThreadRecord);
    } catch (error) {
      Object.assign(result, { state: "uncertain", outcome: "needs_reconcile", reason: (error as Error).message });
      continue;
    }
    try {
      const fresh = result.id === "coordinator" ? `${command} open ${project.slug} --fresh`
        : result.id === "dispatcher" ? `${command} dispatcher restart ${project.slug} --fresh`
        : `${command} thread restart ${project.slug} ${result.id} --fresh`;
      Object.assign(result, { state: runs.ready(project, result.launch!, { fresh, check: `${command} recover ${project.slug}` }).state });
    } catch (error) {
      // Still opening or unverifiable: unconfirmed, left running; ended: failed.
      Object.assign(result, (error as LaunchError).pending ? { state: (error as LaunchError).state ?? "starting", outcome: "needs_reconcile", reason: (error as LaunchError).message }
        : { state: "error", outcome: "error", error: (error as LaunchError).message });
    }
  }
  return results.map(({ launch, ...result }) => result);
}

export function prompt(project: Project, text: string, key?: string, options?: LaunchPromptOptions): void {
  return project.lock(() => {
    const record = project.coordinator();
    launches.requireExpected(record?.launch, options?.expectedLaunchId);
    if (!record) throw new Error("open the coordinator first");
    launches.queue(project, record.launch, text, key, options);
  });
}

export function stop(project: Project, { turn, expectedLaunchId }: { turn?: string; expectedLaunchId?: string } = {}): void {
  project.lock(() => {
    const launch = project.coordinator()?.launch;
    launches.requireExpected(launch, expectedLaunchId);
    launches.interrupt(project, launch, turn);
  });
}
