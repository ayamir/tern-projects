import { lstatSync, realpathSync } from "node:fs";
import { namedProfile, profileSettings } from "../core/config.ts";
import { agentAdapter, agentExecutable } from "./adapters/index.ts";
import { quote } from "../core/lib.ts";
import { promptFile } from "../core/roles.ts";
import * as launches from "./launches.ts";
import { INSTRUCTIONS_FILE, prefix } from "../core/project.ts";
import * as runs from "./runs.ts";
import { deliveries } from "./prompt-queue.ts";
import type { AfterRunClose, LaunchPromptOptions } from "./launches.ts";
import type { Project } from "../core/project.ts";
import type { ProjectSettings } from "../core/settings.ts";
import type { DispatcherRecord, LaunchRecord, LiveState } from "../core/types.ts";

const active = new Set(["starting", "idle", "working", "blocked"]);

export type Status = LiveState & { enabled: boolean; profile: string; ended: boolean; launch: LaunchRecord | null };

interface StartOptions {
  fresh?: boolean;
  profile?: string;
  restart?: boolean;
  ifEnabled?: boolean;
  autoRefresh?: boolean;
  afterRunClose?: AfterRunClose;
}

const defaultProfile = (settings: ProjectSettings): string => settings.dispatcher_profile || settings.coordinator_profile;

function describe(project: Project, record: DispatcherRecord | null, live = launches.live(project, record?.launch)): Status {
  return {
    ...live,
    enabled: record?.enabled ?? false,
    profile: record?.profile ?? defaultProfile(project.read().settings),
    ended: live.ended ?? false,
    launch: record?.launch ?? null,
  };
}

export const status = (project: Project): Status => describe(project, project.dispatcher());

export function start(project: Project, options: StartOptions = {}): Status {
  const launch = project.lock(() => startIntent(project, options));
  settle(project, launch);
  const command = `${prefix(project.root)} dispatcher`;
  const action = options.restart ? "restart" : "start";
  const live = runs.ready(project, launch, { fresh: `${command} ${action} ${project.slug} --fresh`, check: `${command} status ${project.slug}` });
  const record = project.dispatcher();
  if (!record?.enabled || record.launch?.id !== launch.id) throw new Error("dispatcher launch changed before it was ready");
  return describe(project, record, live);
}

// Persist the intent under the project lock, then start or confirm its runner outside it.
export function startIntent(project: Project, { fresh, profile: requested, restart, ifEnabled, autoRefresh, afterRunClose }: StartOptions = {}): LaunchRecord {
  if (project.status === "archived") throw new Error("project is archived");
  const record = project.dispatcher();
  if (ifEnabled && !record?.enabled) throw new Error("dispatcher is disabled");
  const previous = record?.launch;
  const { settings, profiles } = project.read();
  const profile = namedProfile(profiles, requested ?? record?.profile ?? defaultProfile(settings)).name;
  const resume = !fresh && profile === record?.profile;
  const live = runs.live(project, previous);
  if (!restart && record?.enabled && previous && resume && active.has(live.state) && !live.stopping) return previous;
  if (previous && !live.ended && (live.state !== "idle" || live.stopping)) {
    throw new Error(`dispatcher launch ${previous.id} is ${live.state}${live.reason ? ` (${live.reason})` : ""}; confirm it is idle or ended before retrying`);
  }

  const agentSettings = profileSettings(profiles, profile, resume ? record?.agent_settings : undefined);
  const { agent, ...options } = agentSettings;
  const program = agentExecutable(agent);
  agentAdapter(agent, program, options.mode);
  const cwd = realpathSync(project.dir);
  if (cwd !== project.dir || !lstatSync(cwd).isDirectory()) throw new Error("project directory changed");
  launches.close(project, previous, { ifIdle: live.state === "idle" }, afterRunClose);
  const saved = live.state === "idle" ? runs.live(project, previous) : live;
  const command = prefix(project.root);
  return runs.dispatch(project, (launch) => project.setDispatcher({ enabled: true, profile, launch, agent_settings: agentSettings, ...(autoRefresh && { refresh_pending: true }) }), {
    ...options,
    title: `${project.displayName(settings)} · dispatcher`, cwd, profile: agent, profile_name: profile, program,
    binding: { dispatcher: project.slug },
    resume: resume ? saved.session : undefined,
    original: resume ? saved.session_config : undefined,
    fresh_from: !resume && previous ? { launch: previous.id, session: saved.session } : undefined,
    previousLocation: resume && previous ? launches.location(project, previous) : undefined,
    // A stop hands undelivered Inbox items back to the ticker, which may already have rerouted them.
    keepQueuedPrompt: record?.enabled === false ? ({ key }) => !key?.startsWith("inbox:") : undefined,
    prompt: `You are the project dispatcher. Read ${quote(promptFile("dispatcher"))} and ${quote(project.path(INSTRUCTIONS_FILE))}. Run ${command} context ${project.slug} --active and follow the dispatcher role.`,
  });
}

export function refreshIntent(project: Project, limit: number, hasBacklog: boolean): LaunchRecord | undefined {
  const record = project.dispatcher(), launch = record?.launch;
  if (!record?.enabled || !launch) return;
  if (record.refresh_pending) return launch;
  if (!limit || hasBacklog) return;
  const live = runs.live(project, launch);
  if (live.state !== "idle" || live.stopping) return;
  // Receipts carried on resume count toward the same session. A fresh launch starts without them.
  const turns = deliveries(launches.location(project, launch), { write: false }).filter(({ key, completed }) => key !== "launch" && completed);
  if (turns.length >= limit) return startIntent(project, { fresh: true, restart: true, ifEnabled: true, autoRefresh: true });
}

export function settle(project: Project, launch: LaunchRecord | null | undefined): void {
  runs.settle(project, launch, () => project.dispatcher(), (record, change) => {
    if (change.launch) {
      const { refresh_pending, ...current } = record;
      project.setDispatcher({ ...current, launch: change.launch });
    }
  }, "dispatcher");
}

export function stop(project: Project, afterRunClose?: AfterRunClose): Status {
  const record = project.lock(() => {
    const current = project.dispatcher();
    if (!current?.enabled) return current;
    launches.close(project, current.launch, {}, afterRunClose);
    const disabled = { ...current, enabled: false };
    project.setDispatcher(disabled);
    return disabled;
  });
  return describe(project, record);
}

export function prompt(project: Project, text: string, key?: string, options?: LaunchPromptOptions): void {
  project.lock(() => {
    const record = project.dispatcher();
    launches.requireExpected(record?.launch, options?.expectedLaunchId);
    if (!record?.enabled || !record.launch) throw new Error(`start the dispatcher with tp dispatcher start ${project.slug}`);
    launches.queue(project, record.launch, text, key, options);
  });
}
