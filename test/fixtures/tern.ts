import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { readJson, writeJson } from "../../src/core/lib.ts";
import type { AcpMessage, InitializeResult, SessionUpdate } from "../../src/core/acp.ts";
import type { ViewRecord } from "../../src/frontends/tern-views.ts";
import { eventually } from "./runs.ts";

// The stand-in's state file: its panes, session layout and the blocks it was asked to focus.
interface FakeTernState {
  panes: { pane: number; args: string[]; env?: string; hibernated?: boolean }[];
  sessions: unknown[];
  focused: number[];
  name?: string;
  names?: Record<string, string>;
  closed?: number[];
  owners?: Record<string, number>;
}

// A view's ACP agent driven as Tern's ACP client.
interface OpenedView {
  frames: AcpMessage[];
  errors: () => string;
  send: (frame: AcpMessage) => boolean;
  reply: (id: AcpMessage["id"]) => Promise<AcpMessage>;
  closed: Promise<unknown[]>;
  close: () => void;
  // The agent's initialize result, set by load().
  initialized?: InitializeResult & { _meta?: unknown };
  load(sessionId: string): Promise<AcpMessage>;
  text: () => string[];
  requests: (method: string) => AcpMessage[];
}

// A Tern daemon stand-in: panes in a JSON file per Tern config dir (one per endpoint, so a test can
// tell two Tern instances apart); `down` makes every command fail as a quit Tern would and
// `fail-new` makes pane creation fail, `drop-reply` loses the reply of the next pane it
// creates and `keep-block` names a block that `close` leaves open. `new` answers slowly, as a busy Tern can, and each command
// is atomic, so concurrent callers race only between their own inspect and new.
export function fakeTern({ temp, tools }: { temp: string; tools: string }) {
  const state = join(temp, "tern-state.json"), down = join(temp, "tern-down"), failNew = join(temp, "tern-fail-new");
  const dropReply = join(temp, "tern-drop-reply"), keepBlock = join(temp, "tern-keep-block");
  const hold = join(temp, "tern-hold-new"), waiting = join(temp, "tern-waiting-for-new");
  const fresh: FakeTernState = { panes: [], sessions: [], focused: [] };
  writeJson(state, fresh);
  writeFileSync(join(tools, "tern"), `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
if (fs.existsSync(${JSON.stringify(down)})) { console.error("fixture: Tern is not running"); process.exit(1); }
const socket = process.env.TERN_DAEMON_SOCKET || (process.env.TERN_CONFIG_DIR && path.join(process.env.TERN_CONFIG_DIR, "daemon.sock"));
const file = socket ? socket + ".fixture.json" : ${JSON.stringify(state)};
const [command, ...args] = process.argv.slice(2);
if (command === "new") {
  if (fs.existsSync(${JSON.stringify(hold)})) {
    fs.writeFileSync(${JSON.stringify(waiting)}, "");
    while (fs.existsSync(${JSON.stringify(hold)})) pause(10);
    fs.rmSync(${JSON.stringify(waiting)});
  }
  pause(300);
  if (fs.existsSync(${JSON.stringify(failNew)})) { console.error("fixture: Tern could not create the pane"); process.exit(1); }
}
const lock = file + ".lock";
fs.mkdirSync(path.dirname(file), { recursive: true });
for (;;) { try { fs.mkdirSync(lock); break; } catch { pause(10); } }
process.on("exit", () => fs.rmdirSync(lock));
const view = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : ${JSON.stringify(fresh)};
const save = () => fs.writeFileSync(file, JSON.stringify(view));
const tabs = () => {
  const byOwner = new Map();
  for (const { pane } of view.panes) {
    const owner = view.owners?.[pane] ?? pane;
    if (!byOwner.has(owner)) byOwner.set(owner, { id: owner, name: view.names?.[owner], blocks: [] });
    byOwner.get(owner).blocks.push({ id: pane });
  }
  view.sessions = byOwner.size ? [{ name: view.name, tabs: [...byOwner.values()] }] : [];
};
if (command === "inspect") process.stdout.write(JSON.stringify(view));
else if (command === "--version") console.log("tern 0.9.54 (fixture)");
else if (command === "new" || command === "split") {
  const block = Math.max(0, ...view.panes.map(({ pane }) => pane), ...(view.closed ?? [])) + 1;
  if (command === "split") (view.owners ??= {})[block] = Number(args[0]);
  else view.name = args[1];
  const lost = fs.existsSync(${JSON.stringify(dropReply)}) && fs.readFileSync(${JSON.stringify(dropReply)}, "utf8");
  // Simulate a matching pane discovered after an ambiguous reply whose creation was not ours.
  const recordedArgs = lost === "other" ? args.filter((arg) => !arg.startsWith("TP_VIEW_CREATE=")) : args;
  view.panes.push({ pane: block, args: recordedArgs, env: process.env.TERN_CONFIG_DIR ?? "" });
  tabs(); save();
  if (fs.existsSync(${JSON.stringify(dropReply)})) { fs.rmSync(${JSON.stringify(dropReply)}); console.error("fixture: launch reply lost"); process.exit(123); }
  process.stdout.write(JSON.stringify({ block, tab: block }));
} else if (command === "rename") { (view.names ??= {})[args[0]] = args[1]; tabs(); save(); }
else if (command === "close" && fs.existsSync(${JSON.stringify(keepBlock)}) && fs.readFileSync(${JSON.stringify(keepBlock)}, "utf8") === args[0]) process.exit(0);
else if (command === "close") {
  const check = process.env.TP_FIXTURE_FREE_PROJECT_LOCK;
  if (check && require("node:child_process").spawnSync("/usr/bin/perl", [
    "-MFcntl=:flock", "-e", 'open(my $lock, "<", $ARGV[0]) or exit 1; flock($lock, LOCK_EX|LOCK_NB) or exit 1;', check
  ]).status !== 0) { console.error("fixture: project lock is held during close"); process.exit(1); }
  view.panes = view.panes.filter(({ pane }) => pane !== Number(args[0]));
  (view.closed ??= []).push(Number(args[0]));
  tabs(); save();
} else if (command === "focus") { view.focused.push(Number(args[0])); save(); }
else if (command === "plugin" && args[0] === "dir") console.log(JSON.stringify({ dir: path.join(process.env.TERN_CONFIG_DIR ?? "/nonexistent", "plugins") }));
else if (command === "plugin" && args[0] === "link") console.log("{}");
else process.exit(1);
`, { mode: 0o755 });
  return {
    read: (configDir?: string) => readJson<FakeTernState>(configDir ? join(configDir, "daemon.sock.fixture.json") : state, fresh),
    hibernate: (block: number, hibernated = true) => {
      const view = readJson<FakeTernState>(state)!;
      view.panes.find(({ pane }) => pane === block)!.hibernated = hibernated;
      writeJson(state, view);
    },
    quit: () => writeFileSync(down, ""), start: () => rmSync(down, { force: true }),
    failNew: (failing?: boolean) => failing ? writeFileSync(failNew, "") : rmSync(failNew, { force: true }),
    dropReply: (other = false) => writeFileSync(dropReply, other ? "other" : "lost"),
    holdNew: () => writeFileSync(hold, ""),
    waitingForNew: () => existsSync(waiting),
    releaseNew: () => rmSync(hold, { force: true }),
    keepBlock: (block?: number) => block ? writeFileSync(keepBlock, String(block)) : rmSync(keepBlock, { force: true }),
  };
}

// Starts the view's ACP agent exactly as the recorded Tern settings name it, as Tern's ACP client
// would, and speaks ACP to it.
// `endpoint` picks the view by its Tern config dir when the launch has views at several endpoints.
function viewSettings(root: string, slug: string, launchId: string, endpoint?: string) {
  const dir = join(root, slug, ".state", "views", "tern", launchId);
  const keys = readdirSync(dir).filter((key) => endpoint === undefined || readJson<ViewRecord>(join(dir, key, "view.json"))?.endpoint.configDir === endpoint);
  assert.equal(keys.length, 1, `one view of ${launchId}${endpoint ? ` at ${endpoint}` : ""}`);
  return join(dir, keys[0], "tern", "settings.json");
}

export function openView(context: TestContext, root: string, slug: string, launchId: string, endpoint?: string): OpenedView {
  const native = viewSettings(root, slug, launchId, endpoint);
  const [agent] = readJson<{ agents: { custom: { id: string; args: string[] }[] } }>(native)!.agents.custom;
  assert.equal(agent.id, `tp-launch-${launchId}`);
  assert.equal(agent.args[0], "--node");
  const child = spawn(process.execPath, agent.args.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const frames: AcpMessage[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => frames.push(JSON.parse(line)));
  const closed = once(child, "close");
  context.after(async () => { child.stdin.end(); await closed; });
  const send = (frame: AcpMessage) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
  const reply = (id: AcpMessage["id"]) => eventually(() => frames.find((frame) => frame.id === id && !frame.method));
  return {
    frames, send, reply, closed, close: () => child.stdin.end(), errors: () => stderr,
    async load(sessionId) {
      send({ id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
      this.initialized = (await reply(1)).result as InitializeResult;
      assert.equal(this.initialized.agentCapabilities?.loadSession, true);
      send({ id: 2, method: "session/load", params: { sessionId, cwd: "/", mcpServers: [] } });
      return reply(2);
    },
    // Text the view showed, in order.
    text: () => frames.filter(({ method }) => method === "session/update").map(({ params }) => `${(params as SessionUpdate).update!.sessionUpdate}:${(params as SessionUpdate).update!.content?.text ?? ""}`),
    requests: (method) => frames.filter((frame) => frame.method === method),
  };
}
