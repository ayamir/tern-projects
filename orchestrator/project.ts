import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { defaultRoot, namedProfile, readProfiles, validateProfileName, type Profile, type ProfileDefaults } from "./config.ts";
import { TP_LAUNCHER, git, humanize, now, parseToml, quote, readJson, readText, scanToml, splitFront, tomlLine, validateSlug, writeAtomic, writeJson, type TomlPairItem, type TomlTableItem } from "./lib.ts";
import { holds, withLifecycleLock } from "./lifecycle-lock.ts";
import type { CoordinatorRecord, DispatcherRecord } from "./types.ts";

export type StartThreads = "propose" | "auto";

// A repository registered in PROJECT.md ([[repos]]).
export interface RepoEntry {
  path: string;
  id?: string;
}

// PROJECT.md front-matter settings TP knows, with their defaults.
export interface KnownSettings {
  name: string;
  goal: string;
  frontend: string;
  coordinator_profile: string;
  thread_profile: string;
  coordinator_profiles: string[];
  thread_profiles: string[];
  start_threads: StartThreads;
  max_parallel_threads: number;
  auto_resolve_days: number;
  nudge: boolean;
  mute: boolean;
  pr_checks: boolean;
  internal_server_ssh: boolean;
  lark: boolean;
  browser: boolean;
  local_test_runtime: boolean;
  ide_test_runtime: boolean;
  release_packaging: boolean;
}

// PROJECT.md front matter after defaults are applied. Unknown keys are kept as written.
export interface ProjectSettings extends KnownSettings {
  dispatcher_profile?: string;
  repos: RepoEntry[];
  [key: string]: unknown;
}

// .state/project.json: the registration record.
export interface ProjectState {
  owner?: string;
  schemaVersion?: number;
  status?: string;
  created?: string;
  backend?: string;
  [key: string]: unknown;
}

export type RegistrationStatus = "registered" | "foreign" | "unreadable";

const DEFAULTS: KnownSettings = {
  name: "", goal: "", frontend: "", coordinator_profile: "codex", thread_profile: "codex",
  coordinator_profiles: [], thread_profiles: [], start_threads: "propose",
  max_parallel_threads: 10, auto_resolve_days: 7, nudge: true, mute: false, pr_checks: true,
  internal_server_ssh: false, lark: false, browser: false, local_test_runtime: false, ide_test_runtime: false,
  release_packaging: false,
};
const dispatchModes: string[] = ["propose", "auto"];
const profileLists = ["coordinator_profiles", "thread_profiles"] as const;
const SUBDIRS = ["agent/records/memory", "agent/scratch/coordinator", "routines", "threads", "inbox/done", "library", "uploads", ".state"];
const INSTRUCTIONS = "# Instructions\n\nWrite the project's standing instructions here.\n";
const PR_FOLLOWUP = '+++\non = "pr"\nevents = ["checks-failed", "review"]\nenabled = true\n+++\n\nCheck the new findings on your PR and update your report. Follow the project instructions for any changes or publishing.\n';

export function rootOf(value: string = defaultRoot()): string {
  const root = resolve(value);
  try { return realpathSync(root); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return root; throw error; }
}

const JOIN_ROOT = Symbol("join root protocol");

export const PROJECT_OWNER = "tern-projects";
export const SCHEMA_VERSION = 2;

// "registered" for a current owner record or a recognizable legacy TP record (backend "tern"),
// "foreign" when the directory has no TP record, "unreadable" when it has one TP cannot read.
export function registrationStatus(dir: string): RegistrationStatus {
  const file = join(dir, ".state", "project.json");
  let state: ProjectState | null;
  try {
    if (!lstatSync(file, { throwIfNoEntry: false })) return "foreign";
    state = JSON.parse(readText(file));
  } catch { return "unreadable"; }
  if (!state || typeof state !== "object" || Array.isArray(state)) return "unreadable";
  if (state.owner === PROJECT_OWNER) return Number.isSafeInteger(state.schemaVersion) && state.schemaVersion! >= SCHEMA_VERSION ? "registered" : "unreadable";
  return state.owner === undefined && state.schemaVersion === undefined && state.backend === "tern" ? "registered" : "foreign";
}

// Present while TP versions that only know the root lock still write this root (#13 migration).
// Every write then takes the root lock. Older TP also registers `tp new --repo` without any lock,
// so worktree cleanup keeps every directory while the marker exists.
export const LEGACY_WRITERS = ".legacy-writers";
export const legacyWriters = (root: string): boolean => Boolean(lstatSync(join(root, LEGACY_WRITERS), { throwIfNoEntry: false }));

// Turns the legacy protocol on before an older TP may write. Under the root lock it writes the
// marker, then takes each project lock once: a writer that entered before the marker held only
// its project lock and has finished when this returns; every later writer takes the root lock.
// Off removes the marker; run it only after every older TP has been upgraded or stopped.
export function setLegacyWriters(root: string, enabled: boolean): void {
  mkdirSync(root, { recursive: true });
  const marker = join(root, LEGACY_WRITERS);
  return withLifecycleLock({ root }, () => {
    if (!enabled) return rmSync(marker, { force: true });
    writeAtomic(marker, "Older TP versions write this data root; remove with tp legacy-writers off after upgrading them.\n", true);
    for (const { slug } of slugDirectories(root)) {
      const state = join(root, slug, ".state");
      if (lstatSync(join(state, ".project.lock"), { throwIfNoEntry: false })) withLifecycleLock({ root: state }, () => {}, ".project.lock", { wait: 15_000 });
    }
  }, undefined, { wait: 15_000 });
}

export const prefix = (root: string): string => `${quote(TP_LAUNCHER)} --root ${quote(root)}`;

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
    if (!lstatSync(project.path("PROJECT.md"), { throwIfNoEntry: false })?.isFile()) throw new Error(`no project ${slug}`);
    if (registrationStatus(project.dir) !== "registered") throw new Error(`${slug} is not a registered TP project (missing or unrecognized .state/project.json)`);
    return project;
  }

  path(...parts: string[]): string { return join(this.dir, ...parts); }
  agentPath(...parts: string[]): string { return this.path("agent", ...parts); }
  recordPath(...parts: string[]): string {
    const directory = this.agentPath("records");
    return lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() ? join(directory, ...parts) : this.path(...parts);
  }
  // Every project writer takes this lock, so a newer format is refused before any write.
  // Commits are short, so a writer waits briefly for a concurrent one instead of failing.
  // Ordinary records take only this project's lock, so unrelated projects write in parallel.
  // `root` also takes the data-root lock first, for changes to references other projects'
  // worktree cleanup reads (repositories, thread directories) and for the final removal.
  // A root with legacy writers keeps their protocol: every write takes the root lock.
  lock<T>(fn: () => T, { root = false, readOnly = false }: { root?: boolean; readOnly?: boolean } = {}): T {
    // Refuse a newer format before creating any lock file; the check inside the lock still decides.
    this.assertWritable();
    const wait = { wait: 15_000, readOnly }, state = this.path(".state");
    const records = () => withLifecycleLock({ root: state }, () => { this.assertWritable(); return fn(); }, ".project.lock", wait);
    // A nested write keeps the lock its caller holds, even if tp legacy-writers on landed meanwhile:
    // the root lock cannot be taken after a project lock.
    if (!root && holds(state, ".project.lock")) return records();
    if (root || legacyWriters(this.root)) return withLifecycleLock(this, records, undefined, wait);
    // setLegacyWriters drains project locks after writing its marker. A writer that checked
    // before the marker and locked after the drain sees it here and joins the root protocol.
    const result: T | typeof JOIN_ROOT = withLifecycleLock({ root: state }, () => legacyWriters(this.root) ? JOIN_ROOT : records(), ".project.lock", wait);
    return result === JOIN_ROOT ? this.lock(fn, { root: true, readOnly }) : result;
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
  // Registered before schemaVersion 2; only these keep the repository-name grant rules.
  get legacy(): boolean { return this.state().owner !== PROJECT_OWNER; }
  get status(): string | undefined { return this.state().status; }
  setState(change: Partial<ProjectState>): void { this.lock(() => writeJson(this.path(".state", "project.json"), { ...this.state(), ...change }, true)); }
  coordinator(): CoordinatorRecord | null { return readJson<CoordinatorRecord>(this.path(".state", "coordinator.json")); }
  setCoordinator(record: CoordinatorRecord): void { this.lock(() => writeJson(this.path(".state", "coordinator.json"), record, true)); }
  dispatcher(): DispatcherRecord | null { return readJson<DispatcherRecord>(this.path(".state", "dispatcher.json")); }
  setDispatcher(record: DispatcherRecord): void { this.lock(() => writeJson(this.path(".state", "dispatcher.json"), record, true)); }

  read(): { settings: ProjectSettings; instructions: string; profiles: Map<string, Profile> } {
    const { profiles, defaults } = readProfiles(this.root);
    return { ...this.readSettings(defaults), profiles };
  }

  // Diagnostics can still read the project registration when the root profiles are broken.
  readSettings(defaults: ProfileDefaults = {}): { settings: ProjectSettings; instructions: string } {
    const split = splitFront(readText(this.path("PROJECT.md")));
    if (!split) throw new Error(`${this.slug}: PROJECT.md has no front matter`);
    const front = parseToml(split.front, this.path("PROJECT.md"));
    const { coordinator_profile, thread_profile } = defaults;
    const fields: Record<string, unknown> = {
      ...DEFAULTS, coordinator_profile: coordinator_profile ?? DEFAULTS.coordinator_profile,
      thread_profile: thread_profile ?? DEFAULTS.thread_profile, ...front, repos: front.repos ?? [],
    };
    if (!dispatchModes.includes(fields.start_threads as string)) throw new Error(`${this.slug}: start_threads takes propose or auto`);
    const { repos } = fields;
    if (!Array.isArray(repos) || repos.some((repo) => typeof repo !== "object" || typeof (repo as Partial<RepoEntry>).path !== "string")) {
      throw new Error(`${this.slug}: repos must be [[repos]] tables with a path`);
    }
    try { repoIds(repos as RepoEntry[]); } catch (error) { throw new Error(`${this.slug}: ${(error as Error).message}`, { cause: error }); }
    for (const key of profileLists) {
      const names = fields[key];
      if (!Array.isArray(names) || names.some((name: unknown) => typeof name !== "string")) {
        throw new Error(`${this.slug}: ${key} must be an array of profile names`);
      }
      names.forEach(validateProfileName);
    }
    if (fields.dispatcher_profile !== undefined) {
      if (typeof fields.dispatcher_profile !== "string") throw new Error(`${this.slug}: dispatcher_profile must be a string`);
      validateProfileName(fields.dispatcher_profile);
    }
    // Every other setting TP knows keeps the type of its default, so a hand-edited value cannot break its callers.
    for (const [key, fallback] of Object.entries(DEFAULTS)) {
      if (typeof fields[key] !== typeof fallback) throw new Error(`${this.slug}: ${key} must be a ${typeof fallback}`);
    }
    return { settings: fields as ProjectSettings, instructions: split.body.trim() };
  }

  displayName(settings: { name?: string } = this.read().settings): string { return settings.name || humanize(this.slug); }
}

// Child directories named like a project: registration status and whether PROJECT.md is in place.
function slugDirectories(root: string): { slug: string; status: RegistrationStatus; settings: boolean }[] {
  try {
    return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && /^[a-z0-9][a-z0-9-]{0,39}$/.test(entry.name))
      .map((entry) => ({
        slug: entry.name, status: registrationStatus(join(root, entry.name)),
        settings: Boolean(lstatSync(join(root, entry.name, "PROJECT.md"), { throwIfNoEntry: false })?.isFile()),
      }))
      .sort((first, second) => first.slug.localeCompare(second.slug));
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

// Directories with a PROJECT.md and their registration status; listSlugs keeps registered ones.
export const projectDirectories = (root: string): { slug: string; status: RegistrationStatus }[] => slugDirectories(root).filter(({ settings }) => settings).map(({ slug, status }) => ({ slug, status }));

// Every directory with a TP registration, readable or not, even one whose PROJECT.md is missing:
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

// Stable repository IDs, aligned with repos. An explicit id must be unique in the project. A
// repository without one keeps its directory name as ID unless another repository claims that name;
// repos.replace writes the ID down so it survives the move.
export function repoIds(repos: readonly { path?: string; id?: unknown }[]): (string | undefined)[] {
  const explicit = new Set<string>(), automatic = new Map<string, number>();
  for (const repo of repos) {
    if (repo.id === undefined) {
      const id = basename(repo.path ?? "");
      automatic.set(id, (automatic.get(id) ?? 0) + 1);
    } else if (typeof repo.id !== "string" || !repo.id || /[\x00-\x1f\x7f]/.test(repo.id)) {
      throw new Error(`invalid repos.id ${JSON.stringify(repo.id)}`);
    } else if (explicit.has(repo.id)) throw new Error(`duplicate repos.id ${repo.id}; each repository needs its own ID`);
    else explicit.add(repo.id);
  }
  return repos.map((repo) => {
    if (repo.id !== undefined) return repo.id as string;
    const id = basename(repo.path ?? "");
    return id && !explicit.has(id) && automatic.get(id) === 1 ? id : undefined;
  });
}

export function writeSettings(project: Project, settings: ProjectSettings, body: string): void {
  const fields = (Object.keys(DEFAULTS) as (keyof typeof DEFAULTS)[]).map((key) => tomlLine(key, settings[key] ?? DEFAULTS[key]));
  for (const repo of settings.repos) fields.push("", "[[repos]]", tomlLine("path", repo.path));
  writeAtomic(project.path("PROJECT.md"), `+++\n${fields.join("\n")}\n+++\n${body}`, true);
}

// Rewrites only the settings that changed and keeps every other line of PROJECT.md as written,
// including comments, blank lines, unknown keys and tables.
function updateSettings(project: Project, before: ProjectSettings & { paths: string[]; ids: (string | undefined)[] }, after: ProjectSettings): void {
  const file = project.path("PROJECT.md");
  const split = splitFront(readText(file))!;
  const { lines, items, comment } = scanToml(split.front, file);
  const edits: { start: number; end: number; lines: string[] }[] = [];
  const replace = (item: TomlPairItem, text: string) => edits.push({ start: item.start, end: item.end, lines: [`${text}${comment(item.end - 1) && ` ${comment(item.end - 1).trimStart()}`}`] });
  const top = items.filter((item): item is TomlPairItem => item.type === "pair" && !item.table);
  for (const key of Object.keys(after)) {
    if (key === "repos" || JSON.stringify(after[key]) === JSON.stringify(before[key])) continue;
    const found = top.findLast((item) => item.key === key);
    const at = top.at(-1)?.end ?? 0;
    if (found) replace(found, tomlLine(key, after[key]));
    else edits.push({ start: at, end: at, lines: [tomlLine(key, after[key])] });
  }
  const blocks = items.filter((item): item is TomlTableItem => item.type === "table" && item.name === "repos");
  const kept = after.repos.map((repo) => before.repos.indexOf(repo));
  before.repos.forEach((repo, index) => {
    const block = blocks[index], position = after.repos.indexOf(repo);
    if (position === -1) edits.push({ start: block.start - (lines[block.start - 1] === "" ? 1 : 0), end: block.end, lines: [] });
    else if (repo.path !== before.paths[index]) {
      const path = items.find((item): item is TomlPairItem => item.type === "pair" && item.table === block && item.key === "path");
      if (path) replace(path, tomlLine("path", repo.path));
      else edits.push({ start: block.end, end: block.end, lines: [tomlLine("path", repo.path)] });
      // Pushed after the path edit so an insertion at the same line stays above it.
      if (repo.id !== before.ids[index]) edits.push({ start: block.start + 1, end: block.start + 1, lines: [tomlLine("id", repo.id)] });
    }
  });
  const added = after.repos.filter((_, index) => kept[index] === -1);
  if (added.length) {
    const at = blocks.at(-1)?.end ?? (lines.at(-1) === "" ? lines.length - 1 : lines.length);
    edits.push({ start: at, end: at, lines: added.flatMap((repo) => ["", "[[repos]]", tomlLine("path", repo.path)]) });
  }
  for (const { start, end, lines: text } of edits.sort((first, second) => second.start - first.start)) lines.splice(start, end - start, ...text);
  const front = lines.join("\n");
  parseToml(front, file);
  writeAtomic(file, `+++\n${front}+++\n${split.body}`, true);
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
    ...DEFAULTS, name, goal, repos: [...new Set(repos.map(repoPath))].map((path) => ({ path })),
    coordinator_profile: namedProfile(profiles, coordinatorProfile ?? defaults.coordinator_profile ?? DEFAULTS.coordinator_profile).name,
    thread_profile: namedProfile(profiles, threadProfile ?? defaults.thread_profile ?? DEFAULTS.thread_profile).name,
  };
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

export function set(project: Project, key: string, value: string | string[]): ProjectSettings {
  return project.lock(() => {
    const { settings, profiles } = project.read();
    // `value` is a pair of paths only for repos.replace; every other key takes one string.
    const text = value as string, fields = settings as Record<string, unknown>;
    const before = { ...settings, repos: [...settings.repos], paths: settings.repos.map((repo) => repo.path), ids: settings.repos.map((repo) => repo.id) };
    if (["name", "goal", "frontend"].includes(key)) fields[key] = value;
    else if (["coordinator_profile", "dispatcher_profile", "thread_profile"].includes(key)) fields[key] = namedProfile(profiles, text).name;
    else if ((profileLists as readonly string[]).includes(key)) {
      fields[key] = [...new Set(text.split(/[\s,]+/).filter(Boolean))].map((name) => namedProfile(profiles, name).name);
    } else if (key === "start_threads" && dispatchModes.includes(text)) fields[key] = value;
    else if (Object.hasOwn(DEFAULTS, key) && typeof DEFAULTS[key as keyof KnownSettings] === "boolean" && ["true", "false"].includes(text)) fields[key] = value === "true";
    else if (["max_parallel_threads", "auto_resolve_days", "governance_max_pending_gates"].includes(key) && /^\d+$/.test(text) && Number.isSafeInteger(Number(value))) {
      fields[key] = key === "max_parallel_threads" ? Math.max(1, Number(value)) : Number(value);
    } else if (key === "repos.add") {
      const path = repoPath(text);
      if (!settings.repos.some((repo) => repo.path === path)) settings.repos.push({ path });
    } else if (key === "repos.replace") {
      if (value.length !== 2 || !(value as string[]).every(Boolean)) throw new Error("repos.replace requires OLD_PATH and NEW_PATH");
      const previous = resolveRepoPath(value[0]);
      const index = settings.repos.findIndex((repo) => repo.path === previous);
      if (index === -1) throw new Error(`repository is no longer registered: ${previous}`);
      const path = repoPath(value[1]);
      if (path !== previous && settings.repos.some((repo) => repo.path === path)) {
        throw new Error(`repository is already registered: ${path}`);
      }
      settings.repos[index].id ??= repoIds(settings.repos)[index];
      settings.repos[index].path = path;
    } else if (key === "repos.remove") settings.repos = settings.repos.filter((repo) => repo.path !== resolveRepoPath(text));
    else throw new Error(`invalid project setting ${key}=${value}`);
    updateSettings(project, before, settings);
    return settings;
  }, { root: key.startsWith("repos.") });
}
