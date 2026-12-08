// The Tern CLI and layout shared by attached views and the legacy pane executor.
import { join, resolve } from "node:path";
import { executable } from "../config.ts";
import * as frontends from "../frontends.ts";
import { readJson, sha256, sh, writeJson } from "../lib.ts";
import type { FrontendSettings } from "../frontends.ts";
import type { Project } from "../project.ts";
import type { LaunchConfig } from "../types.ts";

// `tern inspect --json`: the daemon's pane inventory and session layout.
export interface TernPane { pane: number; args?: string[]; exited?: number | null }
export interface TernBlock { id: number; args?: string[]; pip?: { owner?: number } | null }
export interface TernTab { id: number; name?: string; blocks: TernBlock[] }
export interface TernSession { name: string; tabs?: TernTab[] }
export interface TernView { panes: TernPane[]; sessions: TernSession[] }

// The Tern daemon a project talks to; empty fields use Tern's defaults.
export interface TernEndpoint { socket: string; configDir: string }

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

export function command(project: Project, args: string[], endpoint: TernEndpoint = connection(project)): string {
  const { socket, configDir: config } = endpoint;
  const result = sh([process.env.TP_TERN || "tern", ...args], undefined, undefined, {
    timeout: 8000,
    env: { TERN_DAEMON_SOCKET: socket || undefined, TERN_CONFIG_DIR: config || undefined, TERN_PANE: undefined, TERN_WINDOW_KEY: undefined },
  });
  if (!result.ok) throw new Error(`tern ${args[0]}: ${result.out}`);
  return result.stdout;
}

export function inspect(project: Project, endpoint?: TernEndpoint): TernView {
  const view = JSON.parse(command(project, ["inspect", "--json"], endpoint)) as TernView;
  if (!Array.isArray(view.panes) || !Array.isArray(view.sessions)) throw new Error("Tern did not return pane inventory");
  return view;
}

export const launchMarker = (id: string): string => `tp-launch-${id}`;
const paneWords = (pane: { args?: string[] }): string[] => pane.args?.flatMap((arg) => arg.split(/[\s'"]+/)) ?? [];
const tabContains = (tab: TernTab, block: number | undefined): boolean => tab.blocks?.some(({ id }) => id === block);
const managedPane = (pane: { args?: string[] }): boolean => paneWords(pane).some((word) => /^(?:TP_LAUNCH=)?tp-launch-/.test(word));
const tabsIn = (view: TernView): TernTab[] => view.sessions.flatMap(({ tabs }) => tabs ?? []);

export function tabFor(view: TernView, block: number | undefined): TernTab | undefined {
  return tabsIn(view).find((tab) => tabContains(tab, block));
}

export function matching(view: TernView, id: string): TernPane | undefined {
  const marker = launchMarker(id);
  const panes = view.panes.filter((pane) => paneWords(pane).some((part) =>
    part === marker || part === `TP_LAUNCH=${marker}` || part.startsWith(`${marker}:`)));
  if (panes.length > 1 || panes.some((pane) => !Number.isSafeInteger(pane.pane) || pane.pane <= 0)) {
    throw new Error(`ambiguous Tern pane for ${marker}`);
  }
  return panes[0];
}

export function sessionNames(project: Project): [string, string] {
  const suffix = `${project.slug}-${sha256(project.dir).slice(0, 10)}`;
  return [`tp-${suffix}`, `pp-${suffix}`];
}

export function closeBlock(project: Project, block: number, endpoint?: TernEndpoint): TernView {
  let failure: unknown;
  try { command(project, ["close", String(block)], endpoint); }
  catch (error) { failure = error; }
  const view = inspect(project, endpoint);
  if (tabFor(view, block) || view.panes.some((pane) => pane.pane === block)) {
    throw failure ?? new Error(`Tern block ${block} is still open`);
  }
  return view;
}

export function closeAttachments(project: Project, location: string, tabId: number | string | undefined, owner: number | undefined, layout: TernView, view: TernView, endpoint?: TernEndpoint): TernView {
  const title = readJson<LaunchConfig>(join(location, "launch.json"))?.title;
  let tab = tabFor(layout, owner);
  if (!owner && tabId && title) {
    const names = sessionNames(project);
    tab = view.sessions.filter((session) => names.includes(session.name)).flatMap(({ tabs }) => tabs ?? [])
      .find((candidate) => candidate.id === tabId && candidate.name === title);
  }
  if (!tab) return view;
  const peers = tab.blocks.filter(({ id }) => id !== owner);
  const ownsTab = !peers.some(managedPane)
    && (tabId === undefined ? title && tab.name === title : tab.id === tabId);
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
