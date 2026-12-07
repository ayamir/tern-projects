// A recording ACP agent for relay tests. It writes every line it reads to wire.jsonl and every
// reply to received.jsonl in its working directory. Prompts: "form" asks for a form answer, "fs"
// reads a file through the client, "echo" sends an ordinary request reusing the ID "form",
// "close" asks and then closes its input, "late form" asks only once the turn is cancelled (a
// question already on its way when the cancel arrives). "finish" and "withdraw" are sent by the
// test as notifications.
import { appendFileSync, closeSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { AcpMessage, PromptParams } from "../../orchestrator/acp-client.ts";

const emit = (message: AcpMessage): void => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const schema = { type: "object", required: ["rows"], properties: { rows: { type: "integer", minimum: 1, maximum: 5 } } };
const ask = (id: string): void => emit({ id, method: "elicitation/create", params: { sessionId: "fixture", mode: "form", message: "Rows?", requestedSchema: schema } });
let promptId: AcpMessage["id"], lateForm = false;
createInterface({ input: process.stdin }).on("line", (line) => {
  appendFileSync("wire.jsonl", `${line}\n`);
  const message: AcpMessage = JSON.parse(line);
  if (message.method === "initialize") emit({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
  else if (message.method === "session/new") emit({ id: message.id, result: { sessionId: "fixture", configOptions: [] } });
  else if (message.method === "session/prompt") {
    promptId = message.id;
    const text = (message.params as PromptParams).prompt[0].text;
    if (text === "form") ask("form");
    else if (text === "fs") emit({ id: "fs-1", method: "fs/read_text_file", params: { sessionId: "fixture", path: "/tmp/x" } });
    else if (text === "echo") emit({ id: "form", method: "fixture/echo", params: {} });
    else if (text === "late form") lateForm = true;
    else if (text === "close") {
      ask("form");
      // Close the input pipe itself (destroying the stream leaves fd 0 open), staying alive.
      process.stdin.destroy();
      closeSync(0);
      writeFileSync("closed", "");
      setTimeout(() => {}, 30_000);
    }
  } else if (message.method === "session/cancel") {
    if (lateForm) ask("late");
    else emit({ id: promptId, result: { stopReason: "cancelled" } });
    lateForm = false;
  } else if (message.method === "finish") emit({ id: promptId, result: { stopReason: "end_turn" } });
  else if (message.method === "withdraw") emit({ method: "$/cancel_request", params: { requestId: (message.params as { requestId?: unknown }).requestId } });
  else if (!message.method) {
    appendFileSync("received.jsonl", `${line}\n`);
    if (message.id === "late") emit({ id: promptId, result: { stopReason: "cancelled" } });
  }
});
