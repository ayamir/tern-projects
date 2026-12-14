import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { base } from "./runs.ts";

interface Request {
  id: string;
  method: string;
  params: {
    pane_id: string;
    path: string;
    workspace_id?: string;
    entrypoint: string;
    cwd: string;
    env: Record<string, string>;
  };
}

interface Pane {
  pane_id: string;
  terminal_id: string;
  tab_id: string;
  workspace_id: string;
  cwd: string;
  terminal_title: string;
  env?: Record<string, string>;
}

export async function mockHerdr(context: TestContext, { temp, tools }: { temp: string; tools: string }) {
  const socket = join(temp, "herdr.sock"), config = join(temp, "herdr-plugin-config"), cliLog = join(temp, "herdr-cli.log");
  const pluginSource = join(base, "herdr-plugin");
  writeFileSync(join(tools, "herdr"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2).join(" ");
fs.appendFileSync(${JSON.stringify(cliLog)}, args + "\\n");
const socket = ${JSON.stringify(socket)};
if (args === "session list --json") console.log(JSON.stringify({ sessions: fs.existsSync(socket) ? [{ name: "fixture", socket_path: socket }] : [] }));
else if (args === "plugin config-dir tp-dashboard") console.log(${JSON.stringify(config)});
else process.exit(1);
`, { mode: 0o755 });
  const calls: Request[] = [], panes = new Map<string, Pane>(), focused: string[] = [], closed: string[] = [];
  let server: ReturnType<typeof createServer> | undefined;
  let next = 0;
  const host = {
    socket, config, cliLog, calls, panes, focused, closed, connections: 0, version: "0.9.5", protocol: 22, online: true,
    inventory: true, pluginManagement: true, plugin: { root: pluginSource, enabled: true } as { root: string; enabled: boolean } | undefined,
    beforeRequest(_request: Request) {},
    async create(pane: Pane): Promise<{ drop?: boolean; skip?: boolean }> {
      panes.set(pane.pane_id, pane);
      return {};
    },
    unrelated(cwd: string, paneId?: string): Pane {
      const id = paneId ?? `w1:p${++next}`;
      const pane = { pane_id: id, terminal_id: "term_" + randomUUID().replaceAll("-", ""), workspace_id: "w1",
        tab_id: id.replace(":p", ":t"), cwd, terminal_title: "Other shell with draft" };
      panes.set(id, pane);
      return pane;
    },
    async stop() {
      if (!server) return;
      const prior = server;
      server = undefined;
      await new Promise<void>((resolve, reject) => prior.close((error) => error ? reject(error) : resolve()));
      panes.clear();
      next = 0;
    },
    async start() {
      assert.equal(server, undefined);
      server = createServer((peer) => {
        host.connections++;
        peer.setEncoding("utf8");
        peer.on("error", () => {});
        let input = "";
        const listen = async (chunk: string) => {
          input += chunk;
          const end = input.indexOf("\n");
          if (end < 0) return;
          peer.off("data", listen);
          const request = JSON.parse(input.slice(0, end)) as Request;
          const { id, method, params } = request;
          calls.push(request);
          host.beforeRequest(request);
          const send = (result: object) => peer.end(JSON.stringify({ id, result }) + "\n");
          const refuse = (code: string) => peer.end(JSON.stringify({ id, error: { code, message: code } }) + "\n");
          if (!host.online) return peer.end();
          const installed = host.plugin && {
            plugin_id: "tp-dashboard", plugin_root: host.plugin.root, enabled: host.plugin.enabled,
            source: { kind: "local" },
            panes: ["view", "dashboard"].map((id) => ({ id, command: ["./launch", id] })),
          };
          const pluginPane = (pane: Pane) => ({ plugin_id: "tp-dashboard", entrypoint: "view", pane });
          switch (method) {
            case "ping": return send({ type: "pong", version: host.version, protocol: host.protocol });
            case "pane.list": return host.inventory ? send({ type: "pane_list", panes: [...panes.values()] }) : refuse("unsupported");
            case "plugin.list": return host.pluginManagement ? send({ type: "plugin_list", plugins: installed ? [installed] : [] }) : refuse("unsupported");
            case "plugin.link":
              assert.equal(params.path, pluginSource);
              host.plugin = { root: params.path, enabled: true };
              return send({ type: "plugin_linked" });
            case "plugin.enable":
              host.plugin!.enabled = true;
              return send({ type: "plugin_enabled" });
            case "plugin.pane.open": {
              const n = ++next, workspace = params.workspace_id ?? "w1";
              const pane: Pane = {
                pane_id: `${workspace}:p${n}`, terminal_id: "term_" + randomUUID().replaceAll("-", ""),
                tab_id: `${workspace}:t${n}`, workspace_id: workspace, cwd: params.cwd,
                terminal_title: "TP view " + params.env.TP_HERDR_BINDING, env: params.env,
              };
              assert.equal(params.entrypoint, "view");
              assert.equal(params.cwd, pluginSource);
              const { drop, skip } = await host.create(pane);
              if (drop || skip) return peer.end();
              return send({ type: "plugin_pane_opened", plugin_pane: pluginPane(pane) });
            }
            case "plugin.pane.focus":
            case "plugin.pane.close": {
              const pane = panes.get(params.pane_id);
              if (!pane) return refuse("plugin_pane_not_found");
              if (method === "plugin.pane.focus") {
                focused.push(params.pane_id);
                return send({ type: "plugin_pane_focused", plugin_pane: pluginPane(pane) });
              }
              closed.push(params.pane_id);
              panes.delete(params.pane_id);
              return send({ type: "plugin_pane_closed", pane_id: params.pane_id });
            }
            default: return refuse("unknown_method");
          }
        };
        peer.on("data", listen);
      });
      server.listen(socket);
      await once(server, "listening");
    },
  };
  await host.start();
  context.after(() => host.stop());
  return host;
}
