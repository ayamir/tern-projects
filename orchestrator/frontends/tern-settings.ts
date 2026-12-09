import { isAbsolute } from "node:path";
import type { FrontendDescriptor, FrontendSettings } from "./contract.ts";

export type TernSettings = { socket?: string; config_dir?: string };

// Offline validation also used by migration and the legacy pane executor.
export const ternDescriptor = {
  id: "tern",
  operations: ["board", "snapshot", "dashboard", "focus", "native-chat", "attach-view", "list-views", "close-view", "install-plugin"],
  settings(raw: FrontendSettings): TernSettings {
    const settings: TernSettings = {};
    for (const [key, value] of Object.entries(raw)) {
      if (key !== "socket" && key !== "config_dir") throw new Error(`setting ${key} is not supported by the tern adapter`);
      if (typeof value !== "string" || !isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`${key} must be an absolute path`);
      settings[key] = value;
    }
    return settings;
  },
} satisfies FrontendDescriptor<TernSettings>;
