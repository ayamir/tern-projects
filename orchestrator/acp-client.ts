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
export interface InitializeResult { protocolVersion?: number; agentCapabilities?: { loadSession?: boolean; [key: string]: unknown }; [key: string]: unknown }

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
  prompt(sessionId: string, text: string, id?: string): Promise<unknown>;
  steer(sessionId: string, text: string, id?: string): Promise<unknown>;
  cancel(sessionId: string): void;
  respond(frame: AcpMessage): void;
}

export function headlessClient({ cwd, resume, transcript }: { cwd: string; resume?: string; transcript: string }): HeadlessClient {
  const input = new PassThrough(), output = new PassThrough(), waiting = new Map<string | number | undefined, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  // TP_EVENTS_LIMIT (bytes) lets tests shrink the retained transcript.
  const limit = Number(process.env.TP_EVENTS_LIMIT) || 8 * 1024 * 1024;
  let next = 0, seq = 0, size = 0;
  const log = (direction: "in" | "out", message: AcpMessage) => {
    const line = `${JSON.stringify({ seq: ++seq, at: new Date().toISOString(), direction, message })}\n`;
    appendFileSync(transcript, line);
    if ((size += Buffer.byteLength(line)) <= limit) return;
    // Retention: keep the newer half; a reader whose cursor fell out of it gets a snapshot instead.
    const lines = readFileSync(transcript, "utf8").split("\n").slice(0, -1);
    const kept = lines.slice(Math.floor(lines.length / 2)).map((entry) => `${entry}\n`).join("");
    writeAtomic(transcript, kept);
    size = Buffer.byteLength(kept);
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
    prompt: (sessionId, text, id) => request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }, id).catch(() => {}),
    steer: (sessionId, text, id) => request("_session/steering", {
      sessionId, prompt: [{ type: "text", text }], _meta: { steering: { idleBehavior: "promptRequired" } },
    }, id).catch(() => {}),
    cancel: (sessionId) => write({ method: "session/cancel", params: { sessionId } }),
    // The runner's reply to a request from the agent, once a connection decided it.
    respond: (frame) => write(frame),
  };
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
