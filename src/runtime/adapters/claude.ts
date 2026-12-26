import { resolve } from "node:path";
import { readJson } from "../../core/lib.ts";
import { packagedAdapter, type AgentClient } from "./adapter.ts";

export const claude: AgentClient = {
  command: "claude",
  adapter: (program) => packagedAdapter("claude-agent-acp", "TP_CLAUDE_ACP", { CLAUDE_CODE_EXECUTABLE: program }),
};

type Env = Record<string, string | undefined>;
interface ClaudeSettings { env?: Env; [key: string]: unknown }
interface ClaudeOptions { env?: Env; settings?: string | ClaudeSettings; [key: string]: unknown }
export interface ClaudeSessionParams { _meta?: { claudeCode?: { options?: ClaudeOptions; [key: string]: unknown }; [key: string]: unknown }; [key: string]: unknown }

// Clears every provider override, so the client uses its own account.
const nativeEnv: Record<string, string> = {
  ANTHROPIC_BASE_URL: "", ANTHROPIC_AUTH_TOKEN: "", ANTHROPIC_API_KEY: "", CLAUDE_CODE_OAUTH_TOKEN: "",
  ANTHROPIC_CUSTOM_HEADERS: "", ANTHROPIC_MODEL: "", CLAUDE_CODE_MODEL_CAPABILITIES: "",
  ANTHROPIC_DEFAULT_OPUS_MODEL: "", ANTHROPIC_DEFAULT_SONNET_MODEL: "", ANTHROPIC_DEFAULT_HAIKU_MODEL: "", ANTHROPIC_SMALL_FAST_MODEL: "",
  CLAUDE_CODE_USE_BEDROCK: "0", CLAUDE_CODE_USE_VERTEX: "0", CLAUDE_CODE_USE_FOUNDRY: "0",
};

export const nativeClaudeEnv = (model: string | undefined): Env => ({ ...nativeEnv, ANTHROPIC_CUSTOM_MODEL_OPTION: model ?? "" });

// The session options carry the same overrides, because the client's settings files can set them again.
export function useNativeClaude(params: ClaudeSessionParams, env: Env, { cwd, model }: { cwd: string; model?: string }): void {
  const claudeCode = (params._meta ??= {}).claudeCode ??= {};
  const options = claudeCode.options ?? {};
  const settings = typeof options.settings === "string" ? readJson<ClaudeSettings>(resolve(cwd, options.settings), {}) : options.settings;
  claudeCode.options = {
    ...options, env: { ...options.env, ...env },
    settings: { ...settings, ...(model && { model }), apiKeyHelper: "", env: { ...settings?.env, ...env } },
  };
}
