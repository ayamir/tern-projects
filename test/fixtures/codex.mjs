import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

let threadId = "fixture-session", turn, detail, nextId = 0;
const emit = (message) => console.log(JSON.stringify(message));
const respond = (id, result) => emit({ id, result });
const event = (method, params) => emit({ method, params: { threadId, ...params } });
const quota = process.env.TP_FIXTURE_CODEX_QUOTA;
let initialized = false;

function complete(status = "completed") {
  event("item/agentMessage/delta", { delta: "Fixture done" });
  event("turn/completed", { turn: { id: turn, status } });
  turn = null;
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const { method, params, id, result } = JSON.parse(line);
  if (method === "initialize") respond(id, {});
  if (method === "initialized") initialized = true;
  if (method === "account/rateLimits/read" && quota) {
    assert.equal(initialized, true);
    assert.equal(process.env.MODEL_PROVIDER, "openai");
    try { respond(id, JSON.parse(readFileSync(quota, "utf8"))); }
    catch { emit({ id, error: { code: -32000, message: "Fixture quota unavailable" } }); }
  }
  if (method === "thread/start" || method === "thread/resume") {
    threadId = params.threadId ?? `fixture-${process.pid}`;
    respond(id, { cwd: process.cwd(), thread: { id: threadId } });
  }
  if (method === "turn/start") {
    turn = String(++nextId);
    respond(id, { turn: { id: turn } });
    event("turn/started", { turn: { id: turn } });
    const text = params.input[0].text;
    const brief = /^Read ("(?:[^"\\]|\\.)+") and (perform|continue) the task/.exec(text);
    if (brief?.[2] === "perform") {
      detail = dirname(JSON.parse(brief[1]));
      emit({ id: "approval", method: "item/commandExecution/requestApproval", params: { threadId, turnId: turn, command: "write fixture output" } });
    } else if (text === "ask a question") {
      emit({ id: "question", method: "item/tool/requestUserInput", params: { threadId, turnId: turn, questions: [
        { id: "format", question: "Which format?", isOther: true, options: [{ label: "Summary" }, { label: "Details" }] },
      ] } });
    } else if (text === "wait for interrupt") {
      return;
    } else complete();
  }
  if (method === "turn/interrupt") {
    respond(id, {});
    complete("interrupted");
  }
  if (id === "approval") {
    const accepted = result?.decision === "accept";
    if (accepted) writeFileSync(join(detail, "library", "result.txt"), "fixture output\n");
    writeFileSync(join(detail, "report.md"), `## Report\n\n${accepted ? "Approved" : "Denied"} in fixture.\n\n## Next\n\n- Review the result\n\n## Remember\n\nKeep this lesson.\n`);
    complete();
  }
  if (id === "question") {
    assert.deepEqual(result, { answers: { format: { answers: ["Custom format"] } } });
    complete();
  }
});
