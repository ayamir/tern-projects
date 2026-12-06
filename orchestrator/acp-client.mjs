// In-process ACP client for a runner without a frontend. It opens the session and sends the
// runner's queued prompts itself. Requests that need a person stay pending for a later
// answer; other client methods are refused. Every frame is kept in the launch transcript.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";

const personal = new Set(["session/request_permission", "elicitation/create"]);

export function headlessClient({ cwd, resume, transcript }) {
  const input = new PassThrough(), output = new PassThrough(), waiting = new Map();
  let next = 0;
  const log = (direction, message) => appendFileSync(transcript, `${JSON.stringify({ at: new Date().toISOString(), direction, message })}\n`);
  const write = (frame) => {
    const message = { jsonrpc: "2.0", ...frame };
    log("out", message);
    input.write(`${JSON.stringify(message)}\n`);
  };
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = `tp-client-${++next}`;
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
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      });
      const params = { cwd, mcpServers: [] };
      await (resume ? request("session/load", { ...params, sessionId: resume }) : request("session/new", params));
    },
    // The relay observes the prompt frame to confirm delivery and tracks the turn's outcome.
    prompt: (sessionId, text) => request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }).catch(() => {}),
    cancel: (sessionId) => write({ method: "session/cancel", params: { sessionId } }),
  };
}
