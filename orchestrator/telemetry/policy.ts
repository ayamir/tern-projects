// Inputs are the publisher's frozen, effective settings. Scope, activation, source commits
// and the particular profile chosen for a launch are separate from the policy identity.
import type { Profile, ProfileDefaults } from "../config.ts";
import { sha256 } from "../lib.ts";
import type { KnownSettings } from "../project.ts";
import { canonicalJson } from "./codec.ts";

type Mapping = Readonly<Record<string, string>>;
export interface PolicyInputs {
  // Logical names only. null means a required file was unavailable, not an empty file.
  rules: readonly ({ name: string; bytes: string | Uint8Array | null } | { name: string; applicable: false })[];
  project: Partial<KnownSettings>;
  config: {
    profiles: Readonly<Record<string, Partial<Profile>>>;
    native?: boolean;
    defaults?: ProfileDefaults;
  };
  routes: Mapping;
  aliases: Mapping;
  family_map: Mapping;
  rule_ids: readonly string[];
  task_version: string;
  switches: Readonly<Record<string, boolean | string | number>>;
}

function select<T extends object>(input: T, keys: (keyof T)[]) {
  return Object.fromEntries(keys.filter(key => input[key] !== undefined).map(key => [key, input[key]]));
}

export function policyVersion(input: PolicyInputs): string | null {
  const { rules, project, config, routes, aliases, family_map, rule_ids, task_version, switches } = input;
  const files: Record<string, string> = Object.create(null);
  for (const rule of rules) {
    if (!rule.name || rule.name.startsWith("/") || Object.hasOwn(files, rule.name)) return null;
    if ("applicable" in rule) files[rule.name] = "not_applicable";
    else if (rule.bytes == null) return null;
    else files[rule.name] = sha256(rule.bytes);
  }
  const profiles = Object.fromEntries(Object.entries(config.profiles).map(([name, profile]) =>
    [name, select(profile, ["name", "provider", "thinking", "mode", "quota_provider", "quota_model"])]));
  const defaults = config.defaults ?? {};
  // canonicalJson sorts the file table by logical name. Keep load precedence independently.
  return sha256(canonicalJson({
    files, order: rules.map(rule => rule.name), routes, aliases, family_map, rule_ids, task_version, switches,
    project: select(project, ["coordinator_profile", "coordinator_profiles", "thread_profile", "thread_profiles",
      "start_threads", "auto_resolve_days", "pr_checks"]),
    profiles, native: config.native ?? false,
    defaults: { ...select(defaults, ["coordinator_profile", "thread_profile"]),
      modes: select(defaults.modes ?? {}, ["codex", "claude", "antigravity"]) },
  }));
}
