import { join } from "node:path";
import type { AcpError, ConfigSelect } from "./acp-client.ts";
import type { SessionConfig } from "./types.ts";

export const setConfigMethod = "session/set_config_option";
export const configChangeTimeout = 15_000;
export const configReplyGrace = 1000;
export const configChanges = (location: string): string => join(location, "config-changes");
export const configSnapshot = (location: string): string => join(location, "config-options.json");

export interface ConfigSelection { configId: string; value: string | boolean; type?: "boolean" }
export interface ConfigChange extends ConfigSelection {
  sessionId: string;
  expectedLaunchId: string;
  deadline: number;
}
export type ConfigChangeReply = { result: { configOptions: ConfigSelect[] } } | { error: AcpError };
export interface ConfigSnapshot { sessionId: string; configOptions: ConfigSelect[]; edited?: boolean }

const thinkingIds = new Set(["effort", "thought_level", "reasoning_effort"]);
export const thinkingConfigId = (agent: string | undefined): string => agent === "antigravity" ? "thought_level"
  : agent === "claude" ? "effort" : "reasoning_effort";

export function configKind({ id, category }: ConfigSelect): "mode" | "model" | "thought_level" | undefined {
  if (id === "mode" || category === "mode") return "mode";
  if (id === "model" || category === "model") return "model";
  if (thinkingIds.has(id) || category === "thought_level") return "thought_level";
}

// An exact ID wins. A well-known alias is usable when the session advertises one matching option.
export function configOption(options: ConfigSelect[], id: string): ConfigSelect | undefined {
  const exact = options.find((option) => option.id === id);
  if (exact) return exact;
  const kind = configKind({ id });
  if (!kind) return;
  const matches = options.filter((option) => configKind(option) === kind);
  if (matches.length === 1) return matches[0];
}

export function acceptsConfigValue(option: ConfigSelect, { value, type }: ConfigSelection): boolean {
  if (option.type === "boolean") return type === "boolean" && typeof value === "boolean";
  return typeof value === "string" && type === undefined && (!option.options || option.options.some((item) =>
    item.value === value || item.options?.some((choice) => choice.value === value)));
}

export function sessionConfigOf(options: ConfigSelect[], thinkingId: string): SessionConfig {
  const current = (id: string) => {
    const value = configOption(options, id)?.currentValue;
    return typeof value === "string" ? value : undefined;
  };
  return { model: current("model"), mode: current("mode"), thinking: current(thinkingId) };
}

// Restore the model before its dependent thinking options, using the IDs the agent advertised.
export function viewSelections(options: ConfigSelect[]): ConfigSelection[] {
  return ["model", "thought_level"].flatMap((kind) => options.flatMap((option): ConfigSelection[] => {
    if (configKind(option) !== kind) return [];
    const { id: configId, currentValue: value } = option;
    if (typeof value === "boolean" && option.type === "boolean") return [{ configId, value, type: "boolean" }];
    return typeof value === "string" ? [{ configId, value }] : [];
  }));
}
