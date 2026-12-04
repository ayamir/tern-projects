import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, symlinkSync } from "node:fs";
import { dirname, join, relative } from "node:path";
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

const idPattern = /^t-\d{4,}$/;
const pathExists = (path) => lstatSync(path, { throwIfNoEntry: false });
const file = (project, id, extension) => project.path("threads", `${id}.${extension}`);
const scratchPath = (project, id) => project.agentPath("scratch", "threads", id);
export const homeReportPath = (project, id) => file(project, id, "md");
export const isOpen = (thread) => thread.status !== "resolved";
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

export function writeBrief(project, thread, restart = false) {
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
  const task = readText(file(project, thread.id, "task.md")).trim();
  writeAtomic(brief, [
    `# ${project.displayName()} · ${thread.id}`,
    `## Task\n\n${task}`,
    ...(restart ? ["Read the existing report and inspect the branch before continuing."] : []),
    [
      "## Thread workspace",
      "",
      `- Working directory \`${thread.cwd}\``,
      `- Report \`${report}\``,
      `- Library \`${library}\``,
      `- Scratch \`${scratch}\``,
      ...(thread.working_copy ? [`- Worktree retention \`${join(thread.thread_dir, "cleanup.json")}\``] : []),
      `- Project uploads (read-only input) \`${project.path("uploads")}\``,
      `- Progress \`${prefix(project.root)} report --thread ${project.slug}/${thread.id} --percent N --activity '…'\``,
    ].join("\n"),
    `Follow the thread workflow in \`${join(REPO, "skill", "THREAD.md")}\` and the project instructions for threads in \`${project.path("PROJECT.md")}\`.`,
    `Look up task-relevant facts through \`${project.recordPath("MEMORY.md")}\`.`,
  ].join("\n\n") + "\n", true);
  return brief;
}

function startPane(project, thread, { program, agentSettings, resume, previous, restart = false }) {
  const brief = writeBrief(project, thread, restart);
  const { agent, ...options } = agentSettings;
  tern.dispatch(project, restart ? null : thread.launch, (launch) => {
    thread = save(project, thread, { launch, agent_settings: agentSettings });
  }, {
    ...options,
    title: thread.id,
    prompt: `Read ${JSON.stringify(brief)} and ${restart ? "continue" : "perform"} the task. Write your report to the specified location.`,
    cwd: thread.cwd, workingCopy: thread.working_copy, brief, resume, previous, profile: agent, program,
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
    const fingerprint = sha256(JSON.stringify(inputs));
    if (!options.requestId) thread = threads.find((item) => isOpen(item) && item.fingerprint === fingerprint);
    if (thread && ((thread.profile ?? "codex") !== profile || (thread.fingerprint && thread.fingerprint !== fingerprint))) {
      throw new Error(`request ID already belongs to ${thread.id} with different inputs`);
    }
    if (thread?.launch?.confirmed || thread?.status === "resolved") return thread;
    requireAllowedProfile(settings, "thread", profile);
    const agentSettings = thread?.agent_settings ?? profileSettings(profiles, profile);
    const program = thread?.launch ? undefined : agentExecutable(agentSettings.agent);
    const view = tern.inspect(project);
    if (!thread) {
      const running = threads.filter(isOpen).filter((item) => {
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

export function restart(project, id, fresh) {
  return project.lock(() => {
    const thread = load(project, id);
    if (!isOpen(thread) || project.status !== "active") throw new Error("restart needs an open thread in an active project");
    const view = tern.inspect(project);
    const status = tern.live(project, thread.launch, view);
    const mode = thread.agent_settings?.mode;
    const migrate = status.state === "idle" && (thread.launch?.ui !== "acp" || status.steering === undefined
      || (mode !== undefined && status.startup_mode !== mode));
    if (liveStates.includes(status.state) && !migrate) return thread;
    if (status.state === "uncertain") throw new Error("original launch is unconfirmed; verify its pane before retrying");
    if (thread.launch && !status.ended && !migrate) throw new Error("could not confirm the previous agent stopped");
    const profile = thread.profile ?? "codex";
    const { settings, profiles } = project.read();
    requireAllowedProfile(settings, "thread", profile);
    const stored = fresh && profiles.has(profile) ? undefined : thread.agent_settings;
    const agentSettings = stored ?? profileSettings(profiles, profile);
    const program = agentExecutable(agentSettings.agent);
    agentAdapter(agentSettings.agent, program, agentSettings.mode);
    if (status.block) tern.close(project, thread.launch);
    try {
      return startPane(project, prepare(project, thread), {
        program, agentSettings, restart: true, resume: fresh ? undefined : status.session, previous: fresh ? undefined : thread.launch,
      });
    }
    catch (error) {
      save(project, load(project, id), { status: "failed", error: error.message });
      throw error;
    }
  });
}

export function prompt(project, id, text, key = randomUUID(), { view = tern.inspect(project), steer = false } = {}) {
  return project.lock(() => {
    const thread = load(project, id);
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
  "waiting-on-you": "Waiting on you", "ready-for-review": "Ready for review", landing: "Landing", working: "Working", idle: "Idle", resolved: "Resolved",
};

export function row(project, thread, view) {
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
  const role = thread.profile?.split("-", 1)[0];
  const review = role === "reviewer" || thread.reviews || thread.reviewed_pr?.url
    || reviewedPrLine(readText(homeReportPath(project, thread.id))).url;
  const category = review ? "Review" : role === "research" ? "Research" : "Work";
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
  activity.capture(project, thread.id, thread.report_hash, text, thread.last_report_change || thread.archived_at);
  return save(project, thread, { activity_report_hash: thread.report_hash });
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
