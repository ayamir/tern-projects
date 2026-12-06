import { lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { defaultRoot, namedProfile, readProfiles, validateProfileName } from "./config.mjs";
import { TP_LAUNCHER, git, humanize, now, parseToml, quote, readJson, readText, splitFront, tomlLine, validateSlug, writeAtomic, writeJson } from "./lib.mjs";
import { withLifecycleLock } from "./lifecycle-lock.mjs";

const DEFAULTS = {
  name: "", goal: "", coordinator_profile: "codex", thread_profile: "codex",
  coordinator_profiles: [], thread_profiles: [], start_threads: "propose",
  max_parallel_threads: 10, auto_resolve_days: 7, nudge: true, mute: false, pr_checks: true,
  internal_server_ssh: false, lark: false, browser: false, local_test_runtime: false, ide_test_runtime: false,
  release_packaging: false,
};
const dispatchModes = ["propose", "auto"];
const profileLists = ["coordinator_profiles", "thread_profiles"];
const SUBDIRS = ["agent/records/memory", "agent/scratch/coordinator", "routines", "threads", "inbox/done", "library", "uploads", ".state"];
const INSTRUCTIONS = "# Instructions\n\nWrite the project's standing instructions here.\n";
const PR_FOLLOWUP = '+++\non = "pr"\nevents = ["checks-failed", "review"]\nenabled = true\n+++\n\nCheck the new findings on your PR and update your report. Follow the project instructions for any changes or publishing.\n';

export function rootOf(value = defaultRoot()) {
  const root = resolve(value);
  try { return realpathSync(root); }
  catch (error) { if (error.code === "ENOENT") return root; throw error; }
}

export const PROJECT_OWNER = "tern-projects";
export const SCHEMA_VERSION = 2;

// The registration record, or null for directories TP must not adopt: only a current
// owner record or a recognizable legacy TP record (backend "tern") counts.
export function registration(dir) {
  let state;
  try { state = readJson(join(dir, ".state", "project.json")); } catch { return null; }
  if (!state || typeof state !== "object" || Array.isArray(state)) return null;
  if (state.owner === PROJECT_OWNER) return Number.isSafeInteger(state.schemaVersion) && state.schemaVersion >= SCHEMA_VERSION ? state : null;
  return state.owner === undefined && state.schemaVersion === undefined && state.backend === "tern" ? state : null;
}

export const prefix = (root) => `${quote(TP_LAUNCHER)} --root ${quote(root)}`;

export class Project {
  constructor(root, slug) {
    validateSlug(slug);
    this.root = root;
    this.slug = slug;
    this.dir = join(root, slug);
  }

  static open(root, slug) {
    const project = new Project(root, slug);
    if (!lstatSync(project.path("PROJECT.md"), { throwIfNoEntry: false })?.isFile()) throw new Error(`no project ${slug}`);
    if (!registration(project.dir)) throw new Error(`${slug} is not a registered TP project (missing or unrecognized .state/project.json)`);
    return project;
  }

  path(...parts) { return join(this.dir, ...parts); }
  agentPath(...parts) { return this.path("agent", ...parts); }
  recordPath(...parts) {
    const directory = this.agentPath("records");
    return lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() ? join(directory, ...parts) : this.path(...parts);
  }
  // Every project writer takes this lock, so a newer format is refused before any write.
  lock(fn) { return withLifecycleLock(this, () => { this.assertWritable(); return fn(); }); }
  assertWritable() {
    const version = this.state().schemaVersion;
    if (Number.isSafeInteger(version) && version > SCHEMA_VERSION) {
      throw new Error(`${this.slug} uses project schemaVersion ${version}; this TP writes schemaVersion ${SCHEMA_VERSION}. Files were left unchanged; upgrade TP to modify this project.`);
    }
  }
  state() { return readJson(this.path(".state", "project.json"), {}); }
  get status() { return this.state().status; }
  setState(change) { this.lock(() => writeJson(this.path(".state", "project.json"), { ...this.state(), ...change }, true)); }
  coordinator() { return readJson(this.path(".state", "coordinator.json")); }
  setCoordinator(record) { this.lock(() => writeJson(this.path(".state", "coordinator.json"), record, true)); }

  read() {
    const split = splitFront(readText(this.path("PROJECT.md")));
    if (!split) throw new Error(`${this.slug}: PROJECT.md has no front matter`);
    const front = parseToml(split.front, this.path("PROJECT.md"));
    const { profiles, defaults } = readProfiles(this.root);
    const { coordinator_profile, thread_profile } = defaults;
    const settings = {
      ...DEFAULTS, coordinator_profile: coordinator_profile ?? DEFAULTS.coordinator_profile,
      thread_profile: thread_profile ?? DEFAULTS.thread_profile, ...front, repos: front.repos ?? [],
    };
    if (!dispatchModes.includes(settings.start_threads)) throw new Error(`${this.slug}: start_threads takes propose or auto`);
    for (const key of profileLists) {
      if (!Array.isArray(settings[key]) || settings[key].some((name) => typeof name !== "string")) {
        throw new Error(`${this.slug}: ${key} must be an array of profile names`);
      }
      settings[key].forEach(validateProfileName);
    }
    return { settings, instructions: split.body.trim(), body: split.body, profiles };
  }

  displayName(settings = this.read().settings) { return settings.name || humanize(this.slug); }
}

export function listSlugs(root) {
  try {
    return readdirSync(root, { withFileTypes: true }).filter((entry) =>
      entry.isDirectory() && /^[a-z0-9][a-z0-9-]{0,39}$/.test(entry.name)
      && lstatSync(join(root, entry.name, "PROJECT.md"), { throwIfNoEntry: false })?.isFile() && registration(join(root, entry.name)))
      .map((entry) => entry.name).sort();
  } catch (error) { if (error.code === "ENOENT") return []; throw error; }
}

function resolveRepoPath(path) {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(path);
}

export function repoPath(path) {
  const resolved = realpathSync(resolveRepoPath(path));
  if (/[\x00-\x1f\x7f]/.test(resolved) || !isAbsolute(resolved) || realpathSync(git(resolved, "rev-parse", "--show-toplevel")) !== resolved) {
    throw new Error(`${path} must be the root of a local Git working tree`);
  }
  return resolved;
}

const isTable = (value) => value && typeof value === "object" && !Array.isArray(value);
const tableArray = (value) => Array.isArray(value) && value.length > 0 && value.every(isTable);

// Writes every setting the reader returned, including keys and [[tables]] this version does not use.
// `body` is the PROJECT.md text after the front matter and is kept verbatim.
export function writeSettings(project, settings, body) {
  const known = Object.keys(DEFAULTS).map((key) => tomlLine(key, settings[key] ?? DEFAULTS[key]));
  const extra = Object.keys(settings).filter((key) => !Object.hasOwn(DEFAULTS, key));
  const fields = [...known, ...extra.filter((key) => key !== "repos" && !tableArray(settings[key])).map((key) => tomlLine(key, settings[key]))];
  for (const key of ["repos", ...extra.filter((key) => key !== "repos" && tableArray(settings[key]))]) {
    for (const table of settings[key] ?? []) fields.push("", `[[${key}]]`, ...Object.entries(table).map(([name, value]) => tomlLine(name, value)));
  }
  writeAtomic(project.path("PROJECT.md"), `+++\n${fields.join("\n")}\n+++\n${body}`, true);
}

export function create(root, slug, {
  name = "", goal = "", repos = [], coordinatorProfile, threadProfile,
} = {}) {
  const project = new Project(root, slug);
  const { profiles, defaults } = readProfiles(root);
  const settings = {
    ...DEFAULTS, name, goal, repos: [...new Set(repos.map(repoPath))].map((path) => ({ path })),
    coordinator_profile: namedProfile(profiles, coordinatorProfile ?? defaults.coordinator_profile ?? DEFAULTS.coordinator_profile).name,
    thread_profile: namedProfile(profiles, threadProfile ?? defaults.thread_profile ?? DEFAULTS.thread_profile).name,
  };
  mkdirSync(root, { recursive: true });
  mkdirSync(project.dir);
  for (const dir of SUBDIRS) mkdirSync(project.path(dir), { recursive: true });
  writeAtomic(project.recordPath("TASKS.md"), "# Tasks\n\n## Backlog\n");
  writeAtomic(project.recordPath("MEMORY.md"), "# Memory\n\nIndex project facts and preferences here.\n");
  writeAtomic(project.path("routines", "pr-followup.md"), PR_FOLLOWUP);
  writeAtomic(project.path("AGENTS.md"), `# ${project.displayName(settings)}\n\nYou are the coordinator. Run \`${prefix(root)} skill\` and follow the instructions. Start each turn with \`${prefix(root)} context ${slug}\`.\n`);
  writeJson(project.path(".state", "project.json"), { owner: PROJECT_OWNER, schemaVersion: SCHEMA_VERSION, status: "active", created: now() }, true);
  writeSettings(project, settings, `\n${INSTRUCTIONS}`);
  return project;
}

export function set(project, key, value) {
  return project.lock(() => {
    const { settings, body, profiles } = project.read();
    if (["name", "goal"].includes(key)) settings[key] = value;
    else if (["coordinator_profile", "thread_profile"].includes(key)) settings[key] = namedProfile(profiles, value).name;
    else if (profileLists.includes(key)) {
      settings[key] = [...new Set(value.split(/[\s,]+/).filter(Boolean))].map((name) => namedProfile(profiles, name).name);
    } else if (key === "start_threads" && dispatchModes.includes(value)) settings[key] = value;
    else if (Object.hasOwn(DEFAULTS, key) && typeof DEFAULTS[key] === "boolean" && ["true", "false"].includes(value)) settings[key] = value === "true";
    else if (["max_parallel_threads", "auto_resolve_days"].includes(key) && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) {
      settings[key] = key === "max_parallel_threads" ? Math.max(1, Number(value)) : Number(value);
    } else if (key === "repos.add") {
      const path = repoPath(value);
      if (!settings.repos.some((repo) => repo.path === path)) settings.repos.push({ path });
    } else if (key === "repos.replace") {
      if (value.length !== 2 || !value.every(Boolean)) throw new Error("repos.replace requires OLD_PATH and NEW_PATH");
      const previous = resolveRepoPath(value[0]);
      const index = settings.repos.findIndex((repo) => repo.path === previous);
      if (index === -1) throw new Error(`repository is no longer registered: ${previous}`);
      const path = repoPath(value[1]);
      if (path !== previous && settings.repos.some((repo) => repo.path === path)) {
        throw new Error(`repository is already registered: ${path}`);
      }
      settings.repos[index] = { ...settings.repos[index], path };
    } else if (key === "repos.remove") settings.repos = settings.repos.filter((repo) => repo.path !== resolveRepoPath(value));
    else throw new Error(`invalid project setting ${key}=${value}`);
    writeSettings(project, settings, body);
    return settings;
  });
}
