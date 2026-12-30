// Tern view bindings of launches. Their panes only relay input and output.
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, unlinkSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { agentNames, executable } from "../core/config.ts";
import { closeAttachments, closeBlock, command, endpointKey, inspect, launchMarker, matching, paneWords, sessionName, tabFor } from "./tern-host.ts";
import { now, readJson, writeJson } from "../core/lib.ts";
import { holds, withLifecycleLock } from "../core/lock.ts";
import { assertCurrent, runPath } from "../runtime/runs.ts";
import { load } from "../core/thread.ts";
import { threadRole } from "../core/roles.ts";
import type { AttachedView, CloseViewOptions, LaunchTarget, ViewIssue, ViewObservation, ViewRef } from "./types.ts";
import type { TernEndpoint, TernView } from "./tern-host.ts";
import type { Project } from "../core/project.ts";
import type { LaunchConfig, RuntimeRecord } from "../core/types.ts";

// .state/views/tern/<launchId>/<endpointKey>/view.json
export interface ViewRecord {
  launchId: string;
  block: number;
  tab?: number;
  frontend: string;
  endpoint: TernEndpoint;
  at: string;
}

interface Binding {
  file: string;
  key: string;
  record: ViewRecord;
}

const viewPath = (project: Project, id: string, ...parts: string[]): string => project.path(".state", "views", "tern", id, ...parts);
const validBlock = (block: number | undefined): block is number => typeof block === "number" && Number.isSafeInteger(block) && block > 0;

function bindings(project: Project, launchId: string): Binding[] {
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(launchId)) throw new Error("invalid launch ID");
  const dir = viewPath(project, launchId);
  let entries: Dirent[];
  try { entries = readdirSync(dir, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const found: Binding[] = [];
  for (const key of entries.filter((entry) => entry.isDirectory() && /^[a-f0-9]{16}$/.test(entry.name)).map(({ name }) => name).sort()) {
    const file = join(dir, key, "view.json");
    const record = readJson<ViewRecord>(file);
    if (record?.launchId !== launchId || !validBlock(record.block) || !record.endpoint) continue;
    const { socket, configDir } = record.endpoint;
    if (typeof socket !== "string" || typeof configDir !== "string") continue;
    if (key === endpointKey(record.endpoint)) found.push({ file, key, record });
  }
  return found;
}

function ref(target: LaunchTarget, key: string, record: Pick<ViewRecord, "block" | "tab" | "frontend">): ViewRef {
  const { block, tab, frontend } = record;
  return { target, adapter: "tern", frontendId: frontend, endpointKey: key, viewId: String(block),
    locator: { block: String(block), ...(validBlock(tab) && { tab: String(tab) }) } };
}

function inventory(project: Project, binding: Binding): TernView {
  if (endpointKey(binding.record.endpoint) !== binding.key) throw new Error("Tern endpoint no longer resolves to the recorded daemon");
  return inspect(project, binding.record.endpoint);
}

export function listViews(project: Project, targets: readonly LaunchTarget[], endpoint: TernEndpoint | undefined, recorded: boolean): ViewObservation {
  const views: ViewRef[] = [];
  const inventories = new Map<string, { view?: TernView; error?: string }>();
  const selected = endpoint && endpointKey(endpoint);
  const issues: ViewIssue[] = [];
  for (const target of targets) {
    const seen = new Set<string>();
    for (const binding of bindings(project, target.launchId)) {
      const { key, record } = binding;
      if ((selected && key !== selected) || seen.has(key)) continue;
      seen.add(key);
      if (recorded) {
        views.push(ref(target, key, record));
        continue;
      }
      let observation = inventories.get(key);
      if (!observation) {
        try { observation = { view: endpoint ? inspect(project, endpoint) : inventory(project, binding) }; }
        catch (failure) { observation = { error: (failure as Error).message }; }
        inventories.set(key, observation);
      }
      const failed = (message: string) => issues.push({ endpointKey: key, frontendId: record.frontend, message });
      if (!observation.view) {
        if (observation.error) failed(observation.error);
        continue;
      }
      try {
        const pane = matching(observation.view, target.launchId);
        if (pane) views.push(ref(target, key, { ...record, block: pane.pane, tab: tabFor(observation.view, pane.pane)?.id }));
      } catch (failure) { failed((failure as Error).message); }
    }
  }
  return { views, ...(issues.length && { error: issues[0].message, issues }) };
}

export function tabTitle(project: Project, target: LaunchTarget, config: Pick<LaunchConfig, "title">): string {
  if (target.owner.kind === "coordinator") return "Coordinator";
  if (target.owner.kind === "dispatcher") return "Dispatcher";
  try {
    if (threadRole(load(project, target.owner.id)) === "triager") return "Triager";
  } catch { /* fall back to launch title */ }
  return (config.title ?? "Agent").replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 100);
}

function targetLaunch(project: Project, { owner }: LaunchTarget) {
  if (owner.kind === "thread") return load(project, owner.id).launch;
  return (owner.kind === "dispatcher" ? project.dispatcher() : project.coordinator())?.launch;
}

function currentConfig(project: Project, target: LaunchTarget): LaunchConfig {
  const launch = assertCurrent(project, target.launchId);
  if (targetLaunch(project, target)?.id !== launch.id) throw new Error(`launch ${launch.id} does not belong to this target`);
  return readJson<LaunchConfig>(runPath(project, launch.id, "launch.json"))!;
}

export function attach(project: Project, target: LaunchTarget, frontendId: string, endpoint: TernEndpoint, bridge: string[]): AttachedView {
  const { launchId } = target;
  const key = endpointKey(endpoint);
  const dir = viewPath(project, launchId, key), native = join(dir, "tern");
  project.lock(() => {
    currentConfig(project, target);
    mkdirSync(native, { recursive: true, mode: 0o700 });
  });
  return withLifecycleLock({ root: dir }, () => {
    const config = project.lock(() => currentConfig(project, target));
    const file = join(dir, "view.json");
    let view = inspect(project, endpoint);
    let pane = matching(view, launchId);
    // Tern loses the custom agent's config directory when waking a hibernated pane.
    if (pane && (pane.exited != null || pane.hibernated)) {
      view = closeBlock(project, pane.pane, endpoint);
      pane = undefined;
    }
    let block = pane?.pane, tab = pane && tabFor(view, pane.pane)?.id;
    const attempt = `TP_VIEW_CREATE=${randomUUID()}`;
    let created: number | undefined;
    if (!pane) {
      const marker = launchMarker(launchId);
      const [program, ...args] = bridge;
      writeJson(join(native, "settings.json"), {
        agents: { custom: [{ id: marker, name: agentNames[config.profile as keyof typeof agentNames] ?? "Agent", command: program, args }], own_tools: [marker] },
      }, true);
      const session = readJson<RuntimeRecord>(runPath(project, launchId, "runtime.json"))?.session;
      const name = sessionName(project);
      const existing = view.sessions.some((item) => item.name === name);
      try {
        const result = JSON.parse(command(project, [
          "new", existing ? "tab" : "session", name, "--json", "--keep-open", "--cwd", config.cwd,
          "--", "/usr/bin/env", `TERN_CONFIG_DIR=${native}`, attempt, ...(process.env.TP_ATTACH_TRACE ? [`TP_ATTACH_TRACE=${process.env.TP_ATTACH_TRACE}`] : []),
          executable(process.env.TP_TERN || "tern"), "acp", marker, ...(session ? ["--resume", session] : []),
        ], endpoint)) as { block?: number; tab?: number } | null;
        if (!validBlock(result?.block)) throw new Error("Tern did not return a block ID");
        ({ block, tab } = result);
        created = block;
      } catch (error) {
        // Inspect after a lost reply. An independently discovered pane can be reused, but
        // only this call's creation token gives us permission to roll it back on a stale launch.
        view = inspect(project, endpoint);
        const found = matching(view, launchId);
        if (!found) throw new Error(`Tern view of launch ${launchId} could not be opened: ${(error as Error).message}`, { cause: error });
        block = found.pane;
        tab = tabFor(view, block)?.id;
        if (paneWords(found).includes(attempt)) created = block;
      }
      try { command(project, ["rename", String(block), tabTitle(project, target, config)], endpoint); } catch {}
    }

    const record: ViewRecord = { launchId, block: block!, ...(validBlock(tab) && { tab }), frontend: frontendId, endpoint, at: now() };
    let stale = false;
    try {
      project.lock(() => {
        try { currentConfig(project, target); } catch (error) { stale = true; throw error; }
        writeJson(file, record, true);
      });
    } catch (error) {
      if (created && (stale || !project.writable)) {
        try {
          const found = matching(inspect(project, endpoint), launchId);
          if (found?.pane === created && paneWords(found).includes(attempt)) closeBlock(project, created, endpoint);
        } catch { /* A later operation can reconcile an unreachable host. */ }
      }
      throw error;
    }
    return { view: ref(target, key, record), receipt: { ...record }, reused: Boolean(pane) };
  }, ".view.lock", { wait: 15_000 });
}

export function closeView(project: Project, view: ViewRef, { withAttachments, skipOffline }: CloseViewOptions): void {
  const { target, endpointKey: key, viewId } = view;
  if (!/^[a-f0-9]{16}$/.test(key)) throw new Error("invalid Tern endpoint key");
  if (!bindings(project, target.launchId).some((item) => item.key === key && String(item.record.block) === viewId)) return;
  const dir = viewPath(project, target.launchId, key);
  project.assertWritable();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A lifecycle caller may hold the project lock. It can retry if an attach already has
  // the endpoint lock and is about to recheck the launch under the project lock.
  const wait = holds(project.path(".state"), ".project.lock") ? 0 : 15_000;
  withLifecycleLock({ root: dir }, () => {
    const binding = bindings(project, target.launchId).find((item) => item.key === key);
    if (!binding || String(binding.record.block) !== viewId) return;
    const { endpoint, tab } = binding.record;
    let layout: TernView;
    try { layout = inventory(project, binding); } catch (error) { if (skipOffline) return; throw error; }
    const owner = matching(layout, target.launchId)?.pane;
    if (withAttachments) layout = closeAttachments(project, runPath(project, target.launchId), tab, owner, layout, layout, endpoint);
    const primary = matching(layout, target.launchId);
    if (primary) closeBlock(project, primary.pane, endpoint);
    if (withAttachments) unlinkSync(binding.file);
  }, ".view.lock", { wait });
}

export function focus(project: Project, target: LaunchTarget, frontendId: string, endpoint: TernEndpoint, bridge: string[]): ViewRef {
  const launch = targetLaunch(project, target);
  if (!launch || launch.id !== target.launchId) throw new Error("the launch has not started");
  const key = endpointKey(endpoint);
  const view = inspect(project, endpoint);
  const pane = bindings(project, launch.id).some((binding) => binding.key === key) ? matching(view, launch.id) : undefined;
  if (!pane) {
    const action = target.owner.kind === "thread" ? "thread attach" : target.owner.kind === "dispatcher" ? "dispatcher attach" : "open";
    throw new Error(`no Tern view shows this launch; run tp ${action} --frontend ${frontendId} first`);
  }
  const focused = pane.hibernated ? attach(project, target, frontendId, endpoint, bridge).view
    : ref(target, key, { block: pane.pane, tab: tabFor(view, pane.pane)?.id, frontend: frontendId });
  command(project, ["focus", focused.viewId], endpoint);
  return focused;
}
