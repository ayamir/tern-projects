// The ACP clients TP can launch, one module per client.
import { agentProfile, executable, type AgentName } from "../../core/config.ts";
import { antigravity } from "./antigravity.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import type { AgentAdapter, AgentClient } from "./adapter.ts";

const clients: Readonly<Record<AgentName, AgentClient>> = { claude, codex, antigravity };

// TP_CLAUDE, TP_CODEX and TP_ANTIGRAVITY name another executable of that client.
export function agentExecutable(profile: unknown): string {
  const name = agentProfile(profile);
  return executable(process.env[`TP_${name.toUpperCase()}`] || clients[name].command);
}

export const agentAdapter = (profile: unknown, program: string, mode?: string): AgentAdapter => clients[agentProfile(profile)].adapter(program, mode);
