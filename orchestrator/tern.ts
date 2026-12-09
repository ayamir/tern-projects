// Tern views of independent launches. Their pane processes only relay input and output.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { agentNames, executable } from "./config.ts";
import * as frontends from "./frontends.ts";
import { closeAttachments, closeBlock, command, connection, inspect, launchMarker, matching, sessionNames, tabFor } from "./frontends/tern-host.ts";
import { REPO, TP_LAUNCHER, now, readJson, sha256, writeJson } from "./lib.ts";
import { withLifecycleLock } from "./lifecycle-lock.ts";
import { assertCurrent, runPath } from "./runs.ts";
import type { FrontendSettings } from "./frontends.ts";
import type { LaunchTarget, ViewObservation } from "./frontends/contract.ts";
import type { TernEndpoint, TernPane, TernView } from "./frontends/tern-host.ts";
import type * as LegacyPane from "./legacy/tern-pane.ts";
import type { Project } from "./project.ts";
import type { LaunchConfig, LaunchRecord, RuntimeRecord } from "./types.ts";

// .state/views/tern/<launchId>/<endpoint key>/view.json: where a view of a launch is shown.
export interface ViewRecord {
  launchId: string;
  block: number;
  tab?: number;
  frontend: string;
  endpoint: TernEndpoint;
  at: string;
}

// A frontend whose settings select the Tern endpoint (frontends.active / select).
type TernFrontend = { id?: string; settings: FrontendSettings } | undefined;

const bridge = join(REPO, "bin", "acp-attach.ts");
const require = createRequire(import.meta.url);

// A Tern view of an independent launch: its pane runs bin/acp-attach.ts, which shows the launch
// and forwards native input and answers, so closing it never ends the launch. Each Tern endpoint
// keeps its own record of where the pane is, in Tern's namespace; attaching again rebuilds it.
const viewPath = (project: Project, id: string, ...parts: string[]): string => project.path(".state", "views", "tern", id, ...parts);
const endpointKey = ({ socket, configDir }: TernEndpoint): string => sha256(`${socket}\0${configDir}`).slice(0, 16);
const viewDir = (project: Project, id: string, endpoint: TernEndpoint): string => viewPath(project, id, endpointKey(endpoint));
const viewRecord = (project: Project, id: string, endpoint: TernEndpoint): ViewRecord | null => readJson<ViewRecord>(join(viewDir(project, id, endpoint), "view.json"));
// Every endpoint's view of this launch.
const viewRecords = (project: Project, launch: LaunchRecord): ViewRecord[] => (existsSync(viewPath(project, launch.id)) ? readdirSync(viewPath(project, launch.id)) : [])
  .map((key) => readJson<ViewRecord>(viewPath(project, launch.id, key, "view.json"))).filter((record): record is ViewRecord => Boolean(record?.endpoint));

function shownPane(view: TernView, launchId: string): TernPane | undefined {
  try { return matching(view, launchId); } catch { return undefined; }
}

// Look up views at the active endpoint, inspecting it once if a target has a recorded view.
export function viewObserver(project: Project): ((target: LaunchTarget) => ViewObservation) | undefined {
  const frontend = frontends.active(project.root, "tern");
  if (!frontend) return;
  let endpoint: TernEndpoint | undefined, checked = false, view: TernView | undefined, error: string | undefined;
  return (target) => {
    endpoint ??= connection(project, frontend.settings);
    const record = viewRecord(project, target.launchId, endpoint);
    if (!record) return { views: [] };
    if (!checked) {
      checked = true;
      try { view = inspect(project, endpoint); } catch (failure) { error = (failure as Error).message; }
    }
    if (!view) return { views: [], error };
    const pane = shownPane(view, target.launchId);
    if (!pane) return { views: [] };
    const tab = tabFor(view, pane.pane);
    return { views: [{
      target, adapter: "tern", frontendId: record.frontend, endpointKey: endpointKey(endpoint), viewId: String(pane.pane),
      locator: { block: String(pane.pane), ...(tab && { tab: String(tab.id) }) },
    }] };
  };
}

// Opens a view of a running independent launch in the selected Tern frontend (by default the
// active one), or returns the one already open there. It never starts, restarts or messages the
// launch. Attaches to one endpoint are serialized, so concurrent callers converge on one pane;
// every write is a project write that first rechecks that the launch is still current.
export function attach(project: Project, launch: LaunchRecord, location: string, frontend: TernFrontend = frontends.active(project.root, "tern")): ViewRecord & { reused: boolean } {
  const endpoint = connection(project, frontend?.settings);
  const dir = viewDir(project, launch.id, endpoint), native = join(dir, "tern");
  const config = project.lock(() => {
    assertCurrent(project, launch.id);
    mkdirSync(native, { recursive: true, mode: 0o700 });
    return readJson<LaunchConfig>(join(location, "launch.json"))!;
  });
  return withLifecycleLock({ root: dir }, () => {
    let view = inspect(project, endpoint);
    let pane: TernPane | undefined = matching(view, launch.id);
    // A pane whose view process exited shows nothing; it is replaced.
    if (pane && pane.exited != null) {
      view = closeBlock(project, pane.pane, endpoint);
      pane = undefined;
    }
    let block = pane?.pane, tab: number | undefined = pane && tabFor(view, pane.pane)?.id;
    if (!pane) {
      const marker = launchMarker(launch.id);
      const session = project.lock(() => {
        assertCurrent(project, launch.id);
        writeJson(join(native, "settings.json"), {
          agents: { custom: [{ id: marker, name: agentNames[config.profile as keyof typeof agentNames] ?? "Agent", command: TP_LAUNCHER, args: ["--node", bridge, join(location, "launch.json"), marker] }], own_tools: [marker] },
        }, true);
        return readJson<RuntimeRecord>(join(location, "runtime.json"))?.session;
      });
      const [name, legacyName] = sessionNames(project);
      const existing = view.sessions.find((item) => item.name === name) ?? view.sessions.find((item) => item.name === legacyName);
      try {
        const result: { block: number; tab?: number } = JSON.parse(command(project, [
          "new", existing ? "tab" : "session", existing?.name ?? name, "--json", "--keep-open", "--cwd", config.cwd,
          "--", "/usr/bin/env", `TERN_CONFIG_DIR=${native}`, ...(process.env.TP_ATTACH_TRACE ? [`TP_ATTACH_TRACE=${process.env.TP_ATTACH_TRACE}`] : []), executable(process.env.TP_TERN || "tern"), "acp", marker, ...(session ? ["--resume", session] : []),
        ], endpoint));
        if (!Number.isSafeInteger(result.block) || result.block <= 0) throw new Error("Tern did not return a block ID");
        ({ block, tab } = result);
      } catch (error) {
        // The reply may be lost after Tern created the pane.
        view = inspect(project, endpoint);
        const found = matching(view, launch.id);
        if (!found) throw new Error(`Tern view of launch ${launch.id} could not be opened: ${(error as Error).message}`, { cause: error });
        block = found.pane;
        tab = tabFor(view, block)?.id;
      }
      try { command(project, ["rename", String(block), config.title!.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 100)], endpoint); } catch {}
    }
    const record: ViewRecord = { launchId: launch.id, block: block!, ...(Number.isSafeInteger(tab) && tab! > 0 && { tab }), frontend: frontend?.id ?? "tern", endpoint, at: now() };
    return project.lock(() => {
      try { assertCurrent(project, launch.id); }
      catch (error) {
        // The launch was replaced or ended meanwhile: the new pane would show a stale launch.
        if (!pane) try { closeBlock(project, block!, endpoint); } catch {}
        throw error;
      }
      writeJson(join(dir, "view.json"), record, true);
      return { ...record, reused: Boolean(pane) };
    });
  }, ".view.lock", { wait: 15_000 });
}

// Closes the launch's view pane at every endpoint that recorded one (and, with attachments, the
// splits and PiPs of its tab). Only views go; the launch was ended or keeps running on its own.
export function detach(project: Project, launch: LaunchRecord, { withAttachments = false }: { withAttachments?: boolean } = {}): void {
  const records = viewRecords(project, launch);
  if (!records.length || !frontends.active(project.root, "tern")) return;
  for (const { endpoint, tab } of records) {
    let view: TernView;
    // Tern not running shows nothing; a view pane left behind only shows the ended launch.
    try { view = inspect(project, endpoint); } catch { continue; }
    try {
      const owner = matching(view, launch.id)?.pane;
      if (withAttachments) view = closeAttachments(project, runPath(project, launch.id), tab, owner, view, view, endpoint);
      const primary = matching(view, launch.id);
      if (primary) closeBlock(project, primary.pane, endpoint);
    } catch (error) { if (withAttachments) throw error; }
  }
}

export function focus(project: Project, launch: LaunchRecord | null | undefined, frontend?: TernFrontend): number {
  const endpoint = connection(project, frontend?.settings);
  const view = inspect(project, endpoint);
  if (!launch) throw new Error("pane is unstarted");
  let block: number | undefined;
  if (launch.ui === "run") {
    if (viewRecord(project, launch.id, endpoint)) block = shownPane(view, launch.id)?.pane;
    if (!block) throw new Error("no Tern view shows this launch; run tp thread attach --frontend tern first");
  } else {
    const legacy: typeof LegacyPane = require("./legacy/tern-pane.ts");
    const { live, pane } = legacy.live(project, launch, view);
    if (!pane) throw new Error(`pane is ${live.state}`);
    block = pane.block;
  }
  command(project, ["focus", String(block)], endpoint);
  return block;
}
