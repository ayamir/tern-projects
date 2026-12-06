// Frontend registry in the data root's config.json. Projects are registered separately
// (project.mjs); a frontend only shows them, so registering one never runs host commands.
// Availability probes belong to each adapter and are passed in by the entry point.
import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readJson, writeJson } from "./lib.mjs";
import { withLifecycleLock } from "./lifecycle-lock.mjs";
import { listSlugs } from "./project.mjs";

// Installed adapters: the display operations each supports and the connection settings it
// accepts. Adapter IDs are fixed; config cannot name programs.
const adapters = new Map([
  ["cli", { operations: ["board", "snapshot", "context"], settings: [] }],
  ["tern", { operations: ["board", "snapshot", "dashboard", "focus", "native-chat"], settings: ["socket", "config_dir"] }],
]);
const installed = () => [...adapters.keys()].join(" or ");
const validId = (id) => /^[a-z][a-z0-9-]{0,31}$/.test(id ?? "");
const configFile = (root) => join(root, "config.json");
const entryObject = (value) => value && typeof value === "object" && !Array.isArray(value);

function registered(config) {
  const frontends = Object.create(null);
  // The CLI ships with TP, so it stays registered unless configured otherwise.
  frontends.cli = { adapter: "cli", enabled: true };
  if (entryObject(config.frontends)) {
    for (const [id, entry] of Object.entries(config.frontends)) frontends[id] = entry;
  } else frontends.tern = { adapter: "tern", enabled: true };
  return frontends;
}

// Why one entry is unusable, or undefined. Only that frontend is affected.
function invalid(id, entry) {
  if (!validId(id)) return "invalid frontend ID";
  if (!entryObject(entry)) return "configuration must be an object";
  const adapter = adapters.get(entry.adapter);
  if (!adapter) return `adapter ${entry.adapter} is not installed; use ${installed()}`;
  if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") return "enabled must be true or false";
  for (const [key, value] of Object.entries(entry)) {
    if (key === "adapter" || key === "enabled") continue;
    if (!adapter.settings.includes(key)) return `setting ${key} is not supported by the ${entry.adapter} adapter`;
    if (typeof value !== "string" || !isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) return `${key} must be an absolute path`;
  }
}

// New roots prefer the CLI; roots with legacy Tern-era projects keep Tern as the preference.
export function defaultFrontend(root, config = readJson(configFile(root), {})) {
  if (config.defaults?.frontend) return config.defaults.frontend;
  const legacy = listSlugs(root).some((slug) => readJson(join(root, slug, ".state", "project.json"), {}).backend === "tern");
  return legacy ? "tern" : "cli";
}

function entries(root, config) {
  return Object.entries(registered(config)).map(([id, entry]) => {
    const problem = invalid(id, entry);
    const { adapter, enabled = true, ...settings } = entryObject(entry) ? entry : {};
    return { id, adapter, enabled: enabled !== false, settings: problem ? {} : settings, problem };
  });
}

// `probes` maps an adapter ID to a function returning why it is unavailable, if it is.
export function list(root, probes = {}) {
  const config = readJson(configFile(root), {});
  const preferred = defaultFrontend(root, config);
  return entries(root, config).map(({ id, adapter, enabled, settings, problem }) => {
    let reason = problem ?? (enabled ? undefined : `frontend ${id} is disabled`);
    if (!reason && Object.hasOwn(probes, adapter)) reason = probes[adapter](settings);
    return {
      id, adapter, enabled, default: id === preferred, available: !reason, settings,
      operations: problem ? [] : adapters.get(adapter).operations, ...(reason && { reason }),
    };
  });
}

// The enabled, valid frontend that uses this adapter: the default one if it qualifies,
// otherwise the first by ID. Board, dashboard and doctor all observe through this entry.
export function active(root, adapter) {
  const config = readJson(configFile(root), {});
  const usable = entries(root, config).filter((entry) => entry.adapter === adapter && entry.enabled && !entry.problem)
    .sort((first, second) => first.id.localeCompare(second.id));
  if (usable.length < 2) return usable[0];
  const preferred = defaultFrontend(root, config);
  return usable.find(({ id }) => id === preferred) ?? usable[0];
}

// New attachments go through this check; disabling a frontend leaves started work running.
export function requireActive(root, adapter) {
  const found = active(root, adapter);
  if (found) return found;
  const candidate = entries(root, readJson(configFile(root), {})).find((entry) => entry.adapter === adapter);
  if (candidate?.problem) throw new Error(`frontend ${candidate.id}: ${candidate.problem}`);
  if (candidate) throw new Error(`frontend ${candidate.id} is disabled; run tp frontend enable ${candidate.id}`);
  throw new Error(`no ${adapter} frontend is registered; run tp frontend add ${adapter} --adapter ${adapter}`);
}

function update(root, change) {
  mkdirSync(root, { recursive: true });
  return withLifecycleLock({ root }, () => {
    const config = readJson(configFile(root), {});
    const frontends = registered(config);
    const result = change(frontends, config);
    if (result.changed) writeJson(configFile(root), { ...config, frontends }, true);
    return result.entry;
  });
}

// Retrying the same ID and adapter is a no-op; a different adapter needs an explicit update.
export function register(root, id, adapter, { replace = false } = {}) {
  if (!validId(id)) throw new Error("frontend ID must be lowercase letters, digits and hyphens");
  if (!adapters.has(adapter)) throw new Error(`adapter ${adapter} is not installed; use ${installed()}`);
  return update(root, (frontends, config) => {
    const current = frontends[id];
    if (current?.adapter === adapter) return { entry: current, changed: !(entryObject(config.frontends) && Object.hasOwn(config.frontends, id)) };
    if (current && !replace) throw new Error(`frontend ${id} is registered with adapter ${current.adapter}; use --update to change it`);
    frontends[id] = { adapter, enabled: current?.enabled ?? true };
    return { entry: frontends[id], changed: true };
  });
}

export function setEnabled(root, id, enabled) {
  return update(root, (frontends) => {
    if (!validId(id) || !entryObject(frontends[id])) throw new Error(`frontend ${id} is not registered`);
    frontends[id] = { ...frontends[id], enabled };
    return { entry: frontends[id], changed: true };
  });
}

// Display operations belong to frontends: one the selected frontend lacks is refused with what it offers.
export function requireOperation({ id, adapter }, operation) {
  const { operations } = adapters.get(adapter);
  if (!operations.includes(operation)) throw new Error(`frontend ${id} does not support ${operation}; it supports ${operations.join(", ")}`);
}

// The frontend for opening or dispatching. An explicit ID must be usable now, so an unusable
// one fails before anything is launched. Otherwise the root's preference is used; when it is
// unusable and `fallback` allows, an available CLI frontend is chosen and the reason reported.
export function select(root, requested, probes = {}, { fallback = true } = {}) {
  const config = readJson(configFile(root), {});
  const all = entries(root, config);
  const preferred = requested ?? defaultFrontend(root, config);
  const why = (entry) => {
    if (!entry) return `frontend ${preferred} is not registered`;
    if (entry.problem) return entry.problem;
    if (!entry.enabled) return `frontend ${entry.id} is disabled`;
    if (Object.hasOwn(probes, entry.adapter)) return probes[entry.adapter](entry.settings);
  };
  const wanted = all.find(({ id }) => id === preferred);
  const reason = why(wanted);
  if (!reason) return { id: wanted.id, adapter: wanted.adapter, settings: wanted.settings };
  if (requested !== undefined || !fallback) throw new Error(`frontend ${preferred} is unavailable: ${reason}`);
  const cli = all.find((entry) => entry.adapter === "cli" && entry.id !== preferred && !why(entry));
  if (!cli) throw new Error(`no frontend is available: ${reason}`);
  return { id: cli.id, adapter: cli.adapter, settings: cli.settings, fallback: { from: preferred, reason } };
}
