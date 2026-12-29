import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { defaultRoot, namedProfile, readProfiles, type Profile, type ProfileDefaults } from "./config.ts";
import { TP_LAUNCHER, git, humanize, now, quote, readJson, readText, validateSlug, writeAtomic, writeJson } from "./lib.ts";
import { withLifecycleLock } from "./lock.ts";
import { DEFAULTS, LOCAL_SETTINGS_FILE, SETTINGS_FILE, editRepos, editSetting, isSetting, parseLocalSettings, parseSettings, renderSettings, repoIds, settingValue, type ProjectSettings } from "./settings.ts";
import type { CoordinatorRecord, DispatcherRecord } from "./types.ts";

// .state/project.json: the registration record.
export interface ProjectState {
  owner?: string;
  schemaVersion?: number;
  status?: string;
  created?: string;
  [key: string]: unknown;
}

export type RegistrationStatus = "registered" | "foreign" | "unreadable";

export const INSTRUCTIONS_FILE = "INSTRUCTIONS.md";
const SUBDIRS = ["memory", "scripts", "routines", "threads", "activity", "gates", "inbox/done", "uploads", ".state/scratch/coordinator"];
const INSTRUCTIONS = `# 项目规则

写给在本项目工作的所有 Agent。只写长期有效的规则，任务写进 TASKS.md，事实写进 memory/。

## 目标与边界

## 工作流程

## 验证方式

## 提交与发布
`;
const PR_FOLLOWUP = '+++\non = "pr"\nevents = ["checks-failed", "review"]\nenabled = true\n+++\n\nCheck the new findings on your PR and update your report. Follow the project instructions for any changes or publishing.\n';

export function rootOf(value: string = defaultRoot()): string {
  const root = resolve(value);
  try { return realpathSync(root); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return root; throw error; }
}

export const PROJECT_OWNER = "tern-projects";
export const SCHEMA_VERSION = 2;

// "registered" for a TP record, "foreign" when the directory has none and
// "unreadable" when it has one TP cannot read.
export function registrationStatus(dir: string): RegistrationStatus {
  const file = join(dir, ".state", "project.json");
  let state: ProjectState | null;
  try {
    if (!lstatSync(file, { throwIfNoEntry: false })) return "foreign";
    state = JSON.parse(readText(file));
  } catch { return "unreadable"; }
  if (!state || typeof state !== "object" || Array.isArray(state)) return "unreadable";
  if (state.owner !== PROJECT_OWNER) return "foreign";
  return Number.isSafeInteger(state.schemaVersion) && state.schemaVersion! >= SCHEMA_VERSION ? "registered" : "unreadable";
}

export const prefix = (root: string): string => `${quote(TP_LAUNCHER)} --root ${quote(root)}`;

// .state/runs/<launch ID>: the directory of one launch.
export const runPath = (project: Project, id: string, ...parts: string[]): string => project.path(".state", "runs", id, ...parts);
export const runIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export class LocalSettingsError extends Error {}

function readLocalSettings(dir: string) {
  const path = join(dir, LOCAL_SETTINGS_FILE);
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })) return;
    const text = readFileSync(path, "utf8");
    return { text, overrides: parseLocalSettings(text) };
  } catch (error) {
    const message = (error as Error).message;
    throw new LocalSettingsError(message.startsWith(`${LOCAL_SETTINGS_FILE}:`) ? message : `${LOCAL_SETTINGS_FILE}: ${message}`, { cause: error });
  }
}

export function readProjectSettings(dir: string, defaults: ProfileDefaults = {}) {
  const shared = readText(join(dir, SETTINGS_FILE));
  const base = parseSettings(shared, defaults);
  const local = readLocalSettings(dir);
  return { settings: local ? { ...base, ...local.overrides } : base, shared, local };
}

export class Project {
  declare root: string;
  declare slug: string;
  declare dir: string;

  constructor(root: string, slug: string) {
    validateSlug(slug);
    this.root = root;
    this.slug = slug;
    this.dir = join(root, slug);
  }

  static open(root: string, slug: string): Project {
    const project = new Project(root, slug);
    if (!lstatSync(project.path(SETTINGS_FILE), { throwIfNoEntry: false })?.isFile()) throw new Error(`no project ${slug}`);
    if (registrationStatus(project.dir) !== "registered") throw new Error(`${slug} is not a registered TP project (missing or unrecognized .state/project.json)`);
    return project;
  }

  path(...parts: string[]): string { return join(this.dir, ...parts); }
  // Every project writer takes this lock, so a newer format is refused before any write.
  // Commits are short, so a writer waits briefly for a concurrent one instead of failing.
  // Ordinary records take only this project's lock, so unrelated projects write in parallel.
  // `root` also takes the data-root lock first, for changes to references other projects'
  // worktree cleanup reads (repositories, thread directories) and for the final removal.
  lock<T>(fn: () => T, { root = false, readOnly = false }: { root?: boolean; readOnly?: boolean } = {}): T {
    // Refuse a newer format before creating any lock file; the check inside the lock still decides.
    this.assertWritable();
    const wait = { wait: 15_000, readOnly };
    const records = () => withLifecycleLock({ root: this.path(".state") }, () => { this.assertWritable(); return fn(); }, ".project.lock", wait);
    return root ? withLifecycleLock(this, records, undefined, wait) : records();
  }
  get writable(): boolean {
    const version = this.state().schemaVersion;
    return !(Number.isSafeInteger(version) && version! > SCHEMA_VERSION);
  }
  assertWritable(): void {
    if (!this.writable) {
      const version = this.state().schemaVersion;
      throw new Error(`${this.slug} uses project schemaVersion ${version}; this TP writes schemaVersion ${SCHEMA_VERSION}. Files were left unchanged; upgrade TP to modify this project.`);
    }
  }
  state(): ProjectState { return readJson<ProjectState>(this.path(".state", "project.json"), {}); }
  get status(): string | undefined { return this.state().status; }
  setState(change: Partial<ProjectState>): void { this.lock(() => writeJson(this.path(".state", "project.json"), { ...this.state(), ...change }, true)); }
  coordinator(): CoordinatorRecord | null { return readJson<CoordinatorRecord>(this.path(".state", "coordinator.json")); }
  setCoordinator(record: CoordinatorRecord): void { this.lock(() => writeJson(this.path(".state", "coordinator.json"), record, true)); }
  dispatcher(): DispatcherRecord | null { return readJson<DispatcherRecord>(this.path(".state", "dispatcher.json")); }
  setDispatcher(record: DispatcherRecord): void { this.lock(() => writeJson(this.path(".state", "dispatcher.json"), record, true)); }

  read(): { settings: ProjectSettings; instructions: string; profiles: Map<string, Profile> } {
    const { profiles, defaults } = readProfiles(this.root);
    const { settings, instructions } = this.readSettings(defaults);
    return { settings, instructions, profiles };
  }

  // Diagnostics can still read the project registration when the root profiles are broken.
  readSettings(defaults: ProfileDefaults = {}) {
    try {
      return { ...readProjectSettings(this.dir, defaults), instructions: readText(this.path(INSTRUCTIONS_FILE)).trim() };
    }
    catch (error) { throw new Error(`${this.slug}: ${(error as Error).message}`, { cause: error }); }
  }

  displayName(settings: { name?: string } = this.read().settings): string { return settings.name || humanize(this.slug); }
}

// Child directories named like a project: registration status and whether project.toml is in place.
function slugDirectories(root: string): { slug: string; status: RegistrationStatus; settings: boolean }[] {
  try {
    return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && /^[a-z0-9][a-z0-9-]{0,39}$/.test(entry.name))
      .map((entry) => ({
        slug: entry.name, status: registrationStatus(join(root, entry.name)),
        settings: Boolean(lstatSync(join(root, entry.name, SETTINGS_FILE), { throwIfNoEntry: false })?.isFile()),
      }))
      .sort((first, second) => first.slug.localeCompare(second.slug));
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

// Directories with a project.toml and their registration status; listSlugs keeps registered ones.
export const projectDirectories = (root: string): { slug: string; status: RegistrationStatus }[] => slugDirectories(root).filter(({ settings }) => settings).map(({ slug, status }) => ({ slug, status }));

// Every directory with a TP registration, readable or not, even one whose project.toml is missing:
// worktree cleanup must still account for its references.
export const registrations = (root: string): { slug: string; status: RegistrationStatus; settings: boolean }[] => slugDirectories(root).filter(({ status }) => status !== "foreign");

export const listSlugs = (root: string): string[] => projectDirectories(root).filter(({ status }) => status === "registered").map(({ slug }) => slug);

export function resolveRepoPath(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(path);
}

export function repoPath(path: string): string {
  const resolved = realpathSync(resolveRepoPath(path));
  if (/[\x00-\x1f\x7f]/.test(resolved) || !isAbsolute(resolved) || realpathSync(git(resolved, "rev-parse", "--show-toplevel")) !== resolved) {
    throw new Error(`${path} must be the root of a local Git working tree`);
  }
  return resolved;
}

// A new project's repositories are references the cleanup of other projects must see.
export interface CreateOptions {
  name?: string;
  goal?: string;
  repos?: string[];
  coordinatorProfile?: string;
  threadProfile?: string;
}

export function create(root: string, slug: string, options: CreateOptions = {}): Project {
  mkdirSync(root, { recursive: true });
  return withLifecycleLock({ root }, () => createLocked(root, slug, options), undefined, { wait: 15_000 });
}

function createLocked(root: string, slug: string, {
  name = "", goal = "", repos = [], coordinatorProfile, threadProfile,
}: CreateOptions): Project {
  const project = new Project(root, slug);
  const { profiles, defaults } = readProfiles(root);
  const settings: ProjectSettings = {
    ...DEFAULTS, name: name || humanize(slug), goal, repos: [...new Set(repos.map(repoPath))].map((path) => ({ path })),
    coordinator_profile: namedProfile(profiles, coordinatorProfile ?? defaults.coordinator_profile ?? DEFAULTS.coordinator_profile).name,
    thread_profile: namedProfile(profiles, threadProfile ?? defaults.thread_profile ?? DEFAULTS.thread_profile).name,
  };
  mkdirSync(project.dir);
  for (const dir of SUBDIRS) mkdirSync(project.path(dir), { recursive: true });
  writeAtomic(project.path("TASKS.md"), "# Tasks\n\n## Backlog\n");
  writeAtomic(project.path("memory", "MEMORY.md"), "# Memory\n\nIndex project facts and preferences here.\n");
  writeAtomic(project.path("routines", "pr-followup.md"), PR_FOLLOWUP);
  writeAtomic(project.path("AGENTS.md"), agentsFile(project, settings));
  writeAtomic(project.path(INSTRUCTIONS_FILE), INSTRUCTIONS);
  writeJson(project.path(".state", "project.json"), { owner: PROJECT_OWNER, schemaVersion: SCHEMA_VERSION, status: "active", created: now() }, true);
  writeAtomic(project.path(SETTINGS_FILE), renderSettings(settings), true);
  return project;
}

// Tells an agent opened by hand in the project directory where to start.
export const agentsFile = (project: Project, settings: { name?: string }): string =>
  `# ${project.displayName(settings)}\n\nYou are the coordinator. Run \`${prefix(project.root)} skill\` and follow the instructions. Start each turn with \`${prefix(project.root)} context ${project.slug} --active\`.\n`;

export function set(project: Project, key: string, value: string | string[]): ProjectSettings {
  const repoChange = key.startsWith("repos.");
  return project.lock(() => {
    const { profiles, defaults } = readProfiles(project.root);
    const { settings, shared, local } = project.readSettings(defaults);
    const useLocal = key === "branch_owner" || (local && Object.hasOwn(local.overrides, repoChange ? "repos" : key));
    const where = useLocal ? LOCAL_SETTINGS_FILE : SETTINGS_FILE;
    const before = useLocal ? local?.text ?? "" : shared;
    // `value` is a pair of paths only for repos.replace; every other key takes one string.
    const next = repoChange ? setRepos(settings.repos, before, key, value, where)
      : isSetting(key) ? editSetting(before, key, settingValue(key, value as string, profiles), where) : undefined;
    if (next === undefined) throw new Error(`invalid project setting ${key}=${value}`);
    if (next !== before) writeAtomic(project.path(where), next, true);
    return project.read().settings;
  }, { root: repoChange });
}

function setRepos(repos: ProjectSettings["repos"], text: string, key: string, value: string | string[], where: string): string | undefined {
  const at = (path: string) => repos.findIndex((repo) => repo.path === path);
  if (key === "repos.add") {
    const path = repoPath(value as string);
    return at(path) === -1 ? editRepos(text, { add: { path } }, where) : text;
  }
  if (key === "repos.remove") {
    const index = at(resolveRepoPath(value as string));
    return index === -1 ? text : editRepos(text, { remove: index }, where);
  }
  if (key !== "repos.replace") return;
  if (value.length !== 2 || !(value as string[]).every(Boolean)) throw new Error("repos.replace requires OLD_PATH and NEW_PATH");
  const previous = resolveRepoPath(value[0]), index = at(previous);
  if (index === -1) throw new Error(`repository is no longer registered: ${previous}`);
  const path = repoPath(value[1]);
  if (path === previous) return text;
  if (at(path) !== -1) throw new Error(`repository is already registered: ${path}`);
  return editRepos(text, { move: index, path, id: repoIds(repos)[index] }, where);
}
