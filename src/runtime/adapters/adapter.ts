import { join } from "node:path";
import { executable } from "../../core/config.ts";
import { REPO, TP_LAUNCHER, readJson } from "../../core/lib.ts";

// How a launch starts its client as an ACP agent.
export interface AgentAdapter {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface AgentClient {
  // Its executable's name on PATH.
  readonly command: string;
  adapter(program: string, mode?: string): AgentAdapter;
}

// An ACP adapter installed with TP. `override` names an environment variable with another one.
export function packagedAdapter(name: string, override: string, env: Record<string, string>): AgentAdapter {
  const program = process.env[override];
  if (program) return { command: executable(program), args: [], env };
  const dir = join(REPO, "node_modules", "@agentclientprotocol", name);
  const entry = readJson<{ bin?: Record<string, string> }>(join(dir, "package.json"))?.bin?.[name];
  if (!entry) throw new Error(`ACP adapter ${name} is missing; run mise exec -- npm ci in ${REPO}`);
  return { command: TP_LAUNCHER, args: ["--node", join(dir, entry)], env };
}
