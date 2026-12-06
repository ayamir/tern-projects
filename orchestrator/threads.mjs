import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, symlinkSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { REPO, git, host, now, readJson, readText, secondsSince, sha256, sh, slugify, writeAtomic, writeJson } from "./lib.mjs";
import { agentAdapter, agentExecutable, profileSettings, requireAllowedProfile } from "./config.mjs";
import { listSlugs, prefix, Project, repoPath } from "./project.mjs";
import { reviewedPrLine, validPrUrl } from "./pr.mjs";
import * as tasks from "./tasks.mjs";
import * as tern from "./tern.mjs";
import * as worktree from "./working-copy.mjs";
import * as inbox from "./inbox.mjs";
import * as activity from "./activity.mjs";
import { worktreeDisposal } from "./git-disposal.cjs";
import { lifecycleStdio } from "./lifecycle-lock.mjs";
import { grantInstructions, workerGrants, workerLaunchGrants } from "./worker-permissions.mjs";
import { safehouseExecutable } from "./safehouse.mjs";
import { threadRole } from "./thread-role.mjs";

const idPattern = /^t-\d{4,}$/;
const pathExists = (path) => lstatSync(path, { throwIfNoEntry: false });
const file = (project, id, extension) => project.path("threads", `${id}.${extension}`);
const scratchPath = (project, id) => project.agentPath("scratch", "threads", id);
export const homeReportPath = (project, id) => file(project, id, "md");
export const isOpen = (thread) => thread.status !== "resolved";
export const isDeferred = (thread) => thread.status === "deferred";
const liveStates = ["starting", "working", "blocked", "idle"];

export function list(project) {
  return readdirSync(project.path("threads")).filter((name) => idPattern.test(name.replace(/\.json$/, "")) && name.endsWith(".json"))
    .map((name) => readJson(project.path("threads", name))).sort((first, second) => first.id.localeCompare(second.id, "en", { numeric: true }));
}

export function load(project, id) {
  if (!idPattern.test(id ?? "")) throw new Error("expected a thread ID such as t-0001");
  const thread = readJson(file(project, id, "json"));
  if (!thread) throw new Error(`no thread ${id}`);
  return thread;
}

export function save(project, thread, changes = {}) {
  const next = { ...thread, ...changes, updated: now() };
  writeJson(file(project, thread.id, "json"), next, true);
  return next;
}

function assertDirectory(path) {
  if (!pathExists(path)?.isDirectory() || realpathSync(path) !== path) throw new Error(`directory is missing or replaced: ${path}`);
}

function verify(thread) {
  if (thread.working_copy) {
    if (thread.cwd !== thread.working_copy.path || thread.working_copy.owner !== thread.id) throw new Error("worktree record does not match its thread");
    worktree.verify(host, thread.working_copy);
  }
  assertDirectory(thread.cwd);
  if (thread.directory !== tern.dirIdentity(thread.cwd)) throw new Error(`thread directory changed: ${thread.cwd}`);
  return thread.cwd;
}

function prepare(project, thread) {
  let copy = thread.working_copy;
  if (copy?.phase === "planned") {
    if (!pathExists(copy.path) && !worktree.hasGitBranch(copy.source, copy.branch)) {
      const result = worktree.create(host, copy);
      if (!result.ok && !pathExists(copy.path)) throw new Error(`could not create Git worktree: ${result.out}`);
    }
    const identity = worktree.recover(host, copy);
    copy = { ...copy, phase: "ready", identity };
    thread = save(project, thread, { working_copy: copy, directory: tern.dirIdentity(copy.path) });
  }
  if (thread.kind === "tab" && !thread.directory) {
    mkdirSync(thread.cwd, { recursive: true });
    assertDirectory(thread.cwd);
    thread = save(project, thread, { directory: tern.dirIdentity(thread.cwd) });
  }
  verify(thread);
  if (copy) worktree.unlockCreation(host, copy);
  return thread;
}

function metadata(thread) {
  assertDirectory(thread.thread_dir);
  return thread.thread_dir;
}

function excludeMetadata(cwd) {
  const path = git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude");
  if (!pathExists(dirname(path))) mkdirSync(dirname(path));
  assertDirectory(dirname(path));
  const prior = pathExists(path);
  if (prior && (!prior.isFile() || prior.nlink !== 1)) return;
  const { O_CREAT, O_RDWR, O_APPEND, O_NOFOLLOW, O_NONBLOCK } = constants;
  const fd = openSync(path, O_CREAT | O_RDWR | O_APPEND | O_NOFOLLOW | O_NONBLOCK, 0o644);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) return;
    const text = readFileSync(fd, "utf8");
    if (!text.split("\n").includes("/.paseo-project/")) {
      appendFileSync(fd, `${text && !text.endsWith("\n") ? "\n" : ""}/.paseo-project/\n`);
    }
  } finally { closeSync(fd); }
}

export function writeBrief(project, thread, restart = false, grants = workerGrants(project.read().settings, thread)) {
  verify(thread);
  const metadataRoot = dirname(thread.thread_dir);
  if (thread.kind !== "tab" && metadataRoot === join(thread.cwd, ".paseo-project")) excludeMetadata(thread.cwd);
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
    `GitHub research record: ${thread.research.github}`,
    `Originally reproduced at \`${thread.research.baseline}\`. Read the existing report for prior results.`,
    "In this round's report, record the tested commit, what you ran, the evidence, and whether the problem is fixed, still reproducible, or inconclusive. Keep this round focused on verification.",
    `### Reproduction\n\n${thread.research.reproduction}`,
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
      ...grantInstructions(thread, grants),
      ...(thread.working_copy ? [`- Worktree retention \`${join(thread.thread_dir, "cleanup.json")}\``] : []),
      `- Project uploads (read-only input) \`${project.path("uploads")}\``,
      `- Progress \`${prefix(project.root)} report --thread ${project.slug}/${thread.id} --percent N --activity '…'\`. After writing the final report, run this command with \`--percent 100\`.`,
    ].join("\n"),
    `Follow the thread workflow in \`${join(REPO, "skill", "THREAD.md")}\` and the project instructions for threads in \`${project.path("PROJECT.md")}\`.`,
    `Look up task-relevant facts through \`${project.recordPath("MEMORY.md")}\`.`,
  ].join("\n\n") + "\n", true);
  return brief;
}

function startPane(project, thread, { program, agentSettings, resume, previous, restart = false }) {
  const grants = workerLaunchGrants(project.read().settings, thread);
  const brief = writeBrief(project, thread, restart, grants);
  const { agent, ...options } = agentSettings;
  tern.dispatch(project, restart ? null : thread.launch, (launch) => {
    thread = save(project, thread, { launch, agent_settings: agentSettings });
  }, {
    ...options,
    title: thread.id, sandbox: "safehouse",
    docker: thread.docker === true,
    ...grants,
    prompt: `Read ${JSON.stringify(brief)} and ${restart ? "continue" : "perform"} the task. Write your report to the specified location.`,
    cwd: thread.cwd, workingCopy: thread.working_copy, brief, resume, previous, profile: agent, program,
    recheckCommit: thread.recheck?.commit,
    additionalDirectories: [thread.thread_dir, scratchPath(project, thread.id)].filter((directory) => directory !== thread.cwd),
  });
  return save(project, thread, { status: "open", error: "" });
}

export function start(project, options) {
  return project.lock(() => {
    if (project.status !== "active") throw new Error(`project is ${project.status}`);
    const { settings, profiles } = project.read();
    const title = options.title?.trim();
    let task = options.task?.trim();
    if (!title || !task) throw new Error("--title and a nonempty --task-file are required");
    if (options.reviews && !validPrUrl(options.reviews)) throw new Error("--reviews requires a GitHub pull request URL");
    let requested = options.profile;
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
    const inputs = [title, task, kind, repo, options.base, options.reviews, options.fromTask];
    if (profile !== "codex") inputs.push(profile);
    if (options.docker) inputs.push({ docker: true });
    if (options.lark || options.browser) inputs.push({ lark: !!options.lark, browser: !!options.browser });
    const fingerprint = sha256(JSON.stringify(inputs));
    if (!options.requestId) thread = threads.find((item) => isOpen(item) && item.fingerprint === fingerprint);
    if (thread && ((thread.profile ?? "codex") !== profile || (thread.fingerprint && thread.fingerprint !== fingerprint))) {
      throw new Error(`request ID already belongs to ${thread.id} with different inputs`);
    }
    if (thread?.launch?.confirmed || thread?.status === "resolved" || (thread && isDeferred(thread))) return thread;
    requireAllowedProfile(settings, "thread", profile);
    const agentSettings = profileSettings(profiles, profile, thread?.agent_settings);
    safehouseExecutable();
    const program = thread?.launch ? undefined : agentExecutable(agentSettings.agent);
    const view = tern.inspect(project);
    if (!thread) {
      const running = threads.filter(isOpen).filter((item) => {
        if (isDeferred(item)) return false;
        const state = tern.live(project, item.launch, view).state;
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
        id, title, repo, origin, branch: workingCopy ? branch : "", base, status: "starting", kind,
        profile, agent_settings: agentSettings, cwd, thread_dir: project.agentPath("threads", id),
        docker: options.docker === true,
        lark: !!options.lark, browser: !!options.browser,
        directory: kind === "checkout" ? tern.dirIdentity(cwd) : "", working_copy: workingCopy, launch: null,
        created: now(), fingerprint, request_id: options.requestId ?? "", reviews: options.reviews ?? "",
      };
      writeAtomic(file(project, id, "task.md"), `${task}\n`, true);
      thread = save(project, thread);
    }
    try { return startPane(project, prepare(project, thread), { program, agentSettings }); }
    catch (error) {
      save(project, load(project, thread.id), { status: "failed", error: error.message });
      throw new Error(`${thread.id}: ${error.message}`, { cause: error });
    }
  });
}

export function restart(project, id, fresh, grants = {}) {
  return project.lock(() => {
    const thread = load(project, id);
    if (isDeferred(thread)) throw new Error("use thread recheck --ref REF for a deferred thread");
    if (!isOpen(thread) || project.status !== "active") throw new Error("restart needs an open thread in an active project");
    const view = tern.inspect(project);
    const status = tern.live(project, thread.launch, view);
    const updated = { ...thread, lark: !!(thread.lark || grants.lark), browser: !!(thread.browser || grants.browser) };
    const expected = workerGrants(project.read().settings, updated);
    const launch = thread.launch && readJson(tern.panePath(project, thread.launch.id, "launch.json"));
    const grantChange = Object.entries(expected).some(([key, value]) => (launch?.[key] ?? false) !== value);
    if (grantChange && ["starting", "working", "blocked"].includes(status.state)) {
      throw new Error("wait for the current turn to finish before changing thread permissions");
    }
    const mode = thread.agent_settings?.mode;
    const migrate = status.state === "idle" && (grantChange || thread.launch?.ui !== "acp" || status.steering === undefined
      || (mode !== undefined && status.startup_mode !== mode));
    if (liveStates.includes(status.state) && !migrate) {
      return (grants.lark && !thread.lark) || (grants.browser && !thread.browser) ? save(project, updated) : thread;
    }
    if (status.state === "uncertain") throw new Error("original launch is unconfirmed; verify its pane before retrying");
    if (thread.launch && !status.ended && !migrate) throw new Error("could not confirm the previous agent stopped");
    return reopenPane(project, updated, status, fresh);
  });
}

function reopenPane(project, thread, status, fresh, newRound = false) {
  let launching = false;
  try {
    const profile = thread.profile ?? "codex";
    const { settings, profiles } = project.read();
    requireAllowedProfile(settings, "thread", profile);
    const stored = fresh && !thread.recheck && profiles.has(profile) ? undefined : thread.agent_settings;
    const agentSettings = profileSettings(profiles, profile, stored);
    safehouseExecutable();
    const program = agentExecutable(agentSettings.agent);
    agentAdapter(agentSettings.agent, program, agentSettings.mode);
    if (status.block) tern.close(project, thread.launch);
    launching = true;
    return startPane(project, prepare(project, thread), {
      program, agentSettings, restart: true, resume: fresh ? undefined : status.session,
      previous: fresh || newRound ? undefined : thread.launch,
    });
  } catch (error) {
    if (newRound || launching) {
      save(project, load(project, thread.id), { status: "failed", error: error.message });
    }
    throw error;
  }
}

export function defer(project, id, { github, base, reproduction } = {}) {
  return project.lock(() => {
    let thread = load(project, id);
    if (!isOpen(thread) || !thread.repo || thread.kind === "tab") throw new Error("defer needs an open thread with a Git worktree or checkout");
    const prior = thread.research ?? {};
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
      tern.close(project, thread.launch, { withAttachments: true });
      thread = captureReport(project, sync(project, thread));
      const result = save(project, thread, { recheck: undefined, acked_report_hash: thread.report_hash, error: "", sync_error: "" });
      const completions = inbox.unhandled(project).filter((item) => item.kind === "thread-completion" && item.subject === id);
      inbox.done(project, completions.map((item) => item.id));
      return result;
    } catch (error) {
      save(project, load(project, id), { error: error.message });
      throw error;
    }
  });
}

function checkoutRecheck(thread, commit) {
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

export async function recheck(project, id, ref, fresh) {
  const attempt = project.lock(() => {
    let thread = load(project, id);
    if (!isOpen(thread) || !thread.research || project.status !== "active") throw new Error("recheck needs a deferred thread in an active project");
    const commit = worktree.gitBaseline(host, thread.repo, ref);
    const status = tern.live(project, thread.launch, tern.inspect(project));
    if (!isDeferred(thread) && thread.recheck?.commit === commit && !fresh && liveStates.includes(status.state)) return { thread };
    if (!isDeferred(thread) && !(thread.recheck?.commit === commit && status.ended && (fresh || ["failed", "starting"].includes(thread.status)))) {
      throw new Error("defer the thread before starting another recheck");
    }
    if (thread.launch && !status.ended) throw new Error("could not confirm the previous agent stopped; retry thread defer");
    thread = captureReport(project, sync(project, thread));
    checkoutRecheck(thread, commit);
    writeJson(join(metadata(thread), "progress.json"), { percent: 0, activity: "Rechecking", at: now() });
    thread = save(project, thread, { status: "starting", recheck: { commit }, acked_report_hash: thread.report_hash });
    return { thread: reopenPane(project, thread, status, fresh, true), resuming: !fresh && Boolean(status.session) };
  });
  if (!attempt.resuming) return attempt.thread;
  const deadline = Date.now() + 15_000;
  const runtimePath = tern.panePath(project, attempt.thread.launch.id, "runtime.json");
  while (Date.now() < deadline) {
    const runtime = readJson(runtimePath);
    if (runtime?.ended && runtime.resume_failed) {
      return project.lock(() => {
        const current = load(project, id);
        return current.status === "open" && current.launch?.id === attempt.thread.launch.id
          ? restart(project, id, true) : current;
      });
    }
    if (runtime?.ended || ["idle", "working", "blocked"].includes(runtime?.state)) break;
    await sleep(100);
  }
  return attempt.thread;
}

export function prompt(project, id, text, key = randomUUID(), { view = tern.inspect(project), steer = false } = {}) {
  return project.lock(() => {
    const thread = load(project, id);
    if (isDeferred(thread)) throw new Error("use thread recheck --ref REF for a deferred thread");
    if (!isOpen(thread)) throw new Error("thread is resolved");
    const { state, turn, steering } = tern.live(project, thread.launch, view);
    if (!liveStates.includes(state)) throw new Error(`pane is ${state}; restart the thread`);
    if (steer && turn && steering === undefined) throw new Error("run thread restart after the active turn to enable steering");
    if (steer && turn && !steering) throw new Error("the ACP adapter does not support steering");
    if (!text.trim() || Buffer.byteLength(text) > 128 * 1024 || text.includes("\0")) throw new Error("invalid prompt");
    const taskFile = file(project, id, "task.md");
    const task = readText(taskFile);
    const marker = `<!-- follow-up ${sha256(key)} -->`;
    if (!task.split("\n").includes(marker)) {
      writeAtomic(taskFile, `${task.trimEnd()}${task.includes("\n## Follow-ups\n") ? "" : "\n\n## Follow-ups"}\n\n${marker}\n\n${text.trim()}\n`, true);
    }
    tern.queue(project, thread.launch, text, key, view, { steer });
  });
}

export function progress(project, id, percent, activity) {
  if (!/^\d{1,3}$/.test(percent ?? "") || Number(percent) > 100 || !activity?.trim() || activity.length > 160) {
    throw new Error("report needs --percent 0..100 and --activity");
  }
  const thread = load(project, id);
  if (!isOpen(thread)) throw new Error("thread is resolved");
  verify(thread);
  writeJson(join(metadata(thread), "progress.json"), { percent: Number(percent), activity: activity.trim(), at: now() });
}

export const GROUPS = {
  "waiting-on-you": "Waiting on you", "ready-for-review": "Ready for review", landing: "Landing", working: "Working", idle: "Idle",
  deferred: "Deferred", resolved: "Resolved",
};

export function row(project, thread, view) {
  if (isDeferred(thread)) return { ...thread, live: { state: "deferred" }, group: "deferred", next: [] };
  const live = thread.status === "resolved" ? { state: "resolved" } : tern.live(project, thread.launch, view);
  let progress;
  try { if (thread.directory && isOpen(thread)) progress = readJson(join(metadata(thread), "progress.json")); } catch {}
  const current = live.state;
  let group = "idle";
  if (!isOpen(thread)) group = "resolved";
  else if (thread.status === "failed" || thread.sync_error || ["unknown", "uncertain", "error", "blocked"].includes(current)
      || (!["starting", "working", "idle"].includes(current) && !thread.report_hash && thread.status !== "starting")
      || (progress?.activity === "Waiting for you" && current !== "working")) group = "waiting-on-you";
  else if (thread.pr_state === "OPEN" && thread.pr_review === "APPROVED") group = "landing";
  else if (["working", "starting"].includes(current) || thread.status === "starting") group = "working";
  else if (thread.report_hash && (thread.report_hash !== thread.acked_report_hash || thread.pr_state === "OPEN")) group = "ready-for-review";
  return { ...thread, live, progress, group, next: nextLines(project, thread.id) };
}

export function nextLines(project, id) {
  let inside = false;
  const lines = [];
  for (const line of readText(homeReportPath(project, id)).split("\n")) {
    if (line.startsWith("#")) inside = line.trim() === "## Next";
    else if (inside && line.trim()) lines.push(line.trim().replace(/^(?:[-*] |\d+\. )/, ""));
  }
  return lines.concat(readText(file(project, id, "next.md")).split("\n").map((line) => line.trim()).filter(Boolean));
}

export function addNext(project, id, line) {
  project.lock(() => {
    load(project, id);
    if (!line.trim() || /[\r\n]/.test(line)) throw new Error("add one Next action at a time");
    const path = file(project, id, "next.md");
    writeAtomic(path, `${readText(path)}${line.trim()}\n`);
  });
}

function libraryArchivePath(project, thread) {
  const library = project.path("library");
  assertDirectory(library);
  const role = threadRole(thread);
  const review = role === "reviewer" || reviewedPrLine(readText(homeReportPath(project, thread.id))).url;
  const category = review ? "Review" : role === "researcher" ? "Research" : "Work";
  const directory = join(library, category);
  if (!pathExists(directory)) mkdirSync(directory);
  assertDirectory(directory);
  return join(directory, thread.id);
}

function moveLegacyArchive(project, thread) {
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

export function organizeLibrary(project) {
  return project.lock(() => {
    const moved = [];
    for (const thread of list(project)) {
      const target = moveLegacyArchive(project, thread);
      if (target) moved.push(relative(project.dir, target));
    }
    return moved;
  });
}

export function sync(project, thread, final = false) {
  if (!thread.directory) return thread;
  verify(thread);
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

export function captureReport(project, thread) {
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

function cleanupDependencies(project, thread) {
  const dependencies = new Set([project.root]);
  for (const slug of listSlugs(project.root)) {
    const candidate = slug === project.slug ? project : new Project(project.root, slug);
    if (candidate.state().backend !== "tern") continue;
    for (const repo of candidate.read().settings.repos) dependencies.add(repo.path);
    for (const other of list(candidate)) {
      if ((candidate === project && other.id === thread.id) || other.cleanup?.gone) continue;
      if (!other.working_copy && !isOpen(other)) continue;
      dependencies.add(other.cwd);
      const source = other.working_copy?.source ?? other.repo;
      if (source) dependencies.add(source);
    }
  }
  return [...dependencies];
}

export function cleanup(project, id, preview = false) {
  return project.lock(() => {
    const thread = load(project, id);
    const copy = thread.working_copy;
    if (!copy || thread.cleanup?.gone) return thread.cleanup ?? { retained: true, reason: "no managed Git worktree" };
    if (isOpen(thread) && !preview) throw new Error("resolve the thread before cleanup");
    let outcome;
    try {
      if (!thread.archived_at && !isOpen(thread)) throw new Error("report and library archival is unconfirmed");
      if (thread.launch) {
        const live = tern.live(project, thread.launch, tern.inspect(project));
        if (!live.ended) throw new Error("the Agent may still be running");
      }
      if (copy.phase !== "ready") throw new Error("Git worktree registration is unconfirmed");
      const stdio = lifecycleStdio();
      const absent = worktreeDisposal({ action: "check-resolved", w: copy, dependencies: [] }, { stdio });
      if (absent.gone || absent.blocked) outcome = absent;
      else {
        verify(thread);
        const hold = join(metadata(thread), "cleanup.json");
        if (pathExists(hold) && !pathExists(hold)?.isFile()) throw new Error("cleanup.json is not a regular file");
        if (readJson(hold)?.keep?.length) throw new Error("thread requested retention in cleanup.json");
        outcome = worktreeDisposal({ action: preview ? "preview-resolved" : "remove-resolved", w: copy,
          dependencies: cleanupDependencies(project, thread) }, { stdio });
      }
    } catch (error) { outcome = { blocked: error.message }; }
    if (!preview) {
      save(project, thread, { cleanup: outcome });
      if (outcome.blocked || outcome.error) inbox.write(project, "cleanup", id, "resource blocked",
        `${id}: ${outcome.blocked ?? outcome.error}`, "", `cleanup:${outcome.blocked ?? outcome.error}`);
    }
    return outcome;
  });
}

export function resolveThread(project, id, reason = "manual") {
  return project.lock(() => {
    let thread = load(project, id);
    if (isOpen(thread)) {
      if (thread.directory) thread = sync(project, thread);
      tern.close(project, thread.launch, { withAttachments: true });
      if (thread.directory) thread = sync(project, thread, true);
      thread = captureReport(project, thread);
      thread = save(project, thread, { status: "resolved", archived_at: now(), resolved_reason: reason });
    }
    inbox.write(project, "thread-state", id, "resolved", `${id} ${thread.title} was resolved (${thread.resolved_reason})`,
      "", `resolved:${id}`, { silent: thread.resolved_reason === "manual" });
    if (thread.working_copy) cleanup(project, id);
    return load(project, id);
  });
}

export function idleFor(thread, at) {
  const since = [thread.last_state_change, thread.last_report_change, thread.created].filter(Boolean).sort().at(-1);
  return secondsSince(since, at);
}
