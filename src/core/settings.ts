// project.toml: the settings TP knows, where each one lives in the file, and edits that keep the
// rest of the text as written. Pure: project.ts reads and writes the file.
import { basename } from "node:path";
import { namedProfile, validateProfileName, type Profile, type ProfileDefaults } from "./config.ts";
import { parseToml, scanToml, tomlLine, type TomlPairItem, type TomlTableItem } from "./toml.ts";

export const SETTINGS_FILE = "project.toml";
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
  max_pending_gates: number;
  nudge: boolean;
  mute: boolean;
  pr_checks: boolean;
  policy_id: string;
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
  start_threads: "propose", max_parallel_threads: 10, auto_resolve_days: 7, idle_grace_seconds: 45, max_pending_gates: 3, nudge: true, mute: false, pr_checks: true, policy_id: "",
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
  max_pending_gates: ["workflow", "max_pending_gates"],
  nudge: ["workflow", "nudge"], mute: ["workflow", "mute"], pr_checks: ["workflow", "pr_checks"], policy_id: ["workflow", "policy_id"],
  memory_max_bytes: ["doctor", "memory_max_bytes"], tasks_max_bytes: ["doctor", "tasks_max_bytes"], rules_max_bytes: ["doctor", "rules_max_bytes"],
  notify_command: ["notify", "command"],
};
const keys = Object.keys(LOCATIONS) as SettingKey[];
const positive = new Set<SettingKey>(["max_parallel_threads", "memory_max_bytes", "tasks_max_bytes", "rules_max_bytes"]);
const profileLists = new Set<SettingKey>(["coordinator_profiles", "thread_profiles"]);
const profileNames = new Set<SettingKey>(["coordinator_profile", "dispatcher_profile", "thread_profile"]);

// What to put in an optional setting that is not set, shown as a comment in a new project.toml.
const HINTS: Partial<Record<SettingKey, string>> = {
  frontend: '# frontend = "tern"               # 默认取 config.json 的 defaults.frontend',
  worktree_root: '# worktree_root = "/path/to/dir"  # worktree 的父目录，默认建在主仓旁',
  dispatcher_profile: '# dispatcher = "codex"            # 默认与 coordinator 相同',
  policy_id: '# policy_id = "baseline"          # 账本记录上的策略标签',
  notify_command: '# command = ["bash", "./scripts/notify.sh"]  # 有告警或新闸门时执行，stdin 收到 JSON',
};

const label = (key: SettingKey): string => LOCATIONS[key].filter(Boolean).join(".");
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

function problemWith(key: SettingKey, value: unknown): string | undefined {
  const fallback = DEFAULTS[key];
  if (Array.isArray(fallback)) return isStringList(value) ? undefined : "must be an array of strings";
  if (typeof value !== typeof fallback) return `must be a ${typeof fallback}`;
  if (typeof value === "number" && value < (positive.has(key) ? 1 : 0)) return `must be ${positive.has(key) ? "positive" : "zero or more"}`;
  if (key === "start_threads" && !dispatchModes.includes(value as string)) return "takes propose or auto";
  if (key === "policy_id" && !/^[A-Za-z0-9._-]{0,64}$/.test(value as string)) return "takes up to 64 letters, digits, dots, underscores or hyphens";
}

// Unknown keys are ignored here and kept in the file by editSettings.
export function parseSettings(text: string, defaults: ProfileDefaults = {}, where = SETTINGS_FILE): ProjectSettings {
  const file = parseToml(text, where);
  if (file.schema_version !== SETTINGS_VERSION) throw new Error(`${where}: schema_version must be ${SETTINGS_VERSION}`);
  const fallbacks = { ...DEFAULTS, coordinator_profile: defaults.coordinator_profile ?? DEFAULTS.coordinator_profile, thread_profile: defaults.thread_profile ?? DEFAULTS.thread_profile };
  const settings: Record<string, unknown> = {};
  for (const key of keys) {
    const [table, name] = LOCATIONS[key];
    const source = table === null ? file : file[table] ?? {};
    if (typeof source !== "object" || Array.isArray(source)) throw new Error(`${where}: ${table} must be a [${table}] table`);
    const value = (source as Record<string, unknown>)[name] ?? fallbacks[key];
    const problem = problemWith(key, value);
    if (problem) throw new Error(`${where}: ${label(key)} ${problem}`);
    if (profileLists.has(key)) (value as string[]).forEach(validateProfileName);
    if (profileNames.has(key) && value) validateProfileName(value as string);
    settings[key] = value;
  }
  const repos = file.repos ?? [];
  const valid = (repo: unknown): repo is RepoEntry => {
    const { path, default_branch } = (repo ?? {}) as Partial<RepoEntry>;
    return typeof path === "string" && (default_branch === undefined || typeof default_branch === "string");
  };
  if (!Array.isArray(repos) || !(repos as unknown[]).every(valid)) throw new Error(`${where}: repos must be [[repos]] tables with a path`);
  try { repoIds(repos as unknown as RepoEntry[]); }
  catch (error) { throw new Error(`${where}: ${(error as Error).message}`, { cause: error }); }
  return { ...settings as unknown as KnownSettings, repos: repos as unknown as RepoEntry[] };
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
  ...(["id", "path", "default_branch"] as const).filter((key) => repo[key] !== undefined).map((key) => tomlLine(key, repo[key]))];

// The project.toml of a new project.
export function renderSettings(settings: ProjectSettings): string {
  const lines = [tomlLine("schema_version", SETTINGS_VERSION)];
  let current: string | null = null;
  for (const key of keys) {
    const [table, name] = LOCATIONS[key], value = settings[key];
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
  parseSettings(text, {}, where);
  return text;
}

export function editSetting(text: string, key: SettingKey, value: KnownSettings[SettingKey], where = SETTINGS_FILE): string {
  const { lines, end, pairs, tables, replace } = scan(text, where);
  const [table, name] = LOCATIONS[key], line = tomlLine(name, value);
  const found = pairs.find((item) => item.key === name && (item.table?.name ?? null) === table);
  const at = table === null ? pairs.filter((item) => !item.table).at(-1)?.end : tables.find((item) => item.name === table)?.end;
  return apply(lines, [found ? replace(found, line) : at !== undefined ? { start: at, end: at, lines: [line] } : { start: end, end, lines: ["", `[${table}]`, line] }], where);
}

export type RepoChange = { add: RepoEntry } | { remove: number } | { move: number; path: string; id?: string };

// `remove` and `move` take the repository's position in [[repos]].
export function editRepos(text: string, change: RepoChange, where = SETTINGS_FILE): string {
  const { lines, end, pairs, tables, replace } = scan(text, where);
  const blocks = tables.filter(({ name }) => name === "repos");
  if ("add" in change) {
    const at = blocks.at(-1)?.end ?? end;
    return apply(lines, [{ start: at, end: at, lines: repoLines(change.add) }], where);
  }
  const block = blocks["remove" in change ? change.remove : change.move];
  if ("remove" in change) return apply(lines, [{ start: block.start - (lines[block.start - 1] === "" ? 1 : 0), end: block.end, lines: [] }], where);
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
