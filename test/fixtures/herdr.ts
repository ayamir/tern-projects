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
    tab_id: string;
    entrypoint: string;
    cwd: string;
    label: string;
    tokens: Record<string, string | null>;
    focus?: boolean;
    env: Record<string, string>;
    target: string;
    insert_index: number;
    source: string;
    agent: string;
    state: string;
    seq: number;
    ttl_ms?: number;
    message?: string;
    applies_to_source?: string;
    display_agent?: string;
    state_labels?: Record<string, string>;
    destination?: { type: "tab"; tab_id: string };
  };
}

interface Pane {
  pane_id: string;
  terminal_id: string;
  tab_id: string;
  workspace_id: string;
  cwd: string;
  terminal_title: string;
  label?: string;
  env?: Record<string, string>;
  shellPid?: number;
  revision?: number;
  focused?: boolean;
}

interface Workspace { workspace_id: string; label: string; tokens: Record<string, string> }
interface Tab { tab_id: string; workspace_id: string; number: number; label: string; pane_count: number }
interface Agent { source: string; name: string; state: string }

export async function mockHerdr(context: TestContext, { temp, tools }: { temp: string; tools: string }) {
  const socket = join(temp, "herdr.sock"), config = join(temp, "herdr-plugin-config"), cliLog = join(temp, "herdr-cli.log");
  const processTable = join(temp, "herdr-processes");
  const pluginSource = join(base, "herdr-plugin");
  writeFileSync(join(tools, "herdr"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2).join(" ");
fs.appendFileSync(${JSON.stringify(cliLog)}, args + "\\n");
const socket = ${JSON.stringify(socket)};
if (args === "session list --json") console.log(JSON.stringify({ sessions: fs.existsSync(socket) ? [
  { name: "default", socket_path: ${JSON.stringify(join(temp, "default.sock"))} }, { name: "fixture", socket_path: socket }
] : [] }));
else if (args === "plugin config-dir tp-dashboard") console.log(${JSON.stringify(config)});
else if (args === "config check" && process.env.HERDR_CONFIG_PATH && fs.statSync(process.env.HERDR_CONFIG_PATH).isFile()) {
  process.exit(process.env.TP_TEST_HERDR_CONFIG_REJECT === "1" ? 1 : 0);
}
else process.exit(1);
`, { mode: 0o755 });
  writeFileSync(join(tools, "ps"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.join(" ") === "-ax -o pid=,ppid=,pgid=,uid=,tty=") process.stdout.write(fs.readFileSync(${JSON.stringify(processTable)}));
else {
  const { status } = require("node:child_process").spawnSync("ps", args, {
    env: { ...process.env, PATH: ${JSON.stringify(process.env.PATH)} }, stdio: "inherit",
  });
  process.exit(status ?? 1);
}
`, { mode: 0o755 });
  const calls: Request[] = [], panes = new Map<string, Pane>(), focused: string[] = [], closed: string[] = [];
  const workspaces = new Map<string, Workspace>(), tabs = new Map<string, Tab>();
  const agents = new Map<string, Agent>(), sequences = new Map<string, number>();
  const jobs = new Map<string, "foreground" | "background">();
  const metadata = new Map<string, Map<string, Request["params"]>>();
  const paneTokens = new Map<string, Record<string, string>>();
  const agentPane = (pane: Pane) => {
    const agent = agents.get(pane.terminal_id), entries = [...metadata.get(pane.terminal_id)?.values() ?? []];
    const visible = entries.filter((entry) => (!entry.agent || entry.agent === agent?.name)
      && (!entry.applies_to_source || entry.applies_to_source === agent?.source));
    return {
      revision: 0, focused: false, ...pane, agent: agent?.name, agent_status: agent?.state ?? "unknown", tokens: paneTokens.get(pane.terminal_id) ?? {},
      display_agent: visible.findLast(({ display_agent }) => display_agent)?.display_agent,
      state_labels: Object.assign({}, ...visible.map(({ state_labels }) => state_labels)),
    };
  };
  let server: ReturnType<typeof createServer> | undefined;
  let next = 0, nextWorkspace = 0;
  const placeTab = (pane: Pane) => {
    const { tab_id, workspace_id } = pane;
    const number = [...tabs.values()].filter((tab) => tab.workspace_id === workspace_id).length + 1;
    tabs.set(tab_id, { tab_id, workspace_id, number, label: String(number), pane_count: 1 });
  };
  const placeWorkspace = (entry: Workspace, shell: Pane) => {
    workspaces.set(entry.workspace_id, entry);
    panes.set(shell.pane_id, shell);
    placeTab(shell);
  };
  const workspaceId = () => {
    let id: string;
    do { id = `w${++nextWorkspace}`; } while (workspaces.has(id));
    return id;
  };
  const workspaceInfo = (entry: Workspace) => ({
    ...entry, pane_count: [...panes.values()].filter((pane) => pane.workspace_id === entry.workspace_id).length,
    tab_count: [...tabs.values()].filter((tab) => tab.workspace_id === entry.workspace_id).length,
  });
  const inventory = () => ({ type: "workspace_list", workspaces: [...workspaces.values()].map(workspaceInfo) });
  const removePane = (pane: Pane) => {
    closed.push(pane.pane_id);
    panes.delete(pane.pane_id);
    const tab = tabs.get(pane.tab_id);
    if (tab && --tab.pane_count === 0) tabs.delete(pane.tab_id);
    agents.delete(pane.terminal_id);
    metadata.delete(pane.terminal_id);
    paneTokens.delete(pane.terminal_id);
    jobs.delete(pane.pane_id);
    if (![...panes.values()].some(({ workspace_id }) => workspace_id === pane.workspace_id)) workspaces.delete(pane.workspace_id);
  };
  const host = {
    socket, config, cliLog, calls, panes, focused, closed, connections: 0, version: "0.9.5", protocol: 22, online: true,
    workspaces, tabs, agents, metadata, paneTokens, jobs, focusedWorkspace: undefined as string | undefined, naming: true,
    reload: { status: "applied", diagnostics: [] as string[] },
    inventory: true, pluginManagement: true, plugin: { root: pluginSource, enabled: true } as { root: string; enabled: boolean } | undefined,
    beforeRequest(_request: Request): "drop" | "stall" | "reject" | "loseReceipt" | void {},
    async create(pane: Pane): Promise<{ drop?: boolean; skip?: boolean }> {
      panes.set(pane.pane_id, pane);
      return {};
    },
    async createWorkspace(entry: Workspace, shell: Pane): Promise<{ drop?: boolean; skip?: boolean }> {
      placeWorkspace(entry, shell);
      return {};
    },
    userWorkspace(cwd: string, label: string) {
      const entry = { workspace_id: workspaceId(), label, tokens: {} };
      const shell = host.unrelated(cwd, `${entry.workspace_id}:p${++next}`);
      placeWorkspace(entry, shell);
      host.focusedWorkspace = entry.workspace_id;
      return entry;
    },
    unrelated(cwd: string, paneId?: string): Pane {
      const id = paneId ?? `w1:p${++next}`;
      const pane = { pane_id: id, terminal_id: "term_" + randomUUID().replaceAll("-", ""), workspace_id: id.split(":")[0],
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
      workspaces.clear();
      tabs.clear();
      agents.clear();
      metadata.clear();
      paneTokens.clear();
      sequences.clear();
      jobs.clear();
      host.focusedWorkspace = undefined;
      next = nextWorkspace = 0;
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
          const fault = host.beforeRequest(request);
          const send = (result: object) => fault === "loseReceipt" ? peer.end() : peer.end(JSON.stringify({ id, result }) + "\n");
          const refuse = (code: string) => peer.end(JSON.stringify({ id, error: { code, message: code } }) + "\n");
          if (!host.online || fault === "drop") return peer.end();
          if (fault === "stall") return;
          if (fault === "reject") return refuse("fixture_error");
          const installed = host.plugin && {
            plugin_id: "tp-dashboard", plugin_root: host.plugin.root, enabled: host.plugin.enabled,
            source: { kind: "local" },
            panes: ["view", "dashboard"].map((id) => ({ id, command: ["./launch", id] })),
          };
          const pluginPane = (pane: Pane) => ({ plugin_id: "tp-dashboard", entrypoint: "view", pane });
          switch (method) {
            case "ping": return send({ type: "pong", version: host.version, protocol: host.protocol });
            case "pane.list": return host.inventory ? send({ type: "pane_list", panes: [...panes.values()] }) : refuse("unsupported");
            case "pane.get": {
              const pane = panes.get(params.pane_id);
              return pane ? send({ type: "pane_info", pane: agentPane(pane) }) : refuse("pane_not_found");
            }
            case "pane.process_info": {
              const pane = panes.get(params.pane_id);
              if (!pane) return refuse("pane_not_found");
              const pid = pane.shellPid, uid = process.getuid?.() ?? 0;
              const job = jobs.get(pane.pane_id);
              if (!pid) return send({ type: "pane_process_info", process_info: { pane_id: pane.pane_id } });
              const child = pid + 10_000, tty = `ttys${pid}`;
              writeFileSync(processTable, `${pid} 1 ${pid} ${uid} ${tty}\n${job ? `${child} ${pid} ${child} ${uid} ${tty}\n` : ""}`);
              return send({
                type: "pane_process_info", process_info: {
                  pane_id: pane.pane_id, shell_pid: pid, foreground_process_group_id: job === "foreground" ? child : pid,
                  foreground_processes: job === "foreground" ? [{ pid: child, name: "sleep", argv: ["sleep", "60"] }]
                    : [{ pid, name: "zsh", argv: ["/bin/zsh"] }],
                },
              });
            }
            case "pane.close": {
              const pane = panes.get(params.pane_id);
              if (!pane) return refuse("pane_not_found");
              removePane(pane);
              return send({ type: "ok" });
            }
            case "pane.move": {
              const pane = panes.get(params.pane_id);
              if (!pane) return refuse("pane_not_found");
              const destination = params.destination?.type === "tab" && tabs.get(params.destination.tab_id);
              if (!destination) return refuse("tab_not_found");
              const source = tabs.get(pane.tab_id)!;
              const workspace_id = destination.workspace_id;
              const pane_id = pane.workspace_id === workspace_id ? pane.pane_id : `${workspace_id}:p${++next}`;
              const moved = { ...pane, pane_id, workspace_id, tab_id: destination.tab_id };
              panes.delete(pane.pane_id);
              panes.set(pane_id, moved);
              if (--source.pane_count === 0) tabs.delete(source.tab_id);
              destination.pane_count++;
              return send({ type: "pane_move", move_result: { changed: true, pane: agentPane(moved) } });
            }
            case "agent.get": {
              const pane = panes.get(params.target);
              return pane && agents.has(pane.terminal_id) ? send({ type: "agent_info", agent: agentPane(pane) }) : refuse("agent_not_found");
            }
            case "agent.list":
              return send({ type: "agent_list", agents: [...panes.values()].filter((pane) => agents.has(pane.terminal_id)).map(agentPane) });
            case "agent.view.set": return send({ type: "agent_view", active: true, label: params.label, source: params.source });
            case "server.reload_config": return send({ type: "config_reload", ...host.reload });
            case "pane.report_agent":
            case "pane.report_metadata":
            case "pane.release_agent": {
              const pane = panes.get(params.pane_id);
              if (!pane) return refuse("pane_not_found");
              const { terminal_id: terminal } = pane;
              const key = terminal + "/" + params.source;
              const current = agents.get(terminal);
              if (method === "pane.release_agent" && (current?.source !== params.source || current.name !== params.agent)) return send({ type: "ok" });
              if (params.seq > (sequences.get(key) ?? 0)) {
                sequences.set(key, params.seq);
                if (method === "pane.report_agent") agents.set(terminal, { source: params.source, name: params.agent, state: params.state });
                if (method === "pane.report_metadata") {
                  if (params.tokens) {
                    const tokens = paneTokens.get(terminal) ?? {};
                    for (const [key, value] of Object.entries(params.tokens)) {
                      if (value === null) delete tokens[key];
                      else tokens[key] = value;
                    }
                    paneTokens.set(terminal, tokens);
                  }
                  if (params.display_agent !== undefined || params.state_labels !== undefined) {
                    const reports = metadata.get(terminal) ?? new Map<string, Request["params"]>();
                    reports.delete(params.source);
                    reports.set(params.source, params);
                    metadata.set(terminal, reports);
                  }
                }
                if (method === "pane.release_agent") agents.delete(terminal);
              }
              return send({ type: "ok" });
            }
            case "session.snapshot": return send({ type: "session_snapshot", snapshot: { focused_workspace_id: host.focusedWorkspace } });
            case "workspace.list": return send(inventory());
            case "workspace.move": {
              const entries = [...workspaces.values()];
              const at = entries.findIndex(({ workspace_id }) => workspace_id === params.workspace_id);
              if (at < 0) return refuse("workspace_not_found");
              const [entry] = entries.splice(at, 1);
              entries.splice(params.insert_index - Number(at < params.insert_index), 0, entry);
              workspaces.clear();
              for (const item of entries) workspaces.set(item.workspace_id, item);
              return send(inventory());
            }
            case "workspace.close": {
              if (!params.workspace_id || !workspaces.has(params.workspace_id)) return refuse("workspace_not_found");
              for (const pane of panes.values()) if (pane.workspace_id === params.workspace_id) removePane(pane);
              workspaces.delete(params.workspace_id);
              return send({ type: "ok" });
            }
            case "workspace.get":
            case "workspace.rename":
            case "workspace.report_metadata": {
              const entry = params.workspace_id && workspaces.get(params.workspace_id);
              if (!entry) return refuse("workspace_not_found");
              if (method === "workspace.rename") entry.label = params.label;
              if (method === "workspace.report_metadata") {
                Object.assign(entry.tokens, params.tokens);
                return send({ type: "ok" });
              }
              return send({ type: "workspace_info", workspace: workspaceInfo(entry) });
            }
            case "workspace.create": {
              const workspace_id = workspaceId();
              const entry = { workspace_id, label: params.label, tokens: {} };
              const n = ++next;
              const shell = { pane_id: `${workspace_id}:p${n}`, tab_id: `${workspace_id}:t${n}`, workspace_id,
                terminal_id: "term_" + randomUUID().replaceAll("-", ""), cwd: params.cwd, terminal_title: "Initial user shell", shellPid: 1_000 + n };
              const { drop, skip } = await host.createWorkspace(entry, shell);
              if (drop || skip) return peer.end();
              if (params.focus) host.focusedWorkspace = workspace_id;
              return send({ type: "workspace_created", workspace: workspaceInfo(entry), tab: tabs.get(shell.tab_id), root_pane: shell });
            }
            case "tab.create": {
              const workspace = params.workspace_id ?? host.focusedWorkspace;
              if (!workspace || !workspaces.has(workspace)) return refuse("workspace_not_found");
              const shell = host.unrelated(params.cwd, `${workspace}:p${++next}`);
              placeTab(shell);
              return send({ type: "tab_created", tab: tabs.get(shell.tab_id), root_pane: shell });
            }
            case "tab.get":
            case "tab.rename": {
              const tab = tabs.get(params.tab_id);
              if (!tab) return refuse("tab_not_found");
              if (method === "tab.rename") {
                if (!host.naming) return refuse("unsupported");
                tab.label = params.label;
              }
              return send({ type: "tab_info", tab });
            }
            case "pane.rename": {
              const pane = panes.get(params.pane_id);
              if (!pane || !host.naming) return refuse("unsupported");
              pane.label = params.label;
              return send({ type: "pane_info", pane });
            }
            case "plugin.list": return host.pluginManagement ? send({ type: "plugin_list", plugins: installed ? [installed] : [] }) : refuse("unsupported");
            case "plugin.link":
              assert.equal(params.path, pluginSource);
              host.plugin = { root: params.path, enabled: true };
              return send({ type: "plugin_linked" });
            case "plugin.enable":
              host.plugin!.enabled = true;
              return send({ type: "plugin_enabled" });
            case "plugin.pane.open": {
              if (params.entrypoint === "dashboard") return send({ type: "ok" });
              assert.equal(params.entrypoint, "view");
              const n = ++next, workspace = params.workspace_id ?? host.focusedWorkspace ?? "w1";
              const pane: Pane = {
                pane_id: `${workspace}:p${n}`, terminal_id: "term_" + randomUUID().replaceAll("-", ""),
                tab_id: `${workspace}:t${n}`, workspace_id: workspace, cwd: params.cwd,
                terminal_title: "TP view " + params.env.TP_HERDR_BINDING, label: "TP conversation", env: params.env,
              };
              const { drop, skip } = await host.create(pane);
              if (panes.has(pane.pane_id)) {
                placeTab(pane);
                if (!workspaces.has(pane.workspace_id)) {
                  workspaces.set(pane.workspace_id, { workspace_id: pane.workspace_id, label: "User workspace", tokens: {} });
                }
                if (params.focus) host.focusedWorkspace = pane.workspace_id;
              }
              if (drop || skip) return peer.end();
              return send({ type: "plugin_pane_opened", plugin_pane: pluginPane(pane) });
            }
            case "plugin.pane.focus":
            case "plugin.pane.close": {
              const pane = panes.get(params.pane_id);
              if (!pane) return refuse("plugin_pane_not_found");
              if (method === "plugin.pane.focus") {
                focused.push(params.pane_id);
                host.focusedWorkspace = pane.workspace_id;
                return send({ type: "plugin_pane_focused", plugin_pane: pluginPane(pane) });
              }
              removePane(pane);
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
