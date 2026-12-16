// Frontend registration and selection in the data root's config.json. The process supplies
// trusted adapters. Reading or changing the registry never loads a host implementation.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readJson, writeJson } from "./lib.ts";
import { withLifecycleLock } from "./lifecycle-lock.ts";
import { listSlugs, Project, type ProjectState } from "./project.ts";
import type { FrontendAdapter, FrontendDescriptor, FrontendSettings, HostContext, NativeChatCapability, Operation, Probe } from "./frontends/contract.ts";

interface FrontendConfigEntry {
  adapter?: unknown;
  enabled?: unknown;
  [setting: string]: unknown;
}

export interface RootConfig {
  frontends?: unknown;
  defaults?: { frontend?: string; [key: string]: unknown };
  [key: string]: unknown;
}

interface FrontendEntry<S> {
  id: string;
  adapter: string;
  enabled: boolean;
  settings: S;
}

export interface FrontendListing extends FrontendEntry<FrontendSettings> {
  default: boolean;
  available: boolean;
  endpointKey?: string;
  operations: readonly Operation[];
  reason?: string;
  version?: string;
  nativeChat?: readonly NativeChatCapability[];
  nativeChatError?: string;
}

type Adapter = FrontendAdapter<FrontendSettings>;
type Registered = Record<string, unknown>;

export interface FrontendSelection {
  id: string;
  adapter: Adapter;
  context: HostContext<FrontendSettings>;
  fallback?: { from: string; reason: string };
  probe?: Extract<Probe, { available: true }>;
}

interface ProbeCache {
  scope(frontend: FrontendSelection): string;
  results: Map<string, Promise<Probe>>;
}

const validId = (id: string): boolean => /^[a-z][a-z0-9-]{0,31}$/.test(id);
const configFile = (root: string): string => join(root, "config.json");
const entryObject = (value: unknown): value is FrontendConfigEntry => !!value && typeof value === "object" && !Array.isArray(value);
const configAt = (root: string) => readJson<RootConfig>(configFile(root), {});

function registered(config: RootConfig): Registered {
  const frontends: Registered = Object.create(null);
  // The CLI ships with TP, so it stays registered unless configured otherwise.
  frontends.cli = { adapter: "cli", enabled: true };
  if (entryObject(config.frontends)) {
    for (const [id, entry] of Object.entries(config.frontends)) frontends[id] = entry;
  } else frontends.tern = { adapter: "tern", enabled: true };
  return frontends;
}

function decode<S>(id: string, entry: FrontendConfigEntry, descriptor: FrontendDescriptor<S>): FrontendEntry<S> {
  const { adapter, enabled = true, ...settings } = entry;
  if (!validId(id)) throw new Error("invalid frontend ID");
  if (typeof enabled !== "boolean") throw new Error("enabled must be true or false");
  return { id, adapter: descriptor.id, enabled, settings: descriptor.settings(settings) };
}

// New roots prefer the CLI. Roots with legacy Tern-era projects keep Tern as the preference.
export function defaultFrontend(root: string, config: RootConfig = configAt(root)): string {
  if (config.defaults?.frontend) return config.defaults.frontend;
  const legacy = listSlugs(root).some((slug) => readJson<ProjectState>(join(root, slug, ".state", "project.json"), {}).backend === "tern");
  return legacy ? "tern" : "cli";
}

function candidates(root: string, config: RootConfig, adapter: string): [string, FrontendConfigEntry][] {
  const choices = Object.entries(registered(config)).filter((item): item is [string, FrontendConfigEntry] =>
    entryObject(item[1]) && item[1].adapter === adapter).sort(([first], [second]) => first.localeCompare(second));
  if (choices.length < 2) return choices;
  const preferred = defaultFrontend(root, config);
  const index = choices.findIndex(([id]) => id === preferred);
  if (index > 0) choices.unshift(...choices.splice(index, 1));
  return choices;
}

// Offline lookup also supplies the endpoint for older view records that stored only its key.
export function* configuredEntries<S>(root: string, descriptor: FrontendDescriptor<S>, config = configAt(root)): Generator<FrontendEntry<S>> {
  for (const [id, raw] of candidates(root, config, descriptor.id)) {
    try { yield decode(id, raw, descriptor); }
    catch { /* An invalid entry only affects that ID. */ }
  }
}

// The legacy executor and migration use this offline lookup.
export function active<S>(root: string, descriptor: FrontendDescriptor<S>, config = configAt(root)): FrontendEntry<S> | undefined {
  for (const entry of configuredEntries(root, descriptor, config)) if (entry.enabled) return entry;
}

function update<T>(root: string, change: (frontends: Registered, config: RootConfig) => { entry: T; changed: boolean }): T {
  mkdirSync(root, { recursive: true });
  return withLifecycleLock({ root }, () => {
    const config = configAt(root);
    const frontends = registered(config);
    const result = change(frontends, config);
    if (result.changed) writeJson(configFile(root), { ...config, frontends }, true);
    return result.entry;
  });
}

export function setEnabled(root: string, id: string, enabled: boolean): FrontendConfigEntry {
  return update(root, (frontends) => {
    const current = frontends[id];
    if (!validId(id) || !entryObject(current)) throw new Error(`frontend ${id} is not registered`);
    const entry = { ...current, enabled };
    frontends[id] = entry;
    return { entry, changed: true };
  });
}

export function requireOperation(frontend: FrontendSelection, operation: Operation): void {
  const operations = frontend.probe?.operations ?? frontend.adapter.operations;
  if (!operations.includes(operation)) {
    const reason = operation === "native-chat" && frontend.probe?.nativeChatError;
    throw new Error(`frontend ${frontend.id} does not support ${operation}; ${reason || `it supports ${operations.join(", ")}`}`);
  }
}

interface SelectOptions {
  project?: string;
  fallback?: boolean;
  defaultAdapter?: string;
  operation?: Operation;
}

const operationMethods: Partial<Record<Operation, keyof Adapter>> = {
  "attach-view": "attachView", "list-views": "listViews", focus: "focusView", "close-view": "closeView",
  "install-plugin": "installPlugin", "native-chat": "nativeChat",
};

export function createRegistry(adapters: readonly Adapter[]) {
  const installed = new Map<string, Adapter>();
  for (const adapter of adapters) {
    if (installed.has(adapter.id)) throw new Error(`duplicate frontend adapter ${adapter.id}`);
    for (const operation of adapter.operations) {
      const method = operationMethods[operation];
      if (method && !adapter[method]) throw new Error(`adapter ${adapter.id} declares ${operation} without ${method}`);
    }
    installed.set(adapter.id, adapter);
  }
  const lookup = (id: unknown): Adapter => {
    const adapter = typeof id === "string" && installed.get(id);
    if (!adapter) throw new Error(`adapter ${typeof id === "string" ? id : "(missing or invalid)"} is not installed; use ${[...installed.keys()].join(" or ")}`);
    return adapter;
  };
  const bind = (root: string, project: string | undefined, entry: FrontendEntry<FrontendSettings>, adapter: Adapter): FrontendSelection => ({
    id: entry.id, adapter, context: { root, project, frontendId: entry.id, settings: entry.settings },
  });
  const configured = (root: string, id: string, raw: unknown, project: string | undefined, allowDisabled = false): FrontendSelection => {
    if (raw === undefined) throw new Error(`frontend ${id} is not registered`);
    if (!entryObject(raw)) throw new Error("configuration must be an object");
    const adapter = lookup(raw.adapter);
    const entry = decode(id, raw, adapter);
    if (!entry.enabled && !allowDisabled) throw new Error(`frontend ${id} is disabled`);
    return bind(root, project, entry, adapter);
  };
  const preferredFor = (root: string, config: RootConfig, adapterId: string, project?: string): FrontendSelection => {
    const adapter = lookup(adapterId);
    const found = active(root, adapter, config);
    if (found) return bind(root, project, found, adapter);
    const candidate = candidates(root, config, adapterId)[0];
    if (!candidate) throw new Error(`no ${adapterId} frontend is registered; run tp frontend add ${adapterId} --adapter ${adapterId}`);
    const [id, raw] = candidate;
    try { decode(id, raw, adapter); }
    catch (error) { throw new Error(`frontend ${id}: ${(error as Error).message}`); }
    throw new Error(`frontend ${id} is disabled; run tp frontend enable ${id}`);
  };
  const probe = async (frontend: FrontendSelection): Promise<Probe> => {
    const status = await frontend.adapter.probe(frontend.context);
    if (!status.available) return status;
    return { ...status, operations: status.operations.filter((operation) => frontend.adapter.operations.includes(operation)) };
  };
  const listedProbe = (frontend: FrontendSelection, cache?: ProbeCache): Promise<Probe> => {
    if (!cache) return probe(frontend);
    const key = JSON.stringify([frontend.context.root, frontend.id, frontend.adapter.id, cache.scope(frontend)]);
    const saved = cache.results.get(key);
    if (saved) return saved;
    const result = probe(frontend);
    cache.results.set(key, result);
    return result;
  };
  const usable = async (frontend: FrontendSelection): Promise<FrontendSelection> => {
    const status = await probe(frontend);
    if (!status.available) throw new Error(status.reason);
    return { ...frontend, probe: status };
  };

  return {
    active(root: string, adapterId: string, project?: string): FrontendSelection | undefined {
      const adapter = lookup(adapterId);
      const entry = active(root, adapter);
      if (entry) return bind(root, project, entry, adapter);
    },
    requireActive(root: string, adapterId: string, project?: string): FrontendSelection {
      return preferredFor(root, configAt(root), adapterId, project);
    },
    configured(root: string, id: string, project?: string, { allowDisabled = false } = {}): FrontendSelection {
      return configured(root, id, registered(configAt(root))[id], project, allowDisabled);
    },
    async list(root: string, project?: string, cache?: ProbeCache): Promise<FrontendListing[]> {
      const config = configAt(root);
      const preferred = defaultFrontend(root, config);
      return Promise.all(Object.entries(registered(config)).map(async ([id, raw]) => {
        const adapter = entryObject(raw) && typeof raw.adapter === "string" ? raw.adapter : "";
        const base = { id, adapter, enabled: !entryObject(raw) || raw.enabled !== false, default: id === preferred };
        try {
          const frontend = configured(root, id, raw, project, true);
          const status: Probe = base.enabled ? await listedProbe(frontend, cache) : { available: false, reason: `frontend ${id} is disabled` };
          return { ...base, ...(!status.available && { reason: status.reason }), available: status.available, settings: frontend.context.settings,
            ...(status.endpointKey && { endpointKey: status.endpointKey }), ...(status.version && { version: status.version }),
            ...(status.available && status.nativeChat && { nativeChat: status.nativeChat }),
            ...(status.available && status.nativeChatError && { nativeChatError: status.nativeChatError }),
            operations: status.available ? status.operations : [] };
        } catch (error) {
          return { ...base, available: false, settings: {}, operations: [], reason: (error as Error).message };
        }
      }));
    },
    // An explicit ID must be usable before dispatch. Only a preference can fall back to CLI.
    async select(root: string, requested: string | undefined, { project, fallback = true, defaultAdapter, operation }: SelectOptions = {}): Promise<FrontendSelection> {
      const config = configAt(root);
      const all = registered(config);
      const active = requested === undefined && defaultAdapter ? preferredFor(root, config, defaultAdapter, project) : undefined;
      const preferred = requested ?? active?.id ??
        ((project && Project.open(root, project).read().settings.frontend) || defaultFrontend(root, config));
      let selected: FrontendSelection;
      try { selected = await usable(active ?? configured(root, preferred, all[preferred], project)); }
      catch (error) {
        const reason = (error as Error).message;
        if (requested !== undefined || !fallback || defaultAdapter) {
          throw new Error(`frontend ${preferred} is unavailable: ${reason}`);
        }
        for (const [id, raw] of Object.entries(all)) {
          if (id === preferred || !entryObject(raw) || raw.adapter !== "cli") continue;
          try {
            const cli = await usable(configured(root, id, raw, project));
            if (operation) requireOperation(cli, operation);
            return { ...cli, fallback: { from: preferred, reason } };
          } catch { /* Try the next configured CLI. */ }
        }
        throw new Error(`no frontend is available: ${reason}`);
      }
      if (operation) requireOperation(selected, operation);
      return selected;
    },
    register(root: string, id: string, adapterId: string, { replace = false, settings }: { replace?: boolean; settings?: unknown } = {}): FrontendConfigEntry {
      if (!validId(id)) throw new Error("frontend ID must be lowercase letters, digits and hyphens");
      const adapter = lookup(adapterId);
      if (settings !== undefined && (!entryObject(settings) || Object.hasOwn(settings, "adapter") || Object.hasOwn(settings, "enabled"))) {
        throw new Error("frontend settings must be an object without adapter or enabled");
      }
      return update(root, (frontends, config) => {
        const raw = frontends[id];
        const current = entryObject(raw) ? raw : undefined;
        const sameAdapter = current?.adapter === adapterId;
        if (sameAdapter && settings === undefined) {
          decode(id, current, adapter);
          return { entry: current, changed: !(entryObject(config.frontends) && Object.hasOwn(config.frontends, id)) };
        }
        const validated = adapter.settings(settings ?? {});
        const entry = { ...validated, adapter: adapterId, enabled: current?.enabled !== false };
        if (current && !replace && !isDeepStrictEqual({ enabled: true, ...current }, entry)) {
          throw new Error(`frontend ${id} is registered with adapter ${current.adapter}; use --update to change it`);
        }
        frontends[id] = entry;
        return { entry, changed: !isDeepStrictEqual(current, entry) };
      });
    },
  };
}
