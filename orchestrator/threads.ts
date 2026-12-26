import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readlinkSync, renameSync, symlinkSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { REPO, git, host, now, readJson, readText, secondsSince, sha256, sh, slugify, writeAtomic, writeJson } from "./lib.ts";
import { agentAdapter, agentExecutable, namedProfile, profileSettings, requireAllowedProfile, type ProfileSettings } from "./config.ts";
import { prefix, Project, repoPath, resolveRepoPath, type RepoEntry } from "./project.ts";
import { brief as contextBrief } from "./context.ts";
import { reviewedPrLine, validPrUrl } from "./pr.ts";
import * as tasks from "./tasks.ts";
import * as launches from "./launches.ts";
import * as runs from "./runs.ts";
import * as queue from "./prompt-queue.ts";
import * as interactions from "./interactions.ts";
import * as worktree from "./working-copy.ts";
import { assertDirectory, file, homeReportPath, isDeferred, isOpen, list, load, metadata, pathExists } from "./thread-records.ts";
import * as inbox from "./inbox.ts";
import * as activity from "./activity.ts";
import { inside, worktreeDisposal } from "./git-disposal.ts";
import { lifecycleStdio } from "./lifecycle-lock.ts";
import { checkRetention, reclaimScratch, reclamation, scratchPath, worktreeResidue } from "./reclamation.ts";
import { problem } from "./reclamation/directory.ts";
import { assertAgentExited } from "./reclamation/launch.ts";
import { ROLES, threadRole } from "./thread-role.ts";
import type { Interaction } from "./interactions.ts";
import type { AfterRunClose, LaunchPromptOptions } from "./launches.ts";
import type { Delivery } from "./prompt-queue.ts";
import type { CleanupOutcome, FreshFrom, LaunchConfig, LaunchRecord, LiveState, RuntimeRecord, SessionConfig, ThreadKind, ThreadRecord, ThreadRole } from "./types.ts";

// launches.close() reports a launch that is still busy.
type CloseError = Error & { busy?: boolean };

// tp thread start: what a new thread is asked to do. A replayed request ID returns its thread.
export interface StartOptions {
  title?: string;
  task?: string;
  reviews?: string;
  role?: string;
  profile?: string;
  fromTask?: string;
  kind?: string;
  repo?: string;
  base?: string;
  requestId?: string;
  quiet?: boolean;
  interactive?: boolean;
}

// Settings tp thread restart applies, and whether it may end a running launch to apply them.
export interface RestartOptions {
  revoke?: boolean;
  profile?: string;
  role?: string;
  quiet?: boolean;
}

// tp thread defer: the research record of a thread set aside for a later recheck.
export interface DeferOptions {
  github?: string;
  base?: string;
  reproduction?: string;
}

// How tp interaction answer decides a request: CLI flags or a frontend's native ACP reply.
export interface AnswerFlags {
  option?: string;
  text?: string;
  reply?: Parameters<typeof interactions.fromReply>[1];
  expectedLaunchId?: string;
}

interface LaunchOptions {
  program?: string;
  agentSettings: ProfileSettings;
  resume?: string;
  original?: SessionConfig | null;
  fresh_from?: FreshFrom;
  previous?: LaunchRecord | null;
  restart?: boolean;
  reconfigure?: boolean;
}

interface ReopenOptions {
  fresh?: boolean;
  newRound?: boolean;
  revoke?: boolean;
  reconfigure?: boolean;
  afterRunClose?: AfterRunClose;
}

// A request found among the project's launches; `earlier` ones can no longer be answered.
interface FoundInteraction {
  thread?: string;
  launch?: LaunchRecord;
  earlier?: boolean;
  location: string;
  record: Interaction;
  launchState: () => string;
}

export { GROUPS, homeReportPath, isDeferred, isOpen, list, load, nextLines } from "./thread-records.ts";

// The Worker's current report while the thread is open, otherwise the archived copy.
export function reportText(project: Project, thread: ThreadRecord): string {
  let current = "";
  try { if (isOpen(thread) && thread.directory) current = readText(join(metadata(thread), "report.md")); } catch {}
  return current || readText(homeReportPath(project, thread.id));
}
const liveStates = ["starting", "working", "blocked", "idle"];

export function save(project: Project, thread: ThreadRecord, changes: Partial<ThreadRecord> = {}): ThreadRecord {
  const next: ThreadRecord = { ...thread, ...changes, updated: now() };
  writeJson(file(project, thread.id, "json"), next, true);
  return next;
}

function verify(thread: ThreadRecord): string {
  if (thread.working_copy) {
    if (thread.cwd !== thread.working_copy.path || thread.working_copy.owner !== thread.id) throw new Error("worktree record does not match its thread");
    worktree.verify(host, thread.working_copy);
  }
  assertDirectory(thread.cwd);
  if (!worktree.sameDirIdentity(thread.directory, worktree.dirIdentity(thread.cwd))) throw new Error(`thread directory changed: ${thread.cwd}`);
  return thread.cwd;
}

// Saves only what it recovers: the caller's record may carry a profile switch that is recorded
// with the new launch.
function prepare(project: Project, thread: ThreadRecord, repos: RepoEntry[]): ThreadRecord {
  const recover = (changes: Partial<ThreadRecord>): ThreadRecord => {
    save(project, load(project, thread.id), changes);
    return { ...thread, ...changes };
  };
  let copy = thread.working_copy;
  if (copy?.phase === "planned") {
    if (!pathExists(copy.path) && !worktree.hasGitBranch(copy.source, copy.branch)) {
      const result = worktree.create(host, copy);
      if (!result.ok && !pathExists(copy.path)) throw new Error(`could not create Git worktree: ${result.out}`);
    }
    const identity = worktree.recover(host, copy, repos);
    copy = { ...copy, phase: "ready", identity };
    thread = recover({ working_copy: copy, directory: worktree.dirIdentity(copy.path) });
  }
  if (thread.kind === "tab" && !thread.directory) {
    mkdirSync(thread.cwd, { recursive: true });
    assertDirectory(thread.cwd);
    thread = recover({ directory: worktree.dirIdentity(thread.cwd) });
  }
  verify(thread);
  if (copy) worktree.unlockCreation(host, copy);
  return thread;
}

const launchConfig = (project: Project, launch: LaunchRecord | null | undefined): LaunchConfig | null | undefined => launch && readJson<LaunchConfig>(join(launches.location(project, launch), "launch.json"));
export function writeBrief(project: Project, thread: ThreadRecord, restart = false): string {
  verify(thread);
  const metadataRoot = dirname(thread.thread_dir);
  const scratch = scratchPath(project, thread.id);
  const library = join(thread.thread_dir, "library");
  for (const directory of [project.agentPath(), project.agentPath("scratch"), dirname(scratch), scratch, metadataRoot, thread.thread_dir, library]) {
    if (!pathExists(directory)) mkdirSync(directory);
    assertDirectory(directory);
  }
  const brief = join(thread.thread_dir, "brief.md");
  const report = join(thread.thread_dir, "report.md");
  const task = thread.recheck ? [
    `Verify the reported behavior at project commit \`${thread.recheck.commit}\`. Use the submodule revisions recorded by that commit if the reproduction depends on them.`,
    `GitHub research record: ${thread.research!.github}`,
    `Originally reproduced at \`${thread.research!.baseline}\`. Read the existing report for prior results.`,
    "In this round's report, record the tested commit, what you ran, the evidence, and whether the problem is fixed, still reproducible, or inconclusive. Keep this round focused on verification.",
    `### Reproduction\n\n${thread.research!.reproduction}`,
  ].join("\n\n") : readText(file(project, thread.id, "task.md")).trim();
  writeAtomic(brief, [
    `# ${project.displayName()} · ${thread.id}`,
    `## Task\n\n${task}`,
    ...(restart && !thread.recheck ? ["Read the existing report and inspect the branch before continuing."] : []),
    [
      "## Thread workspace",
      "",
      `- Working directory \`${thread.cwd}\``,
      ...(thread.branch ? [`- Use \`${thread.branch}\` as the head of this thread's PR.`] : []),
      `- Report \`${report}\``,
      `- Library \`${library}\``,
      `- Scratch \`${scratch}\``,
      ...(thread.working_copy ? [`- Worktree retention \`${join(thread.thread_dir, "cleanup.json")}\``] : []),
      `- Project uploads (read-only input) \`${project.path("uploads")}\``,
      `- Progress \`${prefix(project.root)} report --thread ${project.slug}/${thread.id} --percent N --activity '…'\`. After writing the final report, run this command with \`--percent 100\`.`,
    ].join("\n"),
    `Follow the thread workflow in \`${join(REPO, "skill", "THREAD.md")}\` and the project instructions for threads in \`${project.path("PROJECT.md")}\`.`,
    ...(threadRole(thread) === "triager" ? [`Follow the Triager workflow in \`${join(REPO, "skill", "TRIAGER.md")}\`.`] : []),
    `Look up task-relevant facts through \`${project.recordPath("MEMORY.md")}\`.`,
  ].join("\n\n") + "\n", true);
  return brief;
}

// Records a launch intent that settle() starts outside the lock. Frontends attach
// their own views afterwards.
function startLaunch(project: Project, thread: ThreadRecord, { program, agentSettings, resume, original, fresh_from, previous, restart = false, reconfigure }: LaunchOptions): ThreadRecord {
  const record = (launch: LaunchRecord): void => { thread = save(project, thread, { launch, agent_settings: agentSettings }); };
  const brief = writeBrief(project, thread, restart);
  const { agent, ...options } = agentSettings;
  runs.dispatch(project, record, {
    binding: { thread: thread.id, request_id: thread.request_id ?? "", fingerprint: thread.fingerprint ?? "" },
    ...options,
    title: thread.id,
    prompt: thread.interactive
      ? `请阅读 ${JSON.stringify(brief)} 了解项目和测试环境。这是由用户手工驱动的会话，请等待用户发来任务。`
      : `Read ${JSON.stringify(brief)} and ${restart ? "continue" : "perform"} the task. Write your report to the specified location.`,
    cwd: thread.cwd, workingCopy: thread.working_copy, brief, resume, original, fresh_from, previous, profile: agent, program,
    ...(reconfigure && { reconfigure }),
    previousLocation: (previous && launches.location(project, previous)) as string | undefined,
    recheckCommit: thread.recheck?.commit,
    additionalDirectories: [thread.thread_dir, scratchPath(project, thread.id)].filter((directory) => directory !== thread.cwd),
  });
  return save(project, thread, { error: "" });
}

export function settle(project: Project, thread: ThreadRecord): ThreadRecord {
  // A replayed request for a resolved thread returns it as recorded.
  if (!isOpen(thread)) return thread;
  runs.settle(project, thread.launch, () => load(project, thread.id), (current, change) => save(project, current, {
    ...change, ...(change.launch && current.status === "starting" && { status: "open" }),
  }), thread.id);
  return thread.launch ? load(project, thread.id) : thread;
}

export function startChat(project: Project, options: Pick<StartOptions, "repo" | "title" | "profile" | "quiet">): ThreadRecord {
  const { settings, profiles } = project.read();
  const allowed = settings.thread_profiles;
  const triage = profiles.has("triage") && (!allowed.length || allowed.includes("triage"));
  const title = options.title ?? (options.repo ? `手工会话 · ${basename(resolveRepoPath(options.repo))}` : "手工会话");
  const task = [
    "本会话由用户手工驱动。读取项目上下文后等待用户指定任务，后续按用户指示处理。",
    `PR 就绪后，把地址交给用户。用户可以在启动 TP 的终端运行 \`${prefix(project.root)} submit-pr ${project.slug} PR_URL\` 交棒复审。`,
    "", contextBrief(project),
  ].join("\n");
  return start(project, { ...options, title, task, profile: options.profile ?? (triage ? "triage" : settings.thread_profile),
    role: "researcher", interactive: true, quiet: options.quiet ?? true, requestId: randomUUID() });
}

// A new thread's repository and directory are references other projects' cleanup reads.
export function start(project: Project, options: StartOptions): ThreadRecord {
  return settle(project, project.lock((): ThreadRecord => {
    if (project.status !== "active") throw new Error(`project is ${project.status}`);
    const { settings, profiles } = project.read();
    const title = options.title?.trim();
    let task = options.task?.trim();
    if (!title || !task) throw new Error("--title and a nonempty --task-file are required");
    if (options.reviews && !validPrUrl(options.reviews)) throw new Error("--reviews requires a GitHub pull request URL");
    if (options.role !== undefined && !ROLES.includes(options.role as ThreadRole)) throw new Error(`--role takes ${ROLES.join(", ")}`);
    let requested: string | null | undefined = options.profile;
    if (options.fromTask) {
      const taskList = readText(project.recordPath("TASKS.md"));
      const entry = tasks.find(taskList, options.fromTask);
      if (entry.owner.machine || tasks.isPerson(entry.owner, (name) => profiles.has(name))) throw new Error("the task owner is not a local agent profile");
      requested = tasks.launchFor(entry, requested).profile;
      task = tasks.delegated(taskList, options.fromTask, task);
    }
    const kind = options.kind ?? (options.repo ? "worktree" : "tab");
    if (!["worktree", "tab", "checkout"].includes(kind)) throw new Error("--kind takes worktree, tab or checkout");
    if (kind !== "tab" && !options.repo) throw new Error(`${kind} requires --repo`);
    if (options.base && kind !== "worktree") throw new Error("--base requires a Git worktree");
    const repo = options.repo ? repoPath(options.repo) : "";
    if (repo && !settings.repos.some((entry) => entry.path === repo)) {
      throw new Error(`add the repository to the project first with ${prefix(project.root)} set ${project.slug} repos.add PATH`);
    }
    const threads = list(project);
    let thread = options.requestId ? threads.find((item) => item.request_id === options.requestId) : undefined;
    const profile = requested ?? (thread ? thread.profile ?? "codex" : settings.thread_profile);
    const role = threadRole({ role: options.role, profile, reviews: options.reviews });
    const quiet = options.quiet ?? (role === "triager");
    const inputs: unknown[] = [title, task, kind, repo, options.base, options.reviews, options.fromTask];
    if (profile !== "codex") inputs.push(profile);
    if (options.role) inputs.push({ role: options.role });
    // Keep retries of earlier requests stable while distinguishing the Triager opt-out.
    if (options.quiet === true || (role === "triager" && options.quiet === false)) inputs.push({ quiet: options.quiet });
    if (options.interactive) inputs.push({ interactive: true });
    const fingerprint = sha256(JSON.stringify(inputs));
    if (!options.requestId) thread = threads.find((item) => isOpen(item) && item.fingerprint === fingerprint);
    if (thread && ((thread.profile ?? "codex") !== profile || (thread.fingerprint && thread.fingerprint !== fingerprint))) {
      throw new Error(`request ID already belongs to ${thread.id} with different inputs`);
    }
    // An unconfirmed launch is settled outside the lock.
    if (thread?.launch || thread?.status === "resolved" || (thread && isDeferred(thread))) return thread;
    requireAllowedProfile(settings, "thread", profile);
    const agentSettings = profileSettings(profiles, profile, thread?.agent_settings);
    const program = agentExecutable(agentSettings.agent);
    if (!thread) {
      // Launches whose state cannot be verified may still run, so they keep their slot.
      const running = threads.filter(isOpen).filter((item) => {
        if (isDeferred(item)) return false;
        const state = runs.live(project, item.launch).state;
        return ["starting", "working", "blocked", "uncertain"].includes(state) || item.status === "starting";
      });
      if (running.length >= settings.max_parallel_threads) throw new Error("project parallel thread limit reached");
      const sequence = Number(threads.at(-1)?.id.slice(2) ?? 0) + 1;
      const id = `t-${String(sequence).padStart(4, "0")}`;
      const branch = `tp-${project.slug}-${id}${slugify(title) ? `-${slugify(title)}` : ""}`;
      const origin = repo ? host.shell("git remote get-url origin", repo, undefined, 5000).stdout.trim() : "";
      const base = kind === "worktree" ? worktree.gitBaseline(host, repo, options.base ?? "HEAD") : "";
      const workingCopy = kind === "worktree" ? worktree.plan({ id, repo, branch }, base) : null;
      const cwd = workingCopy?.path ?? (kind === "checkout" ? repo : scratchPath(project, id));
      thread = {
        id, title, repo, origin, branch: workingCopy ? branch : "", base, status: "starting", kind: kind as ThreadKind,
        role, profile, agent_settings: agentSettings, cwd, thread_dir: project.agentPath("threads", id),
        quiet,
        ...(options.interactive && { interactive: true }),
        directory: kind === "checkout" ? worktree.dirIdentity(cwd) : "", working_copy: workingCopy, launch: null,
        created: now(), fingerprint, request_id: options.requestId ?? "", reviews: options.reviews ?? "",
      };
      writeAtomic(file(project, id, "task.md"), `${task}\n`, true);
      thread = save(project, thread);
    }
    try { return startLaunch(project, prepare(project, thread, settings.repos), { program, agentSettings }); }
    catch (error) {
      save(project, load(project, thread.id), { status: "failed", error: (error as Error).message });
      throw new Error(`${thread.id}: ${(error as Error).message}`, { cause: error });
    }
  }, { root: true }));
}

export function restart(project: Project, id: string, fresh?: boolean, options?: RestartOptions, afterRunClose?: AfterRunClose): ThreadRecord {
  return launched(project, project.lock(() => restartIntent(project, id, fresh, options, afterRunClose)));
}

// Starts a restarted launch outside the lock and waits for its session, so a session that could
// not be resumed (or an adapter that crashed) fails the restart with its reason.
function launched(project: Project, thread: ThreadRecord): ThreadRecord {
  thread = settle(project, thread);
  if (thread.launch) runs.ready(project, thread.launch, readyHints(project, thread.id));
  return thread;
}

const readyHints = (project: Project, id: string): { fresh: string; check: string } => ({
  fresh: `${prefix(project.root)} thread restart ${project.slug} ${id} --fresh`,
  check: `${prefix(project.root)} thread show ${project.slug} ${id}`,
});

// The locked part of a restart. The launch it records still needs settle().
export function restartIntent(project: Project, id: string, fresh?: boolean, options: RestartOptions = {}, afterRunClose?: AfterRunClose): ThreadRecord {
  const thread = load(project, id);
  if (isDeferred(thread)) throw new Error("use thread recheck --ref REF for a deferred thread");
  if (!isOpen(thread) || project.status !== "active") throw new Error("restart needs an open thread in an active project");
  const role = options.role as ThreadRole | undefined;
  if (role !== undefined && !ROLES.includes(role)) throw new Error(`--role takes ${ROLES.join(", ")}`);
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

function reopenLaunch(project: Project, thread: ThreadRecord, status: LiveState,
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

export function defer(project: Project, id: string, { github, base, reproduction }: DeferOptions = {}, afterRunClose?: AfterRunClose): ThreadRecord {
  return project.lock(() => {
    let thread = load(project, id);
    if (!isOpen(thread) || !thread.repo || thread.kind === "tab") throw new Error("defer needs an open thread with a Git worktree or checkout");
    const prior: NonNullable<ThreadRecord["research"]> = thread.research ?? {};
    const link = github?.trim() ?? prior.github;
    if (!link || !/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+(?:[/?#]\S*)?$/i.test(link)) {
      throw new Error("defer requires a GitHub repository, issue, or document URL via --github");
    }
    const steps = reproduction?.trim() ?? prior.reproduction;
    if (!steps) throw new Error("defer requires reproduction steps via --text or --text-file");
    if (Buffer.byteLength(steps) > 32 * 1024 || steps.includes("\0")) throw new Error("invalid reproduction steps");
    const baseline = base === undefined && prior.baseline ? prior.baseline : worktree.gitBaseline(host, thread.cwd, base ?? "HEAD");
    thread = sync(project, thread);
    if (!readText(homeReportPath(project, id)).trim()) throw new Error("write the research report before deferring the thread");
    thread = save(project, thread, { status: "deferred", research: { ...prior, github: link, baseline, reproduction: steps } });
    try {
      launches.close(project, thread.launch, { withAttachments: true }, afterRunClose);
      thread = captureReport(project, sync(project, thread));
      const result = save(project, thread, { recheck: undefined, acked_report_hash: thread.report_hash, error: "", sync_error: "" });
      const completions = inbox.unhandled(project).filter((item) => item.kind === "thread-completion" && item.subject === id);
      inbox.done(project, completions.map((item) => item.id));
      return result;
    } catch (error) {
      save(project, load(project, id), { error: (error as Error).message });
      throw error;
    }
  });
}

function checkoutRecheck(thread: ThreadRecord, commit: string): void {
  verify(thread);
  const head = worktree.gitBaseline(host, thread.cwd, "HEAD");
  if (git(thread.cwd, "--no-replace-objects", "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none")) {
    throw new Error("recheck needs a clean checkout; preserve local work before retrying");
  }
  if (head === commit) return;
  if (!thread.working_copy) throw new Error("move the shared checkout to the requested commit before rechecking");
  if (!git(thread.cwd, "--no-replace-objects", "for-each-ref", "--count=1", "--format=%(refname)", "--contains", head)) {
    throw new Error("preserve the current detached commit on a Git ref before rechecking");
  }
  git(thread.cwd, "--no-replace-objects", "switch", "--detach", "--no-overwrite-ignore", "--no-recurse-submodules", commit);
}

export async function recheck(project: Project, id: string, ref: string, fresh?: boolean, afterRunClose?: AfterRunClose): Promise<ThreadRecord> {
  const attempt = project.lock((): { thread: ThreadRecord; resuming?: boolean } => {
    let thread = load(project, id);
    if (!isOpen(thread) || !thread.research || project.status !== "active") throw new Error("recheck needs a deferred thread in an active project");
    const commit = worktree.gitBaseline(host, thread.repo, ref);
    const status = runs.live(project, thread.launch);
    if (!isDeferred(thread) && thread.recheck?.commit === commit && !fresh && liveStates.includes(status.state)) return { thread };
    // The same commit is rechecked again with --fresh, or after its launch failed (e.g. a resume error).
    if (!isDeferred(thread) && !(thread.recheck?.commit === commit && status.ended && (fresh || ["failed", "starting"].includes(thread.status) || status.state === "error"))) {
      throw new Error("defer the thread before starting another recheck");
    }
    if (thread.launch && !status.ended) throw new Error("could not confirm the previous agent stopped; retry thread defer");
    thread = captureReport(project, sync(project, thread));
    checkoutRecheck(thread, commit);
    writeJson(join(metadata(thread), "progress.json"), { percent: 0, activity: "Rechecking", at: now() });
    thread = save(project, thread, { status: "starting", recheck: { commit }, acked_report_hash: thread.report_hash });
    return { thread: reopenLaunch(project, thread, status, { fresh, newRound: true, afterRunClose }), resuming: !fresh && Boolean(status.session) };
  });
  attempt.thread = settle(project, attempt.thread);
  const hints = { ...readyHints(project, id), fresh: `${prefix(project.root)} thread recheck ${project.slug} ${id} --ref ${ref} --fresh` };
  try { runs.ready(project, attempt.thread.launch!, hints); }
  catch (error) {
    // Only a session the client no longer knows falls back to a new one; any other failure, or a
    // session still opening when the wait ends, is reported and never replaced.
    const runtime = readJson<RuntimeRecord>(join(launches.location(project, attempt.thread.launch!), "runtime.json"));
    if (!attempt.resuming || (error as { pending?: unknown }).pending || !(runtime?.ended && runtime.resume_failed)) throw error;
    const next = project.lock(() => {
      const current = load(project, id);
      return current.status === "open" && current.launch?.id === attempt.thread.launch!.id ? restartIntent(project, id, true, {}, afterRunClose) : undefined;
    });
    return next ? launched(project, next) : load(project, id);
  }
  return attempt.thread;
}

export function prompt(project: Project, id: string, text: string, key: string = randomUUID(), {
  steer = false, expectedLaunchId, prompt,
}: LaunchPromptOptions = {}): Delivery | null {
  return project.lock(() => {
    const thread = load(project, id);
    launches.requireExpected(thread.launch, expectedLaunchId);
    if (isDeferred(thread)) throw new Error("use thread recheck --ref REF for a deferred thread");
    if (!isOpen(thread)) throw new Error("thread is resolved");
    // A retried request returns its original delivery record, whatever the launch's state now.
    const location = thread.launch && launches.location(project, thread.launch);
    const prior = location && queue.delivery(location, key, text, { prompt });
    if (prior) return prior;
    const { state, turn, steering, stopping } = runs.live(project, thread.launch);
    if (!liveStates.includes(state)) throw new Error(`launch is ${state}; restart the thread`);
    if (stopping) throw queue.stoppingError(thread.launch!.id);
    if (steer && turn && steering === undefined) throw new Error("run thread restart after the active turn to enable steering");
    if (steer && turn && !steering) throw new Error("the ACP adapter does not support steering");
    if (prompt !== undefined) queue.validatePrompt(text, prompt);
    else if (!text.trim() || Buffer.byteLength(text) > 128 * 1024 || text.includes("\0")) throw new Error("invalid prompt");
    const taskFile = file(project, id, "task.md");
    const task = readText(taskFile);
    const marker = `<!-- follow-up ${sha256(key)} -->`;
    if (!task.split("\n").includes(marker)) {
      const followUp = text.trim() || "[ACP attachment]";
      writeAtomic(taskFile, `${task.trimEnd()}${task.includes("\n## Follow-ups\n") ? "" : "\n\n## Follow-ups"}\n\n${marker}\n\n${followUp}\n`, true);
    }
    launches.queue(project, thread.launch, text, key, { steer, prompt });
    return queue.delivery(location!, key);
  });
}

export function stop(project: Project, id: string, { turn, expectedLaunchId }: { turn?: string; expectedLaunchId?: string } = {}): void {
  project.lock(() => {
    const { launch } = load(project, id);
    launches.requireExpected(launch, expectedLaunchId);
    launches.interrupt(project, launch, turn);
  });
}

// Delivery records of the thread's current launch (carried across normal restarts), or one by request ID.
// A writable project records the settlement of crashed claims under the lock; a newer-format
// project only gets it projected in memory, so this query never changes its files.
export function deliveries(project: Project, thread: ThreadRecord, key?: string): Delivery[] | Delivery | null {
  const location = thread.launch && launches.location(project, thread.launch);
  if (!location) return key === undefined ? [] : null;
  const read = (write: boolean) => key === undefined ? queue.deliveries(location, { write }) : queue.delivery(location, key, undefined, { write });
  return project.writable ? project.lock(() => read(true)) : read(false);
}

// Finds a request among current project launches and earlier launches (no longer answerable).
function findInteraction(project: Project, id: string): FoundInteraction {
  if (!interactions.idPattern.test(id ?? "")) throw new Error("expected an interaction ID");
  const owners = [...list(project).filter(isOpen).map(({ id: thread, launch }) => ({ thread, launch })),
    { thread: "coordinator", launch: project.coordinator()?.launch },
    { thread: "dispatcher", launch: project.dispatcher()?.launch }].filter(({ launch }) => launch) as { thread: string; launch: LaunchRecord }[];
  for (const owner of owners) {
    const location = launches.location(project, owner.launch);
    const record = interactions.read(location, id);
    if (record) return { ...owner, location, record, launchState: () => runs.live(project, owner.launch).state };
  }
  const dir = project.path(".state", "runs");
  for (const launch of existsSync(dir) ? readdirSync(dir) : []) {
    const record = interactions.read(join(dir, launch), id);
    if (record) return { earlier: true, location: join(dir, launch), record, launchState: () => "replaced" };
  }
  throw new Error(`no interaction ${id} in project ${project.slug}`);
}

// A request and where it stands, including ones that can no longer be answered.
export function interaction(project: Project, id: string) {
  const { thread, record, launchState } = findInteraction(project, id);
  return { ...interactions.settle(record, launchState()), thread: thread ?? null };
}

// Answers a pending request of a current launch in a short commit under the project lock.
// The first decision wins and never
// changes; repeating it returns its result while it is in force. An answer to a cancelled, expired
// or other launch's request is refused, and so is a retry whose delivery cannot be confirmed.
// `flags` are the CLI's --option/--text, or `reply`: a frontend's native ACP reply.
export function answer(project: Project, id: string, flags: AnswerFlags) {
  if (!interactions.idPattern.test(id ?? "")) throw new Error("expected an interaction ID");
  return project.lock(() => {
    const found = findInteraction(project, id);
    if (found.earlier) throw new Error(`interaction ${id} belongs to an earlier launch and can no longer be answered`);
    launches.requireExpected(found.launch, flags.expectedLaunchId);
    const { location, thread } = found;
    let record = found.record;
    const decision = interactions.check(record, flags.reply ? interactions.fromReply(record, flags.reply) : interactions.fromFlags(record, flags));
    const launchState = found.launchState();
    if (record.state === "pending") {
      if (launchState !== "blocked") throw new Error(`interaction ${id} expired: its launch is ${launchState}`);
      interactions.decide(location, id, decision);
      record = interactions.read(location, id)!;
    }
    record = interactions.settle(record, launchState);
    const { outcome, reason } = record.decision!;
    if (outcome) throw new Error(`interaction ${id} was ${outcome}${reason ? ` (${reason})` : ""}; it can no longer be answered`);
    const chosen = interactions.describe(record.decision!);
    if (!interactions.same(record.decision!, decision)) throw new Error(`interaction ${id} was already answered with ${chosen}`);
    if (record.state === "failed") throw new Error(`interaction ${id} was answered with ${chosen} but it could not be sent (${record.delivery!.reason})`);
    if (record.state === "withdrawn") throw new Error(`interaction ${id} was answered with ${chosen} but withdrawn before it was sent (${record.delivery!.reason})`);
    if (record.state === "uncertain") throw new Error(`interaction ${id} was answered with ${chosen}; delivery is uncertain: ${record.reason}`);
    return { ...record, thread };
  });
}

export function progress(project: Project, id: string, percent: string | undefined, activity: string | undefined): void {
  if (!/^\d{1,3}$/.test(percent ?? "") || Number(percent) > 100 || !activity?.trim() || activity.length > 160) {
    throw new Error("report needs --percent 0..100 and --activity");
  }
  // Workers report without the project lock, so check the format here.
  project.assertWritable();
  const thread = load(project, id);
  if (!isOpen(thread)) throw new Error("thread is resolved");
  verify(thread);
  writeJson(join(metadata(thread), "progress.json"), { percent: Number(percent), activity: activity.trim(), at: now() });
}

export function addNext(project: Project, id: string, line: string): void {
  project.lock(() => {
    load(project, id);
    if (!line.trim() || /[\r\n]/.test(line)) throw new Error("add one Next action at a time");
    const path = file(project, id, "next.md");
    writeAtomic(path, `${readText(path)}${line.trim()}\n`);
  });
}

function libraryArchivePath(project: Project, thread: ThreadRecord): string {
  const library = project.path("library");
  assertDirectory(library);
  const role = threadRole(thread);
  const review = role === "reviewer" || reviewedPrLine(readText(homeReportPath(project, thread.id))).url;
  const category = role === "triager" ? "Triage" : review ? "Review" : role === "researcher" ? "Research" : "Work";
  const directory = join(library, category);
  if (!pathExists(directory)) mkdirSync(directory);
  assertDirectory(directory);
  return join(directory, thread.id);
}

function moveLegacyArchive(project: Project, thread: ThreadRecord): string | undefined {
  const legacy = project.path("library", thread.id);
  const pending = project.path("library", `.${thread.id}.archive-link`);
  const entry = pathExists(legacy);
  const staged = pathExists(pending);
  if (!entry?.isDirectory() && !staged) return;

  const target = libraryArchivePath(project, thread);
  const link = relative(dirname(legacy), target);
  if (staged && (!staged.isSymbolicLink() || readlinkSync(pending) !== link)) {
    throw new Error(`pending Library link does not match destination: ${pending}`);
  }
  if (entry) {
    assertDirectory(legacy);
    if (pathExists(target)) throw new Error(`Library archive already exists: ${target}`);
    if (!staged) symlinkSync(link, pending, "dir");
    renameSync(legacy, target);
  }
  assertDirectory(target);
  renameSync(pending, legacy);
  return target;
}

export function organizeLibrary(project: Project): string[] {
  return project.lock(() => {
    const moved: string[] = [];
    for (const thread of list(project)) {
      const target = moveLegacyArchive(project, thread);
      if (target) moved.push(relative(project.dir, target));
    }
    return moved;
  });
}

// A managed worktree whose directory and Git registration are both confirmed absent. Anything
// else, including a different entry at its path, still has to pass verify().
function worktreeGone(thread: ThreadRecord): boolean {
  const copy = thread.working_copy;
  return copy?.phase === "ready" && thread.cwd === copy.path && copy.owner === thread.id
    && worktreeDisposal({ action: "check-resolved", w: copy, dependencies: [] }, { stdio: lifecycleStdio() }).gone === true;
}

// Project-managed thread_dir (<project>/agent/threads/<id>) lives outside thread.cwd, so
// resolving can archive from it even when thread.cwd is orphaned or unverifiable.
function managedThreadDir(project: Project, thread: ThreadRecord): boolean {
  if (!thread.thread_dir || thread.thread_dir !== project.agentPath("threads", thread.id)) return false;
  if (thread.cwd && inside(thread.thread_dir, thread.cwd) && !inside(project.dir, thread.cwd)) return false;
  for (const dir of [project.dir, project.agentPath(), project.agentPath("threads"), thread.thread_dir]) {
    assertDirectory(dir);
  }
  return true;
}

// `resolving` archives from thread_dir even after the managed worktree is gone or orphaned.
export function sync(project: Project, thread: ThreadRecord, final = false, resolving = false): ThreadRecord {
  if (!thread.directory) return thread;
  if (!(resolving && (managedThreadDir(project, thread) || worktreeGone(thread)))) verify(thread);
  const location = metadata(thread);
  const report = join(location, "report.md");
  if (pathExists(report)?.isFile()) {
    const text = readText(report);
    const hash = sha256(text);
    if (hash !== thread.report_hash || !pathExists(homeReportPath(project, thread.id))) {
      writeAtomic(homeReportPath(project, thread.id), text, true);
      thread = save(project, thread, { report_hash: hash, last_report_change: now() });
    }
  } else if (final && pathExists(report)) throw new Error("report is not a regular file");
  if (final) {
    const library = join(location, "library");
    assertDirectory(library);
    const size = sh(["du", "-sk", library], undefined, undefined, { timeout: 5000 });
    if (!size.ok || !(Number(size.stdout.split(/\s+/)[0]) <= 50 * 1024)) throw new Error("library cannot be archived within 50 MiB");
    const unsupported = sh(["find", library, "!", "-type", "d", "!", "-type", "f", "-print", "-quit"], undefined, undefined, { timeout: 5000 });
    if (!unsupported.ok || unsupported.stdout) throw new Error("library contains a symlink or a non-regular file");
    const target = moveLegacyArchive(project, thread) ?? libraryArchivePath(project, thread);
    if (!pathExists(target)) mkdirSync(target);
    assertDirectory(target);
    const result = sh(["rsync", "-rt", "--", `${library}/`, `${target}/`], undefined, undefined, { timeout: 15_000 });
    if (!result.ok) throw new Error(`library copy failed: ${result.out}`);
  }
  return thread;
}

export function captureReport(project: Project, thread: ThreadRecord): ThreadRecord {
  if (!thread.report_hash || thread.activity_report_hash === thread.report_hash) return thread;
  const text = readText(homeReportPath(project, thread.id));
  if (!text || sha256(text) !== thread.report_hash) return thread;
  const commit = thread.recheck?.commit ?? thread.research?.last_checked ?? thread.research?.baseline;
  activity.capture(project, thread.id, thread.report_hash, text, thread.last_report_change || thread.archived_at, commit);
  return save(project, thread, {
    activity_report_hash: thread.report_hash,
    ...(commit && { research: { ...thread.research, last_checked: commit } }),
  });
}

function checkClosed(project: Project, thread: ThreadRecord): void {
  if (isOpen(thread)) throw new Error("the thread is open; resolve the thread before cleanup");
  if (!thread.archived_at) throw new Error("report and library archival is unconfirmed");
  if (thread.launch) assertAgentExited(project, thread.launch);
}

// All resources share the closure and retention gates; each reports failures independently.
function once(check: () => void): () => void {
  let result: { error?: string } | undefined;
  return () => {
    if (!result) {
      try { check(); result = {}; }
      catch (error) { result = { error: problem(error) }; }
    }
    if (result.error) throw new Error(result.error);
  };
}

interface CleanupOptions {
  ignoreKeep?: boolean;
  inventory?: ReturnType<typeof reclamation>;
}

export function cleanup(project: Project, id: string, preview = false, { ignoreKeep, inventory }: CleanupOptions = {}): CleanupOutcome {
  return project.lock(() => {
    const thread = load(project, id);
    if (isOpen(thread) && !preview) throw new Error("resolve the thread before cleanup");
    const safety = inventory ?? reclamation(project);
    const present = inventory && worktreeResidue(thread);
    const closed = once(() => checkClosed(project, thread));
    const authorize = once(() => {
      closed();
      checkRetention(thread, ignoreKeep);
    });

    const { scratch: _scratch, ...previousWorktree } = thread.cleanup ?? {};
    let outcome: CleanupOutcome = Object.keys(previousWorktree).length ? previousWorktree : { retained: true, reason: "no managed Git worktree" };
    const copy = thread.working_copy;
    if (copy && !outcome.gone) {
      try {
        closed();
        if (copy.phase !== "ready") throw new Error("Git worktree registration is unconfirmed");
        const stdio = lifecycleStdio();
        outcome = worktreeDisposal({ action: "check-resolved", w: copy, dependencies: [] }, { stdio });
        if (!outcome.gone && !outcome.blocked) {
          verify(thread);
          authorize();
          outcome = worktreeDisposal({ action: preview ? "preview-resolved" : "remove-resolved", w: copy,
            dependencies: safety.worktreeDependencies(id), estimate: Boolean(inventory) }, { stdio });
        }
      } catch (error) { outcome = { blocked: problem(error) }; }
    }
    outcome.scratch = reclaimScratch(project, id, preview, (path) => {
      authorize();
      safety.checkDirectoryReferences(path);
    });

    const { scratch } = outcome;
    const residual = present || scratch.bytes !== undefined || scratch.error || scratch.blocked;
    if (!preview && (!inventory || residual)) {
      if (JSON.stringify(outcome) !== JSON.stringify(thread.cleanup)) save(project, thread, { cleanup: outcome });
      const reasons = new Set([outcome.blocked ?? outcome.error, scratch.blocked ?? scratch.error]);
      for (const reason of reasons) if (reason) inbox.write(project, "cleanup", id, "resource blocked", `${id}: ${reason}`, "", `cleanup:${reason}`);
    }
    return outcome;
  }, { root: true, readOnly: preview });
}

// The locked part of resolve. Callers that hold the project lock clean up after releasing it.
export function markResolved(project: Project, id: string, reason = "manual", afterRunClose?: AfterRunClose): ThreadRecord {
  return project.lock(() => {
    let thread = load(project, id);
    if (isOpen(thread)) {
      if (thread.directory) thread = sync(project, thread, false, true);
      launches.close(project, thread.launch, { withAttachments: true }, afterRunClose);
      if (thread.directory) thread = sync(project, thread, true, true);
      thread = captureReport(project, thread);
      thread = save(project, thread, { status: "resolved", archived_at: now(), resolved_reason: reason });
    } else if (thread.launch) {
      // Explicit resolve can retry view cleanup after archival, including when an endpoint was offline.
      afterRunClose?.(project, thread.launch, { withAttachments: true });
    }
    inbox.archivePassive(project, id);
    if (thread.quiet !== true && thread.resolved_reason !== "manual") {
      inbox.write(project, "thread-state", id, "resolved", `${id} ${thread.title} was resolved (${thread.resolved_reason})`,
        "", `resolved:${id}`);
    }
    return thread;
  });
}

export function resolveThread(project: Project, id: string, reason = "manual", afterRunClose?: AfterRunClose): ThreadRecord {
  markResolved(project, id, reason, afterRunClose);
  cleanup(project, id);
  return load(project, id);
}

export function idleFor(thread: ThreadRecord, at?: number): number {
  const since = [thread.last_state_change, thread.last_report_change, thread.created].filter(Boolean).sort().at(-1);
  return secondsSince(since, at);
}
