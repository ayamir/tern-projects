import { lstatSync, realpathSync } from "node:fs";
import { agentAdapter, agentExecutable, profileSettings, requireAllowedProfile } from "./config.mjs";
import { prefix } from "./project.mjs";
import { readText } from "./lib.mjs";
import * as tern from "./tern.mjs";
import * as threads from "./threads.mjs";
import * as inbox from "./inbox.mjs";
import * as tasks from "./tasks.mjs";
import * as routines from "./routines.mjs";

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
    agentAdapter(agent, program);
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
  if (seen) inbox.markSeen(project, messages.map((message) => message.id));
  const record = project.coordinator();
  const assignable = [...profiles.values()].filter(({ name }) => !settings.thread_profiles.length || settings.thread_profiles.includes(name));
  return {
    slug: project.slug, settings, instructions, profiles: assignable, status: project.status, command: prefix(project.root),
    coordinator: { ...tern.live(project, record?.launch, view), profile: record ? record.profile ?? "codex" : settings.coordinator_profile }, ternError,
    threads: threads.list(project).map((thread) => threads.row(project, thread, view)),
    tasks: tasks.compact(readText(project.path("TASKS.md"))).trim(),
    memory: readText(project.path("MEMORY.md")).trim(), inbox: messages, routines: routines.loadAll(project),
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
      if (thread.error || thread.live.error || thread.sync_error) lines.push(`  ${thread.error || thread.live.error || thread.sync_error}`);
      if (thread.cleanup?.blocked || thread.cleanup?.error) lines.push(`  Cleanup: ${thread.cleanup.blocked || thread.cleanup.error}`);
      for (const [index, next] of thread.next.entries()) lines.push(`  ${index + 1}. ${next}`);
    }
  }
  lines.push("", "## Inbox");
  for (const item of data.inbox) lines.push(`- ${item.id} ${item.summary}${details && item.body ? `\n${item.body}` : ""}`);
  if (details) {
    lines.push("", "## Routines");
    for (const routine of data.routines.routines) lines.push(`- ${routine.name} · ${routine.scheduleText}${routine.enabled ? "" : " · disabled"}`);
  }
  return lines.join("\n");
}
