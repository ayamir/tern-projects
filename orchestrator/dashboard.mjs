import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { executable } from "./config.mjs";
import { requireActive } from "./frontends.mjs";
import { board } from "./coordinator.mjs";
import { REPO, TP_LAUNCHER, now, readText, sh, writeJson } from "./lib.mjs";
import { listSlugs, Project } from "./project.mjs";
import { validPrUrl } from "./pr.mjs";
import { connection, sessionNames } from "./tern.mjs";
import { threadRole } from "./thread-role.mjs";
import { isOpen } from "./threads.mjs";

const plugin = "tp-dashboard";

function pullRequest(url, state, review) {
  if (validPrUrl(url)) return { url, state, review };
}

function projectSnapshot(project) {
  const data = board(project);
  const { state, profile, block } = data.coordinator;
  return {
    slug: project.slug, name: project.displayName(data.settings), status: data.status, repos: data.settings.repos,
    coordinator: { state, profile, block },
    warning: data.ternError || data.coordinator.error || undefined,
    threads: data.threads.filter(isOpen).map((thread) => ({
      id: thread.id, title: thread.title, profile: thread.profile, role: threadRole(thread),
      group: thread.group, state: thread.live.state, block: thread.live.block,
      progress: thread.progress && { percent: thread.progress.percent, activity: thread.progress.activity },
      error: thread.error || thread.live.error || thread.sync_error,
      pr: pullRequest(thread.pr, thread.pr_state, thread.pr_review),
      reviewedPr: pullRequest(thread.reviewed_pr?.url || thread.reviews, thread.reviewed_pr?.state),
      research: thread.research && { github: thread.research.github, lastChecked: thread.research.last_checked ?? thread.research.baseline },
    })),
    inbox: data.inbox.map(({ id, summary }) => ({ id, summary })),
    activity: data.activity,
  };
}

export function snapshot(root, slug) {
  if (slug !== undefined) return { project: projectSnapshot(Project.open(root, slug)), updated: now() };

  const projects = [];
  for (const slug of listSlugs(root)) {
    try {
      const project = Project.open(root, slug);
      if (project.status === "archived") continue;
      projects.push(projectSnapshot(project));
    } catch (error) {
      projects.push({ slug, name: slug, error: error.message, threads: [], inbox: [], activity: [] });
    }
  }
  return { projects, updated: now() };
}

// Installs the dashboard into the Tern instance TP uses: the project's own endpoint when one is
// given, otherwise the active Tern frontend's, falling back to the caller's environment.
export function install(root, slug) {
  const { settings } = requireActive(root, "tern");
  const project = slug === undefined ? undefined : Project.open(root, slug);
  const quickProject = project && { dir: project.dir, sessions: sessionNames(project) };
  const tern = executable(process.env.TP_TERN || "tern");
  const endpoint = project ? connection(project) : { socket: settings.socket, configDir: settings.config_dir };
  const env = {
    TERN_CONFIG_DIR: endpoint.configDir || process.env.TERN_CONFIG_DIR || undefined,
    TERN_DAEMON_SOCKET: endpoint.socket || process.env.TERN_DAEMON_SOCKET || undefined,
  };
  const location = sh([tern, "plugin", "dir", "--json"], undefined, undefined, { env });
  if (!location.ok) throw new Error(location.out);
  const { dir } = JSON.parse(location.stdout);
  const source = join(REPO, "tern-plugin");
  if (readText(join(dir, `${plugin}.path`)).trim() !== source) {
    const linked = sh([tern, "plugin", "link", source, "--json"], undefined, undefined, { timeout: 65_000, env });
    if (!linked.ok) throw new Error(linked.out);
    if (linked.stderr.trim()) console.error(linked.stderr.trim());
  }
  const state = process.platform === "linux" && !env.TERN_CONFIG_DIR
    ? join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "tern")
    : dirname(dir);
  const data = join(state, "plugin-data", plugin);
  mkdirSync(data, { recursive: true });
  writeJson(join(data, "tp.json"), { tp: TP_LAUNCHER, tern, root, quickProject }, true);
}
