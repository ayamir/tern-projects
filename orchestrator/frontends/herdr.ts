import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { LifecycleBusy } from "../lifecycle-lock.ts";
import { writeJson } from "../lib.ts";
import { Project } from "../project.ts";
import { runIdPattern } from "../runs.ts";
import { load as loadThread } from "../thread-records.ts";
import type { LaunchConfig, ThreadRecord } from "../types.ts";
import { dirIdentity, sameDirIdentity } from "../working-copy.ts";
import { isBindingId, location, matching, savedBinding, title, type Binding } from "./herdr-bindings.ts";
import { configureSidebar } from "./herdr-config.ts";
import {
  canonicalSocket, endpoint, herdrEndpointKey, herdrPluginId, herdrPluginSource, herdrProtocol, herdrVersion,
  HerdrRpcError, HerdrUnavailable, hostAt, installedPlugin, ownPlugin, panes, pluginConfigDir, pluginEntrypoint,
  pluginPane, renamePane, renameTab, samePane, setProjectAgentView, socketInstance, tabInfo,
} from "./herdr-host.ts";
import { herdrDescriptor, type HerdrSettings } from "./herdr-settings.ts";
import { closeInitialShell, ensureWorkspace, pruneThreadWorkspace, sortWorkspaces, syncWorkspaceLabel, withWorkspaceLock } from "./herdr-workspaces.ts";
import { inlineText, truncate } from "./tui-format.ts";
import { current, endpointPattern, owner, prepare, projectFor, serialized, viewFile } from "./view-bindings.ts";
import type { AttachedView, CloseViewOptions, FrontendAdapter, HostContext, InstallPluginOptions, LaunchTarget, Operation, ViewObservation, ViewQuery, ViewRef } from "./contract.ts";
import type { HerdrHost, HerdrPane, PaneAddress } from "./herdr-host.ts";

const id = herdrDescriptor.id;

function viewRef(target: LaunchTarget, binding: Binding, pane?: HerdrPane, state = binding.state): ViewRef {
  const { socket, frontendId, bindingId } = binding;
  const { label: _label, ...address } = pane ?? {};
  return {
    target, adapter: id, frontendId, endpointKey: herdrEndpointKey(socket), viewId: bindingId,
    locator: { socket, state, ...address },
  };
}

async function listViews(ctx: HostContext<HerdrSettings> | undefined, targets: readonly LaunchTarget[],
    { recorded, includePending, verify }: ViewQuery): Promise<ViewObservation> {
  const first = targets[0];
  if (!first) return { views: [] };
  const project = projectFor(first, ctx);
  let selected: string | undefined, lookupError: string | undefined;
  if (ctx) {
    try { selected = herdrEndpointKey(await endpoint(ctx.settings)); }
    catch (error) {
      lookupError = (error as Error).message;
      if (!recorded) return { views: [], error: lookupError };
    }
  }
  const groups = new Map<string, { target: LaunchTarget; binding: Binding }[]>();
  for (const target of targets) {
    if (target.root !== first.root || target.project !== first.project || !runIdPattern.test(target.launchId)) {
      throw new Error("Herdr view targets must be valid launches of the same project");
    }
    const dir = location(project, target.launchId);
    for (const key of readdirSyncIfPresent(dir)) {
      if (!endpointPattern.test(key) || (selected && key !== selected)) continue;
      const binding = savedBinding(target, key, join(dir, key));
      if (!binding) continue;
      if (lookupError && (binding.frontendId !== ctx?.frontendId || (binding.session !== undefined && binding.session !== ctx?.settings.session))) continue;
      const batch = groups.get(binding.socket) ?? [];
      batch.push({ target, binding });
      groups.set(binding.socket, batch);
    }
  }
  const batches = await Promise.all([...groups].map(async ([socket, batch]): Promise<ViewObservation> => {
    const saved = () => batch.filter(({ binding }) => includePending || binding.state === "attached")
      .map(({ target, binding }) => viewRef(target, binding));
    if (recorded && (!verify || lookupError)) return { views: saved() };
    try {
      const host = hostAt(socket);
      const onServer = batch.filter(({ binding }) => binding.server === host.instance);
      if (!onServer.length) return { views: [] };
      const shown = await panes(host);
      return { views: onServer.flatMap(({ target, binding }) => {
        const pane = matching(binding, shown);
        return pane ? [viewRef(target, binding, pane, "attached")] : [];
      }) };
    } catch (error) {
      if (recorded && error instanceof HerdrUnavailable) return { views: saved() };
      const message = (error as Error).message;
      return { views: [], error: message, issues: [...new Set(batch.map(({ binding }) => binding.frontendId))]
        .map((frontendId) => ({ message, frontendId, endpointKey: herdrEndpointKey(socket) })) };
    }
  }));
  const views = batches.flatMap(({ views }) => views);
  if (lookupError) return { views, error: lookupError };
  const errors = batches.flatMap(({ error }) => error ? [error] : []);
  return { views, ...(errors.length && { error: errors.join(" · "), issues: batches.flatMap(({ issues }) => issues ?? []) }) };
}

function readdirSyncIfPresent(dir: string): string[] {
  try { return readdirSync(dir).sort(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function findCreated(host: HerdrHost, binding: Binding): Promise<HerdrPane | undefined> {
  const deadline = Date.now() + 4_000;
  do {
    const pane = matching({ ...binding, workspace: undefined }, await panes(host));
    if (pane) return pane;
    await sleep(75);
  } while (Date.now() < deadline);
}

async function operate(host: HerdrHost, binding: Binding, action: "focus" | "close"): Promise<PaneAddress | undefined> {
  if (host.instance !== binding.server) return;
  return host.guarded(async (request) => {
    // A verified create receipt can identify a pane before its process starts drawing.
    const markerRequired = action === "focus" || binding.state === "attached";
    const found = matching(binding, await panes(host), markerRequired);
    if (!found) return;
    try {
      const result = await request(`plugin.pane.${action}`, { pane_id: found.pane });
      if (action === "focus") {
        if (!samePane(found, pluginPane(result, "plugin_pane_focused", "view"))) throw new Error("Herdr focused a different pane");
      } else if (result.type !== "plugin_pane_closed" || result.pane_id !== found.pane) {
        throw new Error("Herdr did not confirm closing the TP pane");
      }
      return found;
    } catch (error) {
      if (error instanceof HerdrRpcError && error.code === "plugin_pane_not_found") return;
      throw error;
    }
  });
}

function launchDirectory({ cwd, identity }: LaunchConfig): string {
  try {
    if (!isAbsolute(cwd)) throw new Error("expected an absolute directory");
    const dir = realpathSync(cwd);
    const actual = dirIdentity(dir);
    if (identity !== undefined && (!lstatSync(cwd).isDirectory() || dir !== cwd || !sameDirIdentity(identity, actual))) {
      throw new Error("the directory was replaced");
    }
    return dir;
  } catch (error) {
    throw new Error(`Cannot attach the Herdr view: launch working directory is missing or invalid at ${cwd}`, { cause: error });
  }
}

function threadLabel({ id, title }: ThreadRecord): string {
  const text = inlineText(title).toWellFormed();
  return text ? truncate(`${id} · ${text}`, 64) : id;
}

async function nameView(host: HerdrHost, binding: Binding, label: string): Promise<Binding> {
  if (binding.tabLabel === label && binding.paneLabel === label) return binding;
  const [tab, pane] = await Promise.allSettled([
    host.guarded(async (request) => {
      const found = matching(binding, await panes(host));
      if (!found) return;
      const tab = await tabInfo(host, found);
      if (tab.paneCount !== 1 || tab.label !== (binding.tabLabel ?? String(tab.number)) || tab.label === label) return;
      await renameTab(request, found, label);
      return label;
    }),
    host.guarded(async (request) => {
      const found = matching(binding, await panes(host));
      if (!found || found.label !== (binding.paneLabel ?? "TP conversation") || found.label === label) return;
      await renamePane(request, found, label);
      return label;
    }),
  ]);
  return {
    ...binding,
    ...(tab.status === "fulfilled" && tab.value && { tabLabel: tab.value }),
    ...(pane.status === "fulfilled" && pane.value && { paneLabel: pane.value }),
  };
}

async function attachView(ctx: HostContext<HerdrSettings>, target: LaunchTarget): Promise<AttachedView> {
  const project = projectFor(target, ctx);
  const socket = await endpoint(ctx.settings), key = herdrEndpointKey(socket);
  const dir = join(location(project, target.launchId), key), file = viewFile(dir);
  const reconcile = `Run tp view close ${project.slug} ${owner(target)} --frontend ${ctx.frontendId} --launch-id ${target.launchId} to reconcile it.`;
  const saveCurrent = (binding: Binding) => project.lock(() => {
    const cwd = launchDirectory(current(project, target));
    writeJson(file, binding, true);
    return cwd;
  });
  prepare(project, target, dir);
  const host = hostAt(socket);
  const attach = async () => {
    const launchCwd = project.lock(() => launchDirectory(current(project, target)));
    const threadWorkspace = () => {
      if (target.owner.kind !== "thread") return;
      const thread = loadThread(project, target.owner.id);
      if (thread.kind === "worktree" || thread.kind === "checkout") {
        return { id: thread.id, cwd: launchCwd, label: threadLabel(thread) };
      }
    };
    const labelView = async (binding: Binding) => {
      try {
        const label = target.owner.kind === "thread" ? threadLabel(loadThread(project, target.owner.id)) : binding.owner;
        const named = await nameView(host, binding, label);
        if (named.tabLabel !== binding.tabLabel || named.paneLabel !== binding.paneLabel) saveCurrent(named);
      } catch { /* The verified view remains attached if naming fails. */ }
    };
    const previous = savedBinding(target, key, dir);
    if (previous?.server === host.instance) {
      const shown = await panes(host);
      const existing = matching(previous, shown);
      if (existing) {
        const binding = { ...previous, frontendId: ctx.frontendId, session: ctx.settings.session, state: "attached", pane: existing } as const;
        saveCurrent(binding);
        if (!await operate(host, binding, "focus")) throw new Error("The Herdr view closed during attach. Retry to open a new view.");
        await labelView(binding);
        if (ctx.settings.workspace_mode === "project") {
          try { await syncWorkspaceLabel(project, host, existing.workspace, threadWorkspace()); }
          catch { /* The verified view remains attached if naming fails. */ }
        }
        return { view: viewRef(target, binding, existing), reused: true };
      }
      if (previous.state === "creating" && (!previous.pane || matching(previous, shown, false))) {
        throw new Error(`Previous Herdr view creation is unconfirmed. ${reconcile}`);
      }
    }
    if (!pluginEntrypoint(await installedPlugin(host), "view")) {
      throw new Error(`Install the TP plugin first with tp dashboard install --frontend ${ctx.frontendId}`);
    }
    const managed = ctx.settings.workspace_mode === "project" ? await ensureWorkspace(project, host, threadWorkspace()) : undefined;
    const attempt: Binding = {
      launchId: target.launchId, owner: owner(target), frontendId: ctx.frontendId, socket, server: host.instance,
      bindingId: randomUUID(), session: ctx.settings.session, workspace: managed?.id ?? ctx.settings.workspace, agentSequence: "binding", state: "creating",
    };
    const cwd = saveCurrent(attempt);
    let failure: unknown;
    try {
      const result = await host.request("plugin.pane.open", {
        plugin_id: herdrPluginId, entrypoint: "view", placement: "tab", cwd,
        workspace_id: attempt.workspace, focus: true,
        env: {
          TP_HERDR_ROOT: target.root, TP_HERDR_PROJECT: target.project, TP_HERDR_OWNER: owner(target),
          TP_HERDR_LAUNCH: target.launchId, TP_HERDR_BINDING: attempt.bindingId,
        },
      });
      attempt.pane = pluginPane(result, "plugin_pane_opened", "view");
    } catch (error) {
      if (error instanceof HerdrRpcError) {
        project.lock(() => rmSync(file, { force: true }));
        throw error;
      }
      failure = error;
    }
    const misplaced = () => attempt.pane && attempt.workspace && attempt.workspace !== attempt.pane.workspace;
    let found: HerdrPane | undefined;
    if (!misplaced()) {
      try { found = await findCreated(host, attempt); }
      catch (error) { failure ??= error; }
      if (found) attempt.pane = found;
    }
    if (misplaced()) {
      const error = "Herdr opened the view in a different workspace";
      // Keep the receipt until the close succeeds, so a retry can identify the exact pane.
      try { project.lock(() => writeJson(file, attempt, true)); }
      catch { /* The in-memory receipt still authorizes closing this pane. */ }
      try {
        await operate(host, attempt, "close");
        project.lock(() => rmSync(file, { force: true }));
      } catch { throw new Error(`${error}. ${reconcile}`); }
      throw new Error(error);
    }
    try {
      const binding = found ? { ...attempt, state: "attached" } as const : attempt;
      saveCurrent(binding);
      if (found) {
        if (managed?.initialPane) await closeInitialShell(host, managed.initialPane, found);
        await labelView(binding);
        return { view: viewRef(target, binding, found), reused: false };
      }
    } catch (error) {
      failure = error;
      if (attempt.pane) {
        try {
          // Only this request's receipt or unique marker can authorize rollback.
          await operate(host, attempt, "close");
          project.lock(() => rmSync(file, { force: true }));
        } catch { /* The pending record can be reconciled later. */ }
      }
    }
    const detail = failure instanceof Error ? " " + failure.message : "";
    throw new Error(`Herdr view creation is unconfirmed.${detail} ${reconcile}`);
  };
  return serialized(dir, () => withWorkspaceLock(project, host, async () => {
    try {
      const result = await attach();
      try { await setProjectAgentView(host); } catch { /* The view is attached even if sidebar sorting fails. */ }
      return result;
    }
    finally {
      if (ctx.settings.workspace_mode === "project") await sortWorkspaces(project.root, host);
    }
  }));
}

async function focusView(ctx: HostContext<HerdrSettings>, target: LaunchTarget): Promise<ViewRef> {
  const project = projectFor(target, ctx);
  const socket = await endpoint(ctx.settings), key = herdrEndpointKey(socket), dir = join(location(project, target.launchId), key);
  const missing = () => new Error(`No live Herdr view for this launch. Attach it with --frontend ${ctx.frontendId} first.`);
  if (!savedBinding(target, key, dir)) throw missing();
  return serialized(dir, async () => {
    project.lock(() => current(project, target));
    const binding = savedBinding(target, key, dir);
    const pane = binding && await operate(hostAt(socket), binding, "focus");
    if (!pane) throw missing();
    return viewRef(target, binding, pane, "attached");
  });
}

async function closeView(view: ViewRef, { skipOffline, withAttachments }: CloseViewOptions): Promise<void> {
  if (view.adapter !== id || !endpointPattern.test(view.endpointKey)) throw new Error("invalid Herdr view reference");
  const { target, endpointKey: key } = view;
  const project = projectFor(target), dir = join(location(project, target.launchId), key);
  if (!savedBinding(target, key, dir)) return;
  project.assertWritable();
  const bestEffort = skipOffline && !withAttachments;
  await serialized(dir, async () => {
    const binding = savedBinding(target, key, dir);
    if (!binding || binding.bindingId !== view.viewId) return;
    let closed: PaneAddress | undefined;
    let host: HerdrHost;
    try {
      host = hostAt(binding.socket);
      closed = await operate(host, binding, "close");
    } catch (error) {
      if (skipOffline && error instanceof HerdrUnavailable) return;
      throw error;
    }
    const sameServer = host.instance === binding.server;
    if (skipOffline && binding.state === "creating" && sameServer && !closed) return;
    project.lock(() => rmSync(viewFile(dir), { force: true }));
    if (sameServer && target.owner.kind === "thread" && binding.workspace) {
      await pruneThreadWorkspace(project, host, target.owner.id, binding.workspace, bestEffort ? 0 : undefined);
    }
  }, ".view.lock", bestEffort ? 0 : undefined).catch((error: unknown) => {
    if (!(bestEffort && error instanceof LifecycleBusy)) throw error;
  });
}

async function supportedVersion(host: HerdrHost): Promise<string> {
  const { type, version, protocol } = await host.request("ping");
  if (type !== "pong" || version !== herdrVersion || protocol !== herdrProtocol) {
    throw new Error(`This TP adapter requires a running Herdr ${herdrVersion} server with protocol ${herdrProtocol}`);
  }
  return version;
}

async function installPlugin(ctx: HostContext<HerdrSettings>, options: InstallPluginOptions = {}) {
  if (ctx.project !== undefined) Project.open(ctx.root, ctx.project);
  const socket = await endpoint(ctx.settings), dir = await pluginConfigDir(socket);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return serialized(dir, async () => {
    const host = hostAt(socket);
    await supportedVersion(host);
    const installed = await installedPlugin(host);
    if (installed && !ownPlugin(installed)) throw new Error("Herdr already has a TP dashboard linked to another directory");
    if (!installed) await host.request("plugin.link", { path: herdrPluginSource, enabled: true });
    else if (!installed.enabled) await host.request("plugin.enable", { plugin_id: herdrPluginId });
    const plugin = await installedPlugin(host);
    if (!pluginEntrypoint(plugin, "view") || !pluginEntrypoint(plugin, "dashboard")) {
      throw new Error("Herdr did not enable the linked TP dashboard and view entrypoints");
    }
    writeJson(join(dir, `tp-${herdrEndpointKey(socket)}.json`), { root: ctx.root, frontend: ctx.frontendId, project: ctx.project }, true);
    const installedMessage = "TP Projects is linked and enabled. Open TP Projects from Herdr’s action menu. If disabled later, run herdr plugin enable tp-dashboard in that session.";
    const sidebar = options.configureSidebar ? await configureSidebar(host)
      : "Add --configure-sidebar to enable bold project headings and status lines in the Herdr sidebar.";
    return { message: `${installedMessage}\n${sidebar}` };
  }, ".install.lock");
}

// The pane process can start after its request times out or the user clears the intent.
// Checking its own binding keeps a late launch from leaving an active orphan view.
export function herdrTuiBinding(target: LaunchTarget, bindingId: string): { title: string; attached: () => boolean } {
  if (!isBindingId(bindingId)) throw new Error("invalid Herdr binding ID");
  const socket = canonicalSocket(process.env.HERDR_SOCKET_PATH), key = herdrEndpointKey(socket);
  const dir = join(location(projectFor(target), target.launchId), key);
  const binding = savedBinding(target, key, dir);
  if (!binding || binding.bindingId !== bindingId) throw new Error("The Herdr view is no longer registered");
  const attached = () => {
    try {
      const saved = savedBinding(target, key, dir);
      return saved?.bindingId === bindingId && saved.socket === socket && saved.server === binding.server
        && socketInstance(socket) === binding.server;
    } catch (error) { return error instanceof HerdrUnavailable; }
  };
  if (!attached()) throw new Error("The Herdr view is no longer attached to its server");
  return { title: title(binding), attached };
}

export const herdrAdapter = {
  ...herdrDescriptor,
  async probe(ctx) {
    let key: string | undefined;
    try {
      const socket = await endpoint(ctx.settings);
      key = herdrEndpointKey(socket);
      const host = hostAt(socket);
      const version = await supportedVersion(host);
      const [inventory, plugin] = await Promise.allSettled([panes(host), installedPlugin(host)]);
      const operations: Operation[] = [];
      if (inventory.status === "fulfilled") operations.push("list-views", "focus", "close-view");
      if (plugin.status === "fulfilled") {
        operations.push("install-plugin");
        if (pluginEntrypoint(plugin.value, "dashboard")) operations.push("dashboard");
        if (inventory.status === "fulfilled" && pluginEntrypoint(plugin.value, "view")) operations.push("attach-view", "terminal-view");
      }
      if (!operations.length) return { available: false, reason: "Herdr did not provide pane inventory or plugin management" };
      return { available: true, endpointKey: key, version, operations };
    } catch (error) { return { available: false, reason: (error as Error).message, endpointKey: key }; }
  },
  listViews(ctx, targets, query = {}) { return listViews(ctx, targets, query); },
  attachView,
  focusView,
  closeView,
  installPlugin,
} satisfies FrontendAdapter<HerdrSettings>;
