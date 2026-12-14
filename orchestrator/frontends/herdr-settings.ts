import { isAbsolute } from "node:path";
import type { FrontendDescriptor, FrontendSettings } from "./contract.ts";

export type HerdrSettings = { socket?: string; session?: string; workspace?: string };

const identifier = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const unsafePath = /[\p{Cc}\p{Cf}:@?#\\]/u;

export function herdrSocket(value: unknown): string {
  if (typeof value !== "string" || !isAbsolute(value) || value === "/" || value.endsWith("/") || unsafePath.test(value)) {
    throw new Error("Herdr socket must be an absolute local Unix socket path without credentials or control characters");
  }
  return value;
}

export const herdrDescriptor = {
  id: "herdr",
  operations: ["dashboard", "attach-view", "list-views", "focus", "close-view", "install-plugin", "terminal-view"],
  settings(raw: FrontendSettings): HerdrSettings {
    const settings: HerdrSettings = {};
    for (const [key, value] of Object.entries(raw)) {
      if (key === "socket") settings.socket = herdrSocket(value);
      else if (key === "session" || key === "workspace") {
        if (typeof value !== "string" || !identifier.test(value) || /[\p{Cc}\p{Cf}]/u.test(value)) {
          throw new Error(`Herdr ${key} must be a local identifier`);
        }
        settings[key] = value;
      } else throw new Error("unsupported Herdr setting. Use socket, session or workspace");
    }
    return settings;
  },
} as const satisfies FrontendDescriptor<HerdrSettings>;
