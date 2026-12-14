import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { REPO, readJson, sha256, writeJson } from "../lib.ts";
import { configuredEntries } from "../frontends.ts";
import { prefix } from "../project.ts";
import { runIdPattern } from "../runs.ts";
import { current, endpointPattern, location, owner, prepare, projectFor, readNative, serialized, viewFile, writeView } from "./paseo-bindings.ts";
import { endpoint, endpointKey, object, paseoHome, PaseoUnavailable, requirePaseo, withPaseo } from "./paseo-host.ts";
import { closeNative, findNative, nativeCapabilities, nativeChat, nativeRef, validateProvider } from "./paseo-native.ts";
import { paseoDescriptor, paseoUrl, type PaseoSettings } from "./paseo-settings.ts";
import type { NativeBinding } from "./paseo-bindings.ts";
import type { PaseoHost } from "./paseo-host.ts";
import type { AttachedView, CloseViewOptions, FrontendAdapter, HostContext, LaunchTarget, ViewObservation, ViewQuery, ViewRef } from "./contract.ts";

const id = paseoDescriptor.id;
const pluginId = "tp-dashboard";
const tp = join(REPO, "bin", "tp.ts");
const CREATE_GRACE_MS = 60_000;

interface Terminal {
  id: string;
  name: string;
  cwd: string;
  workspaceId: string;
}

interface Creation {
  name: string;
  serverId: string;
  instance?: string;
  createdAt?: number;
  url?: string;
  frontendId?: string;
  workspace?: string;
}

interface Binding {
  launchId: string;
  frontendId: string;
  url: string;
  serverId: string;
  terminal: Terminal;
}

const marker = (target: LaunchTarget) =>
  "TP " + target.project + "/" + owner(target) + " " + sha256(target.root + "\0" + target.launchId).slice(0, 16) + " ";

function terminal(value: unknown): Terminal {
  const { id, name, cwd, workspaceId } = object(value);
  if (typeof id !== "string" || !id || typeof name !== "string" || typeof cwd !== "string" || typeof workspaceId !== "string" || !workspaceId) {
    throw new Error("Paseo returned an invalid terminal locator");
  }
  return { id, name, cwd, workspaceId };
}

async function inventory(host: PaseoHost, targets: readonly LaunchTarget[]): Promise<Terminal[]> {
  requirePaseo(host, "list-views");
  const { terminals } = await host.request("list_terminals_request", "list_terminals_response");
  if (!Array.isArray(terminals)) throw new Error("Paseo did not return a terminal inventory");
  const prefixes = targets.map(marker);
  return terminals.map(object).filter(({ name }) => prefixes.some((prefix) => isMarked(name, prefix))).map(terminal);
}

async function workspaceDirectory(host: PaseoHost, workspaceId: string): Promise<string> {
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const { entries, pageInfo } = await host.request("fetch_workspaces_request", "fetch_workspaces_response", {
      filter: { includeBackground: true }, page: { limit: 200, cursor },
    });
    if (!Array.isArray(entries)) throw new Error("Paseo did not return a workspace inventory");
    const workspace = entries.map(object).find((item) => item.id === workspaceId);
    if (workspace) {
      const cwd = workspace.workspaceDirectory ?? workspace.projectRootPath;
      if (typeof cwd !== "string" || !isAbsolute(cwd)) throw new Error("Paseo workspace has no absolute directory");
      return cwd;
    }
    const next = object(pageInfo).nextCursor;
    cursor = typeof next === "string" && !cursors.has(next) ? next : undefined;
    if (cursor) cursors.add(cursor);
  } while (cursor);
  throw new Error("Paseo workspace " + workspaceId + " is not active or does not exist");
}

async function kill(host: PaseoHost, view: Terminal): Promise<void> {
  requirePaseo(host, "close-view");
  const result = await host.request("kill_terminal_request", "kill_terminal_response", { terminalId: view.id });
  if (result.terminalId !== view.id || result.success !== true) throw new Error("Paseo could not confirm closure of terminal " + view.id);
}

function readBinding(target: LaunchTarget, key: string, dir: string): Binding | undefined {
  try {
    const { launchId, frontendId, url, serverId, terminal: saved } = object(readJson(viewFile(dir)));
    if (launchId !== target.launchId || typeof frontendId !== "string" || typeof url !== "string" || typeof serverId !== "string") return;
    if (paseoUrl(url) !== url || endpointKey(url) !== key) return;
    const view = terminal(saved);
    if (!isMarked(view.name, marker(target))) return;
    return { launchId, frontendId, url, serverId, terminal: view };
  } catch { /* An invalid association has no authority over a host terminal. */ }
}

function isMarked(name: unknown, prefix: string): boolean {
  return typeof name === "string" && name.startsWith(prefix) && runIdPattern.test(name.slice(prefix.length));
}

function sameTerminal(a: Terminal, b: Terminal): boolean {
  return a.id === b.id && a.name === b.name && a.workspaceId === b.workspaceId && a.cwd === b.cwd;
}

function viewRef(target: LaunchTarget, key: string, binding: Binding): ViewRef {
  const { url, serverId, frontendId, terminal } = binding;
  return { target, adapter: id, frontendId, endpointKey: key, viewId: terminal.id,
    locator: { url, machine: serverId, workspace: terminal.workspaceId, terminal: terminal.id, name: terminal.name } };
}

function readCreation(target: LaunchTarget, path: string): Creation | undefined {
  const record = readJson<Creation>(path);
  if (record && typeof record.serverId === "string" && isMarked(record.name, marker(target))) return record;
}

function pendingRef(target: LaunchTarget, key: string, attempt: Creation, ctx?: HostContext<PaseoSettings>): ViewRef | undefined {
  // An earlier TP stored neither the URL nor the frontend ID in its creation record.
  const fallback = ctx ? { id: ctx.frontendId, settings: ctx.settings }
    : attempt.url === undefined ? [...configuredEntries(target.root, paseoDescriptor)].find(({ settings }) => endpointKey(endpoint(settings)) === key)
    : undefined;
  const url = attempt.url ?? (fallback && endpoint(fallback.settings));
  if (!url || endpointKey(url) !== key) return;
  return { target, adapter: id, frontendId: attempt.frontendId ?? fallback?.id ?? id, endpointKey: key, viewId: attempt.name,
    locator: { url, machine: attempt.serverId, name: attempt.name, state: "creating" } };
}

async function listViews(ctx: HostContext<PaseoSettings> | undefined, targets: readonly LaunchTarget[], { recorded, includePending }: ViewQuery): Promise<ViewObservation> {
  const selected = ctx && endpointKey(endpoint(ctx.settings));
  const pending: ViewRef[] = [];
  const groups = new Map<string, { target: LaunchTarget; binding: Binding | NativeBinding }[]>();
  for (const target of targets) {
    if (!runIdPattern.test(target.launchId)) continue;
    const dir = location(projectFor(target, ctx), target.launchId);
    let keys: string[];
    try { keys = readdirSync(dir).filter((name) => endpointPattern.test(name)).sort(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const key of keys) {
      if (selected && key !== selected) continue;
      const endpointDir = join(dir, key);
      if (recorded && includePending) {
        const attempt = readCreation(target, join(endpointDir, "creation.json"));
        const ref = attempt && pendingRef(target, key, attempt, ctx);
        if (ref) pending.push(ref);
        const native = readNative(target, key, endpointDir, true);
        if (native) pending.push(nativeRef(target, key, native, true));
      }
      const group = groups.get(key) ?? [];
      for (const binding of [readBinding(target, key, endpointDir), readNative(target, key, endpointDir)]) {
        if (binding) group.push({ target, binding });
      }
      if (group.length) groups.set(key, group);
    }
  }
  const batches = await Promise.all([...groups].map(async ([key, group]): Promise<ViewObservation> => {
    const failed = (message: string) => {
      const error = group[0].binding.url + " · " + message;
      return { error, issues: [...new Set(group.map(({ binding }) => binding.frontendId))]
        .map((frontendId) => ({ message: error, frontendId, endpointKey: key })) };
    };
    if (recorded) return { views: group.map(({ target, binding }) => "terminal" in binding ? viewRef(target, key, binding) : nativeRef(target, key, binding)) };
    try {
      return await withPaseo(ctx?.settings ?? { url: group[0].binding.url }, async (host) => {
        const terminals = group.filter((item) => "terminal" in item.binding);
        const results = await Promise.allSettled([
          terminals.length ? inventory(host, terminals.map(({ target }) => target)).then((shown) => terminals.flatMap(({ target, binding }) => {
            if ("terminal" in binding && binding.serverId === host.serverId && shown.some((view) => sameTerminal(view, binding.terminal))) {
              return [viewRef(target, key, binding)];
            }
            return [];
          })) : [],
          ...group.map(async ({ target, binding }) => !("terminal" in binding) && await findNative(host, binding) ? [nativeRef(target, key, binding)] : []),
        ]);
        const errors = results.flatMap((result) => result.status === "rejected" ? [(result.reason as Error).message] : []);
        return { views: results.flatMap((result) => result.status === "fulfilled" ? result.value : []),
          ...(errors.length && failed(errors.join("; "))) };
      });
    } catch (error) {
      return { views: [], ...failed((error as Error).message) };
    }
  }));
  const errors = batches.flatMap(({ error }) => error ? [error] : []);
  return { views: [...batches.flatMap(({ views }) => views), ...pending],
    ...(errors.length && { error: errors.join("; "), issues: batches.flatMap(({ issues }) => issues ?? []) }) };
}

class CreationRejected extends Error {}

async function attachView(ctx: HostContext<PaseoSettings>, target: LaunchTarget): Promise<AttachedView> {
  const project = projectFor(target, ctx), url = endpoint(ctx.settings), key = endpointKey(url);
  const dir = join(location(project, target.launchId), key), pending = join(dir, "creation.json");
  const recover = "reconcile with: " + prefix(target.root) + " view close " + target.project + " " + owner(target) + " --frontend " + ctx.frontendId;
  const different = () => new CreationRejected("Paseo returned a different terminal; " + recover);
  prepare(project, target, dir);
  return serialized(dir, async () => {
    const config = project.lock(() => current(project, target));
    let created: Creation | undefined;
    let binding: Binding;
    try {
      binding = await withPaseo(ctx.settings, async (host) => {
        requirePaseo(host, "attach-view");
        const existing = await inventory(host, [target]);
        const previous = readCreation(target, pending);
        if (existing.length > 1) throw new Error("Several Paseo terminals match this launch; close the duplicate terminals in Paseo");
        const bind = (terminal: Terminal): Binding => ({ launchId: target.launchId, frontendId: ctx.frontendId, url, serverId: host.serverId, terminal });
        if (existing.length) {
          const view = existing[0];
          if (previous?.serverId === host.serverId && previous.name === view.name && previous.workspace && view.workspaceId !== previous.workspace) {
            throw different();
          }
          return bind(view);
        }

        const { instance } = host;
        if (previous?.serverId === host.serverId) {
          const since = typeof previous.createdAt === "number" ? previous.createdAt : statSync(pending).mtimeMs;
          const retry = previous.instance && instance ? previous.instance !== instance : Date.now() - since >= CREATE_GRACE_MS;
          if (!retry) throw new Error("Previous Paseo create is still unconfirmed; " + recover);
        }
        if (previous) rmSync(pending, { force: true });
        const { workspace } = ctx.settings;
        const cwd = workspace ? await workspaceDirectory(host, workspace) : config.cwd;
        created = { name: marker(target) + randomUUID(), serverId: host.serverId, instance,
          createdAt: Date.now(), url, frontendId: ctx.frontendId, workspace };
        writeJson(pending, created, true);
        const result = await host.request("create_terminal_request", "create_terminal_response", {
          cwd, workspaceId: workspace, name: created.name, command: process.execPath,
          args: [tp, "--root", target.root, "view", "tui", target.project, owner(target), "--launch-id", target.launchId],
        });
        if (result.terminal === null && typeof result.error === "string") {
          rmSync(pending, { force: true });
          const hint = workspace ? "" : ". Register the launch directory in Paseo or set a workspace ID on the frontend";
          throw new CreationRejected(result.error + hint);
        }
        const view = terminal(result.terminal);
        if (view.name !== created.name || (workspace && view.workspaceId !== workspace)) throw different();
        return bind(view);
      });
    } catch (error) {
      if (!created || error instanceof CreationRejected) throw error;
      // A lost receipt can leave a terminal on the host. Only this attempt's name counts
      // as a creation by this call, and an inconclusive inventory leaves the intent in place.
      const attempt = created;
      const found = await withPaseo(ctx.settings, async (host) => {
        if (host.serverId !== attempt.serverId) return;
        const matches = await inventory(host, [target]);
        return matches.find((view) => view.name === attempt.name) ?? (matches.length === 1 ? matches[0] : undefined);
      }).catch(() => undefined);
      if (!found) throw new Error("Paseo terminal creation was unconfirmed: " + (error as Error).message + "; " + recover);
      if (attempt.workspace && found.workspaceId !== attempt.workspace) throw different();
      if (found.name !== attempt.name) created = undefined;
      binding = { launchId: target.launchId, frontendId: ctx.frontendId, url, serverId: attempt.serverId, terminal: found };
    }
    try {
      project.lock(() => {
        current(project, target);
        writeView(dir, "terminal", binding);
        rmSync(pending, { force: true });
      });
    } catch (error) {
      if (created) {
        const attempt = created;
        try {
          await withPaseo(ctx.settings, async (host) => {
            if (host.serverId !== attempt.serverId) return;
            const live = (await inventory(host, [target])).find((view) => view.name === attempt.name && sameTerminal(view, binding.terminal));
            if (live) await kill(host, live);
          });
          rmSync(pending, { force: true });
        } catch { /* A failed rollback leaves the creation intent available for inspection. */ }
      }
      throw error;
    }
    return { view: viewRef(target, key, binding), reused: !created };
  });
}

async function closeView(view: ViewRef, options: CloseViewOptions): Promise<void> {
  if (view.adapter !== id || !endpointPattern.test(view.endpointKey)) throw new Error("invalid Paseo view reference");
  if (view.locator.agent) return closeNative(view, options);
  const { skipOffline } = options;
  const project = projectFor(view.target), dir = join(location(project, view.target.launchId), view.endpointKey);
  const pending = view.locator.state === "creating";
  const file = join(dir, "creation.json");
  project.assertWritable();
  await serialized(dir, async () => {
    const attempt = pending ? readCreation(view.target, file) : undefined;
    const binding = pending ? undefined : readBinding(view.target, view.endpointKey, dir);
    const record = attempt ?? binding;
    if (!record) return;
    if (attempt && (attempt.name !== view.viewId || attempt.serverId !== view.locator.machine)) return;
    if (binding && (binding.terminal.id !== view.viewId || binding.terminal.name !== view.locator.name || binding.serverId !== view.locator.machine)) return;
    const url = record.url ?? view.locator.url;
    if (endpointKey(url) !== view.endpointKey) throw new Error("invalid Paseo endpoint for this view");
    let found: boolean;
    try {
      found = await withPaseo({ url }, async (host) => {
        // A replacement daemon cannot confirm the old terminal's identity.
        if (host.serverId !== record.serverId) return false;
        requirePaseo(host, "close-view");
        const shown = await inventory(host, [view.target]);
        const matches = shown.filter((terminal) => attempt ? terminal.name === attempt.name
          : binding && sameTerminal(terminal, binding.terminal));
        if (matches.length > 1) throw new Error("Several Paseo terminals match this view; close the duplicate terminals in Paseo");
        // Paseo can also return [] when inventory fails. Treat a successful empty reply
        // as absence because this API does not distinguish the two cases.
        if (matches.length) await kill(host, matches[0]);
        return matches.length > 0;
      });
    } catch (error) {
      if (skipOffline && error instanceof PaseoUnavailable) return;
      throw error;
    }
    // Automatic cleanup can run before an unacknowledged create reaches the host inventory.
    if (attempt && skipOffline && !found) return;
    project.lock(() => pending ? rmSync(file, { force: true }) : writeView(dir, "terminal"));
  });
}

async function installPlugin(ctx: HostContext<PaseoSettings>) {
  const dir = join(paseoHome(), "tp-plugins", endpointKey(endpoint(ctx.settings)));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return serialized(dir, () => withPaseo(ctx.settings, async (host) => {
    requirePaseo(host, "install-plugin");
    const { plugins } = await host.request("plugin.list.request", "plugin.list.response");
    if (!Array.isArray(plugins)) throw new Error("Paseo did not return its installed plugins");
    const installed = plugins.map(object).find((item) => item.id === pluginId);
    const source = join(REPO, "paseo-plugin"), path = join(dir, pluginId);
    if (installed && installed.path !== path) {
      throw new Error("Paseo already has a " + pluginId + " plugin at another path; remove it in Paseo before installing this copy");
    }
    mkdirSync(path, { recursive: true, mode: 0o700 });
    for (const file of ["paseo-plugin.json", "OVERVIEW.md", "index.client.tsx", "index.server.ts", "client", "server", "shared"]) {
      cpSync(join(source, file), join(path, file), { recursive: true });
    }
    writeJson(join(path, "server", "installation.json"), {
      node: process.execPath, tp, root: ctx.root, frontend: ctx.frontendId, project: ctx.project,
    }, true);
    // An enabled entry with disabled status is registered behind the daemon's plugin switch.
    let result = installed;
    if (installed?.status !== "disabled" || installed.enabled !== true) {
      const action = installed ? (installed.enabled ? "reload" : "enable") : "directory.install";
      const { plugin } = await host.request("plugin." + action + ".request", "plugin." + action + ".response",
        installed ? { pluginId } : { path, id: pluginId }, 45_000);
      result = object(plugin);
    }
    if (result?.status === "disabled" && result.id === pluginId && result.enabled === true) {
      return { message: "TP Projects is installed. Enable plugins in the selected Paseo daemon (pluginsEnabled = true), then open TP Projects in the sidebar." };
    }
    if (result?.status !== "running" || result.id !== pluginId) throw new Error("Paseo did not start the TP dashboard: " + String(result?.error ?? result?.status));
    return { message: "Open TP Projects in the Paseo sidebar. To place terminals in a specific active workspace, set its ID as the frontend's workspace setting." };
  }), ".install.lock");
}

export const paseoAdapter = {
  ...paseoDescriptor,
  async probe(ctx) {
    const key = endpointKey(endpoint(ctx.settings));
    try {
      return await withPaseo(ctx.settings, async (host) => {
        let { operations } = host;
        if (operations.includes("dashboard") && host.permissions.includes("daemon.read")) {
          const { config } = await host.request("get_daemon_config_request", "get_daemon_config_response");
          if (object(config).pluginsEnabled === false) operations = operations.filter((operation) => operation !== "dashboard");
        }
        const status = { available: true, endpointKey: key, operations, version: host.version } as const;
        if (ctx.settings.native_chat !== true) return status;
        try {
          await validateProvider(host);
          return { ...status, operations: [...operations, "native-chat" as const], nativeChat: nativeCapabilities };
        } catch (error) { return { ...status, nativeChatError: (error as Error).message }; }
      });
    } catch (error) { return { available: false, reason: (error as Error).message, endpointKey: key }; }
  },
  listViews(ctx, targets, query = {}) {
    return listViews(ctx, targets, query);
  },
  attachView,
  focusView() {
    throw new Error("Select the TP terminal in the Paseo workspace");
  },
  closeView,
  installPlugin,
  nativeChat,
} satisfies FrontendAdapter<PaseoSettings>;
