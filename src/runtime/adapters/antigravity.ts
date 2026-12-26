import { autoModes } from "../../core/config.ts";
import type { AgentClient } from "./adapter.ts";

// Antigravity speaks ACP itself. Its full access is a launch flag, not a session mode.
export const antigravity: AgentClient = {
  command: "agy",
  adapter: (program, mode) => ({ command: program, args: ["acp", ...(mode === autoModes.antigravity ? ["--dangerously-skip-permissions"] : [])], env: {} }),
};
