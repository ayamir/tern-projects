import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { agentNames, executable } from "./config.ts";
import { REPO, TP_LAUNCHER, now, readJson, sha256, sh, writeJson } from "./lib.ts";
import { released, withLifecycleLock } from "./lifecycle-lock.ts";
import {
  busyError, delivering, interruptTurn, promptFiles, queuePrompt, requestShutdown, shutdownAccepted, stoppingError, withdrawShutdown,
} from "./prompt-queue.ts";
import { cancelTurn } from "./interactions.ts";
import { assertCurrent, runPath } from "./runs.ts";
import * as frontends from "./frontends.ts";
import type { FrontendSettings } from "./frontends.ts";
import type { Project } from "./project.ts";
import type { LaunchConfig, LaunchRecord, LiveState, RuntimeRecord } from "./types.ts";

// `tern inspect --json`: the daemon's pane inventory and session layout.
export interface TernPane { pane: number; args?: string[]; exited?: number | null }
export interface TernBlock { id: number; args?: string[]; pip?: { owner?: number } | null }
export interface TernTab { id: number; name?: string; blocks: TernBlock[] }
export interface TernSession { name: string; tabs?: TernTab[] }
export interface TernView { panes: TernPane[]; sessions: TernSession[] }

// The Tern daemon a project talks to; empty fields use Tern's defaults.
export interface TernEndpoint { socket: string; configDir: string }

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

export const panePath = (project: Project, id: string, ...parts: string[]): string => project.path(".state", "panes", id, ...parts);
// Directory identity and launch checks belong to the working-copy module; re-exported for older importers.
export { dirIdentity, verifyLaunch } from "./working-copy.ts";
// The prompt queue is shared by every execution backend; re-exported for older importers.
export { claimPrompt, interruptTurn, nextPrompt, promptReceipt, queuePrompt } from "./prompt-queue.ts";

const connectionFile = (project: Project): string => project.path(".state", "tern.json");

// Tern endpoint, per field in this fixed order: the project's own Tern record (.state/tern.json),
// legacy project.json fields, then the connection of the selected Tern frontend (by default the
// active one). Without any of them Tern uses its default endpoint.
export function connection(project: Project, settings: FrontendSettings | undefined = frontends.active(project.root, "tern")?.settings): TernEndpoint {
  const own = readJson<{ socket?: string; tern_config?: string }>(connectionFile(project)) ?? {}, legacy = project.state() as { socket?: string; tern_config?: string };
  const frontend: FrontendSettings = settings ?? {};
  return {
    socket: own.socket || legacy.socket || frontend.socket || "",
    configDir: own.tern_config || legacy.tern_config || frontend.config_dir || "",
  };
}

// Pins the Tern endpoint a project was created from, as legacy project.json records did.
export function rememberConnection(project: Project): void {
  const { TERN_DAEMON_SOCKET: socket, TERN_CONFIG_DIR: config } = process.env;
  if (!socket && !config) return;
  writeJson(connectionFile(project), { socket: socket ? resolve(socket) : "", tern_config: config ? resolve(config) : "" }, true);
}

// Frontend probe: why Tern cannot be used now, or undefined when it can.
export function unavailable({ socket, config_dir: configDir }: FrontendSettings = {}): string | undefined {
  const program = process.env.TP_TERN || "tern";
  try { executable(program); } catch { return `Tern executable not found (${program})`; }
  const result = sh([program, "inspect", "--json"], undefined, undefined, {
    timeout: 8000, env: { TERN_DAEMON_SOCKET: socket || undefined, TERN_CONFIG_DIR: configDir || undefined },
  });
  if (!result.ok) return `Tern daemon is not reachable: ${result.out || `exit ${result.code}`}`;
}

// Live states from one Tern pane inventory; the error is kept for the legacy board field.
export function observer(project: Project): { view?: TernView; error?: string; live: (launch: LaunchRecord | null | undefined) => LiveState } {
  try {
    const view = inspect(project);
    return { view, live: (launch: LaunchRecord | null | undefined) => live(project, launch, view) };
  } catch (error) {
    return { error: (error as Error).message, live: (launch: LaunchRecord | null | undefined) => live(project, launch, undefined) };
  }
}

function tern(project: Project, args: string[], endpoint: TernEndpoint = connection(project)): string {
  const { socket, configDir: config } = endpoint;
  const result = sh([process.env.TP_TERN || "tern", ...args], undefined, undefined, {
    timeout: 8000,
    env: { TERN_DAEMON_SOCKET: socket || undefined, TERN_CONFIG_DIR: config || undefined, TERN_PANE: undefined, TERN_WINDOW_KEY: undefined },
  });
  if (!result.ok) throw new Error(`tern ${args[0]}: ${result.out}`);
  return result.stdout;
}

export function inspect(project: Project, endpoint?: TernEndpoint): TernView {
  const view = JSON.parse(tern(project, ["inspect", "--json"], endpoint)) as TernView;
  if (!Array.isArray(view.panes) || !Array.isArray(view.sessions)) throw new Error("Tern did not return pane inventory");
  return view;
}

const launchMarker = (id: string): string => `tp-launch-${id}`;
const paneWords = (pane: { args?: string[] }): string[] => pane.args?.flatMap((arg) => arg.split(/[\s'"]+/)) ?? [];
const tabContains = (tab: TernTab, block: number | undefined): boolean => tab.blocks?.some(({ id }) => id === block);
const managedPane = (pane: { args?: string[] }): boolean => paneWords(pane).some((word) => /^(?:TP_LAUNCH=)?tp-launch-/.test(word));
const tabsIn = (view: TernView): TernTab[] => view.sessions.flatMap(({ tabs }) => tabs ?? []);

function tabFor(view: TernView, block: number | undefined): TernTab | undefined {
  return tabsIn(view).find((tab) => tabContains(tab, block));
}

function matching(view: TernView, id: string): TernPane | undefined {
  const marker = launchMarker(id);
  const panes = view.panes.filter((pane) => paneWords(pane).some((part) =>
    part === marker || part === `TP_LAUNCH=${marker}` || part.startsWith(`${marker}:`)));
  if (panes.length > 1 || panes.some((pane) => !Number.isSafeInteger(pane.pane) || pane.pane <= 0)) {
    throw new Error(`ambiguous Tern pane for ${marker}`);
  }
  return panes[0];
}

export function live(project: Project, launch: LaunchRecord | null | undefined, view: TernView | undefined): LiveState {
  if (!launch) return { state: "unstarted" };
  if (!view) return { state: "unknown" };
  const pane = matching(view, launch.id);
  const location = panePath(project, launch.id);
  // Read in the reverse order a prompt advances, as runs.live() does.
  const queued = promptFiles(join(location, "queue")).length;
  const claimed = delivering(location);
  // A runtime that is not an object (JSON null) says nothing: the pane and launch lock decide.
  const recorded = readJson<RuntimeRecord | null>(join(location, "runtime.json"), {});
  const state: RuntimeRecord = recorded && typeof recorded === "object" ? recorded : {};
  if (!pane && !state.ended && !launch.confirmed) return { ...state, state: "uncertain" };
  if (!pane || pane.exited != null) {
    const ended = Boolean(state.ended || released(location));
    return { ...state, ended, state: state.state === "error" ? "error" : ended ? "exited" : "gone", block: pane?.pane };
  }
  return {
    ...state, queued, block: pane.pane, ...(shutdownAccepted(location) && { stopping: true }),
    state: state.ended ? (state.state === "error" ? "error" : "exited") : state.state === "idle" && (queued || claimed) ? "working" : state.state ?? "starting",
  };
}

export function sessionNames(project: Project): [string, string] {
  const suffix = `${project.slug}-${sha256(project.dir).slice(0, 10)}`;
  return [`tp-${suffix}`, `pp-${suffix}`];
}

// Confirms a legacy Tern launch whose pane already runs it. New launches are independent runs
// (runs.ts) that Tern only shows through attach().
export function dispatch(project: Project, existing: LaunchRecord, record: (launch: LaunchRecord) => void): LaunchRecord {
  const view = inspect(project);
  const pane = matching(view, existing.id);
  if (!pane) throw new Error(`no pane for launch ${existing.id}; use restart after checking its status. The original launch was retained.`);
  const tab = existing.tab ?? (existing.confirmed ? undefined : tabFor(view, pane.pane)?.id);
  const found: LaunchRecord = { ...existing, confirmed: true, block: pane.pane, tab };
  record(found);
  return found;
}

// A Tern view of an independent launch: its pane runs bin/acp-attach.ts, which shows the launch
// and forwards native input and answers, so closing it never ends the launch. Each Tern endpoint
// keeps its own record of where the pane is, in Tern's namespace; attaching again rebuilds it.
export const viewPath = (project: Project, id: string, ...parts: string[]): string => project.path(".state", "views", "tern", id, ...parts);
const endpointKey = ({ socket, configDir }: TernEndpoint): string => sha256(`${socket}\0${configDir}`).slice(0, 16);
const viewDir = (project: Project, id: string, endpoint: TernEndpoint): string => viewPath(project, id, endpointKey(endpoint));
export const viewRecord = (project: Project, launch: LaunchRecord | null | undefined, endpoint: TernEndpoint = connection(project)): ViewRecord | null | undefined => launch && readJson<ViewRecord>(join(viewDir(project, launch.id, endpoint), "view.json"));
// Every endpoint's view of this launch.
export const viewRecords = (project: Project, launch: LaunchRecord): ViewRecord[] => (existsSync(viewPath(project, launch.id)) ? readdirSync(viewPath(project, launch.id)) : [])
  .map((key) => readJson<ViewRecord>(viewPath(project, launch.id, key, "view.json"))).filter((record): record is ViewRecord => Boolean(record?.endpoint));

// The pane showing this launch in `view` (inspected at `endpoint`), if Tern still has one.
export function viewBlock(project: Project, launch: LaunchRecord, view: TernView, endpoint?: TernEndpoint): number | undefined {
  if (!viewRecord(project, launch, endpoint)) return;
  try { return matching(view, launch.id)?.pane; } catch { return undefined; }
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
        const result: { block: number; tab?: number } = JSON.parse(tern(project, [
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
      try { tern(project, ["rename", String(block), config.title!.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 100)], endpoint); } catch {}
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
  for (const { endpoint, tab } of viewRecords(project, launch)) {
    let view: TernView;
    // Tern not running shows nothing; a view pane left behind only shows the ended launch.
    try { view = inspect(project, endpoint); } catch { continue; }
    const owner = matching(view, launch.id)?.pane;
    if (withAttachments) view = closeAttachments(project, { ...launch, tab }, owner, view, view, endpoint);
    const primary = matching(view, launch.id);
    if (primary) closeBlock(project, primary.pane, endpoint);
  }
}

export function queue(project: Project, launch: LaunchRecord, text: string, key: string = randomUUID(), view: TernView = inspect(project), { steer = false }: { steer?: boolean } = {}): void {
  const status = live(project, launch, view);
  if (!["starting", "idle", "working", "blocked"].includes(status.state)) throw new Error(`pane is ${status.state}; restart it before prompting`);
  if (status.stopping) throw stoppingError(launch.id);
  queuePrompt(panePath(project, launch.id), text, key, { steer });
}

export function focus(project: Project, launch: LaunchRecord | null | undefined, frontend?: TernFrontend): number {
  const endpoint = connection(project, frontend?.settings);
  const view = inspect(project, endpoint);
  const block = launch?.ui === "run" ? viewBlock(project, launch, view, endpoint) : live(project, launch, view).block;
  if (!block) throw new Error(launch?.ui === "run" ? "no Tern view shows this launch; run tp thread attach --frontend tern first" : `pane is ${live(project, launch, view).state}`);
  tern(project, ["focus", String(block)], endpoint);
  return block;
}

export function interrupt(project: Project, launch: LaunchRecord, turn?: string): void {
  const state = live(project, launch, inspect(project));
  if (!state.turn || !["working", "blocked"].includes(state.state)) throw new Error(`there is no active turn (${state.state})`);
  if (turn !== undefined && turn !== state.turn) throw new Error(`turn ${turn} is not the active turn ${state.turn}`);
  cancelTurn(panePath(project, launch.id), state.turn);
  interruptTurn(panePath(project, launch.id), state.turn);
}

function closeBlock(project: Project, block: number, endpoint?: TernEndpoint): TernView {
  let failure: unknown;
  try { tern(project, ["close", String(block)], endpoint); }
  catch (error) { failure = error; }
  const view = inspect(project, endpoint);
  if (tabFor(view, block) || view.panes.some((pane) => pane.pane === block)) {
    throw failure ?? new Error(`Tern block ${block} is still open`);
  }
  return view;
}

function closeAttachments(project: Project, launch: LaunchRecord, owner: number | undefined, layout: TernView, view: TernView, endpoint?: TernEndpoint): TernView {
  const title = readJson<LaunchConfig>(join(launch.ui === "run" ? runPath(project, launch.id) : panePath(project, launch.id), "launch.json"))?.title;
  let tab = tabFor(layout, owner);
  if (!owner && launch.tab && title) {
    const names = sessionNames(project);
    tab = view.sessions.filter((session) => names.includes(session.name)).flatMap(({ tabs }) => tabs ?? [])
      .find((candidate) => candidate.id === launch.tab && candidate.name === title);
  }
  if (!tab) return view;
  const peers = tab.blocks.filter(({ id }) => id !== owner);
  const ownsTab = !peers.some(managedPane)
    && (launch.tab === undefined ? title && tab.name === title : tab.id === launch.tab);
  const attached = (pane: TernBlock) => pane.id !== owner && !managedPane(pane) && (ownsTab || (owner && pane.pip?.owner === owner));
  const targets = peers.filter(attached)
    .sort((first, second) => Number(Boolean(second.pip)) - Number(Boolean(first.pip)));
  for (const { id } of targets) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Tern returned an invalid attachment block ID");
    if (tabFor(view, id)?.id === tab!.id) view = closeBlock(project, id, endpoint);
  }
  if (tabsIn(view).find(({ id }) => id === tab!.id)?.blocks.some(attached)) {
    throw new Error(`Tern tab ${tab.id} still has attached blocks. Retry thread resolve.`);
  }
  return view;
}

export const olderExecutorError = (id: string): Error & { older: boolean } => Object.assign(new Error(`launch ${id} runs an older executor that cannot be ended only when idle, `
  + "so it keeps running on its Tern channel and nothing was started. Finish or answer its turn there and exit that Agent "
  + "(or close its Tern pane)"), { older: true });

// `ifIdle` ends an ACP launch only if its runner finds nothing queued, claimed or running (runs.close()).
export function close(project: Project, launch: LaunchRecord | null | undefined, { withAttachments = false, ifIdle = false }: { withAttachments?: boolean; ifIdle?: boolean } = {}): void {
  if (!launch) return;
  const before = inspect(project);
  const state = live(project, launch, before);
  if (state.state === "uncertain") throw new Error("cannot close an unconfirmed launch");
  const location = panePath(project, launch.id);
  if (state.block && !state.ended && ["starting", "working", "blocked", "idle"].includes(state.state)) {
    // An older runner (c4df246) stops on any request: an idle-only one could end a turn it just began.
    if (ifIdle && launch.ui === "acp" && !state.close_if_idle) throw olderExecutorError(launch.id);
    const refused = requestShutdown(location, ifIdle && launch.ui === "acp");
    const delay = new Int32Array(new SharedArrayBuffer(4));
    const answered = () => refused() || readJson<RuntimeRecord>(join(location, "runtime.json"))?.ended || (launch.ui === "acp" && released(location));
    const wait = () => { for (let attempt = 0; attempt < 50 && !answered(); attempt++) Atomics.wait(delay, 0, 0, 50); };
    wait();
    // A withdrawal that loses to the runner taking the request waits for that runner's answer.
    if (ifIdle && launch.ui === "acp" && !answered() && !withdrawShutdown(location)) wait();
    if (refused()) throw busyError(launch.id, refused()!);
  }
  const view = inspect(project);
  const final = live(project, launch, view);
  if (!final.ended && !(launch.ui === "acp" && released(location))) {
    throw new Error("Agent stop could not be confirmed; retry after it exits");
  }
  if (withAttachments) {
    const remaining = closeAttachments(project, launch, final.block ?? state.block, final.block ? view : before, view);
    const primary = matching(remaining, launch.id);
    if (primary) closeBlock(project, primary.pane);
  } else if (final.block) tern(project, ["close", String(final.block)]);
}
