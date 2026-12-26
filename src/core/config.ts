import { join } from "node:path";
import { homedir } from "node:os";
import { readJson, sh } from "./lib.ts";

export const defaultRoot = () => process.env.TP_ROOT || join(homedir(), "tp-projects");
export type AgentName = "codex" | "claude" | "antigravity";
export const agentNames: Record<AgentName, string> = { codex: "Codex", claude: "Claude Code", antigravity: "Google Antigravity" };
export const agentProfiles = Object.keys(agentNames) as AgentName[];
export const TRIAGER_PROFILE = "Triager";

// Each client's own mode for unattended work. Profiles without a mode run in it; worktrees, a
// private TMPDIR and process cleanup keep launches apart.
export const autoModes: Readonly<Record<AgentName, string>> = { claude: "bypassPermissions", codex: "agent-full-access", antigravity: "full-access" };

const isAgent = (name: unknown): name is AgentName => agentProfiles.includes(name as AgentName);

// A launchable profile: a built-in profile or a named entry from the root's config.json.
export interface Profile {
  name: string;
  agent: AgentName;
  provider: string;
  model?: string;
  description?: string;
  thinking?: string;
  mode?: string;
  quota_provider: string;
  quota_model?: string;
  native?: boolean;
}

export interface ProfileDefaults {
  modes?: Partial<Record<AgentName, string>>;
  coordinator_profile?: string;
  thread_profile?: string;
  [key: string]: unknown;
}

// The agent settings a launch records from its profile.
export interface ProfileSettings {
  agent: AgentName;
  model?: string;
  thinking?: string;
  mode?: string;
  native?: boolean;
}


export function agentProfile(name: unknown): AgentName {
  if (!isAgent(name)) throw new Error(`unknown local profile ${name}; use ${agentProfiles.join(" or ")}`);
  return name;
}

export function readProfiles(root: string): { profiles: Map<string, Profile>; defaults: ProfileDefaults } {
  const file = join(root, "config.json");
  const { profiles: configured = {}, defaults = {}, native = false } = readJson<{ profiles?: Record<string, unknown>; defaults?: ProfileDefaults; native?: unknown }>(file, {});
  if (typeof native !== "boolean") throw new Error(`${file}: native must be a boolean`);
  const { modes: configuredModes = {} } = defaults;
  if (!configuredModes || typeof configuredModes !== "object" || Array.isArray(configuredModes)) throw new Error(`${file}: defaults.modes must be an object`);
  for (const [agent, mode] of Object.entries(configuredModes)) {
    if (!isAgent(agent)) throw new Error(`${file}: defaults.modes.${agent} is not a supported agent`);
    if (!profileText(mode)) throw new Error(`${file}: defaults.modes.${agent} must be a nonempty string`);
  }
  const modes: Record<AgentName, string> = { ...autoModes, ...configuredModes };
  const routing = native ? { native } : {};
  const profiles = new Map<string, Profile>(agentProfiles.map((agent) => [agent, {
    name: agent, agent, provider: agent, quota_provider: agent, mode: modes[agent], ...routing,
  }]));
  function addProfile(name: string, config: unknown): void {
    validateProfileName(name);
    if (isAgent(name)) throw new Error(`${file}: ${name} is a built-in profile`);
    const { provider, description, thinking, mode, quota_provider, quota_model } = (config ?? {}) as Record<string, string | undefined>;
    const match = typeof provider === "string" && /^([^/]+)(?:\/([^ \x00-\x1f\x7f]+))?$/.exec(provider);
    if (!match || !isAgent(match[1])) {
      throw new Error(`${file}: ${name}.provider must be ${agentProfiles.join(", ")} or one of them followed by /MODEL`);
    }
    for (const [key, value] of Object.entries({ description, thinking, mode, quota_provider, quota_model })) {
      if (value !== undefined && !profileText(value)) {
        throw new Error(`${file}: ${name}.${key} must be a nonempty string`);
      }
    }
    const agent = match[1] as AgentName, model: string | undefined = match[2];
    if (native && /[/\\]/.test(model ?? "")) throw new Error(`${file}: ${name}.provider must specify a native model ID`);
    profiles.set(name, {
      name, agent, provider: provider as string, model, description, thinking, mode: mode ?? modes[agent], quota_provider: quota_provider ?? agent, quota_model, ...routing,
    });
  }
  for (const [name, config] of Object.entries(configured)) {
    if (name !== TRIAGER_PROFILE) addProfile(name, config);
  }
  const base = namedProfile(profiles, defaults.thread_profile === TRIAGER_PROFILE ? "codex" : defaults.thread_profile ?? "codex");
  const configuredTriager = configured[TRIAGER_PROFILE];
  if (configuredTriager !== undefined && (!configuredTriager || typeof configuredTriager !== "object" || Array.isArray(configuredTriager))) {
    throw new Error(`${file}: ${TRIAGER_PROFILE} must be an object`);
  }
  const overrides = (configuredTriager ?? {}) as { provider?: unknown };
  addProfile(TRIAGER_PROFILE, {
    ...(overrides.provider === undefined || overrides.provider === base.provider ? base : {}),
    description: "常驻 Bug 排查与根因定位 (Triager)",
    ...overrides,
  });
  for (const key of ["coordinator_profile", "thread_profile"]) {
    if (defaults[key] !== undefined) namedProfile(profiles, defaults[key] as string);
  }
  return { profiles, defaults };
}

function profileText(value: unknown): boolean {
  return typeof value === "string" && !!value.trim() && !/[\x00-\x1f\x7f]/.test(value);
}

export function namedProfile(profiles: Map<string, Profile>, name: string): Profile {
  const profile = profiles.get(name);
  if (!profile) throw new Error(`unknown local profile ${name}; use ${[...profiles.keys()].join(", ")}`);
  return profile;
}

export function requireAllowedProfile(settings: { coordinator_profiles: string[]; thread_profiles: string[] }, role: "coordinator" | "thread", name: string): string {
  const allowed = settings[`${role}_profiles`];
  if (allowed.length && !allowed.includes(name)) {
    throw new Error(`profile ${name} is not allowed for ${role}s; use ${allowed.join(", ")}`);
  }
  return name;
}

export function profileSettings(profiles: Map<string, Profile>, name: string, stored?: ProfileSettings | null): ProfileSettings {
  if (stored && !profiles.get("codex")?.native) return stored;
  const { agent, model, thinking, mode, native } = namedProfile(profiles, name);
  if (stored && stored.agent !== agent) throw new Error(`profile ${name} changed agent; restart with --fresh`);
  return { agent, model, thinking, mode, ...(native && { native }) };
}

// A native launch signs in with the client's own account, whatever provider the shell routes to.
export function nativeCodexEnv(env: NodeJS.ProcessEnv | Record<string, string | undefined>): Record<string, string | undefined> {
  const next: Record<string, string | undefined> = { ...env, MODEL_PROVIDER: "openai" };
  delete next.OPENAI_API_KEY;
  delete next.OPENAI_BASE_URL;
  delete next.CODEX_API_KEY;
  delete next.DEFAULT_AUTH_REQUEST;
  if (next.CODEX_CONFIG) {
    next.CODEX_CONFIG = JSON.stringify({ ...JSON.parse(next.CODEX_CONFIG), model_provider: "openai" });
  }
  return next;
}

export function validateProfileName(name: string): void {
  if (!/^[a-z][a-z0-9_-]{0,47}$/i.test(name)) throw new Error("invalid profile name");
}

export function executable(name: string): string {
  const lookup = sh(["which", name], undefined, undefined, { timeout: 3000 });
  const path = lookup.stdout.trim();
  if (!lookup.ok || !path.startsWith("/") || /[\r\n\0]/.test(path)) throw new Error(`executable not found: ${name}`);
  return path;
}
