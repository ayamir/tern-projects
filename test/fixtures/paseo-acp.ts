import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import type { AcpMessage, SessionUpdate } from "../../orchestrator/acp-client.ts";
import type { Agent } from "./paseo.ts";
import { base, eventually } from "./runs.ts";

const acpCommand = [process.execPath, join(base, "bin", "acp-attach.ts"), "--paseo"] as const;

export function openBridge(context: TestContext, argv: readonly [string, ...string[]], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  const [program, ...args] = argv;
  const child = spawn(program, args, options);
  const frames: AcpMessage[] = [];
  let errors = "";
  createInterface({ input: child.stdout }).on("line", (line) => frames.push(JSON.parse(line)));
  child.stderr.on("data", (chunk) => { errors += chunk; });
  const closed = once(child, "close");
  const close = async () => { child.stdin.end(); await closed; };
  context.after(close);
  const send = (frame: AcpMessage) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  const reply = (id: AcpMessage["id"]) => eventually(() => frames.find((frame) => !frame.method && frame.id === id));
  const initialize = async () => {
    send({ id: 1, method: "initialize", params: { protocolVersion: 1, clientInfo: { name: "Paseo", version: "dev" }, clientCapabilities: {} } });
    return (await reply(1)).result;
  };
  const open = async (sessionId?: string, id = 2) => {
    send({ id, method: sessionId ? "session/load" : "session/new", params: { sessionId, cwd: options.cwd ?? "/", mcpServers: [] } });
    return reply(id);
  };
  const requests = (method: string) => frames.filter((frame) => frame.method === method);
  const updates = () => requests("session/update").map(({ params }) => (params as SessionUpdate).update!);
  return { frames, closed, close, send, reply, initialize, open, requests, updates, errors: () => errors };
}

export function openPaseo(context: TestContext, agent: Agent, env: NodeJS.ProcessEnv, override: NodeJS.ProcessEnv = {}) {
  return openBridge(context, acpCommand, { cwd: agent.cwd, env: { ...env, PASEO_AGENT_ID: agent.id, ...override } });
}

export function prompt(view: ReturnType<typeof openBridge>, sessionId: string, id: number, text: string, requestKey?: string) {
  view.send({ id, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text }], ...(requestKey && { requestKey }) } });
}
