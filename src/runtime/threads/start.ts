// tp thread start and tp chat: a new thread.
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import { host, now, readText, slugify, writeAtomic, sha256 } from "../../core/lib.ts";
import { profileSettings, requireAllowedProfile } from "../../core/config.ts";
import { agentExecutable } from "../adapters/index.ts";
import { prefix, Project, repoPath, resolveRepoPath } from "../../core/project.ts";
import { brief as contextBrief } from "../../core/context.ts";
import { validPrUrl } from "../../core/pr.ts";
import * as tasks from "../../core/tasks.ts";
import * as runs from "../runs.ts";
import * as worktree from "../../core/worktree.ts";
import { file, isDeferred, isOpen, list, load } from "../../core/thread.ts";
import { scratchPath } from "../../core/reclamation.ts";
import { record } from "../../core/ledger.ts";
import { THREAD_ROLES, isThreadRole, roleOf, threadRole } from "../../core/roles.ts";
import { findStage, load as loadTrack, parseStageRef } from "../../core/track.ts";
import type { ThreadKind, ThreadRecord } from "../../core/types.ts";
import { requireStageStart, updateStage } from "../ticker/track-stages.ts";
import { prepare, settle, startLaunch } from "./launch.ts";
import { save } from "./record.ts";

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
  stage?: string;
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
export function start(project: Project, input: StartOptions): ThreadRecord {
  return settle(project, project.lock((): ThreadRecord => {
    if (project.status !== "active") throw new Error(`project is ${project.status}`);
    let options = input;
    if (input.stage !== undefined) {
      const { id, batchId, stageId } = parseStageRef(input.stage);
      const { stage } = findStage(loadTrack(project, id), batchId, stageId);
      options = { ...input, title: input.title ?? stage.title, profile: input.profile ?? stage.profile, role: input.role ?? stage.role,
        repo: input.repo ?? stage.repo, task: input.task ?? (stage.taskFile ? readFileSync(resolve(project.dir, stage.taskFile), "utf8") : stage.prompt) };
    }
    const { settings, profiles } = project.read();
    const title = options.title?.trim();
    let task = options.task?.trim();
    if (!title || !task) throw new Error("--title and a nonempty --task-file are required");
    if (options.reviews && !validPrUrl(options.reviews)) throw new Error("--reviews requires a GitHub pull request URL");
    if (options.role !== undefined && !isThreadRole(options.role)) throw new Error(`--role takes ${THREAD_ROLES.join(", ")}`);
    let requested: string | null | undefined = options.profile;
    if (options.fromTask) {
      const taskList = readText(project.path("TASKS.md"));
      const entry = tasks.find(taskList, options.fromTask);
      if (entry.owner.machine || tasks.isPerson(entry.owner, (name) => profiles.has(name))) throw new Error("the task owner is not a local agent profile");
      requested = tasks.launchFor(entry, requested).profile;
      task = tasks.delegated(taskList, options.fromTask, task);
    }
    const threads = list(project);
    let thread = options.requestId ? threads.find((item) => item.request_id === options.requestId) : undefined;
    const profile = requested ?? (thread ? thread.profile ?? "codex" : settings.thread_profile);
    const role = threadRole({ role: options.role, profile, reviews: options.reviews });
    const { workspace, quiet: quietRole } = roleOf(role);
    const kind = options.kind ?? (options.repo && (options.base || workspace !== "empty") ? "worktree" : "tab");
    if (!["worktree", "tab", "checkout"].includes(kind)) throw new Error("--kind takes worktree, tab or checkout");
    if (kind !== "tab" && !options.repo) throw new Error(`${kind} requires --repo`);
    if (options.base && kind !== "worktree") throw new Error("--base requires a Git worktree");
    const repo = options.repo ? repoPath(options.repo) : "";
    const registered = settings.repos.find((entry) => entry.path === repo);
    if (repo && !registered) {
      throw new Error(`add the repository to the project first with ${prefix(project.root)} set ${project.slug} repos.add PATH`);
    }
    const quiet = options.quiet ?? quietRole;
    const inputs: unknown[] = [title, task, kind, repo, options.base, options.reviews, options.fromTask];
    if (profile !== "codex") inputs.push(profile);
    if (options.role) inputs.push({ role: options.role });
    // Keep retries of earlier requests stable while distinguishing the opt-out of a quiet role.
    if (options.quiet === true || (quietRole && options.quiet === false)) inputs.push({ quiet: options.quiet });
    if (options.interactive) inputs.push({ interactive: true });
    if (options.stage) inputs.push({ stage: options.stage });
    const fingerprint = sha256(JSON.stringify(inputs));
    if (!options.requestId) thread = threads.find((item) => isOpen(item) && item.fingerprint === fingerprint);
    if (thread && ((thread.profile ?? "codex") !== profile || (thread.fingerprint && thread.fingerprint !== fingerprint))) {
      throw new Error(`request ID already belongs to ${thread.id} with different inputs`);
    }
    if (options.stage) requireStageStart(project, options.stage, thread);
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
      const slug = slugify(title);
      const owner = settings.branch_owner ? `${settings.branch_owner}-` : "";
      const branch = `tp-${owner}${project.slug}-${id}${slug ? `-${slug}` : ""}`;
      const origin = repo ? host.shell("git remote get-url origin", repo, undefined, 5000).stdout.trim() : "";
      const base = kind === "worktree" ? worktree.gitBaseline(host, repo, options.base ?? registered?.default_branch ?? "HEAD") : "";
      const workingCopy = kind === "worktree" ? worktree.plan({ id, repo, branch, root: settings.worktree_root && realpathSync(resolveRepoPath(settings.worktree_root)) }, base) : null;
      const cwd = workingCopy?.path ?? (kind === "checkout" ? repo : scratchPath(project, id));
      thread = {
        id, title, repo, origin, branch: workingCopy ? branch : "", base, status: "starting", kind: kind as ThreadKind,
        role, profile, agent_settings: agentSettings, cwd, thread_dir: project.path("threads", id),
        quiet,
        ...(options.interactive && { interactive: true }),
        directory: kind === "checkout" ? worktree.dirIdentity(cwd) : "", working_copy: workingCopy, launch: null,
        created: now(), fingerprint, request_id: options.requestId ?? "", reviews: options.reviews ?? "",
      };
      writeAtomic(file(project, id, "task.md"), `${task}\n`, true);
      thread = save(project, thread);
    }
    try {
      if (options.stage) updateStage(project, options.stage, { thread: thread.id });
      thread = startLaunch(project, prepare(project, thread, settings.repos), { program, agentSettings });
      record(project, "thread.started", {
        role, profile, agent: agentSettings.agent, model: agentSettings.model ?? null, repo: repo || null, title,
        base: thread.base || null, reviews: thread.reviews || null,
      }, { threadId: thread.id, launchId: thread.launch?.id });
      return thread;
    }
    catch (error) {
      save(project, load(project, thread.id), { status: "failed", error: (error as Error).message });
      throw new Error(`${thread.id}: ${(error as Error).message}`, { cause: error });
    }
  }, { root: true }));
}
