// The Agent Client Protocol payloads TP reads, and what it concludes from them.
// A JSON-RPC frame on the ACP stream: a request or notification (method) or a reply (result/error).
export interface AcpMessage {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  // Payloads depend on the method; readers narrow them where they dispatch on it.
  params?: unknown;
  result?: unknown;
  error?: AcpError;
  [key: string]: unknown;
}

// Payload shapes TP reads, by method. Readers cast `params`/`result` to one of these where they
// have already matched the method or request; every field a peer may omit stays optional.
export interface PromptBlock { type: string; text?: string; [key: string]: unknown }
export const promptText = (prompt: PromptBlock[] = []): string => prompt.filter(({ type }) => type === "text").map(({ text }) => text).join("\n");

const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
export function isPrompt(value: unknown): value is PromptBlock[] {
  return Array.isArray(value) && value.length > 0 && value.every((item: unknown) => {
    if (!item || typeof item !== "object") return false;
    const block = item as PromptBlock;
    switch (block.type) {
      case "text": return typeof block.text === "string";
      case "image":
      case "audio": return nonempty(block.data) && nonempty(block.mimeType);
      case "resource_link": return nonempty(block.name) && nonempty(block.uri);
      case "resource": {
        const resource = block.resource as { uri?: unknown; text?: unknown; blob?: unknown } | undefined;
        return nonempty(resource?.uri) && (nonempty(resource?.text) || nonempty(resource?.blob));
      }
      default: return false;
    }
  });
}

export interface ConfigSelect {
  id: string;
  currentValue?: unknown;
  category?: string | null;
  type?: string;
  options?: { value?: string; options?: { value: string }[] }[];
  [key: string]: unknown;
}
// session/prompt params.
export interface PromptParams { sessionId: string; prompt: PromptBlock[]; [key: string]: unknown }
// session/prompt and _session/steering results.
export interface TurnResult { stopReason?: string; outcome?: string; [key: string]: unknown }
// session/new, session/load, session/resume and session/set_config_option results.
export interface SessionResult {
  sessionId?: string;
  configOptions?: ConfigSelect[];
  _meta?: { steering?: { supported?: boolean }; [key: string]: unknown };
  [key: string]: unknown;
}
// session/update notification params.
export interface SessionUpdate {
  sessionId?: string;
  update?: {
    sessionUpdate?: string;
    configOptions?: ConfigSelect[];
    currentModeId?: string;
    content?: { type?: string; text?: string; [key: string]: unknown };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}
// initialize result.
export interface PromptCapabilities { image?: boolean; audio?: boolean; embeddedContext?: boolean }
export interface AgentCapabilities {
  loadSession?: boolean;
  promptCapabilities?: PromptCapabilities;
  [key: string]: unknown;
}
export interface InitializeResult { protocolVersion?: number; agentCapabilities?: AgentCapabilities; [key: string]: unknown }

export interface AcpError {
  code?: number;
  message?: string;
  data?: { uri?: unknown; sessionId?: unknown; [key: string]: unknown };
}

// One line of a launch transcript (events.jsonl).
export interface TranscriptEvent {
  seq: number;
  at: string;
  direction: "in" | "out";
  message: AcpMessage;
}

// Some adapters answer end_turn after streaming a short provider diagnostic. Recognize a
// standalone failure clause and its usual recovery instructions, including across chunks.
export const quotaNoticeLimit = 512;
const limitName = String.raw`(?:(?:(?:third[- ]party|daily|weekly|monthly|token|request)\s+)?quota|usage limit|(?:api )?rate limit)`;
const quotaClauses = [
  `${limitName} (?:has been )?(?:reached|exceeded|exhausted)`,
  `(?:you(?:['’]ve| have) )?(?:reached|exceeded|hit) (?:your |the )?${limitName}`,
  String.raw`http(?: status)? 429(?: too many requests)?|(?:429[: -]+)?too many requests|resource[_ ]exhausted`,
  String.raw`(?:the )?model (?:is at capacity|is overloaded|capacity (?:reached|exhausted|unavailable))`,
];
const quotaFailure = new RegExp(String.raw`^(?:⚠\uFE0F?\s*)?(?:(?:error|warning):\s*)?(?:${quotaClauses.join("|")})\b`, "iu");
const quotaAdvice = /^(?:[.!…]+$|[.!:…\s]+(?:(?:please )?(?:try again|retry|switch to|upgrade|wait)|resets? (?:in|at|on))\b)/i;

export function quotaTurnError(text: string | null): string | undefined {
  const reason = text?.trim();
  if (!reason || reason.length > quotaNoticeLimit) return;
  const plain = reason.replace(/\s+/g, " ");
  const failure = quotaFailure.exec(plain);
  if (!failure) return;
  const advice = plain.slice(failure[0].length);
  if (advice === "" || quotaAdvice.test(advice)) return reason;
}

// ACP's resource-not-found code (unless it names another resource), or a message that the session itself is gone (unknown, missing,
// expired, not found). Anything else (a service error, "an unknown error", an invalid session
// configuration, a session "missing a required token", an "unknown session attribute", a
// timeout) may pass, so it never replaces the session. A phrase naming the session as gone
// counts only when the clause ends there, names an ID, or says where it was looked up.
const clauseEnd = String.raw`(?=\s*$|\s*[:.,;!)]|\s+["'\x60]?[\w-]*\d|\s+(?:from|in|on|at|for)\b)`;
const sessionGone = new RegExp([
  String.raw`\b(?:unknown|missing|expired|non[- ]?existent)\s+session(?:\s+id)?${clauseEnd}`,
  String.raw`\bsession(?:\s+id)?\s+(?:(?:has|is|was)\s+)?(?:been\s+)?(?:expired|not found|unknown|missing)${clauseEnd}`,
  String.raw`\bno such session(?:\s+id)?${clauseEnd}`,
  String.raw`\bsession(?:\s+id)?\s+(?:does not|no longer)\s+exists?\b`,
].join("|"), "i");
// ACP's -32002 names what is missing in `data`: `sessionId` for the session (sessionNotFound), `uri`
// for a file or other resource (resourceNotFound). Only the latter is not about the session.
const missingResource = (data: AcpError["data"]): boolean => data?.uri !== undefined && data?.sessionId === undefined;
export const unknownSession = ({ code, message = "", data }: AcpError = {}): boolean => (code === -32002 && !missingResource(data)) || sessionGone.test(message);
