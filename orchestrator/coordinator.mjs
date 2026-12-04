import { lstatSync, realpathSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { agentAdapter, agentExecutable, profileSettings, requireAllowedProfile } from "./config.mjs";
import { prefix } from "./project.mjs";
import { readText } from "./lib.mjs";
import * as tern from "./tern.mjs";
import * as threads from "./threads.mjs";
import * as inbox from "./inbox.mjs";
import * as tasks from "./tasks.mjs";
import * as routines from "./routines.mjs";
import * as activity from "./activity.mjs";

const active = ["starting", "working", "blocked", "idle"];

export function open(project, fresh = false, requested) {
  return project.lock(() => {
    if (project.status === "archived") throw new Error("project is archived");
    const record = project.coordinator();
    const previousProfile = record?.profile ?? "codex";
    const { settings, profiles } = project.read();
    const allowed = settings.coordinator_profiles;
    const reuse = !fresh && record && (!allowed.length || allowed.includes(previousProfile));
    const profile = requireAllowedProfile(settings, "coordinator", requested ?? (reuse ? previousProfile : settings.coordinator_profile));
    const resume = !fresh && profile === previousProfile;
    const view = tern.inspect(project);
    const status = tern.live(project, record?.launch, view);
    const migrate = record?.launch?.ui !== "acp" && status.state === "idle";
    if (active.includes(status.state) && !migrate && resume) return { record, status };
    if (status.state === "uncertain") throw new Error("coordinator launch is unconfirmed; inspect Tern before retrying");
    if (!fresh && requested === undefined && active.includes(status.state) && status.state !== "idle") {
      throw new Error(`wait for the ${previousProfile} coordinator to finish its current turn before opening ${profile}`);
    }
    const agentSettings = (resume ? record?.agent_settings : undefined) ?? profileSettings(profiles, profile);
    const { agent, ...options } = agentSettings;
    const program = agentExecutable(agent);
    agentAdapter(agent, program, options.mode);
    const cwd = realpathSync(project.dir);
    if (cwd !== project.dir || !lstatSync(project.dir).isDirectory()) throw new Error("project directory changed");
    if (record) tern.close(project, record.launch);
    const command = prefix(project.root);
    const launch = tern.dispatch(project, null, (next) => project.setCoordinator({ launch: next, profile, agent_settings: agentSettings }), {
      ...options,
      title: `${project.displayName(settings)} · coordinator`, cwd, profile: agent, program,
      resume: resume ? status.session : undefined,
      previous: resume ? record?.launch : undefined,
      prompt: `Read the project coordinator instructions by running ${command} skill. Then run ${command} context ${project.slug} and follow those instructions.`,
    });
    return { record: { launch, profile }, status: tern.live(project, launch, tern.inspect(project)) };
  });
}

export async function recover(project) {
  const results = project.lock(() => {
    if (project.status !== "active") throw new Error("recovery needs an active project");
    const view = tern.inspect(project);
    const record = project.coordinator();
    const targets = [
      {
        id: "coordinator", launch: record?.launch,
        reopen: () => open(project, false, record.profile ?? "codex").record.launch,
      },
      ...threads.list(project).filter((thread) => threads.isOpen(thread) && !threads.isDeferred(thread) && thread.launch).map((thread) => ({
        id: thread.id, launch: thread.launch, reopen: () => threads.restart(project, thread.id).launch,
      })),
    ];
    return targets.map(({ id, launch, reopen }) => {
      try {
        const status = tern.live(project, launch, view);
        if (!launch || active.includes(status.state)) return { id, state: status.state, block: status.block };
        if (!status.ended) throw new Error(`could not confirm the previous agent exited (${status.state})`);
        if (!status.session) throw new Error("previous agent has no saved session");
        const next = reopen();
        return { id, state: "starting", block: next.block, launch: next };
      } catch (error) { return { id, state: "error", error: error.message }; }
    });
  });

  let pending = results.filter(({ launch }) => launch);
  const deadline = Date.now() + 15_000;
  while (pending.length) {
    let view;
    try { view = tern.inspect(project); }
    catch (error) {
      for (const result of pending) Object.assign(result, { state: "error", error: error.message });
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
      } catch (error) { Object.assign(result, { state: "error", error: error.message }); }
    }
    pending = pending.filter(({ state }) => state === "starting");
    if (!pending.length || Date.now() >= deadline) break;
    await sleep(250);
  }
  return results.map(({ launch, ...result }) => result);
}

export function prompt(project, text) {
  return project.lock(() => {
    const record = project.coordinator();
    if (!record) throw new Error("open the coordinator first");
    tern.queue(project, record.launch, text);
  });
}

export function board(project, { seen = false } = {}) {
  const { settings, instructions, profiles } = project.read();
  let view, ternError;
  try { view = tern.inspect(project); }
  catch (error) { ternError = error.message; }
  const messages = inbox.unhandled(project);
  if (seen) {
    const readIds = messages.filter(({ kind }) => kind !== "thread-completion").map(({ id }) => id);
    inbox.markSeen(project, readIds);
  }
  const record = project.coordinator();
  const records = threads.list(project);
  const assignable = [...profiles.values()].filter(({ name }) => !settings.thread_profiles.length || settings.thread_profiles.includes(name));
  const paths = {
    coordinatorScratch: project.agentPath("scratch", "coordinator"),
    tasks: project.recordPath("TASKS.md"),
    memory: project.recordPath("MEMORY.md"),
    memoryDirectory: project.recordPath("memory"),
  };
  return {
    slug: project.slug, settings, instructions, profiles: assignable, status: project.status, command: prefix(project.root),
    coordinator: { ...tern.live(project, record?.launch, view), profile: record ? record.profile ?? "codex" : settings.coordinator_profile }, ternError,
    threads: records.map((thread) => threads.row(project, thread, view)),
    activity: activity.list(project, records),
    paths, tasks: tasks.compact(readText(paths.tasks)).trim(),
    memory: readText(paths.memory).trim(), inbox: messages, routines: routines.loadAll(project),
  };
}

export function renderBoard(data, details = false) {
  const lines = [
    `# ${data.settings.name || data.slug} · ${data.status}`,
    ...(data.settings.goal ? [`Goal: ${data.settings.goal}`] : []),
    `Coordinator: ${data.coordinator.profile} · ${data.coordinator.state}${data.coordinator.block ? ` · block ${data.coordinator.block}` : ""}`,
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
    const rows = data.threads.filter((thread) => thread.group === key);
    if (!rows.length) continue;
    lines.push("", `## ${label}`);
    for (const thread of rows) {
      const locator = thread.live.block ? ` · block ${thread.live.block}` : "";
      const progress = thread.progress ? ` · ${thread.progress.percent}% ${thread.progress.activity}` : "";
      const pr = thread.pr ? ` · PR ${thread.pr_state}: ${thread.pr}` : "";
      lines.push(`- ${thread.id} ${thread.title} · ${thread.profile ?? "codex"} · ${thread.live.state}${locator}${progress}${pr}`);
      if (threads.isDeferred(thread)) {
        const { github, baseline, last_checked } = thread.research;
        lines.push(`  GitHub: ${github} · Last checked: ${last_checked ?? baseline}`);
      }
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
