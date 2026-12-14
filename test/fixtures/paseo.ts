import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { TestContext } from "node:test";
import { WebSocket, WebSocketServer } from "ws";

export interface Terminal {
  id: string;
  cwd: string;
  name: string;
  workspaceId: string;
  command: string;
  args: string[];
}

interface AgentCreate {
  agentId: string;
  idempotencyKey: string;
  config: { provider: string; cwd: string; title: string; providerOptions: { auto_accept: boolean }; mcpServers: object };
  labels: Record<string, string>;
  autoArchive: boolean;
}

export interface Agent {
  id: string;
  provider: string;
  cwd: string;
  title: string;
  workspaceId: string;
  labels: Record<string, string>;
  archivedAt?: string;
}

interface Request extends Omit<Terminal, "id"> {
  type: string;
  requestId: string;
  terminalId: string;
  path: string;
  pluginId: string;
  agentId: string;
  config: unknown;
  filter?: { includeBackground?: boolean };
  page?: { cursor?: string };
}
interface Installed { id: string; path: string; enabled: boolean; status: string }

// Implements the shared hello/session envelopes and only the requests used by this adapter.
export async function mockPaseo(context: TestContext) {
  const calls: string[] = [], terminals = new Map<string, Terminal>(), killed: string[] = [];
  const workspaces = new Map<string, string>();
  const agents = new Map<string, Agent>(), archived: string[] = [], agentCreates: AgentCreate[] = [];
  const providers: Record<string, unknown> = {};
  let installed: Installed | undefined;
  let http: ReturnType<typeof createServer> | undefined, peers: WebSocketServer | undefined;
  let port = 0, instance = 0, connections = 0;
  const disconnected = async () => {
    if (!http) return;
    const server = http;
    http = undefined;
    for (const peer of peers!.clients) peer.terminate();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    peers!.close();
    terminals.clear();
  };
  const daemon = {
    version: "0.13.2", serverId: "test-paseo", online: true,
    features: { workspaceTerminals: true, plugins: true, pluginManagement: true },
    permissions: ["daemon.manage", "daemon.read", "workspace.read", "workspace.write"], pluginsEnabled: true,
    async beforeCreate(terminal: Terminal, _peer: WebSocket): Promise<Terminal> { return terminal; },
    async beforeAgentCreate(agent: Agent, _peer: WebSocket): Promise<Agent | null> { return agent; },
    async beforeArchive(_agent: Agent): Promise<void> {},
    inventoryExtras: [] as { id: string; name: string; cwd?: string; workspaceId?: string }[],
    calls, terminals, workspaces, killed, disconnected, agents, archived, agentCreates, providers,
    get url() { return "ws://127.0.0.1:" + port + "/ws"; },
    get address() { return "127.0.0.1:" + port; },
    get installed() { return installed; },
    get connections() { return connections; },
    get instance() { return instance; },
    async start() {
      instance++;
      http = createServer((request, response) => {
        if (request.url !== "/api/health") { response.writeHead(404).end(); return; }
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "ok" }));
      });
      http.on("connection", () => { connections++; });
      peers = new WebSocketServer({ server: http, path: "/ws" });
      peers.on("connection", (ws) => {
        if (!daemon.online) { ws.terminate(); return; }
        const send = (type: string, payload: Record<string, unknown>) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "session", message: { type, payload } }));
        };
        ws.on("message", async (data) => {
          const frame = JSON.parse(String(data)) as { type: string; clientType?: string; protocolVersion?: number; message: Request };
          if (frame.type === "hello") {
            assert.equal(frame.clientType, "cli");
            assert.equal(frame.protocolVersion, 1);
            calls.push("hello");
            send("status", { status: "server_info", protocolVersion: 1, version: daemon.version, serverId: daemon.serverId,
              features: daemon.features, permissions: daemon.permissions });
            return;
          }
          assert.equal(frame.type, "session");
          const r = frame.message, { requestId } = r;
          calls.push(r.type);
          switch (r.type) {
            case "get_daemon_config_request":
              send("get_daemon_config_response", { config: { pluginsEnabled: daemon.pluginsEnabled, providers }, requestId });
              break;
            case "set_daemon_config_request": {
              const patch = r.config as { providers: Record<string, unknown> };
              Object.assign(providers, patch.providers);
              send("set_daemon_config_response", { config: { providers }, requestId });
              break;
            }
            case "agent.create.request": {
              const create = r as unknown as AgentCreate;
              const { agentId, idempotencyKey, config, labels, autoArchive } = create;
              assert.ok(/^[a-f0-9-]{36}$/.test(agentId));
              assert.ok(idempotencyKey);
              assert.equal(autoArchive, false);
              for (const key of ["worktree", "worktreeName", "workspaceId", "callerAgentId", "initialPrompt", "env"]) assert.ok(!(key in r));
              assert.deepEqual(config.providerOptions, { auto_accept: false });
              assert.deepEqual(config.mcpServers, {});
              const previous = agentCreates.find((attempt) => attempt.idempotencyKey === idempotencyKey);
              if (previous) assert.equal(previous.agentId, agentId);
              agentCreates.push(create);
              const view = agents.get(agentId) ?? await daemon.beforeAgentCreate({ id: agentId, provider: config.provider, cwd: config.cwd,
                title: config.title, labels, workspaceId: "native-workspace" }, ws);
              if (!view) {
                send("agent.create.response", { agent: null, error: "Fixture rejected view creation", requestId });
                break;
              }
              agents.set(agentId, view);
              send("agent.create.response", { agent: view, error: null, requestId });
              break;
            }
            case "fetch_agent_request": {
              send("fetch_agent_response", { agent: agents.get(r.agentId) ?? null, error: null, requestId });
              break;
            }
            case "refresh_agent_request":
              assert.ok(agents.has(r.agentId));
              send("status", { status: "agent_refreshed", agentId: r.agentId, timelineSize: 0, requestId });
              break;
            case "archive_agent_request": {
              const agent = agents.get(r.agentId);
              assert.ok(agent);
              await daemon.beforeArchive(agent);
              agent.archivedAt = new Date().toISOString();
              archived.push(agent.id);
              send("agent_archived", { agentId: agent.id, archivedAt: agent.archivedAt, requestId });
              break;
            }
            case "list_terminals_request":
              send("list_terminals_response", {
                terminals: [...daemon.inventoryExtras, ...[...terminals.values()].map(({ id, name, cwd, workspaceId }) => ({ id, name, cwd, workspaceId }))],
                requestId,
              });
              break;
            case "fetch_workspaces_request":
              assert.deepEqual(r.filter, { includeBackground: true });
              assert.ok(!("includeBackground" in r));
              send("fetch_workspaces_response", { entries: [...workspaces].map(([id, workspaceDirectory]) => ({ id, workspaceDirectory })), pageInfo: { nextCursor: null }, requestId });
              break;
            case "create_terminal_request": {
              assert.equal("agentId" in r, false);
              const { cwd, name, command, args } = r;
              const workspaceId = r.workspaceId ?? "auto-workspace";
              const item = await daemon.beforeCreate({ id: randomUUID(), cwd, name, command, args, workspaceId }, ws);
              terminals.set(item.id, item);
              send("create_terminal_response", { terminal: { id: item.id, cwd: item.cwd, name: item.name, workspaceId: item.workspaceId }, error: null, requestId });
              break;
            }
            case "kill_terminal_request":
              killed.push(r.terminalId);
              terminals.delete(r.terminalId);
              send("kill_terminal_response", { terminalId: r.terminalId, success: true, requestId });
              break;
            case "plugin.list.request":
              send("plugin.list.response", { requestId, plugins: installed ? [installed] : [] });
              break;
            case "plugin.directory.install.request":
              assert.equal(typeof r.path, "string");
              installed = { id: "tp-dashboard", path: r.path, enabled: true, status: daemon.pluginsEnabled ? "running" : "disabled" };
              send("plugin.directory.install.response", { plugin: installed, requestId });
              break;
            case "plugin.reload.request":
              assert.equal(r.pluginId, installed?.id);
              send("plugin.reload.response", { plugin: installed, requestId });
              break;
            default:
              assert.fail("unexpected Paseo operation " + r.type);
          }
        });
      });
      http.listen(port, "127.0.0.1");
      await once(http, "listening");
      const address = http.address();
      assert.ok(address && typeof address !== "string");
      port = address.port;
    },
  };
  context.after(disconnected);
  await daemon.start();
  return daemon;
}

export function terminalProcess(context: TestContext, command: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, { env });
  let output = "";
  child.stdout.on("data", (data) => { output += data; });
  child.stderr.on("data", (data) => { output += data; });
  const closed = once(child, "close");
  context.after(async () => { child.kill(); await closed; });
  return { child, closed, output: () => output, send: (line: string) => child.stdin.write(line + "\n") };
}
