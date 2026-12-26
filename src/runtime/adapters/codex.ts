import { autoModes } from "../../core/config.ts";
import { packagedAdapter, type AgentClient } from "./adapter.ts";

export const codex: AgentClient = {
  command: "codex",
  adapter: (program, mode) => packagedAdapter("codex-acp", "TP_CODEX_ACP", { CODEX_PATH: program, INITIAL_AGENT_MODE: mode ?? autoModes.codex }),
};
