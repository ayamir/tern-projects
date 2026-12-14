// The local Paseo WebSocket protocol. Each operation opens a short-lived session.
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readJson, readText, sha256 } from "../lib.ts";
import { PASEO_RANGE, PASEO_URL, paseoUrl, supportsPaseoVersion, type PaseoSettings } from "./paseo-settings.ts";
import type { Operation } from "./contract.ts";

export const endpoint = (settings: PaseoSettings): string => settings.url === undefined ? PASEO_URL : paseoUrl(settings.url);
export const endpointKey = (url: string): string => sha256(paseoUrl(url)).slice(0, 16);
export const paseoHome = (): string => {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  return home.startsWith("~/") ? join(homedir(), home.slice(2)) : resolve(home);
};

export type JsonObject = Record<string, unknown>;
export function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

// Paseo scopes its on-disk credential to the matching local daemon's listen target.
function pidReceipt(url: string) {
  try {
    const pid = object(readJson(join(paseoHome(), "paseo.pid")));
    if (typeof pid.listen !== "string") return;
    if (endpointKey("ws://" + pid.listen) === endpointKey(url)) return pid;
  } catch { /* Other Paseo transports cannot identify this endpoint. */ }
}

function credentials(url: string) {
  const password = process.env.PASEO_PASSWORD;
  if (password) return { kind: "password", password };
  if (!pidReceipt(url)) return;
  try {
    const token = readText(join(paseoHome(), "local-credential")).trim();
    if (/^[A-Za-z0-9_-]{43}$/.test(token)) return { kind: "localCredential", token };
  } catch { /* The daemon reports whether this connection needs credentials. */ }
}

export class PaseoUnavailable extends Error {}

function exchange<T>(ws: WebSocket, timeout: number, consume: (frame: JsonObject) => T | undefined, send: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const listeners = new AbortController(), { signal } = listeners;
    const fail = (error: unknown) => { finish(); reject(error); };
    const unavailable = () => fail(new PaseoUnavailable("Paseo daemon disconnected or is not reachable"));
    const deadline = setTimeout(() => fail(new PaseoUnavailable("Paseo daemon did not reply in time")), timeout);
    const finish = () => { clearTimeout(deadline); listeners.abort(); };
    ws.addEventListener("close", unavailable, { signal });
    ws.addEventListener("error", unavailable, { signal });
    ws.addEventListener("message", ({ data }) => {
      if (typeof data !== "string") return;
      try {
        const value = consume(object(JSON.parse(data)));
        if (value !== undefined) {
          finish();
          resolve(value);
        }
      } catch (error) { fail(error); }
    }, { signal });
    const start = () => {
      try { send(); } catch (error) { fail(error); }
    };
    if (ws.readyState === WebSocket.OPEN) start();
    else if (ws.readyState === WebSocket.CONNECTING) ws.addEventListener("open", start, { signal, once: true });
    else unavailable();
  });
}

export interface PaseoHost {
  serverId: string;
  version: string;
  instance?: string;
  permissions: readonly string[];
  operations: readonly Operation[];
  request(type: string, response: string, fields?: JsonObject, timeout?: number): Promise<JsonObject>;
}

export async function withPaseo<T>(settings: PaseoSettings, action: (host: PaseoHost) => Promise<T> | T): Promise<T> {
  const url = endpoint(settings);
  const auth = credentials(url);
  const ws = new WebSocket(url);
  const send = (frame: JsonObject) => ws.send(JSON.stringify(frame));
  try {
    const info = await exchange(ws, 4_000, (frame) => {
      if (frame.type === "hello.rejected") {
        const reason = frame.reason === "password_required" || frame.reason === "incorrect_password"
          ? "check local Paseo credentials or set PASEO_PASSWORD" : "incompatible protocol";
        throw new PaseoUnavailable("Paseo rejected the connection: " + reason);
      }
      const message = object(frame.message), payload = object(message.payload);
      if (frame.type === "session" && message.type === "status" && payload.status === "server_info") return payload;
    }, () => send({
      type: "hello", clientType: "cli", clientId: "tp-" + randomUUID(), protocolVersion: 1,
      capabilities: { hello_rejection: true, explicit_event_subscriptions: true, owned_subscriptions: true, all_providers: true }, ...(auth && { auth }),
    }));
    const version = typeof info.version === "string" ? info.version : "unknown";
    if (!supportsPaseoVersion(version)) {
      throw new PaseoUnavailable("Paseo " + PASEO_RANGE + " is required (daemon version " + version + ")");
    }
    if (info.protocolVersion !== 1) throw new PaseoUnavailable("Paseo daemon must use WebSocket protocol 1");
    if (typeof info.serverId !== "string" || !info.serverId || (settings.machine !== undefined && settings.machine !== info.serverId)) {
      throw new PaseoUnavailable("Paseo daemon does not match the configured machine");
    }
    const features = object(info.features);
    const permissions = Array.isArray(info.permissions) ? info.permissions.filter((value): value is string => typeof value === "string") : [];
    const operations: Operation[] = [];
    if (features.plugins === true && permissions.includes("daemon.manage")) operations.push("dashboard");
    if (features.pluginManagement === true && permissions.includes("daemon.manage")) operations.push("install-plugin");
    if (features.workspaceTerminals === true && permissions.includes("workspace.read")) {
      operations.push("list-views");
      if (permissions.includes("workspace.write")) operations.push("attach-view", "terminal-view", "close-view");
    }
    const pid = pidReceipt(url);
    const instance = pid?.serverId === info.serverId && typeof pid.startedAt === "string" && Number.isSafeInteger(pid.pid)
      ? String(pid.pid) + ":" + pid.startedAt : undefined;
    return await action({
      serverId: info.serverId, version, instance, permissions, operations,
      request(type, response, fields = {}, timeout = 5_000) {
        const requestId = randomUUID();
        return exchange(ws, timeout, (frame) => {
          if (frame.type !== "session") return;
          const message = object(frame.message), payload = object(message.payload);
          if (payload.requestId !== requestId) return;
          if (message.type === "rpc_error") {
            throw new Error(typeof payload.error === "string" ? payload.error : "Paseo rejected " + type);
          }
          if (message.type === response) return payload;
        }, () => send({ type: "session", message: { ...fields, type, requestId } }));
      },
    });
  } finally { ws.close(); }
}

export function requirePaseo(host: PaseoHost, operation: Operation): void {
  if (!host.operations.includes(operation)) throw new Error("Paseo daemon does not support " + operation + " on this connection");
}
