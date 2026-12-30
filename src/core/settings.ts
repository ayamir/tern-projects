// Project settings, their locations in TOML, and edits that keep the rest of the text as written.
import { basename } from "node:path";
import { namedProfile, validateProfileName, type Profile, type ProfileDefaults } from "./config.ts";
import { parseToml, scanToml, tomlLine, type TomlPairItem, type TomlTable, type TomlTableItem } from "./toml.ts";

export const SETTINGS_FILE = "project.toml";
export const LOCAL_SETTINGS_FILE = "project.local.toml";
export const SETTINGS_VERSION = 2;

export type StartThreads = "propose" | "auto";
const dispatchModes: readonly string[] = ["propose", "auto"];

// A repository registered under [[repos]].
export interface RepoEntry {
  path: string;
  id?: string;
  default_branch?: string;
}

export interface KnownSettings {
  name: string;
  goal: string;
  frontend: string;
  worktree_root: string;
  coordinator_profile: string;
  dispatcher_profile: string;
  thread_profile: string;
  coordinator_profiles: string[];
  thread_profiles: string[];
  start_threads: StartThreads;
  max_parallel_threads: number;
  auto_resolve_days: number;
  idle_grace_seconds: number;
  dispatcher_fresh_after_turns: number;
  max_pending_gates: number;
  nudge: boolean;
  mute: boolean;
  pr_checks: boolean;
  policy_id: string;
  branch_owner: string;
  memory_max_bytes: number;
  tasks_max_bytes: number;
  rules_max_bytes: number;
  notify_command: string[];
}

export interface ProjectSettings extends KnownSettings {
  repos: RepoEntry[];
}

export type SettingKey = keyof KnownSettings;

export const DEFAULTS: Readonly<KnownSettings> = {
  name: "", goal: "", frontend: "", worktree_root: "",
  coordinator_profile: "codex", dispatcher_profile: "", thread_profile: "codex", coordinator_profiles: [], thread_profiles: [],
  start_threads: "propose", max_parallel_threads: 10, auto_resolve_days: 7, idle_grace_seconds: 45, max_pending_gates: 3, nudge: true, mute: false, pr_checks: true, policy_id: "", branch_owner: "",
  dispatcher_fresh_after_turns: 40,
  memory_max_bytes: 3072, tasks_max_bytes: 8192, rules_max_bytes: 10240,
  notify_command: [],
};

// Setting → its table (null for the top level) and key in project.toml.
const LOCATIONS: Readonly<Record<SettingKey, readonly [table: string | null, key: string]>> = {
  name: [null, "name"], goal: [null, "goal"], frontend: [null, "frontend"], worktree_root: [null, "worktree_root"],
  coordinator_profile: ["profiles", "coordinator"], dispatcher_profile: ["profiles", "dispatcher"], thread_profile: ["profiles", "default_thread"],
  coordinator_profiles: ["profiles", "allowed_coordinators"], thread_profiles: ["profiles", "allowed_threads"],
  start_threads: ["workflow", "start_threads"], max_parallel_threads: ["workflow", "max_parallel_threads"],
  auto_resolve_days: ["workflow", "auto_resolve_days"], idle_grace_seconds: ["workflow", "idle_grace_seconds"],
  dispatcher_fresh_after_turns: ["workflow", "dispatcher_fresh_after_turns"],
  max_pending_gates: ["workflow", "max_pending_gates"],
  nudge: ["workflow", "nudge"], mute: ["workflow", "mute"], pr_checks: ["workflow", "pr_checks"], policy_id: ["workflow", "policy_id"],
  branch_owner: ["workflow", "branch_owner"],
  memory_max_bytes: ["doctor", "memory_max_bytes"], tasks_max_bytes: ["doctor", "tasks_max_bytes"], rules_max_bytes: ["doctor", "rules_max_bytes"],
  notify_command: ["notify", "command"],
};
const keys = Object.keys(LOCATIONS) as SettingKey[];
const positive = new Set<SettingKey>(["max_parallel_threads", "memory_max_bytes", "tasks_max_bytes", "rules_max_bytes"]);
const profileLists = new Set<SettingKey>(["coordinator_profiles", "thread_profiles"]);
const profileNames = new Set<SettingKey>(["coordinator_profile", "dispatcher_profile", "thread_profile"]);
const localTables = ["profiles", "workflow", "notify"];
const repoFields = ["id", "path", "default_branch"] as const;

// What to put in an optional setting that is not set, shown as a comment in a new project.toml.
const HINTS: Partial<Record<SettingKey, string>> = {
  frontend: '# frontend = "tern"               # 默认取 config.json 的 defaults.frontend',
  worktree_root: '# worktree_root = "/path/to/dir"  # worktree 的父目录，默认建在主仓旁',
  dispatcher_profile: '# dispatcher = "codex"            # 默认与 coordinator 相同',
  policy_id: '# policy_id = "baseline"          # 账本记录上的策略标签',
  notify_command: '# command = ["bash", "./scripts/notify.sh"]  # 有告警或新闸门时执行，stdin 收到 JSON',
};

const label = (key: SettingKey): string => LOCATIONS[key].filter(Boolean).join(".");
const localFields = new Set(["frontend", "worktree_root", ...keys.filter((key) => localTables.includes(LOCATIONS[key][0] ?? "")).map(label)]);
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

function problemWith(key: SettingKey, value: unknown): string | undefined {
  const fallback = DEFAULTS[key];
  if (Array.isArray(fallback)) return isStringList(value) ? undefined : "must be an array of strings";
  if (typeof value !== typeof fallback) return `must be a ${typeof fallback}`;
  if (typeof value === "number" && value < (positive.has(key) ? 1 : 0)) return `must be ${positive.has(key) ? "positive" : "zero or more"}`;
  if (key === "start_threads" && !dispatchModes.includes(value as string)) return "takes propose or auto";
  if (key === "policy_id" && !/^[A-Za-z0-9._-]{0,64}$/.test(value as string)) return "takes up to 64 letters, digits, dots, underscores or hyphens";
  if (key === "branch_owner" && value !== "" && !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(value as string)) {
    return "takes up to 32 lowercase letters, digits, underscores or hyphens, starting with a letter or digit";
  }
}

function parseFields(file: TomlTable, where: string, fallbacks?: KnownSettings): Partial<KnownSettings> {
  const settings: Record<string, unknown> = {};
  for (const key of keys) {
    const [table, name] = LOCATIONS[key];
    const source = table === null ? file : file[table] ?? {};
    if (typeof source !== "object" || Array.isArray(source)) throw new Error(`${where}: ${table} must be a [${table}] table`);
    const value = (source as Record<string, unknown>)[name] ?? fallbacks?.[key];
    if (value === undefined) continue;
    const problem = problemWith(key, value);
    if (problem) throw new Error(`${where}: ${label(key)} ${problem}`);
    if (profileLists.has(key)) (value as string[]).forEach(validateProfileName);
    if (profileNames.has(key) && value) validateProfileName(value as string);
    settings[key] = value;
  }
  return settings as Partial<KnownSettings>;
}

function parseRepos(repos: unknown, where: string): RepoEntry[] {
  const valid = (repo: unknown): repo is RepoEntry => {
    const { path, default_branch } = (repo ?? {}) as Partial<RepoEntry>;
    return typeof path === "string" && (default_branch === undefined || typeof default_branch === "string");
  };
  if (!Array.isArray(repos) || !repos.every(valid)) throw new Error(`${where}: repos must be [[repos]] tables with a path`);
  try { repoIds(repos); }
  catch (error) { throw new Error(`${where}: ${(error as Error).message}`, { cause: error }); }
  return repos;
}

// Unknown keys in the shared file are ignored and kept by the editors.
export function parseSettings(text: string, defaults: ProfileDefaults = {}, where = SETTINGS_FILE): ProjectSettings {
  const file = parseToml(text, where);
  if (file.schema_version !== SETTINGS_VERSION) throw new Error(`${where}: schema_version must be ${SETTINGS_VERSION}`);
  const fallbacks = { ...DEFAULTS, coordinator_profile: defaults.coordinator_profile ?? DEFAULTS.coordinator_profile, thread_profile: defaults.thread_profile ?? DEFAULTS.thread_profile };
  return { ...parseFields(file, where, fallbacks) as KnownSettings, repos: parseRepos(file.repos ?? [], where) };
}

export function parseLocalSettings(text: string): Partial<ProjectSettings> {
  const where = LOCAL_SETTINGS_FILE;
  const file = parseToml(text, where, { strict: true });
  const settings = parseFields(file, where);
  const unknown = (field: string) => { throw new Error(`${where}: ${field} cannot be set here`); };
  for (const [name, value] of Object.entries(file)) {
    if (localTables.includes(name)) {
      for (const key of Object.keys(value)) {
        if (!localFields.has(`${name}.${key}`)) unknown(`${name}.${key}`);
      }
    } else if (name !== "repos" && !localFields.has(name)) unknown(name);
  }
  if (file.repos === undefined) return settings;
  const repos = parseRepos(file.repos, where);
  for (const repo of repos) {
    for (const key of Object.keys(repo)) {
      if (!repoFields.some((field) => field === key)) unknown(`repos.${key}`);
    }
  }
  return { ...settings, repos };
}

// Settings tp set changes. A notification command is edited in the file.
export const isSetting = (key: string): key is SettingKey => Object.hasOwn(DEFAULTS, key) && key !== "notify_command";

// A setting from its text on the command line.
export function settingValue(name: SettingKey, text: string, profiles: Map<string, Profile>): KnownSettings[SettingKey] {
  const fallback = DEFAULTS[name];
  if (profileNames.has(name)) return namedProfile(profiles, text).name;
  if (profileLists.has(name)) return [...new Set(text.split(/[\s,]+/).filter(Boolean))].map((item) => namedProfile(profiles, item).name);
  const value = typeof fallback === "boolean" ? { true: true, false: false }[text]
    : typeof fallback === "number" ? (/^\d+$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : undefined) : text;
  if (value === undefined || problemWith(name, value)) throw new Error(`invalid project setting ${name}=${text}`);
  return value;
}

const repoLines = (repo: RepoEntry): string[] => ["", "[[repos]]",
  ...repoFields.filter((key) => repo[key] !== undefined).map((key) => tomlLine(key, repo[key]))];

// The project.toml of a new project.
export function renderSettings(settings: ProjectSettings): string {
  const lines = [tomlLine("schema_version", SETTINGS_VERSION)];
  let current: string | null = null;
  for (const key of keys) {
    const [table, name] = LOCATIONS[key], value = settings[key];
    if (key === "branch_owner" && !value) continue;
    if (table !== current) lines.push("", `[${current = table}]`);
    lines.push(HINTS[key] && !(value as string | string[]).length ? HINTS[key] : tomlLine(name, value));
  }
  return `${[...lines, ...settings.repos.flatMap(repoLines)].join("\n")}\n`;
}

// Edits change one setting or repository and keep every other line as written, including comments,
// blank lines, unknown keys and tables.
interface Edit { start: number; end: number; lines: string[] }

function scan(text: string, where: string) {
  const { lines, items, comment } = scanToml(text, where);
  return {
    lines, end: lines.at(-1) === "" ? lines.length - 1 : lines.length,
    pairs: items.filter((item): item is TomlPairItem => item.type === "pair"),
    tables: items.filter((item): item is TomlTableItem => item.type === "table"),
    replace(item: TomlPairItem, line: string): Edit {
      const note = comment(item.end - 1).trimStart();
      return { start: item.start, end: item.end, lines: [note ? `${line} ${note}` : line] };
    },
  };
}

function apply(lines: readonly string[], edits: readonly Edit[], where: string): string {
  const next = [...lines];
  for (const { start, end, lines: added } of edits.toSorted((first, second) => second.start - first.start)) next.splice(start, end - start, ...added);
  const text = next.join("\n");
  if (where === LOCAL_SETTINGS_FILE) parseLocalSettings(text);
  else parseSettings(text, {}, where);
  return text;
}

export function editSetting(text: string, key: SettingKey, value: KnownSettings[SettingKey], where = SETTINGS_FILE): string {
  const { lines, end, pairs, tables, replace } = scan(text, where);
  const [table, name] = LOCATIONS[key], line = tomlLine(name, value);
  const found = pairs.find((item) => item.key === name && (item.table?.name ?? null) === table);
  const at = table === null ? pairs.filter((item) => !item.table).at(-1)?.end : tables.find((item) => item.name === table)?.end;
  const edit = found ? replace(found, line)
    : at !== undefined ? { start: at, end: at, lines: [line] }
    : { start: end, end, lines: [...(end > 0 ? [""] : []), `[${table}]`, line] };
  return apply(lines, [edit], where);
}

export type RepoChange = { add: RepoEntry } | { remove: number } | { move: number; path: string; id?: string };

// `remove` and `move` take the repository's position in [[repos]].
export function editRepos(text: string, change: RepoChange, where = SETTINGS_FILE): string {
  const { lines, end, pairs, tables, replace } = scan(text, where);
  const blocks = tables.filter(({ name }) => name === "repos");
  const local = where === LOCAL_SETTINGS_FILE;
  if ("add" in change) {
    const at = blocks.at(-1)?.end ?? end;
    const edits: Edit[] = [{ start: at, end: at, lines: repoLines(change.add) }];
    const empty = local && pairs.find((item) => !item.table && item.key === "repos");
    if (empty) edits.push({ start: empty.start, end: empty.end, lines: [] });
    return apply(lines, edits, where);
  }
  const block = blocks["remove" in change ? change.remove : change.move];
  if ("remove" in change) {
    const edits: Edit[] = [{ start: block.start - (lines[block.start - 1] === "" ? 1 : 0), end: block.end, lines: [] }];
    // Keep replacing the shared list after removing the last local repository.
    if (local && blocks.length === 1) {
      const at = pairs.filter((item) => !item.table).at(-1)?.end ?? 0;
      edits.push({ start: at, end: at, lines: ["repos = []"] });
    }
    return apply(lines, edits, where);
  }
  const own = pairs.filter((item) => item.table === block);
  return apply(lines, [
    replace(own.find((item) => item.key === "path")!, tomlLine("path", change.path)),
    // After the path edit, so an insertion at the same line stays above it.
    ...(change.id !== undefined && !own.some((item) => item.key === "id") ? [{ start: block.start + 1, end: block.start + 1, lines: [tomlLine("id", change.id)] }] : []),
  ], where);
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
