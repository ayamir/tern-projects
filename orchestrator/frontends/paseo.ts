import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { REPO, readJson, sha256, writeJson } from "../lib.ts";
import { LifecycleBusy, withLifecycleLock } from "../lifecycle-lock.ts";
import { Project } from "../project.ts";
import { assertCurrent, runIdPattern, runPath } from "../runs.ts";
import { load } from "../thread-records.ts";
import { endpoint, endpointKey, object, paseoHome, PaseoUnavailable, requirePaseo, withPaseo } from "./paseo-host.ts";
import { paseoDescriptor, paseoUrl, type PaseoSettings } from "./paseo-settings.ts";
import type { PaseoHost } from "./paseo-host.ts";
import type { AttachedView, CloseViewOptions, FrontendAdapter, HostContext, LaunchTarget, ViewObservation, ViewRef } from "./contract.ts";
import type { LaunchConfig } from "../types.ts";

const id = paseoDescriptor.id;
const pluginId = "tp-dashboard";
const tp = join(REPO, "bin", "tp.ts");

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
}

interface Binding {
  launchId: string;
  frontendId: string;
  url: string;
  serverId: string;
  terminal: Terminal;
}

function projectFor(target: LaunchTarget, ctx?: HostContext<PaseoSettings>): Project {
  if (!runIdPattern.test(target.launchId)) throw new Error("invalid launch ID");
  if (ctx && (target.root !== ctx.root || (ctx.project !== undefined && target.project !== ctx.project))) {
    throw new Error("Paseo frontend context does not match the launch target");
  }
  return Project.open(target.root, target.project);
}

const owner = (target: LaunchTarget) => target.owner.kind === "thread" ? target.owner.id : "coordinator";
const marker = (target: LaunchTarget) =>
  "TP " + target.project + "/" + owner(target) + " " + sha256(target.root + "\0" + target.launchId).slice(0, 16) + " ";
const location = (project: Project, launchId: string) => project.path(".state", "views", id, launchId);

function current(project: Project, target: LaunchTarget): LaunchConfig {
  assertCurrent(project, target.launchId);
  const record = target.owner.kind === "thread" ? load(project, target.owner.id) : project.coordinator();
  if (record?.launch?.id !== target.launchId) throw new Error("launch does not belong to this view target");
  return readJson<LaunchConfig>(runPath(project, target.launchId, "launch.json"))!;
}

function terminal(value: unknown): Terminal {
  const { id, name, cwd, workspaceId } = object(value);
  if (typeof id !== "string" || !id || typeof name !== "string" || typeof cwd !== "string" || typeof workspaceId !== "string" || !workspaceId) {
    throw new Error("Paseo returned an invalid terminal locator");
  }
  return { id, name, cwd, workspaceId };
}

async function inventory(host: PaseoHost): Promise<Terminal[]> {
  requirePaseo(host, "list-views");
  const { terminals } = await host.request("list_terminals_request", "list_terminals_response");
  if (!Array.isArray(terminals)) throw new Error("Paseo did not return a terminal inventory");
  return terminals.map(terminal);
}

async function workspaceDirectory(host: PaseoHost, workspaceId: string): Promise<string> {
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const { entries, pageInfo } = await host.request("fetch_workspaces_request", "fetch_workspaces_response", {
      includeBackground: true, page: { limit: 200, cursor },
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
    const { launchId, frontendId, url, serverId, terminal: saved } = object(readJson(join(dir, "view.json")));
    if (launchId !== target.launchId || typeof frontendId !== "string" || typeof url !== "string" || typeof serverId !== "string") return;
    if (paseoUrl(url) !== url || endpointKey(url) !== key) return;
    const view = terminal(saved);
    if (!isMarked(view, target)) return;
    return { launchId, frontendId, url, serverId, terminal: view };
  } catch { /* An invalid association has no authority over a host terminal. */ }
}

function isMarked(view: Terminal, target: LaunchTarget): boolean {
  const prefix = marker(target);
  return view.name.startsWith(prefix) && runIdPattern.test(view.name.slice(prefix.length));
}

function sameTerminal(a: Terminal, b: Terminal): boolean {
  return a.id === b.id && a.name === b.name && a.workspaceId === b.workspaceId && a.cwd === b.cwd;
}

function viewRef(target: LaunchTarget, key: string, binding: Binding): ViewRef {
  const { url, serverId, frontendId, terminal } = binding;
  return { target, adapter: id, frontendId, endpointKey: key, viewId: terminal.id,
    locator: { url, machine: serverId, workspace: terminal.workspaceId, terminal: terminal.id, name: terminal.name } };
}

// Poll for the kernel lock without blocking another async caller of this adapter.
async function serialized<T>(dir: string, file: string, action: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    let acquired = false;
    try {
      return await withLifecycleLock({ root: dir }, () => {
        acquired = true;
        return action();
      }, file);
    } catch (error) {
      if (acquired || !(error instanceof LifecycleBusy) || Date.now() >= deadline) throw error;
      await sleep(50);
    }
  }
}

async function listViews(ctx: HostContext<PaseoSettings> | undefined, targets: readonly LaunchTarget[], recorded: boolean): Promise<ViewObservation> {
  const selected = ctx && endpointKey(endpoint(ctx.settings));
  const groups = new Map<string, { target: LaunchTarget; binding: Binding }[]>();
  for (const target of targets) {
    if (!runIdPattern.test(target.launchId)) continue;
    const dir = location(projectFor(target, ctx), target.launchId);
    let keys: string[];
    try { keys = readdirSync(dir).filter((name) => /^[a-f0-9]{16}$/.test(name)).sort(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const key of keys) {
      if (selected && key !== selected) continue;
      const binding = readBinding(target, key, join(dir, key));
      if (!binding) continue;
      const group = groups.get(key) ?? [];
      group.push({ target, binding });
      groups.set(key, group);
    }
  }
  const batches = await Promise.all([...groups].map(async ([key, group]): Promise<ViewObservation> => {
    const refs = (keep: (binding: Binding) => boolean) => group.filter(({ binding }) => keep(binding))
      .map(({ target, binding }) => viewRef(target, key, binding));
    if (recorded) return { views: refs(() => true) };
    try {
      return await withPaseo(ctx?.settings ?? { url: group[0].binding.url }, async (host) => {
        const shown = await inventory(host);
        return { views: refs((binding) => binding.serverId === host.serverId && shown.some((view) => sameTerminal(view, binding.terminal))) };
      });
    } catch (error) {
      return { views: [], error: group[0].binding.url + " · " + (error as Error).message };
    }
  }));
  const errors = batches.flatMap(({ error }) => error ? [error] : []);
  return { views: batches.flatMap(({ views }) => views), ...(errors.length && { error: errors.join("; ") }) };
}

class CreationRejected extends Error {}

async function attachView(ctx: HostContext<PaseoSettings>, target: LaunchTarget): Promise<AttachedView> {
  const project = projectFor(target, ctx), url = endpoint(ctx.settings), key = endpointKey(url);
  const dir = join(location(project, target.launchId), key), pending = join(dir, "creation.json");
  project.lock(() => {
    current(project, target);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  });
  return serialized(dir, ".view.lock", async () => {
    const config = project.lock(() => current(project, target));
    let created: Creation | undefined;
    let binding: Binding;
    try {
      binding = await withPaseo(ctx.settings, async (host) => {
        requirePaseo(host, "attach-view");
        const existing = (await inventory(host)).filter((view) => isMarked(view, target));
        if (existing.length > 1) throw new Error("Several Paseo terminals match this launch; close the duplicate terminals in Paseo");
        const bind = (terminal: Terminal): Binding => ({ launchId: target.launchId, frontendId: ctx.frontendId, url, serverId: host.serverId, terminal });
        if (existing.length) return bind(existing[0]);

        const previous = readJson<Creation>(pending);
        const { instance } = host;
        if (previous?.serverId === host.serverId && !(previous.instance && instance && previous.instance !== instance)) {
          throw new Error("Previous Paseo create is still unconfirmed; retry after the terminal appears or after a full restart of the local daemon");
        }
        const { workspace } = ctx.settings;
        const cwd = workspace ? await workspaceDirectory(host, workspace) : config.cwd;
        created = { name: marker(target) + randomUUID(), serverId: host.serverId, instance };
        writeJson(pending, created, true);
        const result = await host.request("create_terminal_request", "create_terminal_response", {
          cwd, workspaceId: workspace, name: created.name, command: process.execPath,
          args: [tp, "--root", target.root, "view", "tui", target.project, owner(target)],
        });
        if (result.terminal === null && typeof result.error === "string") {
          rmSync(pending, { force: true });
          const hint = workspace ? "" : ". Register the launch directory in Paseo or set a workspace ID on the frontend";
          throw new CreationRejected(result.error + hint);
        }
        const view = terminal(result.terminal);
        if (view.name !== created.name || (workspace && view.workspaceId !== workspace)) throw new Error("Paseo returned a different terminal");
        return bind(view);
      });
    } catch (error) {
      if (!created || error instanceof CreationRejected) throw error;
      // A lost receipt can leave a terminal on the host. Only this attempt's name counts
      // as a creation by this call, and an inconclusive inventory leaves the intent in place.
      const attempt = created;
      const found = await withPaseo(ctx.settings, async (host) => {
        if (host.serverId !== attempt.serverId) return;
        const matches = (await inventory(host)).filter((view) => isMarked(view, target));
        return matches.find((view) => view.name === attempt.name) ?? (matches.length === 1 ? matches[0] : undefined);
      }).catch(() => undefined);
      if (!found) throw new Error("Paseo terminal creation was unconfirmed: " + (error as Error).message);
      if (found.name !== attempt.name) created = undefined;
      binding = { launchId: target.launchId, frontendId: ctx.frontendId, url, serverId: attempt.serverId, terminal: found };
    }
    try {
      project.lock(() => {
        current(project, target);
        writeJson(join(dir, "view.json"), binding, true);
        rmSync(pending, { force: true });
      });
    } catch (error) {
      if (created) {
        const attempt = created;
        try {
          await withPaseo(ctx.settings, async (host) => {
            if (host.serverId !== attempt.serverId) return;
            const live = (await inventory(host)).find((view) => view.name === attempt.name && sameTerminal(view, binding.terminal));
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

async function closeView(view: ViewRef, { skipOffline }: CloseViewOptions): Promise<void> {
  if (view.adapter !== id || !/^[a-f0-9]{16}$/.test(view.endpointKey)) throw new Error("invalid Paseo view reference");
  const project = projectFor(view.target), dir = join(location(project, view.target.launchId), view.endpointKey);
  if (!readBinding(view.target, view.endpointKey, dir)) return;
  project.assertWritable();
  await serialized(dir, ".view.lock", async () => {
    const binding = readBinding(view.target, view.endpointKey, dir);
    if (!binding || binding.terminal.id !== view.viewId || binding.terminal.name !== view.locator.name) return;
    try {
      await withPaseo({ url: binding.url, machine: binding.serverId }, async (host) => {
        const matching = (await inventory(host)).find((terminal) => sameTerminal(terminal, binding.terminal));
        if (matching) await kill(host, matching);
      });
    } catch (error) {
      if (skipOffline && error instanceof PaseoUnavailable) return;
      throw error;
    }
    project.lock(() => rmSync(join(dir, "view.json"), { force: true }));
  });
}

async function installPlugin(ctx: HostContext<PaseoSettings>) {
  const dir = join(paseoHome(), "tp-plugins", endpointKey(endpoint(ctx.settings)));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return serialized(dir, ".install.lock", () => withPaseo(ctx.settings, async (host) => {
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
  }));
}

export const paseoAdapter = {
  ...paseoDescriptor,
  async probe(ctx) {
    try {
      return await withPaseo(ctx.settings, async (host) => {
        let { operations } = host;
        if (operations.includes("dashboard") && host.permissions.includes("daemon.read")) {
          const { config } = await host.request("get_daemon_config_request", "get_daemon_config_response");
          if (object(config).pluginsEnabled === false) operations = operations.filter((operation) => operation !== "dashboard");
        }
        return { available: true, endpointKey: endpointKey(endpoint(ctx.settings)), operations, version: host.version } as const;
      });
    } catch (error) { return { available: false, reason: (error as Error).message }; }
  },
  listViews(ctx, targets, { recorded = false } = {}) {
    return listViews(ctx, targets, recorded);
  },
  attachView,
  focusView() {
    throw new Error("Paseo 0.13.2 exposes workspace navigation; select the TP terminal in the workspace");
  },
  closeView,
  installPlugin,
} satisfies FrontendAdapter<PaseoSettings>;
