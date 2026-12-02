import { join } from "node:path";
import { REPO, readJson, sh } from "./lib.mjs";

export const defaultRoot = () => process.env.TP_ROOT || join(REPO, "projects");
export const agentProfiles = ["codex", "claude"];

export function agentProfile(name) {
  if (!agentProfiles.includes(name)) throw new Error(`unknown local profile ${name}; use ${agentProfiles.join(" or ")}`);
  return name;
}

export function agentExecutable(profile) {
  const name = agentProfile(profile);
  return executable(process.env[`TP_${name.toUpperCase()}`] || name);
}

export function agentAdapter(profile, program) {
  const name = agentProfile(profile);
  const override = process.env[`TP_${name.toUpperCase()}_ACP`];
  const env = name === "claude"
    ? { CLAUDE_CODE_EXECUTABLE: program }
    : { CODEX_PATH: program, INITIAL_AGENT_MODE: "workspace-write" };
  if (override) return { command: executable(override), args: [], env };
  const adapter = name === "claude" ? "claude-agent-acp" : "codex-acp";
  const dir = join(REPO, "node_modules", "@agentclientprotocol", adapter);
  const entry = readJson(join(dir, "package.json"))?.bin?.[adapter];
  if (!entry) throw new Error(`ACP adapter ${adapter} is missing; run npm ci in ${REPO}`);
  return { command: process.execPath, args: [join(dir, entry)], env };
}

export function validateProfileName(name) {
  if (!/^[a-z][a-z0-9_-]{0,47}$/i.test(name)) throw new Error("invalid profile name");
}

export function executable(name) {
  const lookup = sh(["which", name], undefined, undefined, { timeout: 3000 });
  const path = lookup.stdout.trim();
  if (!lookup.ok || !path.startsWith("/") || /[\r\n\0]/.test(path)) throw new Error(`executable not found: ${name}`);
  return path;
}
