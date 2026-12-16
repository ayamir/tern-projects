import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readlinkSync, realpathSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { REPO, sha256 } from "../lib.ts";
import { herdrSocket, type HerdrSettings } from "./herdr-settings.ts";

const execute = promisify(execFile);
const timeout = 3_000;
const maxReply = 8 * 1024 * 1024;
export const herdrPluginId = "tp-dashboard";
export const herdrPluginSource = join(REPO, "herdr-plugin");
export const herdrVersion = "0.9.5";
export const herdrProtocol = 22;

export class HerdrUnavailable extends Error {}
export class HerdrRpcError extends Error {
  declare readonly code: string;
  constructor(method: string, code: string, message: string) {
    super(`Herdr ${method}: ${message}`);
    this.code = code;
  }
}

export const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function physicalPath(path: string, depth = 0): string {
  if (depth >= 64) throw new Error("Herdr socket path has too many unresolved components");
  try { return realpathSync.native(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  // Keep aliases stable when a server has removed its socket on shutdown.
  try {
    const link = readlinkSync(path);
    return physicalPath(isAbsolute(link) ? link : dirname(path) + "/" + link, depth + 1);
  } catch (error) {
    if (!["ENOENT", "EINVAL"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
  return join(physicalPath(dirname(path), depth + 1), basename(path));
}

export const canonicalSocket = (path: unknown): string => herdrSocket(physicalPath(herdrSocket(path)));
export const herdrEndpointKey = (socket: string): string => sha256(socket).slice(0, 16);

async function cli(args: string[], socket?: string, configPath = process.env.HERDR_CONFIG_PATH): Promise<string> {
  try {
    const { stdout } = await execute("herdr", args, {
      env: { ...process.env, HERDR_SOCKET_PATH: socket, HERDR_CONFIG_PATH: configPath },
      timeout, maxBuffer: maxReply,
    });
    return stdout.trim();
  } catch (error) {
    throw new HerdrUnavailable(`Herdr CLI could not run ${args.join(" ")}: ${(error as Error).message}`);
  }
}

async function localSessions() {
  const { sessions } = record(JSON.parse(await cli(["session", "list", "--json"])));
  if (!Array.isArray(sessions)) throw new Error("Herdr did not return its local sessions");
  return sessions.map(record);
}

export async function endpoint(settings: HerdrSettings): Promise<string> {
  const explicit = settings.socket ?? (settings.session === undefined ? process.env.HERDR_SOCKET_PATH : undefined);
  if (explicit !== undefined) return canonicalSocket(explicit);
  const session = settings.session ?? "default";
  const match = (await localSessions()).find(({ name }) => name === session);
  if (!match) throw new HerdrUnavailable(`No Herdr session named ${session}; start it or set its socket explicitly`);
  return canonicalSocket(match.socket_path);
}

export async function sidebarConfigPath(socket: string): Promise<string> {
  if (process.env.HERDR_CONFIG_PATH !== undefined) return process.env.HERDR_CONFIG_PATH;
  const sessions = await localSessions();
  const defaultSocket = sessions.find(({ name }) => name === "default")?.socket_path;
  if (defaultSocket === undefined || !sessions.some(({ socket_path }) => canonicalSocket(socket_path) === socket)) {
    throw new Error("Set HERDR_CONFIG_PATH to the config.toml used by the selected Herdr server before configuring its sidebar");
  }
  // Named sessions share the default session's config directory in Herdr 0.9.5.
  return join(dirname(herdrSocket(defaultSocket)), "config.toml");
}

export async function checkConfig(path: string): Promise<void> {
  await cli(["config", "check"], undefined, path);
}

export async function pluginConfigDir(socket: string): Promise<string> {
  const dir = await cli(["plugin", "config-dir", herdrPluginId], socket);
  if (!isAbsolute(dir) || /[\p{Cc}\p{Cf}]/u.test(dir)) throw new Error("Herdr did not return an absolute plugin configuration directory");
  return dir;
}

export function socketInstance(path: string): string {
  try {
    const st = statSync(path, { bigint: true });
    if (st.isSocket()) return [st.dev, st.ino, st.birthtimeNs, st.ctimeNs].join(":");
  } catch (error) {
    throw new HerdrUnavailable(`Herdr is not reachable at ${path}: ${(error as NodeJS.ErrnoException).code ?? "socket lookup failed"}`);
  }
  throw new HerdrUnavailable(`Herdr endpoint at ${path} is not a Unix socket`);
}

export type HerdrRequest = (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;

// Each Herdr connection handles one request. A guarded operation opens its mutation
// connection before the inventory check, so replacing the socket cannot redirect the write.
async function connected<T>(path: string, instance: string, timeoutMs: number, action: (request: HerdrRequest) => Promise<T>): Promise<T> {
  const check = () => {
    if (socketInstance(path) !== instance) throw new HerdrUnavailable("Herdr server changed during an RPC");
  };
  check();
  const socket = createConnection(path);
  socket.setEncoding("utf8");
  socket.on("error", () => {});
  const unavailable = () => new HerdrUnavailable(`Herdr connection lost at ${path}`);
  const deadline = setTimeout(() => socket.destroy(unavailable()), timeoutMs);
  try {
    try { await once(socket, "connect"); }
    catch { throw unavailable(); }
    check();
    return await action(async (method, params = {}) => {
      check();
      if (socket.destroyed) throw unavailable();
      const id = randomUUID();
      socket.write(JSON.stringify({ id, method, params }) + "\n");
      let reply = "";
      for await (const chunk of socket) {
        reply += String(chunk);
        if (Buffer.byteLength(reply) > maxReply) throw new Error("Herdr reply exceeds the size limit");
        const end = reply.indexOf("\n");
        if (end < 0) continue;
        check();
        const response = record(JSON.parse(reply.slice(0, end)));
        if (response.id !== id) throw new Error("Herdr returned a mismatched RPC receipt");
        if (response.error) {
          const { code, message } = record(response.error);
          if (typeof code === "string" && typeof message === "string") throw new HerdrRpcError(method, code, message);
          throw new Error("Herdr returned an invalid RPC error");
        }
        return record(response.result);
      }
      throw unavailable();
    });
  } finally {
    clearTimeout(deadline);
    socket.destroy();
  }
}

export function hostAt(path: string, timeoutMs = timeout) {
  const instance = socketInstance(path);
  const guarded = <T>(action: (request: HerdrRequest) => Promise<T>) => connected(path, instance, timeoutMs, action);
  return {
    path, instance, guarded,
    request: (...args: Parameters<HerdrRequest>) => guarded((request) => request(...args)),
  };
}

export type HerdrHost = ReturnType<typeof hostAt>;
export interface PaneAddress { pane: string; terminal: string; workspace: string; tab: string }
export interface HerdrPane extends PaneAddress { title?: string; label?: string }

const paneId = /^w[0-9a-f]+:p[0-9a-f]+$/i;
const tabId = /^w[0-9a-f]+:t[0-9a-f]+$/i;
const terminalId = /^term_[0-9a-f]+$/i;
export const isWorkspaceId = (value: unknown): value is string => typeof value === "string" && /^w[0-9a-f]{1,16}$/i.test(value);

export function contextWorkspace(json: string | undefined): string | undefined {
  if (!json) return;
  try {
    const { workspace_id } = record(JSON.parse(json));
    if (isWorkspaceId(workspace_id)) return workspace_id;
  } catch { /* An absent or malformed context leaves workspace discovery to the popup. */ }
}

export function paneAddress(value: unknown): PaneAddress {
  const { pane_id: pane, terminal_id: terminal, workspace_id: workspace, tab_id: tab } = record(value);
  if (typeof pane !== "string" || !paneId.test(pane) || typeof terminal !== "string" || !terminalId.test(terminal) ||
      !isWorkspaceId(workspace) || typeof tab !== "string" || !tabId.test(tab)) {
    throw new Error("Herdr returned an invalid pane address");
  }
  return { pane, terminal, workspace, tab };
}

export async function panes(host: HerdrHost): Promise<HerdrPane[]> {
  const result = await host.request("pane.list");
  if (result.type !== "pane_list" || !Array.isArray(result.panes)) throw new Error("Herdr did not return a pane inventory");
  return result.panes.map((value: unknown) => {
    const { terminal_title: title, label } = record(value);
    return { ...paneAddress(value), ...(typeof title === "string" && { title }), ...(typeof label === "string" && { label }) };
  });
}

interface PaneAgent extends PaneAddress {
  agent?: string;
  sessionSource?: string;
  displayAgent?: string;
  stateLabels: Record<string, unknown>;
}

function paneAgent(value: unknown): PaneAgent {
  const fields = record(value);
  const { agent, agent_session: session, display_agent: displayAgent, state_labels: labels } = fields;
  const { source } = record(session);
  if ((agent != null && typeof agent !== "string") || (session != null && typeof source !== "string") ||
      (displayAgent != null && typeof displayAgent !== "string")) throw new Error("Herdr returned an invalid agent identity");
  return {
    ...paneAddress(fields), agent: agent ?? undefined, sessionSource: typeof source === "string" ? source : undefined,
    displayAgent: displayAgent ?? undefined, stateLabels: record(labels),
  };
}

export async function getPane(host: HerdrHost, id: string) {
  try {
    const result = await host.request("pane.get", { pane_id: id });
    if (result.type !== "pane_info") throw new Error("Herdr did not return the requested pane");
    // Herdr can resolve an old pane ID to the current address after a move.
    const found = paneAgent(result.pane);
    const { terminal_title: title, revision, focused, label } = record(result.pane);
    return { ...found, title: typeof title === "string" ? title : undefined,
      revision: typeof revision === "number" ? revision : undefined, focused: typeof focused === "boolean" ? focused : undefined,
      label: typeof label === "string" ? label : undefined };
  } catch (error) {
    if (error instanceof HerdrRpcError && error.code === "pane_not_found") return;
    throw error;
  }
}

export async function idleShell(host: HerdrHost, expected: PaneAddress): Promise<boolean> {
  const found = await getPane(host, expected.pane);
  if (!found || !samePane(expected, found) || found.agent || found.sessionSource || found.displayAgent ||
      found.title?.startsWith("TP view ")) return false;
  const result = await host.request("pane.process_info", { pane_id: expected.pane });
  const { pane_id, shell_pid: pid, foreground_process_group_id: group, foreground_processes: foreground } = record(result.process_info);
  if (result.type !== "pane_process_info" || pane_id !== expected.pane || typeof pid !== "number" ||
      !Number.isSafeInteger(pid) || pid <= 0 || pid !== group || !Array.isArray(foreground) || foreground.length !== 1) return false;
  const { pid: foregroundPid, name, argv } = record(foreground[0]);
  const shell = /^(?:ba|da|z|fi|mk|k|tc|c|a)?sh$/;
  if (foregroundPid !== pid || typeof name !== "string" || !shell.test(name) || !Array.isArray(argv) ||
      typeof argv[0] !== "string" || !shell.test(basename(argv[0]).replace(/^-/, "")) ||
      !argv.slice(1).every((arg: unknown) => arg === "-i" || arg === "-l" || arg === "--login" || arg === "--interactive")) return false;

  // Herdr reports only the foreground group. A background or stopped job can
  // still be attached to the terminal or be a child of this shell.
  const { stdout } = await execute("ps", ["-ax", "-o", "pid=,ppid=,pgid=,uid=,tty="], {
    timeout, maxBuffer: maxReply, env: { ...process.env, LC_ALL: "C" },
  });
  const processes = stdout.trim().split("\n").map((line) => line.trim().split(/\s+/));
  const own = processes.find(([processId]) => Number(processId) === pid);
  const tty = own?.[4];
  return Boolean(own && Number(own[2]) === pid && Number(own[3]) === process.getuid?.() &&
    tty && tty !== "??" && tty !== "?" && tty !== "-" &&
    processes.every(([processId, parentId, processGroup, uid, terminal, ...extra]) =>
      [processId, parentId, processGroup, uid].every((value) => /^\d+$/.test(value)) && terminal && !extra.length &&
      (Number(processId) === pid || (Number(parentId) !== pid && Number(processGroup) !== pid && terminal !== tty))));
}

export async function closePane(request: HerdrRequest, pane: PaneAddress): Promise<void> {
  const result = await request("pane.close", { pane_id: pane.pane });
  if (result.type !== "ok" && (result.type !== "pane_closed" || result.pane_id !== pane.pane || result.workspace_id !== pane.workspace)) {
    throw new Error("Herdr did not confirm the pane close");
  }
}

export async function getAgent(host: HerdrHost, pane: string): Promise<PaneAgent | undefined> {
  try {
    const result = await host.request("agent.get", { target: pane });
    const found = paneAgent(result.agent);
    if (result.type !== "agent_info" || found.pane !== pane) throw new Error("Herdr did not confirm the requested agent");
    return found;
  } catch (error) {
    if (error instanceof HerdrRpcError && error.code === "agent_not_found") return;
    throw error;
  }
}

export async function agents(host: HerdrHost): Promise<PaneAgent[]> {
  const result = await host.request("agent.list");
  if (result.type !== "agent_list" || !Array.isArray(result.agents)) throw new Error("Herdr did not return an agent inventory");
  return result.agents.map(paneAgent);
}

interface AgentSource { pane_id: string; source: string; agent: string; seq: number }
export type PaneAgentState = "idle" | "working" | "blocked" | "unknown";

export async function reportAgent(request: HerdrRequest, params: AgentSource & { state: PaneAgentState; message?: string }): Promise<void> {
  const result = await request("pane.report_agent", { ...params });
  if (result.type !== "ok") throw new Error("Herdr did not acknowledge the agent report");
}

export async function reportPaneMetadata(request: HerdrRequest, params: {
  pane_id: string; source: string; applies_to_source?: string; agent?: string; title?: string; display_agent?: string;
  state_labels?: Partial<Record<PaneAgentState | "done", string>>; tokens?: Record<string, string | null>; ttl_ms?: number; seq?: number;
}): Promise<void> {
  const result = await request("pane.report_metadata", { ...params });
  if (result.type !== "ok") throw new Error("Herdr did not acknowledge the pane metadata");
}

export async function releaseAgent(request: HerdrRequest, params: AgentSource): Promise<void> {
  const result = await request("pane.release_agent", { ...params });
  if (result.type !== "ok") throw new Error("Herdr did not acknowledge the agent release");
}

export async function setProjectAgentView(host: HerdrHost): Promise<void> {
  const source = "tp", label = "projects";
  const result = await host.request("agent.view.set", {
    source, label, sort: ["tp_group", "tp_rank"].map((token) => ({ field: { token }, order: "asc" })),
  });
  if (result.type !== "agent_view" || result.active !== true || result.source !== source || result.label !== label) {
    throw new Error("Herdr did not confirm the TP Projects agent view");
  }
}

export async function reloadConfig(host: HerdrHost): Promise<void> {
  const { type, status, diagnostics } = await host.request("server.reload_config");
  if (type !== "config_reload" || status !== "applied") {
    const detail = Array.isArray(diagnostics) ? diagnostics.filter((item) => typeof item === "string").join(" · ") : "";
    throw new Error(detail || "Herdr did not apply the new configuration");
  }
}

function workspaceInfo(value: unknown) {
  const { workspace_id: id, label, tokens, pane_count: paneCount, tab_count: tabCount } = record(value);
  if (!isWorkspaceId(id) || typeof label !== "string") throw new Error("Herdr returned an invalid workspace");
  return {
    id, label, tokens: record(tokens),
    paneCount: typeof paneCount === "number" && Number.isSafeInteger(paneCount) && paneCount >= 0 ? paneCount : undefined,
    tabCount: typeof tabCount === "number" && Number.isSafeInteger(tabCount) && tabCount >= 0 ? tabCount : undefined,
  };
}
type WorkspaceInfo = ReturnType<typeof workspaceInfo>;

function workspaceList(result: Record<string, unknown>): WorkspaceInfo[] {
  if (!Array.isArray(result.workspaces)) throw new Error("Herdr did not return a workspace inventory");
  return result.workspaces.map(workspaceInfo);
}

export async function workspaces(host: HerdrHost): Promise<WorkspaceInfo[]> {
  const result = await host.request("workspace.list");
  if (result.type !== "workspace_list") throw new Error("Herdr did not return a workspace inventory");
  return workspaceList(result);
}

export async function workspace(host: HerdrHost, id: string): Promise<WorkspaceInfo | undefined> {
  try {
    const result = await host.request("workspace.get", { workspace_id: id });
    const found = workspaceInfo(result.workspace);
    if (result.type !== "workspace_info" || found.id !== id) throw new Error("Herdr did not confirm the requested workspace");
    return found;
  } catch (error) {
    if (error instanceof HerdrRpcError && error.code === "workspace_not_found") return;
    throw error;
  }
}

export async function createWorkspace(host: HerdrHost, label: string, cwd: string): Promise<WorkspaceInfo & { rootPane?: PaneAddress }> {
  const result = await host.request("workspace.create", { label, cwd, focus: false });
  const created = workspaceInfo(result.workspace);
  if (result.type !== "workspace_created" || created.label !== label) throw new Error("Herdr did not confirm the workspace creation");
  try {
    const rootPane = paneAddress(result.root_pane);
    if (rootPane.workspace === created.id) return { ...created, rootPane };
  } catch { /* The workspace receipt can be used without closing its initial pane. */ }
  return created;
}

export async function moveWorkspace(host: HerdrHost, id: string, insertIndex: number): Promise<WorkspaceInfo[]> {
  const result = await host.request("workspace.move", { workspace_id: id, insert_index: insertIndex });
  if (result.type !== "workspace_list" &&
      (result.type !== "workspace_moved" || result.workspace_id !== id || result.insert_index !== insertIndex)) {
    throw new Error("Herdr did not confirm the workspace move");
  }
  return workspaceList(result);
}

export async function closeWorkspace(request: HerdrRequest, id: string): Promise<void> {
  const result = await request("workspace.close", { workspace_id: id });
  if (result.type !== "ok" && (result.type !== "workspace_closed" || result.workspace_id !== id)) {
    throw new Error("Herdr did not confirm the workspace close");
  }
}

export async function renameWorkspace(request: HerdrRequest, id: string, label: string): Promise<void> {
  const result = await request("workspace.rename", { workspace_id: id, label });
  const renamed = workspaceInfo(result.workspace);
  if (result.type !== "workspace_info" || renamed.id !== id || renamed.label !== label) throw new Error("Herdr did not confirm the workspace rename");
}

export async function reportWorkspaceMetadata(request: HerdrRequest, id: string, tokens: Record<string, string>): Promise<void> {
  const result = await request("workspace.report_metadata", { workspace_id: id, source: "tp:projects", tokens });
  if (result.type !== "ok") throw new Error("Herdr did not confirm the workspace metadata");
}

export async function focusedWorkspace(host: HerdrHost): Promise<string | undefined> {
  const result = await host.request("session.snapshot");
  if (result.type !== "session_snapshot") throw new Error("Herdr did not return a session snapshot");
  const { focused_workspace_id } = record(result.snapshot);
  if (isWorkspaceId(focused_workspace_id)) return focused_workspace_id;
}

export async function tabInfo(host: HerdrHost, pane: PaneAddress) {
  const result = await host.request("tab.get", { tab_id: pane.tab });
  const { tab_id, workspace_id, label, number, pane_count } = record(result.tab);
  if (result.type !== "tab_info" || tab_id !== pane.tab || workspace_id !== pane.workspace ||
      typeof label !== "string" || typeof number !== "number" || typeof pane_count !== "number") {
    throw new Error("Herdr did not confirm the requested tab");
  }
  return { label, number, paneCount: pane_count };
}

export async function renameTab(request: HerdrRequest, pane: PaneAddress, label: string): Promise<void> {
  const result = await request("tab.rename", { tab_id: pane.tab, label });
  const tab = record(result.tab);
  if (result.type !== "tab_info" || tab.tab_id !== pane.tab || tab.workspace_id !== pane.workspace || tab.label !== label) {
    throw new Error("Herdr did not confirm the tab rename");
  }
}

export async function renamePane(request: HerdrRequest, pane: PaneAddress, label: string): Promise<void> {
  const result = await request("pane.rename", { pane_id: pane.pane, label });
  if (result.type !== "pane_info" || record(result.pane).label !== label || !samePane(pane, paneAddress(result.pane))) {
    throw new Error("Herdr did not confirm the pane rename");
  }
}

export function samePane(a: PaneAddress, b: PaneAddress): boolean {
  return a.pane === b.pane && a.terminal === b.terminal && a.workspace === b.workspace && a.tab === b.tab;
}

export function pluginPane(result: Record<string, unknown>, type: "plugin_pane_opened" | "plugin_pane_focused", entrypoint: string): PaneAddress {
  const { plugin_id, entrypoint: entry, pane } = record(result.plugin_pane);
  if (result.type !== type || plugin_id !== herdrPluginId || entry !== entrypoint) {
    throw new Error("Herdr did not confirm the requested plugin pane");
  }
  return paneAddress(pane);
}

export async function installedPlugin(host: HerdrHost): Promise<Record<string, unknown> | undefined> {
  const { type, plugins } = await host.request("plugin.list", { plugin_id: herdrPluginId });
  if (type !== "plugin_list" || !Array.isArray(plugins)) throw new Error("Herdr did not return its plugins");
  return plugins.map(record).find(({ plugin_id }) => plugin_id === herdrPluginId);
}

export function ownPlugin(plugin: Record<string, unknown> | undefined): boolean {
  if (typeof plugin?.plugin_root !== "string" || record(plugin.source).kind !== "local") return false;
  try { return realpathSync(plugin.plugin_root) === realpathSync(herdrPluginSource); }
  catch { return false; }
}

export function pluginEntrypoint(plugin: Record<string, unknown> | undefined, id: "view" | "dashboard"): boolean {
  return ownPlugin(plugin) && plugin?.enabled === true && Array.isArray(plugin.panes)
    && plugin.panes.map(record).some((pane) => pane.id === id && Array.isArray(pane.command)
      && pane.command.length === 2 && pane.command[0] === "./launch" && pane.command[1] === id);
}
