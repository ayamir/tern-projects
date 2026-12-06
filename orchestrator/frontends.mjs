// Frontend registry in the data root's config.json. Projects are registered separately
// (project.mjs); a frontend only shows them, so registering one never runs host commands.
import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readJson, writeJson } from "./lib.mjs";
import { withLifecycleLock } from "./lifecycle-lock.mjs";
import { listSlugs } from "./project.mjs";
import * as tern from "./tern.mjs";

// Installed adapters: the display operations each supports, the connection settings it
// accepts, and its availability probe. Adapter IDs are fixed; config cannot name programs.
const adapters = {
  cli: { operations: ["board", "snapshot", "context"], settings: [], unavailable: () => undefined },
  tern: { operations: ["board", "snapshot", "dashboard", "focus", "native-chat"], settings: ["socket", "config_dir"], unavailable: tern.unavailable },
};
const builtin = () => ({ cli: { adapter: "cli", enabled: true }, tern: { adapter: "tern", enabled: true } });
const validId = (id) => /^[a-z][a-z0-9-]{0,31}$/.test(id ?? "");
const configFile = (root) => join(root, "config.json");

function registered(config) {
  // The CLI ships with TP, so it stays registered unless configured otherwise.
  return config.frontends && typeof config.frontends === "object" ? { cli: builtin().cli, ...config.frontends } : builtin();
}

// Why one entry is unusable, or undefined. Only that frontend is affected.
function invalid(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "configuration must be an object";
  const adapter = adapters[entry.adapter];
  if (!adapter) return `adapter ${entry.adapter} is not installed; use ${Object.keys(adapters).join(" or ")}`;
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

export function list(root, { probe = true } = {}) {
  const config = readJson(configFile(root), {});
  const preferred = defaultFrontend(root, config);
  return Object.entries(registered(config)).map(([id, entry]) => {
    const enabled = entry?.enabled !== false;
    const problem = !validId(id) ? "invalid frontend ID" : invalid(entry);
    const { adapter, enabled: _, ...settings } = entry ?? {};
    let reason = problem ?? (enabled ? undefined : `frontend ${id} is disabled`);
    if (!reason && probe) reason = adapters[adapter].unavailable(settings);
    return {
      id, adapter, enabled, default: id === preferred, available: !reason,
      operations: problem ? [] : adapters[adapter].operations, ...(reason && { reason }),
    };
  });
}

export function isEnabled(root, id) {
  return list(root, { probe: false }).some((entry) => entry.id === id && entry.enabled && !entry.reason);
}

// New attachments go through this check; disabling a frontend leaves started work running.
export function requireEnabled(root, id) {
  const entry = list(root, { probe: false }).find((item) => item.id === id);
  if (!entry) throw new Error(`frontend ${id} is not registered`);
  if (entry.reason) throw new Error(`${entry.reason}${entry.enabled ? "" : `; run tp frontend enable ${id}`}`);
}

function update(root, change) {
  mkdirSync(root, { recursive: true });
  return withLifecycleLock({ root }, () => {
    const config = readJson(configFile(root), {});
    const frontends = registered(config);
    const result = change(frontends);
    if (result.changed) writeJson(configFile(root), { ...config, frontends }, true);
    return result.entry;
  });
}

// Retrying the same ID and adapter is a no-op; a different adapter needs an explicit update.
export function register(root, id, adapter, { replace = false } = {}) {
  if (!validId(id)) throw new Error("frontend ID must be lowercase letters, digits and hyphens");
  if (!adapters[adapter]) throw new Error(`adapter ${adapter} is not installed; use ${Object.keys(adapters).join(" or ")}`);
  return update(root, (frontends) => {
    const current = frontends[id];
    if (current?.adapter === adapter) return { entry: current, changed: !readJson(configFile(root), {}).frontends?.[id] };
    if (current && !replace) throw new Error(`frontend ${id} is registered with adapter ${current.adapter}; use --update to change it`);
    frontends[id] = { adapter, enabled: current?.enabled ?? true };
    return { entry: frontends[id], changed: true };
  });
}

export function setEnabled(root, id, enabled) {
  return update(root, (frontends) => {
    if (!frontends[id]) throw new Error(`frontend ${id} is not registered`);
    frontends[id] = { ...frontends[id], enabled };
    return { entry: frontends[id], changed: true };
  });
}
