import { realpathSync } from "node:fs";
import type { LegacyAgent, LegacyAgentClient } from "./types.ts";

// Params of a Codex app-server request or notification, as far as TP reads them.
interface CodexParams {
  permissions?: unknown;
  questions?: unknown;
  threadId?: unknown;
  turn?: unknown;
  delta?: string;
  item?: { type?: string; command?: string };
  requestId?: unknown;
  [key: string]: unknown;
}
interface CodexMessage { id?: string | number | null; method?: string; params?: CodexParams; result?: unknown; error?: { message?: string } }
type Answer = (allow: boolean, params: CodexParams, content?: unknown) => unknown;
interface Turn { id: string; status: string; error?: { message?: string } }

// The turn a turn notification names; one without an ID (or, once completed, a status) is a protocol error.
function turnOf(method: string, params: CodexParams): Turn {
  const turn = params.turn as Partial<Turn> | null | undefined;
  if (typeof turn?.id !== "string" || (method === "turn/completed" && typeof turn.status !== "string")) {
    throw new Error(`Codex sent ${method} without a turn ${typeof turn?.id === "string" ? "status" : "ID"}`);
  }
  return turn as Turn;
}

const answers = new Map<string, Answer>([
  ["item/commandExecution/requestApproval", (allow) => ({ decision: allow ? "accept" : "decline" })],
  ["item/fileChange/requestApproval", (allow) => ({ decision: allow ? "accept" : "decline" })],
  ["item/permissions/requestApproval", (allow, params) => ({ permissions: allow ? (params.permissions ?? {}) : {}, scope: "turn" })],
  ["mcpServer/elicitation/request", (allow, params, content) => ({ action: allow ? "accept" : "decline", content: content ?? null })],
  ["item/tool/requestUserInput", (allow, params, content) => ({ answers: allow ? content : {} })],
]);

const tools: Record<string, string> = {
  "item/commandExecution/requestApproval": "Bash",
  "item/fileChange/requestApproval": "Edit",
  "item/permissions/requestApproval": "Permissions",
  "mcpServer/elicitation/request": "MCP",
  "item/tool/requestUserInput": "Question",
};

export function codex(config: { resume?: string; cwd: string }, client: LegacyAgentClient): LegacyAgent {
  let rpcId = 0, session: string | undefined;

  function call(method: string, params: unknown): Promise<unknown> {
    const id = ++rpcId;
    return client.call(id, method, { id, method, params });
  }

  function receive(message: CodexMessage): void {
    const { id, method } = message;
    const params: CodexParams = message.params ?? {};
    if (method && id != null) {
      const answer = answers.get(method);
      if (!answer) {
        client.write({ id, error: { code: -32601, message: "Request is unavailable in TP" } });
        return;
      }
      const input = method === "item/tool/requestUserInput" ? "required" : method === "mcpServer/elicitation/request" ? "optional" : undefined;
      client.ask({ id, tool: tools[method], label: method, details: params, input,
        ...(input === "required" ? {
          questions: params.questions,
          formatAnswers: (values: Record<string, unknown>) => Object.fromEntries(Object.entries(values).map(([key, value]) => [
            key, { answers: Array.isArray(value) ? value : [value] },
          ])),
        } : {}),
        reply: (allow: boolean, content?: unknown) => client.write({ id, result: answer(allow, params, content) }),
      });
      return;
    }
    if (id != null) {
      client.respond(id, message.result, message.error && (message.error.message || "Codex request failed"));
      return;
    }
    if (params.threadId && session && params.threadId !== session) return;
    switch (method) {
      case "turn/started": client.turnStarted(turnOf(method, params).id); break;
      case "turn/completed": {
        const turn = turnOf(method, params);
        client.turnEnded(turn.id, turn.status, turn.error?.message);
        break;
      }
      case "item/agentMessage/delta": client.output(params.delta); break;
      case "item/started":
        if (params.item?.type === "commandExecution") client.command(params.item.command as string);
        break;
      case "serverRequest/resolved": client.dismiss(params.requestId); break;
    }
  }

  return {
    name: "Codex",
    args: ["app-server", "--listen", "stdio://"],
    receive,
    async start() {
      await call("initialize", { clientInfo: { name: "tern-project", version: "0.1.0", title: "TP (Tern Project)" }, capabilities: { experimentalApi: true } });
      if (client.ending()) return;
      client.write({ method: "initialized" });
      const params = { cwd: config.cwd, sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "user" };
      const result = (config.resume
        ? await call("thread/resume", { ...params, threadId: config.resume })
        : await call("thread/start", params)) as { cwd?: string; thread?: { id?: string } };
      if (result.cwd && realpathSync(result.cwd) !== config.cwd) throw new Error("Codex reported a different working directory");
      session = result.thread?.id;
      if (!session) throw new Error("Codex did not return a thread ID");
      client.sessionOpened(session);
    },
    prompt(text: string) { return call("turn/start", { threadId: session, input: [{ type: "text", text, text_elements: [] }] }); },
    interrupt(turn: string) { return call("turn/interrupt", { threadId: session, turnId: turn }); },
  };
}
