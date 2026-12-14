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

async function cli(args: string[], socket?: string): Promise<string> {
  try {
    const { stdout } = await execute("herdr", args, {
      env: { ...process.env, HERDR_SOCKET_PATH: socket },
      timeout, maxBuffer: maxReply,
    });
    return stdout.trim();
  } catch (error) {
    throw new HerdrUnavailable(`Herdr CLI could not run ${args.join(" ")}: ${(error as Error).message}`);
  }
}

export async function endpoint(settings: HerdrSettings): Promise<string> {
  const explicit = settings.socket ?? (settings.session === undefined ? process.env.HERDR_SOCKET_PATH : undefined);
  if (explicit !== undefined) return canonicalSocket(explicit);
  const session = settings.session ?? "default";
  const { sessions } = record(JSON.parse(await cli(["session", "list", "--json"])));
  const match = Array.isArray(sessions) && sessions.map(record).find(({ name }) => name === session);
  if (!match) throw new HerdrUnavailable(`No Herdr session named ${session}; start it or set its socket explicitly`);
  return canonicalSocket(match.socket_path);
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

type Request = (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;

// Each Herdr connection handles one request. A guarded operation opens its mutation
// connection before the inventory check, so replacing the socket cannot redirect the write.
async function connected<T>(path: string, instance: string, action: (request: Request) => Promise<T>): Promise<T> {
  const check = () => {
    if (socketInstance(path) !== instance) throw new HerdrUnavailable("Herdr server changed while checking the pane");
  };
  check();
  const socket = createConnection(path);
  socket.setEncoding("utf8");
  socket.on("error", () => {});
  const unavailable = () => new HerdrUnavailable(`Herdr connection lost at ${path}`);
  socket.setTimeout(timeout, () => socket.destroy(unavailable()));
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
  } finally { socket.destroy(); }
}

export function hostAt(path: string) {
  const instance = socketInstance(path);
  const guarded = <T>(action: (request: Request) => Promise<T>) => connected(path, instance, action);
  return {
    instance, guarded,
    request: (...args: Parameters<Request>) => guarded((request) => request(...args)),
  };
}

export type HerdrHost = ReturnType<typeof hostAt>;
export interface PaneAddress { pane: string; terminal: string; workspace: string; tab: string }
export interface HerdrPane extends PaneAddress { title?: string }

const paneId = /^w[0-9a-f]+:p[0-9a-f]+$/i;
const tabId = /^w[0-9a-f]+:t[0-9a-f]+$/i;
const workspaceId = /^w[0-9a-f]+$/i;
const terminalId = /^term_[0-9a-f]+$/i;
export function paneAddress(value: unknown): PaneAddress {
  const { pane_id: pane, terminal_id: terminal, workspace_id: workspace, tab_id: tab } = record(value);
  if (typeof pane !== "string" || !paneId.test(pane) || typeof terminal !== "string" || !terminalId.test(terminal) ||
      typeof workspace !== "string" || !workspaceId.test(workspace) || typeof tab !== "string" || !tabId.test(tab)) {
    throw new Error("Herdr returned an invalid pane address");
  }
  return { pane, terminal, workspace, tab };
}

export async function panes(host: HerdrHost): Promise<HerdrPane[]> {
  const result = await host.request("pane.list");
  if (result.type !== "pane_list" || !Array.isArray(result.panes)) throw new Error("Herdr did not return a pane inventory");
  return result.panes.map((value: unknown) => {
    const { terminal_title: title } = record(value);
    return { ...paneAddress(value), ...(typeof title === "string" && { title }) };
  });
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
