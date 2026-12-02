import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";

function questionAnswers(input, content) {
  if (!content || typeof content !== "object" || Array.isArray(content) || !Array.isArray(input.questions)) {
    throw new Error("answer with a JSON object keyed by the full question text");
  }
  const answers = Object.fromEntries(input.questions.map(({ question }) => {
    const value = Object.hasOwn(content, question) ? content[question] : undefined;
    const text = Array.isArray(value) && value.every((choice) => typeof choice === "string") ? value.join(", ") : value;
    if (typeof text !== "string" || !text.trim()) throw new Error(`answer missing or invalid for ${question}`);
    return [question, text];
  }));
  return { ...input, answers };
}

export function claude(config, client) {
  const session = config.resume || randomUUID();
  let turn, interrupted = false;

  function control(subtype) {
    const id = randomUUID();
    return client.call(id, subtype, { type: "control_request", request_id: id, request: { subtype } });
  }

  function receiveRequest(id, request) {
    if (typeof id !== "string") return;
    const reply = (subtype, data) => client.write({ type: "control_response", response: { request_id: id, subtype, ...data } });
    if (request?.subtype !== "can_use_tool" || typeof request.tool_name !== "string") {
      reply("error", { error: "Request is unavailable in TP" });
      return;
    }
    const { tool_name: tool, input = {}, blocked_path, decision_reason, description } = request;
    const question = tool === "AskUserQuestion";
    client.ask({
      id, tool, label: question ? tool : `${tool}/requestApproval`,
      details: { input, blocked_path, decision_reason, description },
      input: question ? "required" : undefined,
      questions: question && Array.isArray(input.questions)
        ? input.questions.map((item) => ({ ...item, id: item.question }))
        : undefined,
      reply(allow, content) {
        const response = allow
          ? { behavior: "allow", updatedInput: question ? questionAnswers(input, content) : input }
          : { behavior: "deny", message: "Declined in TP." };
        reply("success", { response });
      },
    });
  }

  function receive(message) {
    switch (message.type) {
      case "control_response": {
        const response = message.response ?? {};
        client.respond(response.request_id, response.response, response.subtype === "error" ? response.error || "control request failed" : undefined);
        break;
      }
      case "control_request": receiveRequest(message.request_id, message.request); break;
      case "control_cancel_request": client.dismiss(message.request_id); break;
      case "system":
        if (message.subtype !== "init") break;
        if (message.session_id !== session) throw new Error("Claude Code reported a different session");
        if (typeof message.cwd !== "string" || realpathSync(message.cwd) !== config.cwd) throw new Error("Claude Code reported a different working directory");
        client.sessionOpened(session);
        break;
      case "assistant":
        if (message.parent_tool_use_id) break;
        for (const block of message.message?.content ?? []) {
          if (block.type === "text") client.output(block.text);
          if (block.type === "tool_use" && block.name === "Bash") client.command(block.input?.command ?? "");
        }
        break;
      case "result": {
        const failed = message.is_error || message.subtype !== "success";
        const detail = failed ? message.errors?.join("\n") || message.result || message.subtype : undefined;
        if (!turn) {
          if (failed) throw new Error(detail);
          break;
        }
        client.turnEnded(turn, interrupted ? "interrupted" : failed ? "failed" : "completed", interrupted ? undefined : detail);
        turn = undefined;
        interrupted = false;
        break;
      }
    }
  }

  return {
    name: "Claude Code",
    args: [
      "--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--permission-mode", "default", "--permission-prompt-tool", "stdio",
      config.resume ? `--resume=${session}` : `--session-id=${session}`,
    ],
    env: { CLAUDECODE: undefined },
    receive,
    start() { return control("initialize"); },
    prompt(text) {
      turn = randomUUID();
      client.turnStarted(turn);
      client.write({
        type: "user", session_id: session, parent_tool_use_id: null, message: { role: "user", content: [{ type: "text", text }] },
      });
    },
    interrupt() {
      interrupted = true;
      return control("interrupt");
    },
  };
}
