// In-process ACP client for a runner without a frontend. It opens the session and sends the
// runner's queued prompts itself. Requests that need a person stay pending until a connection
// answers them (interactions.ts); other client methods are refused. It declares form questions
// but no host file or terminal access. Every frame is kept in the launch transcript,
// numbered by a per-launch sequence that event cursors refer to.
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { methods as personal } from "./interactions.ts";
import { readText, writeAtomic } from "./lib.ts";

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

export interface HeadlessClient {
  input: PassThrough;
  output: PassThrough;
  open(): Promise<void>;
  prompt(sessionId: string, text: string, id?: string, prompt?: PromptBlock[]): Promise<unknown>;
  steer(sessionId: string, text: string, id?: string, prompt?: PromptBlock[]): Promise<unknown>;
  cancel(sessionId: string): void;
  respond(frame: AcpMessage): void;
}

export function headlessClient({ cwd, resume, transcript }: { cwd: string; resume?: string; transcript: string }): HeadlessClient {
  const input = new PassThrough(), output = new PassThrough(), waiting = new Map<string | number | undefined, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  // TP_EVENTS_LIMIT (bytes) lets tests shrink the retained transcript.
  const limit = Number(process.env.TP_EVENTS_LIMIT) || 8 * 1024 * 1024;
  const retained = Math.floor(limit / 2);
  let next = 0, seq = 0, size = 0;
  let large: { bytes: number; tail: number } | undefined;
  const log = (direction: "in" | "out", message: AcpMessage) => {
    const line = `${JSON.stringify({ seq: ++seq, at: new Date().toISOString(), direction, message })}\n`;
    const bytes = Buffer.byteLength(line);
    appendFileSync(transcript, line);
    // Keep a large frame intact until at least half the ordinary window of newer events has
    // arrived. A subsequent large frame can replace it. Cuts always land on a JSONL boundary.
    if (bytes > retained && hasAttachment(message)) large = { bytes, tail: 0 };
    else if (large && (large.tail += bytes) > retained) large = undefined;
    const extra = large?.bytes ?? 0;
    if ((size += bytes) <= limit + extra) return;
    if (extra) {
      const contents = readFileSync(transcript);
      const start = contents.indexOf(0x0a, contents.length - retained - extra - 1) + 1;
      const kept = contents.subarray(start);
      writeAtomic(transcript, kept);
      size = kept.length;
    } else {
      const lines = readFileSync(transcript, "utf8").split("\n");
      const kept = lines.slice(Math.floor((lines.length - 1) / 2)).join("\n");
      writeAtomic(transcript, kept);
      size = Buffer.byteLength(kept);
    }
  };
  const write = (frame: AcpMessage) => {
    const message = { jsonrpc: "2.0", ...frame };
    log("out", message);
    input.write(`${JSON.stringify(message)}\n`);
  };
  const request = (method: string, params: unknown, id: string | undefined = `tp-client-${++next}`) => new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    write({ id, method, params });
  });
  createInterface({ input: output, crlfDelay: Infinity }).on("line", (line) => {
    if (!line.trim()) return;
    const message: AcpMessage = JSON.parse(line);
    log("in", message);
    if (message.method) {
      if (message.id !== undefined && !personal.has(message.method)) {
        write({ id: message.id, error: { code: -32601, message: `${message.method} is not supported without a frontend` } });
      }
      return;
    }
    const call = waiting.get(message.id);
    if (!call) return;
    waiting.delete(message.id);
    if (message.error) call.reject(new Error(message.error.message ?? "ACP request failed"));
    else call.resolve(message.result);
  });
  return {
    input, output,
    async open() {
      await request("initialize", {
        protocolVersion: 1, clientInfo: { name: "tp", version: "1" },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
      });
      const params = { cwd, mcpServers: [] };
      await (resume ? request("session/load", { ...params, sessionId: resume }) : request("session/new", params));
    },
    // The relay observes these frames to confirm delivery and tracks the turn's outcome; `id`
    // ties the transcript to the delivery record.
    prompt: (sessionId, text, id, prompt = [{ type: "text", text }]) => request("session/prompt", { sessionId, prompt }, id).catch(() => {}),
    steer: (sessionId, text, id, prompt = [{ type: "text", text }]) => request("_session/steering", {
      sessionId, prompt, _meta: { steering: { idleBehavior: "promptRequired" } },
    }, id).catch(() => {}),
    cancel: (sessionId) => write({ method: "session/cancel", params: { sessionId } }),
    // The runner's reply to a request from the agent, once a connection decided it.
    respond: (frame) => write(frame),
  };
}

function hasAttachment({ method, params }: AcpMessage): boolean {
  if (method === "session/prompt" || method === "_session/steering") {
    const blocks = (params as PromptParams | undefined)?.prompt;
    return Array.isArray(blocks) && blocks.some((block) => block?.type !== "text");
  }
  if (method !== "session/update") return false;
  const { content } = (params as SessionUpdate | undefined)?.update ?? {};
  return content?.type !== undefined && content.type !== "text";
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

// A transcript's complete lines in order. Lines written before sequence numbers count from 1.
export function readEvents(file: string): TranscriptEvent[] {
  return readText(file).split("\n").slice(0, -1).map((line, index) => {
    const event = JSON.parse(line);
    return { ...event, seq: event.seq ?? index + 1 };
  });
}
