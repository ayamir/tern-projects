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

interface Request extends Omit<Terminal, "id"> {
  type: string;
  requestId: string;
  terminalId: string;
  path: string;
  pluginId: string;
  filter?: { includeBackground?: boolean };
  page?: { cursor?: string };
}
interface Installed { id: string; path: string; enabled: boolean; status: string }

// Implements the shared hello/session envelopes and only the requests used by this adapter.
export async function mockPaseo(context: TestContext) {
  const calls: string[] = [], terminals = new Map<string, Terminal>(), killed: string[] = [];
  const workspaces = new Map<string, string>();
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
    version: "0.13.2", serverId: "test-paseo",
    features: { workspaceTerminals: true, plugins: true, pluginManagement: true },
    permissions: ["daemon.manage", "daemon.read", "workspace.read", "workspace.write"], pluginsEnabled: true,
    async beforeCreate(terminal: Terminal, _peer: WebSocket): Promise<Terminal> { return terminal; },
    inventoryExtras: [] as { id: string; name: string; cwd?: string; workspaceId?: string }[],
    calls, terminals, workspaces, killed, disconnected,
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
              send("get_daemon_config_response", { config: { pluginsEnabled: daemon.pluginsEnabled }, requestId });
              break;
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
