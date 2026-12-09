import type { FrontendAdapter, FrontendSettings } from "./contract.ts";

export const cliAdapter = {
  id: "cli",
  operations: ["board", "snapshot", "context"],
  settings(raw) {
    for (const key of Object.keys(raw)) throw new Error(`setting ${key} is not supported by the cli adapter`);
    return {};
  },
  probe() {
    return { available: true, endpointKey: "cli", operations: this.operations };
  },
} satisfies FrontendAdapter<FrontendSettings>;
