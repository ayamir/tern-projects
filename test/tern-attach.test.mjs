// #7: a Tern frontend attaches a native view to an independent launch instead of owning it.
// The Tern daemon is a stand-in that records panes; the view's ACP agent (bin/acp-attach.mjs) is
// started from the settings Tern would use and driven as Tern's ACP client. Closing the view or
// quitting Tern never ends the Worker: the CLI observes and answers it, and a new view continues
// the same launch. The real Tern run of this flow is test/real-tern-attach.test.mjs.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { readJson, writeJson } from "../orchestrator/lib.mjs";
import { eventually, fixture, startArgs } from "./fixtures/runs.mjs";

// A Tern daemon stand-in: panes in a JSON file; `down` makes every command fail as a quit Tern would.
function fakeTern({ temp, tools }) {
  const state = join(temp, "tern-state.json"), down = join(temp, "tern-down");
  writeJson(state, { panes: [], sessions: [], focused: [] });
  writeFileSync(join(tools, "tern"), `#!${process.execPath}
const fs = require("node:fs");
if (fs.existsSync(${JSON.stringify(down)})) { console.error("fixture: Tern is not running"); process.exit(1); }
const file = ${JSON.stringify(state)};
const view = JSON.parse(fs.readFileSync(file, "utf8"));
const save = () => fs.writeFileSync(file, JSON.stringify(view));
const [command, ...args] = process.argv.slice(2);
const tabs = () => { view.sessions = view.panes.length ? [{ name: view.name, tabs: view.panes.map(({ pane }) => ({ id: pane, name: view.names?.[pane], blocks: [{ id: pane }] })) }] : []; };
if (command === "inspect") process.stdout.write(JSON.stringify(view));
else if (command === "--version") console.log("tern fixture");
else if (command === "new") {
  const block = Math.max(0, ...view.panes.map(({ pane }) => pane), ...(view.closed ?? [])) + 1;
  view.name = args[1];
  view.panes.push({ pane: block, args, env: process.env.TERN_CONFIG_DIR ?? "" });
  tabs(); save();
  process.stdout.write(JSON.stringify({ block, tab: block }));
} else if (command === "rename") { (view.names ??= {})[args[0]] = args[1]; tabs(); save(); }
else if (command === "close") {
  view.panes = view.panes.filter(({ pane }) => pane !== Number(args[0]));
  (view.closed ??= []).push(Number(args[0]));
  tabs(); save();
} else if (command === "focus") { view.focused.push(Number(args[0])); save(); }
else if (command === "plugin" && args[0] === "dir") console.log(JSON.stringify({ dir: require("node:path").join(process.env.TERN_CONFIG_DIR ?? "/nonexistent", "plugins") }));
else if (command === "plugin" && args[0] === "link") console.log("{}");
else process.exit(1);
`, { mode: 0o755 });
  return { read: () => readJson(state), quit: () => writeFileSync(down, ""), start: () => rmSync(down, { force: true }) };
}

// Starts the view's ACP agent exactly as the recorded Tern settings name it, as Tern's ACP client
// would, and speaks ACP to it.
function openView(context, root, slug, launchId) {
  const native = join(root, slug, ".state", "views", "tern", launchId, "tern", "settings.json");
  const [agent] = readJson(native).agents.custom;
  assert.equal(agent.id, `tp-launch-${launchId}`);
  assert.equal(agent.args[0], "--node");
  const child = spawn(process.execPath, agent.args.slice(1), { stdio: ["pipe", "pipe", "inherit"] });
  const frames = [];
  createInterface({ input: child.stdout }).on("line", (line) => frames.push(JSON.parse(line)));
  const closed = once(child, "close");
  context.after(async () => { child.stdin.end(); await closed; });
  const send = (frame) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
  const reply = (id) => eventually(() => frames.find((frame) => frame.id === id && !frame.method));
  return {
    frames, send, reply, closed, close: () => child.stdin.end(),
    async load(sessionId) {
      send({ id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
      assert.equal((await reply(1)).result.agentCapabilities.loadSession, true);
      send({ id: 2, method: "session/load", params: { sessionId, cwd: "/", mcpServers: [] } });
      return reply(2);
    },
    // Text the view showed, in order.
    text: () => frames.filter(({ method }) => method === "session/update").map(({ params }) => `${params.update.sessionUpdate}:${params.update.content?.text ?? ""}`),
    requests: (method) => frames.filter((frame) => frame.method === method),
  };
}

function setup(context) {
  const env = fixture(context);
  const ternd = fakeTern(env);
  const waiting = { env: { TP_CODEX_ACP: join(env.tools, "acp-wait") } };
  const show = (slug, id) => env.json(["thread", "show", slug, id]);
  const tern = (...args) => assert.equal(spawnSync(join(env.tools, "tern"), args).status, 0, args.join(" "));
  return { ...env, ternd, tern, waiting, show };
}

test("#7 A2/A3: a Tern view attaches to an independent launch; closing it or quitting Tern leaves the Worker to the CLI, and a new view continues the same launch", async (context) => {
  const { root, tp, json, fail, repo, runDirs, ternd, tern, waiting, show } = setup(context);
  const chipos = repo("chipos-repo"), other = repo("other-repo");
  tp(["new", "chipos", "--repo", chipos]);
  tp(["new", "other", "--repo", other]);
  const frontends = json(["frontend", "list"]);
  assert.equal(frontends.find(({ id }) => id === "tern").available, true);

  // Explicit Tern: the coordinator and a Worker run as independent launches, each shown in a view.
  const opened = json(["open", "chipos", "--frontend", "tern", "--no-ticker"]);
  assert.equal(opened.frontend, "tern");
  assert.equal(opened.view.launchId, opened.coordinator.launchId);
  const thread = json([...startArgs("chipos", chipos, "first"), "--frontend", "tern"], { input: "Fixture task.", ...waiting });
  assert.equal(thread.launch.ui, "run");
  assert.equal(thread.launch.confirmed, true);
  const launchId = thread.launch.id;
  assert.equal(thread.view.launchId, launchId);
  const pane = ternd.read().panes.find(({ pane: block }) => block === thread.view.block);
  assert.ok(pane.args.includes(`tp-launch-${launchId}`));
  assert.ok(pane.args.includes("acp"));
  assert.equal(ternd.read().names[thread.view.block], "t-0001");
  await eventually(() => show("chipos", "t-0001").live.state === "blocked");
  assert.equal(show("chipos", "t-0001").live.block, thread.view.block);
  const { pid, session } = show("chipos", "t-0001").live;

  // The native view replays the launch and shows its pending approval.
  const view = openView(context, root, "chipos", launchId);
  assert.equal((await view.load(session)).result.sessionId, session);
  assert.ok(view.text().some((line) => /^user_message_chunk:Read ".*brief\.md" and perform the task/.test(line)));
  const [asked] = await eventually(() => view.requests("session/request_permission").length && view.requests("session/request_permission"));
  assert.match(asked.id, /^tp-interaction-/);
  // Dismissing it natively only hides it in that view; it still waits for an answer.
  view.send({ id: asked.id, error: { code: -32800, message: "Request cancelled" } });
  view.send({ id: asked.id, result: { outcome: { outcome: "cancelled" } } });
  await sleep(500);
  assert.equal(show("chipos", "t-0001").live.interactions[0].state, "pending");

  // Closing the pane (Tern closes the agent's input) and quitting Tern only end the view.
  const block = thread.view.block;
  view.close();
  assert.equal((await view.closed)[0], 0);
  tern("close", String(block));
  ternd.quit();
  const afterQuit = show("chipos", "t-0001");
  assert.equal(afterQuit.launch.id, launchId);
  assert.equal(afterQuit.live.state, "blocked");
  assert.equal(afterQuit.live.pid, pid);
  process.kill(pid, 0);
  // The CLI observes the same launch and its request, and answers it.
  const attached = json(["thread", "attach", "chipos", "t-0001", "--frontend", "cli"]);
  assert.equal(attached.thread.launch.id, launchId);
  const [request] = attached.thread.live.interactions;
  assert.match(json(["interaction", "answer", "chipos", request.id, "--option", "allow"]).state, /^(decided|answered)$/);
  await eventually(() => show("chipos", "t-0001").live.state === "idle");
  assert.match(show("chipos", "t-0001").report, /Approved in fixture/);
  // An explicit Tern that is not running fails before anything happens; the preference falls back.
  assert.match(fail(["thread", "attach", "chipos", "t-0001", "--frontend", "tern"]).stderr, /frontend tern is unavailable/);

  // Tern runs again: a new view of the same launch shows the latest output; nothing is dispatched.
  ternd.start();
  const reattached = json(["thread", "attach", "chipos", "t-0001", "--frontend", "tern"]);
  assert.equal(reattached.thread.launch.id, launchId);
  assert.equal(reattached.view.reused, false);
  assert.notEqual(reattached.view.block, block);
  assert.equal(json(["thread", "attach", "chipos", "t-0001", "--frontend", "tern"]).view.block, reattached.view.block);
  assert.deepEqual(runDirs("chipos").sort(), [launchId, opened.coordinator.launchId].sort());
  const again = openView(context, root, "chipos", launchId);
  await again.load(session);
  assert.ok(again.text().includes("agent_message_chunk:Fixture done"));
  await sleep(400);
  assert.deepEqual(again.requests("session/request_permission"), [], "an answered request is not asked again");
  // Native input reaches the same session through the launch's queue and returns when its turn ends.
  again.send({ id: 3, method: "session/prompt", params: { sessionId: session, prompt: [{ type: "text", text: "Summary" }] } });
  assert.equal((await again.reply(3)).result.stopReason, "end_turn");
  assert.ok(again.text().includes("agent_message_chunk:Question answered"));
  assert.equal(again.text().filter((line) => line === "user_message_chunk:Summary").length, 0, "native input is not echoed back");
  const records = json(["thread", "delivery", "chipos", "t-0001"]);
  assert.ok(records.some(({ text, completed }) => text === "Summary" && completed?.stopReason === "end_turn"));
  // A prompt from the CLI shows in the native view as user input.
  tp(["thread", "prompt", "chipos", "t-0001", "--text", "Summary"]);
  await eventually(() => again.text().includes("user_message_chunk:Summary"));
  assert.equal(show("chipos", "t-0001").live.pid, pid);

  // The other project's t-0001 is its own thread and launch, whichever frontend reads it.
  const second = json(startArgs("other", other, "first"), { input: "Other task." });
  assert.equal(second.id, "t-0001");
  assert.notEqual(second.launch.id, launchId);
  const crossed = json(["thread", "attach", "other", "t-0001", "--frontend", "tern"]);
  assert.equal(crossed.thread.launch.id, second.launch.id);
  assert.equal(json(["thread", "attach", "chipos", "t-0001", "--frontend", "cli"]).thread.launch.id, launchId);
});

test("#7 A3: a native approval and a CLI answer race to one decision; the late native reply is dropped and the view withdraws the request", async (context) => {
  const { root, tp, json, background, repo, waiting, show } = setup(context);
  const source = repo("race-repo");
  tp(["new", "race", "--repo", source]);
  const thread = json([...startArgs("race", source, "race"), "--frontend", "tern"], { input: "Fixture task.", ...waiting });
  await eventually(() => show("race", thread.id).live.state === "blocked");
  const { session } = show("race", thread.id).live;
  const views = [openView(context, root, "race", thread.launch.id), openView(context, root, "race", thread.launch.id)];
  for (const view of views) await view.load(session);
  const asked = await Promise.all(views.map((view) => eventually(() => view.requests("session/request_permission")[0])));
  assert.equal(asked[0].id, asked[1].id);
  const interaction = asked[0].id.slice("tp-interaction-".length);
  // One view allows while the CLI denies at the same time: exactly one decision is taken.
  const cli = background(["interaction", "answer", "race", interaction, "--option", "reject", "--json"]);
  views[0].send({ id: asked[0].id, result: { outcome: { outcome: "selected", optionId: "allow" } } });
  const { status, stderr } = await cli;
  await eventually(() => show("race", thread.id).live.state === "idle");
  const decided = json(["interaction", "show", "race", interaction]);
  assert.equal(decided.state, "answered");
  const won = decided.decision.option;
  if (won === "allow") assert.match(stderr, /already answered with --option allow/);
  else assert.equal(status, 0, stderr);
  // Every view withdraws the request once decided; a late native reply changes nothing.
  for (const [index, view] of views.entries()) {
    if (index === 0 && won === "allow") continue;
    await eventually(() => view.requests("$/cancel_request").some(({ params }) => params.requestId === asked[index].id));
  }
  views[1].send({ id: asked[1].id, result: { outcome: { outcome: "selected", optionId: won === "allow" ? "reject" : "allow" } } });
  await sleep(500);
  const settled = json(["interaction", "show", "race", interaction]);
  assert.deepEqual([settled.state, settled.decision.option], ["answered", won]);
  // The agent received that one decision only.
  assert.match(show("race", thread.id).report, won === "allow" ? /Approved in fixture/ : /Denied in fixture/);
});

test("#7 A4: focus is a Tern display operation; the CLI refuses it clearly, and the dashboard installs into the registered Tern", async (context) => {
  const { root, temp, tp, json, fail, repo, ternd, show } = setup(context);
  const source = repo("display-repo");
  tp(["new", "display", "--repo", source]);
  const thread = json([...startArgs("display", source, "shown"), "--frontend", "tern"], { input: "Fixture task." });
  await eventually(() => show("display", thread.id).live.state === "idle");
  assert.match(fail(["thread", "focus", "display", thread.id, "--frontend", "cli"]).stderr,
    /frontend cli does not support focus; it supports board, snapshot, context/);
  assert.equal(tp(["thread", "focus", "display", thread.id, "--frontend", "tern"]), `Tern block ${thread.view.block}`);
  assert.deepEqual(ternd.read().focused, [thread.view.block]);
  // A CLI-only launch has no view to focus.
  const plain = json([...startArgs("display", source, "plain", "Plain"), "--frontend", "cli"], { input: "Fixture task." });
  assert.match(fail(["thread", "focus", "display", plain.id]).stderr, /no Tern view shows this launch; run tp thread attach --frontend tern/);
  // The compatible dashboard shows where each thread is shown.
  const board = json(["dashboard", "display"]).project;
  assert.equal(board.threads.find(({ id }) => id === thread.id).block, thread.view.block);
  assert.equal(board.threads.find(({ id }) => id === plain.id).block, undefined);
  // dashboard install talks to the Tern instance the frontend registered, not the caller's default.
  const config = join(root, "config.json");
  const ternConfig = join(temp, "tern-config");
  writeJson(config, { ...readJson(config, {}), frontends: { tern: { adapter: "tern", config_dir: ternConfig } } });
  tp(["dashboard", "install"], { env: { TERN_CONFIG_DIR: join(temp, "elsewhere") } });
  assert.equal(readJson(join(ternConfig, "plugin-data", "tp-dashboard", "tp.json")).root, root);
  // Resolving the thread closes its view along with the launch.
  tp(["thread", "resolve", "display", thread.id]);
  assert.equal(ternd.read().panes.some(({ pane }) => pane === thread.view.block), false);
});
