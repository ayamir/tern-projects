// In-process ACP client for a runner without a frontend. It opens the session and sends the
// runner's queued prompts itself. Requests that need a person stay pending until a connection
// answers them (interactions.mjs); other client methods are refused. It declares form questions
// but no host file or terminal access. Every frame is kept in the launch transcript,
// numbered by a per-launch sequence that event cursors refer to.
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { methods as personal } from "./interactions.mjs";
import { readText, writeAtomic } from "./lib.mjs";


export function headlessClient({ cwd, resume, transcript }) {
  const input = new PassThrough(), output = new PassThrough(), waiting = new Map();
  // TP_EVENTS_LIMIT (bytes) lets tests shrink the retained transcript.
  const limit = Number(process.env.TP_EVENTS_LIMIT) || 8 * 1024 * 1024;
  let next = 0, seq = 0, size = 0;
  const log = (direction, message) => {
    const line = `${JSON.stringify({ seq: ++seq, at: new Date().toISOString(), direction, message })}\n`;
    appendFileSync(transcript, line);
    if ((size += Buffer.byteLength(line)) <= limit) return;
    // Retention: keep the newer half; a reader whose cursor fell out of it gets a snapshot instead.
    const lines = readFileSync(transcript, "utf8").split("\n").slice(0, -1);
    const kept = lines.slice(Math.floor(lines.length / 2)).map((entry) => `${entry}\n`).join("");
    writeAtomic(transcript, kept);
    size = Buffer.byteLength(kept);
  };
  const write = (frame) => {
    const message = { jsonrpc: "2.0", ...frame };
    log("out", message);
    input.write(`${JSON.stringify(message)}\n`);
  };
  const request = (method, params, id = `tp-client-${++next}`) => new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    write({ id, method, params });
  });
  createInterface({ input: output, crlfDelay: Infinity }).on("line", (line) => {
    if (!line.trim()) return;
    const message = JSON.parse(line);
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
const missingResource = (data) => data?.uri !== undefined && data?.sessionId === undefined;
export const unknownSession = ({ code, message = "", data } = {}) => (code === -32002 && !missingResource(data)) || sessionGone.test(message);

// A transcript's complete lines in order. Lines written before sequence numbers count from 1.
export function readEvents(file) {
  return readText(file).split("\n").slice(0, -1).map((line, index) => {
    const event = JSON.parse(line);
    return { ...event, seq: event.seq ?? index + 1 };
  });
}
