import type { FrontendDescriptor, FrontendSettings } from "./contract.ts";

export type PaseoSettings = { url?: string; workspace?: string; machine?: string };

export const PASEO_VERSION = "0.13.2";
export const PASEO_URL = "ws://127.0.0.1:6767/ws";
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;

export function paseoUrl(value: unknown): string {
  if (typeof value !== "string" || /\s/.test(value) || !/^(?:https?|wss?):\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?(?:\/(?:ws\/?)?)?$/i.test(value)) {
    throw new Error("Paseo URL must be a local HTTP or WebSocket daemon address without credentials, query or fragment");
  }
  const url = new URL(value);
  if (url.port === "0") throw new Error("Paseo URL must have a valid port");
  const scheme = url.protocol === "https:" || url.protocol === "wss:" ? "wss" : "ws";
  // Connect directly to loopback, independent of host name resolution.
  const host = url.hostname === "localhost" ? "127.0.0.1" : url.hostname;
  return scheme + "://" + host + (url.port ? ":" + url.port : "") + "/ws";
}

export const paseoDescriptor = {
  id: "paseo",
  operations: ["dashboard", "attach-view", "list-views", "close-view", "install-plugin", "terminal-view"],
  settings(raw: FrontendSettings): PaseoSettings {
    const settings: PaseoSettings = {};
    for (const [key, value] of Object.entries(raw)) {
      if (key === "url" || key === "server_url") {
        const url = paseoUrl(value);
        if (settings.url !== undefined && settings.url !== url) throw new Error("Paseo url and server_url disagree");
        settings.url = url;
      } else if (key === "workspace" || key === "machine") {
        if (typeof value !== "string" || /\s/.test(value) || !identifier.test(value)) throw new Error("Paseo " + key + " must be an identifier");
        settings[key] = value;
      } else {
        throw new Error("setting " + key + " is not supported by the paseo adapter");
      }
    }
    return settings;
  },
} satisfies FrontendDescriptor<PaseoSettings>;
