import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const session = args.find((arg) => /^--(resume|session-id)=/.test(arg))?.split("=")[1];
assert.match(session as string, /^[\da-f-]{36}$/);
assert.equal(args[args.indexOf("--permission-mode") + 1], "default");
assert.equal(args[args.indexOf("--permission-prompt-tool") + 1], "stdio");
// What the Claude Code stream-json protocol sends this fixture.
interface ClaudeInput {
  type: string;
  request_id: string;
  request: { subtype: string };
  session_id: string;
  message: { content: { text: string }[] };
  response: { request_id: string; subtype: string; response: { behavior?: string; updatedInput?: unknown } };
}

let pending: { id: string; tool: string; input: Record<string, unknown> } | undefined, detail: string | undefined, counter = 0;
const emit = (message: unknown): void => console.log(JSON.stringify(message));
const reply = (id: string): void => emit({ type: "control_response", response: { request_id: id, subtype: "success", response: {} } });

function complete(text = "Claude fixture done", subtype = "success") {
  emit({ type: "assistant", session_id: session, message: { content: [{ type: "text", text }] } });
  emit({ type: "result", session_id: session, subtype, is_error: subtype !== "success", result: text });
}

function ask(tool: string, input: Record<string, unknown>): void {
  pending = { id: `fixture-${++counter}`, tool, input };
  emit({ type: "control_request", request_id: pending.id, request: { subtype: "can_use_tool", tool_name: tool, input } });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const message: ClaudeInput = JSON.parse(line);
  if (message.type === "control_request") {
    if (message.request.subtype === "initialize") reply(message.request_id);
    if (message.request.subtype === "interrupt") {
      if (pending) emit({ type: "control_cancel_request", request_id: pending.id });
      pending = undefined;
      reply(message.request_id);
      complete("Interrupted", "error_during_execution");
    }
  }
  if (message.type === "user") {
    assert.equal(message.session_id, session);
    emit({ type: "system", subtype: "init", cwd: process.cwd(), session_id: session });
    const text = message.message.content[0].text;
    const brief = /^Read ("(?:[^"\\]|\\.)+") and (perform|continue) the task/.exec(text);
    if (brief) detail = dirname(JSON.parse(brief[1]));
    if (brief?.[2] === "perform" || text === "wait for permission") {
      ask("Bash", { command: "write Claude fixture output" });
    } else if (text === "ask a question") {
      ask("AskUserQuestion", { questions: [{ question: "Which format?", multiSelect: true,
        options: [{ label: "Summary" }, { label: "Details" }],
      }] });
    } else complete();
  }
  if (message.type === "control_response") {
    const { request_id, subtype, response } = message.response;
    assert.equal(request_id, pending?.id);
    assert.equal(subtype, "success");
    const accepted = response.behavior === "allow";
    if (accepted && pending!.tool === "Bash") {
      assert.deepEqual(response.updatedInput, pending!.input);
      writeFileSync(join(detail!, "library", "result.txt"), "Claude fixture output\n");
    }
    if (pending!.tool === "Bash") {
      writeFileSync(join(detail!, "report.md"), `## Report\n\n${accepted ? "Approved" : "Denied"} in Claude fixture.\n`);
    }
    if (pending!.tool === "AskUserQuestion") {
      assert.deepEqual(response.updatedInput, { ...pending!.input, answers: { "Which format?": "Summary, Details" } });
    }
    pending = undefined;
    complete();
  }
});
