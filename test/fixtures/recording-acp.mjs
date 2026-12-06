// A recording ACP agent for relay tests. It asks for a form answer ("form"), reads a file through
// the client ("fs"), withdraws a request when told ("withdraw"), and appends every reply it
// receives to received.jsonl in its working directory.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const emit = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const schema = { type: "object", required: ["rows"], properties: { rows: { type: "integer", minimum: 1, maximum: 5 } } };
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "session/prompt") {
    const text = message.params.prompt[0].text;
    if (text === "form") emit({ id: "form", method: "elicitation/create", params: { sessionId: "fixture", mode: "form", message: "Rows?", requestedSchema: schema } });
    else if (text === "fs") emit({ id: "fs-1", method: "fs/read_text_file", params: { sessionId: "fixture", path: "/tmp/x" } });
  } else if (message.method === "withdraw") emit({ method: "$/cancel_request", params: { requestId: message.params.requestId } });
  else if (!message.method) appendFileSync("received.jsonl", `${line}\n`);
});
