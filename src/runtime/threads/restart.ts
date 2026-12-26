// tp thread restart: the same thread on a resumed or new session.
import { namedProfile, profileSettings, requireAllowedProfile, type ProfileSettings } from "../../core/config.ts";
import { agentAdapter, agentExecutable } from "../adapters/index.ts";
import { prefix, Project } from "../../core/project.ts";
import * as launches from "../launches.ts";
import * as runs from "../runs.ts";
import { isDeferred, isOpen, load } from "../../core/thread.ts";
import { THREAD_ROLES, isThreadRole, threadRole } from "../../core/roles.ts";
import type { AfterRunClose } from "../launches.ts";
import type { LaunchConfig, LiveState, ThreadRecord, ThreadRole } from "../../core/types.ts";
import { launched, prepare, startLaunch } from "./launch.ts";
import { launchConfig, liveStates, rework, save } from "./record.ts";

// launches.close() reports a launch that is still busy.
type CloseError = Error & { busy?: boolean };

// Settings tp thread restart applies, and whether it may end a running launch to apply them.
export interface RestartOptions {
  revoke?: boolean;
  profile?: string;
  role?: string;
  quiet?: boolean;
}

interface ReopenOptions {
  fresh?: boolean;
  newRound?: boolean;
  revoke?: boolean;
  reconfigure?: boolean;
  afterRunClose?: AfterRunClose;
}

export function restart(project: Project, id: string, fresh?: boolean, options?: RestartOptions, afterRunClose?: AfterRunClose): ThreadRecord {
  return launched(project, project.lock(() => {
    const before = load(project, id).launch?.id;
    const thread = restartIntent(project, id, fresh, options, afterRunClose);
    return before && thread.launch?.id !== before ? rework(project, thread, "restart") : thread;
  }));
}

// The locked part of a restart. The launch it records still needs settle().
export function restartIntent(project: Project, id: string, fresh?: boolean, options: RestartOptions = {}, afterRunClose?: AfterRunClose): ThreadRecord {
  const thread = load(project, id);
  if (isDeferred(thread)) throw new Error("use thread recheck --ref REF for a deferred thread");
  if (!isOpen(thread) || project.status !== "active") throw new Error("restart needs an open thread in an active project");
  const role = options.role as ThreadRole | undefined;
  if (role !== undefined && !isThreadRole(role)) throw new Error(`--role takes ${THREAD_ROLES.join(", ")}`);
  const updated = { ...thread, ...(options.quiet !== undefined && { quiet: options.quiet }) };
  const ran = launchConfig(project, thread.launch);
  // Profile and role changes are recorded with the new launch and its brief.
  const profiled = options.profile === undefined ? updated : switchProfile(project, updated, ran, options.profile, fresh);
  const profileChange = profiled !== updated;
  const roleChange = role !== undefined && role !== thread.role;
  const target = roleChange ? { ...profiled, role } : profiled;
  const retryConfiguration = `${profileChange ? ` --profile ${target.profile}` : ""}${roleChange ? ` --role ${role}` : ""}`;
  const status = runs.live(project, thread.launch);
  const change = Boolean(fresh || profileChange || roleChange);
  if (change && ["starting", "working", "blocked"].includes(status.state) && options.revoke !== true) {
    throw new Error(`launch ${thread.launch!.id} is ${status.state}; wait for its turn to finish or run ${prefix(project.root)} thread stop ${project.slug} ${id}, `
      + `then retry${fresh ? " --fresh" : ""}${retryConfiguration}, or add --revoke to end the launch now`);
  }
  const revoke = change && options.revoke === true;
  const mode = thread.agent_settings?.mode;
  // Without a change, an idle launch is replaced only to pick up a runner capability or mode it lacks.
  const replace = revoke || (status.state === "idle" && (change || status.steering === undefined || (mode !== undefined && status.startup_mode !== mode)));
  if (liveStates.includes(status.state) && !replace) return updated.quiet !== thread.quiet ? save(project, updated) : thread;
  if (status.state === "uncertain" || (thread.launch && !status.ended && !replace)) {
    // It may still be running: starting another session now could leave two Workers on one thread.
    throw new Error(`could not confirm launch ${thread.launch!.id} stopped (${status.state}${status.reason ? `: ${status.reason}` : ""}); `
      + `no new session was started. Check it, then run ${prefix(project.root)} recover ${project.slug}`);
  }
  if (!fresh && status.ended && !status.session) {
    throw new Error(`launch ${thread.launch!.id} has no saved session to resume; run ${prefix(project.root)} thread restart ${project.slug} ${id} --fresh`
      + `${retryConfiguration} to open a new one`);
  }
  // A switch whose launch never opened its session (a failed resume) is still due on the next one.
  const reconfigure = profileChange || (ran?.reconfigure === true && !status.opened);
  return reopenLaunch(project, target, status, { fresh, revoke, reconfigure, afterRunClose });
}

// The thread with the profile --profile names, or the same record when that changes nothing. A
// resumed session stays with the client and routing its launch (`ran`) used, so switching either,
// or a launch that recorded neither, needs --fresh. The role is kept as recorded: a thread without
// one would otherwise infer it from the new profile.
function switchProfile(project: Project, thread: ThreadRecord, ran: LaunchConfig | null | undefined, name: string, fresh?: boolean): ThreadRecord {
  if (!name.trim()) throw new Error("--profile requires a profile name");
  const { settings, profiles } = project.read();
  namedProfile(profiles, name);
  requireAllowedProfile(settings, "thread", name);
  const agentSettings = profileSettings(profiles, name);
  if (name === (thread.profile ?? "codex") && JSON.stringify(agentSettings) === JSON.stringify(thread.agent_settings)) return thread;
  const client = (settings: { agent?: string; native?: boolean }) => `${settings.agent}${settings.native ? " (native)" : ""}`;
  const current = ran?.profile ? { agent: ran.profile, native: ran.native } : thread.agent_settings;
  if (!fresh && thread.launch && (!current || client(current) !== client(agentSettings))) {
    throw new Error(`profile ${name} runs ${client(agentSettings)} and cannot resume this thread's ${current ? client(current) : "unrecorded client's"} session; `
      + `run ${prefix(project.root)} thread restart ${project.slug} ${thread.id} --profile ${name} --fresh to open a new one`);
  }
  return { ...thread, profile: name, agent_settings: agentSettings, role: threadRole(thread) };
}

// The agent settings a restart launches with: --fresh takes the profile's current ones.
function launchSettings(project: Project, thread: ThreadRecord, fresh?: boolean): ProfileSettings {
  const profile = thread.profile ?? "codex";
  const { profiles } = project.read();
  const stored = fresh && !thread.recheck && profiles.has(profile) ? undefined : thread.agent_settings;
  return profileSettings(profiles, profile, stored);
}

export function reopenLaunch(project: Project, thread: ThreadRecord, status: LiveState,
  { fresh, newRound = false, revoke = false, reconfigure = false, afterRunClose }: ReopenOptions): ThreadRecord {
  let launching = false;
  try {
    const { settings } = project.read();
    requireAllowedProfile(settings, "thread", thread.profile ?? "codex");
    const agentSettings = launchSettings(project, thread, fresh);
    const program = agentExecutable(agentSettings.agent);
    agentAdapter(agentSettings.agent, program, agentSettings.mode);
    if (thread.launch) {
      // An idle launch is ended only if its runner still finds itself idle; --revoke ends it regardless.
      try { launches.close(project, thread.launch, { ifIdle: status.state === "idle" && !revoke }, afterRunClose); }
      catch (error) {
        // The retry repeats what this request would have recorded with the new launch.
        const saved = load(project, thread.id);
        const retry = `${fresh ? " --fresh" : ""}${reconfigure ? ` --profile ${thread.profile}` : ""}`
          + `${thread.role && thread.role !== saved.role ? ` --role ${thread.role}` : ""}`
          + `${thread.quiet !== saved.quiet ? thread.quiet ? " --quiet" : " --no-quiet" : ""}`;
        if (!(error as CloseError).busy) throw error;
        throw new Error(`${(error as Error).message}. Wait for its turn to finish or run ${prefix(project.root)} thread stop ${project.slug} ${thread.id}, `
          + `then retry thread restart${retry}, or add --revoke to end the launch now`);
      }
    }
    launching = true;
    return startLaunch(project, prepare(project, thread, settings.repos), {
      program, agentSettings, restart: true, resume: fresh ? undefined : status.session,
      original: fresh ? undefined : status.session_config,
      // A resumed session takes the switched profile's model, thinking setting and mode.
      reconfigure: reconfigure && !fresh,
      // A new session replacing an earlier one keeps where it came from.
      // A launch that never opened a session passes on the source it was opened from.
      fresh_from: !thread.launch || (!fresh && status.session) ? undefined
        : status.session || !thread.launch.fresh_from ? (fresh ? { launch: thread.launch.id, session: status.session } : undefined)
          : thread.launch.fresh_from,
      previous: fresh || newRound ? undefined : thread.launch,
    });
  } catch (error) {
    if (newRound || launching) {
      save(project, load(project, thread.id), { status: "failed", error: (error as Error).message });
    }
    throw error;
  }
}
