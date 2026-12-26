// In-process ACP client for a runner without a frontend. It opens the session and sends the
// runner's queued prompts itself. Requests that need a person stay pending until a connection
// answers them (interactions.ts); other client methods are refused. It declares form questions
// but no host file or terminal access. Every frame is kept in the launch transcript,
// numbered by a per-launch sequence that event cursors refer to.
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { methods as personal } from "./interactions.ts";
import type { AcpMessage, PromptBlock, PromptParams, SessionUpdate, TranscriptEvent } from "../core/acp.ts";
import { readText, writeAtomic } from "../core/lib.ts";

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

// A transcript's complete lines in order. Lines written before sequence numbers count from 1.
export function readEvents(file: string): TranscriptEvent[] {
  return readText(file).split("\n").slice(0, -1).map((line, index) => {
    const event = JSON.parse(line);
    return { ...event, seq: event.seq ?? index + 1 };
  });
}
