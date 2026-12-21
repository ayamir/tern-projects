// #7: a Tern frontend attaches a native view to an independent launch instead of owning it.
// The Tern daemon is a stand-in that records panes; the view's ACP agent (bin/acp-attach.ts) is
// started from the settings Tern would use and driven as Tern's ACP client. Closing the view or
// quitting Tern never ends the Worker: the CLI observes and answers it, and a new view continues
// the same launch. The real Tern run of this flow is test/real-tern-attach.test.ts.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { readEvents } from "../orchestrator/acp-client.ts";
import * as interactions from "../orchestrator/interactions.ts";
import { defaultConfigDir, endpointKey } from "../orchestrator/frontends/tern-host.ts";
import { readJson, sha256, writeJson } from "../orchestrator/lib.ts";
import { withLifecycleLock } from "../orchestrator/lifecycle-lock.ts";
import { commands } from "../paseo-plugin/server/commands.ts";
import { mockHerdr } from "./fixtures/herdr.ts";
import { fakeTern, openView } from "./fixtures/tern.ts";
import { mockPaseo, terminalProcess } from "./fixtures/paseo.ts";
import { base, eventually, fixture, startArgs } from "./fixtures/runs.ts";
import type { AcpMessage, PromptBlock, PromptParams, SessionResult, SessionUpdate, TurnResult } from "../orchestrator/acp-client.ts";
import type { FrontendListing } from "../orchestrator/frontends.ts";
import type { ViewRef } from "../orchestrator/frontends/contract.ts";
import type { ProjectState } from "../orchestrator/project.ts";
import type { Delivery } from "../orchestrator/prompt-queue.ts";
import type { ViewRecord } from "../orchestrator/tern.ts";
import type { ThreadRecord } from "../orchestrator/types.ts";
import type { TerminalSnapshot } from "../orchestrator/frontends/terminal-view.ts";

function setup(context: TestContext) {
  const env = fixture(context);
  const ternd = fakeTern(env);
  const waiting = { env: { TP_CODEX_ACP: join(env.tools, "acp-wait") } };
  const show = (slug: string, id: string) => env.json(["thread", "show", slug, id]);
  const tern = (...args: string[]) => assert.equal(spawnSync(join(env.tools, "tern"), args).status, 0, args.join(" "));
  return { ...env, ternd, tern, waiting, show };
}

const image = { type: "image", mimeType: "image/png", data: "aW1hZ2U=", _meta: { fixture: true } };

test("#7 A2/A3: a Tern view attaches to an independent launch; closing it or quitting Tern leaves the Worker to the CLI, and a new view continues the same launch", async (context) => {
  const { root, tp, json, fail, repo, runDirs, ternd, waiting, show } = setup(context);
  const chipos = repo("chipos-repo"), other = repo("other-repo");
  tp(["new", "chipos", "--repo", chipos]);
  tp(["new", "other", "--repo", other]);
  const frontends = json<FrontendListing[]>(["frontend", "list"]);
  assert.equal(frontends.find(({ id }) => id === "tern")!.available, true);

  // Explicit Tern: the coordinator and a Worker run as independent launches, each shown in a view.
  const opened = json(["open", "chipos", "--frontend", "tern", "--no-ticker"]);
  assert.equal(opened.frontend, "tern");
  assert.equal(opened.view.launchId, opened.coordinator.launchId);
  const thread = json([...startArgs("chipos", chipos, "first"), "--frontend", "tern"], { input: "Fixture task.", ...waiting });
  assert.equal(thread.launch.ui, "run");
  assert.equal(thread.launch.confirmed, true);
  const launchId = thread.launch.id;
  assert.equal(thread.view.launchId, launchId);
  const pane = ternd.read().panes.find(({ pane: block }) => block === thread.view.block)!;
  assert.ok(pane.args.includes(`tp-launch-${launchId}`));
  assert.ok(pane.args.includes("acp"));
  assert.equal(ternd.read().names![thread.view.block], "t-0001");
  await eventually(() => show("chipos", "t-0001").live.state === "blocked");
  assert.equal(show("chipos", "t-0001").live.block, thread.view.block);
  const { pid, session } = show("chipos", "t-0001").live;

  // The native view replays the launch and shows its pending approval.
  const view = openView(context, root, "chipos", launchId);
  assert.equal(((await view.load(session)).result as SessionResult).sessionId, session);
  assert.deepEqual(view.initialized!.agentCapabilities?.promptCapabilities, {});
  view.send({ id: 9, method: "session/prompt", params: { sessionId: session, prompt: [image] } });
  assert.match((await view.reply(9)).error!.message!, /does not support ACP prompt blocks of type image/);
  assert.ok(view.text().some((line) => /^user_message_chunk:Read ".*brief\.md" and perform the task/.test(line)));
  const [asked] = await eventually(() => view.requests("session/request_permission").length && view.requests("session/request_permission")) as AcpMessage[];
  assert.match(asked.id as string, /^tp-interaction-/);
  // Dismissing it natively only hides it in that view; it still waits for an answer.
  view.send({ id: asked.id, error: { code: -32800, message: "Request cancelled" } });
  view.send({ id: asked.id, result: { outcome: { outcome: "cancelled" } } });
  await sleep(500);
  assert.equal(show("chipos", "t-0001").live.interactions[0].state, "pending");

  // Closing the pane (Tern closes the agent's input) and quitting Tern only end the view.
  const block = thread.view.block;
  view.close();
  assert.equal((await view.closed)[0], 0);
  const registered = json<ViewRef[]>(["view", "list", "chipos"]);
  assert.deepEqual(registered.map(({ target }) => target.owner), [{ kind: "coordinator" }, { kind: "thread", id: thread.id }]);
  const closed = json<ViewRef[]>(["view", "close", "chipos", thread.id, "--frontend", "tern"]);
  assert.deepEqual(closed, registered.slice(1));
  assert.deepEqual(json(["view", "list", "chipos", thread.id]), []);
  assert.equal(ternd.read().panes.some(({ pane }) => pane === block), false);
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
  assert.equal(((await again.reply(3)).result as TurnResult).stopReason, "end_turn");
  assert.ok(again.text().includes("agent_message_chunk:Question answered"));
  assert.equal(again.text().filter((line) => line === "user_message_chunk:Summary").length, 0, "native input is not echoed back");
  const records = json<Delivery[]>(["thread", "delivery", "chipos", "t-0001"]);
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
  const interaction = (asked[0].id as string).slice("tp-interaction-".length);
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
    await eventually(() => view.requests("$/cancel_request").some(({ params }) => (params as { requestId?: unknown }).requestId === asked[index].id));
  }
  views[1].send({ id: asked[1].id, result: { outcome: { outcome: "selected", optionId: won === "allow" ? "reject" : "allow" } } });
  await sleep(500);
  const settled = json(["interaction", "show", "race", interaction]);
  assert.deepEqual([settled.state, settled.decision.option], ["answered", won]);
  // The agent received that one decision only.
  assert.match(show("race", thread.id).report, won === "allow" ? /Approved in fixture/ : /Denied in fixture/);
});

test("CLI, native Tern and the Paseo dashboard commit at most one of three conflicting answers", async (context) => {
  const { root, tp, json, background, repo, show } = setup(context);
  const host = await mockPaseo(context);
  const source = repo("three-frontends-repo"), project = "three-frontends";
  tp(["new", project, "--repo", source]);
  tp(["frontend", "add", "paseo", "--adapter", "paseo", "--settings", JSON.stringify({ url: host.url })]);
  const thread = json<ThreadRecord>([...startArgs(project, source, "form"), "--frontend", "tern"], { input: "Fixture task." });
  const launchId = thread.launch!.id;
  await eventually(() => show(project, thread.id).live.state === "idle");
  const native = openView(context, root, project, launchId);
  await native.load(show(project, thread.id).live.session);
  const attached = await background(["thread", "attach", project, thread.id, "--frontend", "paseo", "--json"]);
  assert.equal(attached.status, 0, attached.stderr);
  assert.equal(JSON.parse(attached.stdout).view.target.launchId, launchId);
  const plugin = commands({ node: process.execPath, tp: join(import.meta.dirname, "..", "bin", "tp.ts"), root, frontend: "paseo" });
  const target = { project, owner: thread.id, launchId };
  await plugin.prompt(target, "ask structured");
  const asked = await eventually(() => native.requests("elicitation/create")[0]);
  const id = String(asked.id).slice("tp-interaction-".length);
  const cliFrame = json<TerminalSnapshot>(["view", "snapshot", project, thread.id]);
  const paseoFrame = await plugin.snapshot(target) as TerminalSnapshot;
  assert.equal(cliFrame.launchId, launchId);
  assert.equal(paseoFrame.launchId, launchId);
  assert.equal(cliFrame.interactions[0].id, id);
  assert.equal(paseoFrame.interactions[0].id, id);

  const submit = withLifecycleLock({ root: join(root, project, ".state") }, async () => {
    const cli = background(["interaction", "answer", project, id, "--launch-id", launchId, "--option", "decline", "--json"]);
    const paseo = plugin.answer({ ...target, id, kind: "text", value: "json" }).then(() => "", (error: Error) => error.message);
    native.send({ id: asked.id, result: { action: "accept", content: { format: "yaml" } } });
    // Let the three connections reach the project lock before any can decide.
    await sleep(150);
    return { cli, paseo };
  }, ".project.lock");
  const { cli, paseo } = await submit;
  const results = await Promise.all([cli, paseo]);
  await eventually(() => json<TerminalSnapshot>(["view", "snapshot", project, thread.id]).state === "idle");
  const decision = json<interactions.Interaction>(["interaction", "show", project, id]);
  assert.equal(decision.state, "answered");
  const won = decision.decision?.content?.format ?? decision.decision?.action;
  assert.ok(won === "json" || won === "yaml" || won === "decline");
  if (won === "decline") assert.equal(results[0].status, 0);
  else assert.match(results[0].stderr, /already answered/);
  if (won === "json") assert.equal(results[1], "");
  else assert.match(results[1], /already answered/);
  if (won !== "yaml") await eventually(() => /already answered/.test(native.errors()));
  const delivered = json<{ events: { direction: string; message: AcpMessage }[] }>(["thread", "events", project, thread.id]).events
    .filter(({ direction, message }) => direction === "out" && /^elicit-/.test(String(message.id)) && message.result);
  assert.equal(delivered.length, 1);
  const result = delivered[0].message.result as { action: string; content?: { format?: string } };
  assert.equal(result.content?.format ?? result.action, won);
});

test("CLI, native Tern and the Herdr TUI share one atomic approval and a nudge leaves other panes alone", async (context) => {
  const s = setup(context);
  const { root, tp, json, background, repo, show, ternd, tern } = s;
  const host = await mockHerdr(context, s);
  const source = repo("herdr-tern-repo"), project = "three-views";
  tp(["new", project, "--repo", source]);
  tp(["set", project, "nudge", "true"]);
  const opened = json<{ coordinator: { launchId: string } }>(["open", project, "--frontend", "cli", "--no-ticker"]);
  tp(["frontend", "add", "herdr", "--adapter", "herdr", "--settings", JSON.stringify({ socket: host.socket })]);
  const thread = json<ThreadRecord>([...startArgs(project, source, "permission"), "--frontend", "tern"], { input: "Fixture task." });
  const launch = thread.launch!.id;
  await eventually(() => show(project, thread.id).live.state === "idle");
  const native = openView(context, root, project, launch);
  await native.load(show(project, thread.id).live.session);
  const receipt = await background(["thread", "attach", project, thread.id, "--frontend", "herdr", "--json"]);
  assert.equal(receipt.status, 0, receipt.stderr);
  const { view } = JSON.parse(receipt.stdout) as { view: ViewRef };
  assert.equal(view.target.launchId, launch);
  const app = terminalProcess(context, process.execPath, [join(base, "herdr-plugin", "index.ts"), "view"], {
    ...s.env, ...host.panes.get(view.locator.pane)!.env, HERDR_SOCKET_PATH: host.socket,
  });
  tp(["thread", "prompt", project, thread.id, "--launch-id", launch, "--text", "race for permission"]);
  const asked = await eventually(() => native.requests("session/request_permission")[0]);
  const request = String(asked.id).slice("tp-interaction-".length);
  await eventually(() => app.output().includes(request));
  const cli = await withLifecycleLock({ root: join(root, project, ".state") }, async () => {
    const answer = background(["interaction", "answer", project, request, "--launch-id", launch, "--option", "reject", "--json"]);
    native.send({ id: asked.id, result: { outcome: { outcome: "selected", optionId: "allow" } } });
    app.send(`/answer ${request} reject-always`);
    await sleep(150);
    return { answer };
  }, ".project.lock");
  const cliReply = await cli.answer;
  const decision = await eventually(() => {
    const item = json<interactions.Interaction>(["interaction", "show", project, request]);
    return item.state === "answered" && item;
  });
  const won = decision.decision?.option;
  assert.ok(won === "allow" || won === "reject" || won === "reject-always");
  if (won === "reject") assert.equal(cliReply.status, 0);
  else assert.match(cliReply.stderr, /already answered/);
  if (won === "reject-always") await eventually(() => /Interaction (decided|answered)/.test(app.output()));
  else await eventually(() => /already answered|no longer pending/.test(app.output()));
  const events = json<{ events: { direction: string; message: AcpMessage }[] }>(["thread", "events", project, thread.id, "--frontend", "cli"]);
  const delivered = events.events.filter(({ direction, message }) => direction === "out" && /^permission-/.test(String(message.id)) && message.result);
  assert.equal(delivered.length, 1);
  assert.equal((delivered[0].message.result as { outcome: { optionId: string } }).outcome.optionId, won);

  const other = host.unrelated(source);
  const draft = { ...other, terminal_title: "OMP · half-typed draft" };
  host.panes.set(other.pane_id, draft);
  tern("new", "fixture", "unrelated", "draft in another pane");
  const ternPanes = ternd.read().panes, herdrPanes = structuredClone([...host.panes]), hostCalls = host.calls.length;
  tp(["report", "--thread", `${project}/${thread.id}`, "--percent", "100", "--activity", "Done"]);
  tp(["ticker", "tick", project]);
  const sent = join(root, project, ".state", "runs", opened.coordinator.launchId, "sent");
  const nudge = await eventually(() => existsSync(sent) && readdirSync(sent).map((name) => readJson<Delivery>(join(sent, name)))
    .find((item) => item?.key.startsWith("inbox:") && item.completed));
  assert.match(nudge.text, new RegExp(`\\[tp inbox\\] ${thread.id} completed`));
  assert.deepEqual(ternd.read().panes, ternPanes);
  assert.deepEqual([...host.panes], herdrPanes);
  assert.equal(host.calls.length, hostCalls);
  app.send("/quit");
  await app.closed;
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
  const board = json<{ project: { threads: { id: string; block?: number }[] } }>(["dashboard", "display"]).project;
  assert.equal(board.threads.find(({ id }) => id === thread.id)!.block, thread.view.block);
  assert.equal(board.threads.find(({ id }) => id === plain.id)!.block, undefined);
  // dashboard install talks to the Tern instance the frontend registered, not the caller's default.
  const config = join(root, "config.json");
  const ternConfig = join(temp, "tern-config");
  writeJson(config, { ...readJson(config, {}), frontends: { tern: { adapter: "tern", config_dir: ternConfig } } });
  tp(["dashboard", "install"], { env: { TERN_CONFIG_DIR: join(temp, "elsewhere") } });
  assert.equal(readJson<{ root: string }>(join(ternConfig, "plugin-data", "tp-dashboard", "tp.json"))!.root, root);
  // Resolving the thread closes its view along with the launch.
  tp(["thread", "resolve", "display", thread.id]);
  assert.equal(ternd.read().panes.some(({ pane }) => pane === thread.view.block), false);
});

const ATTACH = join(import.meta.dirname, "..", "bin", "acp-attach.ts");

test("#7 M1: concurrent attaches of one launch to one Tern converge on a single pane", async (context) => {
  const { tp, json, background, repo, ternd, show } = setup(context);
  const source = repo("m1-repo");
  tp(["new", "m1", "--repo", source]);
  const thread = json([...startArgs("m1", source, "m1"), "--frontend", "cli"], { input: "Fixture task." });
  await eventually(() => show("m1", thread.id).live.state === "idle");
  const attaches = await Promise.all(Array.from({ length: 4 }, () => background(["thread", "attach", "m1", thread.id, "--frontend", "tern", "--json"])));
  for (const { status, stderr } of attaches) assert.equal(status, 0, stderr);
  const blocks = attaches.map(({ stdout }) => JSON.parse(stdout).view.block);
  assert.equal(new Set(blocks).size, 1, `one block for every attach: ${blocks}`);
  const marker = `tp-launch-${thread.launch.id}`;
  assert.equal(ternd.read().panes.filter(({ args }) => args.includes(marker)).length, 1);
  // A later attach reuses it; nothing is ambiguous.
  const again = json(["thread", "attach", "m1", thread.id, "--frontend", "tern"]);
  assert.deepEqual([again.view.block, again.view.reused], [blocks[0], true]);
  assert.equal(json(["thread", "show", "m1", thread.id]).live.block, blocks[0]);
  // The same holds for the coordinator.
  const coordinators = await Promise.all(Array.from({ length: 3 }, () => background(["open", "m1", "--frontend", "tern", "--no-ticker", "--json"])));
  for (const { status, stderr } of coordinators) assert.equal(status, 0, stderr);
  const coordinatorBlocks = coordinators.map(({ stdout }) => JSON.parse(stdout).view.block);
  assert.equal(new Set(coordinatorBlocks).size, 1, `${coordinatorBlocks}`);
});

function userBlocks(view: ReturnType<typeof openView>) {
  return view.requests("session/update").flatMap(({ params }) => {
    const update = (params as SessionUpdate).update;
    return update?.sessionUpdate === "user_message_chunk" && update.content ? [update.content] : [];
  });
}

test("Tern forwards image-only and mixed ACP prompts and replays their original blocks once after reconnect", async (context) => {
  const { root, tp, json, repo, show, adapter } = setup(context);
  const source = repo("images-repo");
  tp(["new", "images", "--repo", source]);
  const capabilities = { image: true, audio: true, embeddedContext: true };
  const thread = json([...startArgs("images", source, "images"), "--role", "triager", "--frontend", "tern"], {
    input: "Fixture task.", env: adapter("codex", { TP_FIXTURE_PROMPT_CAPABILITIES: JSON.stringify(capabilities) }),
  });
  const { session } = await eventually(() => { const { live } = show("images", thread.id); return live.state === "idle" && live; });
  const view = openView(context, root, "images", thread.launch.id);
  await view.load(session);
  const inputs: PromptBlock[][] = [
    [image],
    [{ type: "text", text: " Describe " }, { ...image, uri: "file:///fixture.png" }, { type: "text", text: " this " },
      { type: "audio", data: "YXVkaW8=", mimeType: "audio/wav" },
      { type: "resource_link", name: "Fixture", uri: "file:///fixture.txt" },
      { type: "resource", resource: { text: "Reference", uri: "file:///fixture.txt" } }],
  ];
  const before = userBlocks(view);
  for (const [index, prompt] of inputs.entries()) {
    const id = index + 3;
    view.send({ id, method: "session/prompt", params: { sessionId: session, prompt } });
    assert.deepEqual((await view.reply(id)).result, { stopReason: "end_turn" });
    await eventually(() => view.text().includes(`agent_message_chunk:Fixture received: ${prompt.map(({ type }) => type).join(", ")}`));
  }
  assert.deepEqual(view.initialized!.agentCapabilities?.promptCapabilities, capabilities);
  assert.deepEqual(userBlocks(view), before, "the originating view already has this input");
  const receipts = json<Delivery[]>(["thread", "delivery", "images", thread.id]).slice(1);
  assert.deepEqual(receipts.map(({ text, state, completed }) => [text, state, completed?.stopReason]), [
    ["", "accepted", "end_turn"], ["Describe \n this", "accepted", "end_turn"],
  ]);
  view.close();
  const reattached = openView(context, root, "images", thread.launch.id);
  await reattached.load(session);
  assert.deepEqual(userBlocks(reattached), [...before, ...inputs.flat()], "all ACP fields and block order survive replay");
});

test("Tern also sends image-only prompts to the coordinator and dispatcher", async (context) => {
  const { root, tp, json, adapter } = setup(context);
  const slug = "image-owners";
  tp(["new", slug, "--coordinator-profile", "claude"]);
  const claudeCaps = { image: true, embeddedContext: true };
  const agyCaps = { image: true, audio: true, embeddedContext: true };
  const coordinator = json(["open", slug, "--frontend", "tern", "--no-ticker"], {
    env: adapter("claude", { TP_FIXTURE_PROMPT_CAPABILITIES: JSON.stringify(claudeCaps) }),
  });
  const dispatcher = json(["dispatcher", "start", slug, "--profile", "antigravity"], {
    env: adapter("antigravity", { TP_FIXTURE_PROMPT_CAPABILITIES: JSON.stringify(agyCaps) }),
  });
  tp(["dispatcher", "attach", slug, "--frontend", "tern"]);
  for (const [launchId, capabilities] of [[coordinator.coordinator.launchId, claudeCaps], [dispatcher.launch.id, agyCaps]] as const) {
    const location = join(root, slug, ".state", "runs", launchId);
    const session = await eventually(() => readJson<{ session?: string }>(join(location, "runtime.json"))?.session);
    const view = openView(context, root, slug, launchId);
    await view.load(session);
    assert.deepEqual(view.initialized!.agentCapabilities?.promptCapabilities, capabilities);
    view.send({ id: 3, method: "session/prompt", params: { sessionId: session, prompt: [image] } });
    assert.deepEqual((await view.reply(3)).result, { stopReason: "end_turn" });
    await eventually(() => view.text().includes("agent_message_chunk:Fixture received: image"));
  }
});

test("Tern retains a complete image event and its capability after transcript rotation", async (context) => {
  const { root, tp, json, repo, show, adapter } = setup(context);
  const source = repo("large-image-repo");
  tp(["new", "large-image", "--repo", source]);
  const limit = 4096;
  const thread = json([...startArgs("large-image", source, "large-image"), "--frontend", "tern"], {
    input: "Fixture task.", env: { ...adapter("codex", { TP_FIXTURE_PROMPT_CAPABILITIES: '{"image":true}' }), TP_EVENTS_LIMIT: String(limit) },
  });
  const { session } = await eventually(() => { const { live } = show("large-image", thread.id); return live.state === "idle" && live; });
  const view = openView(context, root, "large-image", thread.launch.id);
  await view.load(session);
  const largeImage = { ...image, data: Buffer.alloc(192 * 1024).toString("base64") };
  const transcript = join(root, "large-image", ".state", "runs", thread.launch.id, "events.jsonl");
  for (const id of [3, 4]) {
    view.send({ id, method: "session/prompt", params: { sessionId: session, prompt: [largeImage] } });
    assert.deepEqual((await view.reply(id)).result, { stopReason: "end_turn" });
  }
  const events = readEvents(transcript);
  assert.ok(events[0].seq > 1, "large frames rotate the history");
  assert.equal(events.filter(({ message }) => message.method === "session/prompt").length, 1);
  assert.ok(statSync(transcript).size < largeImage.data.length + 2 * limit);
  const reattached = openView(context, root, "large-image", thread.launch.id);
  await reattached.load(session);
  assert.deepEqual(reattached.initialized!.agentCapabilities?.promptCapabilities, { image: true });
  assert.deepEqual(userBlocks(reattached), [largeImage]);
});

test("#7 M2: native steering during an active turn reaches the same turn through the launch's queue", async (context) => {
  const { root, tp, json, repo, show, adapter } = setup(context);
  const source = repo("m2-repo");
  tp(["new", "m2", "--repo", source]);
  const thread = json([...startArgs("m2", source, "m2"), "--frontend", "tern"], {
    input: "Fixture task.", env: adapter("codex", { TP_FIXTURE_PROMPT_CAPABILITIES: '{"image":true}' }),
  });
  await eventually(() => show("m2", thread.id).live.state === "idle");
  const { session } = show("m2", thread.id).live;
  const view = openView(context, root, "m2", thread.launch.id);
  await view.load(session);
  // The view advertises steering because the runner can steer this agent.
  assert.deepEqual(view.initialized!._meta, { steering: { supported: true } });
  const steering = (id: number, prompt: PromptBlock[]) => view.send({ id, method: "_session/steering", params: { sessionId: session, prompt, _meta: { steering: { idleBehavior: "promptRequired" } } } });
  // Without an active turn the frontend is told to prompt instead; nothing is queued.
  steering(10, [image]);
  assert.deepEqual((await view.reply(10)).result, { outcome: "promptRequired", reason: "noRunningTurn" });
  // A native prompt starts a turn that stays open.
  view.send({ id: 3, method: "session/prompt", params: { sessionId: session, prompt: [{ type: "text", text: "hold for steering" }] } });
  const { turn } = await eventually(() => { const live = show("m2", thread.id).live; return live.state === "working" && live.turn && live; });
  // A second native input while it runs is injected into that same turn.
  steering(4, [image]);
  assert.deepEqual((await view.reply(4)).result, { outcome: "injected" });
  assert.equal(view.frames.some((frame) => frame.id === 3), false, "the original turn is still active");
  assert.equal(show("m2", thread.id).live.turn, turn);
  const steered = json<Delivery[]>(["thread", "delivery", "m2", thread.id]).find(({ steer }) => steer)!;
  assert.equal(steered.text, "");
  assert.equal(steered.state, "accepted");
  assert.equal(steered.completed, undefined);
  // A steer the agent declines because its turn just ended goes out as the next prompt; the
  // original turn completes normally.
  const fallback = [{ type: "text", text: "steer as turn ends" }, image];
  steering(5, fallback);
  assert.equal(((await view.reply(3)).result as TurnResult).stopReason, "end_turn");
  assert.deepEqual((await view.reply(5)).result, { outcome: "startedNewTurn" });
  await eventually(() => show("m2", thread.id).live.state === "idle");
  assert.deepEqual(userBlocks(view).filter(({ type }) => type === "image"), [], "native input is not echoed back");
  const records = json<Delivery[]>(["thread", "delivery", "m2", thread.id]);
  assert.equal(records.find(({ key }) => key === steered.key)?.completed?.stopReason, "end_turn");
  assert.equal(records.find(({ text }) => text === "steer as turn ends")?.completed?.stopReason, "end_turn");
  const events = readEvents(join(root, "m2", ".state", "runs", thread.launch.id, "events.jsonl"));
  const steers = events.filter(({ direction, message }) => direction === "out" && message.method === "_session/steering");
  assert.deepEqual(steers.map(({ message }) => (message.params as PromptParams).prompt), [[image], fallback]);
  assert.deepEqual((events.findLast(({ direction, message }) => direction === "out" && message.method === "session/prompt")!.message.params as PromptParams).prompt, fallback);
  const reattached = openView(context, root, "m2", thread.launch.id);
  await reattached.load(session);
  assert.deepEqual(userBlocks(reattached).filter(({ type }) => type === "image"), [image, image], "one replay per delivery, even when a steer became a new prompt");
});

test("#7 M3: the view follows a transcript that retention replaced with a file of the same length, and reports dropped events", async (context) => {
  const temp = mkdtempSync(join(tmpdir(), "tp-m3-"));
  context.after(() => rmSync(temp, { recursive: true, force: true }));
  const id = "00000000-0000-4000-8000-000000000003";
  const location = join(temp, "projects", "m3", ".state", "runs", id);
  mkdirSync(location, { recursive: true });
  writeJson(join(location, "launch.json"), { id, executor: "run" });
  writeJson(join(location, "runtime.json"), { session: "s-m3", state: "idle" });
  const line = (seq: number) => `${JSON.stringify({ seq, direction: "in", message: { method: "session/update", params: { sessionId: "s-m3", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `event ${String(seq).padStart(2, "0")}` } } } } })}\n`;
  const transcript = join(location, "events.jsonl");
  // Retention writes the newer half to a new file and renames it over the transcript.
  const rotate = (seqs: number[]) => {
    writeFileSync(`${transcript}.tmp`, seqs.map(line).join(""));
    renameSync(`${transcript}.tmp`, transcript);
  };
  const initialize = `${JSON.stringify({ seq: 1, direction: "in", message: { id: "initialize",
    result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } },
  } })}\n`;
  // An older runner logged initialize but only knows how to deliver text.
  writeFileSync(transcript, initialize);
  const child = spawn(process.execPath, [ATTACH, join(location, "launch.json"), `tp-launch-${id}`], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, TP_ATTACH_POLL_MS: "50" } });
  const frames: AcpMessage[] = [];
  createInterface({ input: child.stdout }).on("line", (text) => frames.push(JSON.parse(text)));
  const closed = once(child, "close");
  context.after(async () => { child.stdin.end(); await closed; });
  const send = (frame: AcpMessage) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
  const shown = () => frames.filter(({ method }) => method === "session/update").map(({ params }) => (params as SessionUpdate).update!.content!.text);
  send({ id: 1, method: "initialize", params: { protocolVersion: 1 } });
  assert.deepEqual((await eventually(() => frames.find(({ id }) => id === 1))).result, { protocolVersion: 1,
    agentCapabilities: { loadSession: true, promptCapabilities: {} }, authMethods: [] });
  rotate([1, 2, 3, 4]);
  send({ id: 2, method: "session/load", params: { sessionId: "s-m3", cwd: "/", mcpServers: [] } });
  await eventually(() => frames.some((frame) => frame.id === 2));
  assert.deepEqual(shown(), ["event 01", "event 02", "event 03", "event 04"]);
  // The replacement keeps 3 and 4 and adds 5 and 6: the same byte length as before.
  const before = statSync(transcript).size;
  rotate([3, 4, 5, 6]);
  assert.equal(statSync(transcript).size, before);
  await eventually(() => shown().includes("event 06"));
  assert.deepEqual(shown(), ["event 01", "event 02", "event 03", "event 04", "event 05", "event 06"]);
  // A longer replacement that already dropped events 7 and 8 names the reset boundary.
  rotate([9, 10, 11, 12, 13]);
  await eventually(() => shown().includes("event 13"));
  assert.deepEqual(shown().slice(6), [`\n[tp] Events 7-8 of launch ${id} are no longer retained; showing from event 9.\n`, "event 09", "event 10", "event 11", "event 12", "event 13"]);
});

test("#7 M4: attach and native input write through the project contract: a newer project format or a replaced launch refuses them", async (context) => {
  const { root, tp, json, exec, repo, waiting, show, runDirs } = setup(context);
  const source = repo("m4-repo");
  tp(["new", "m4", "--repo", source]);
  const projectFile = join(root, "m4", ".state", "project.json");
  const upgrade = (version: number) => writeJson(projectFile, { ...readJson<ProjectState>(projectFile), schemaVersion: version });
  const views = join(root, "m4", ".state", "views");

  // Already newer before attaching: no view settings or record is written, and the launch runs on.
  const plain = json([...startArgs("m4", source, "plain"), "--frontend", "cli"], { input: "Fixture task." });
  await eventually(() => show("m4", plain.id).live.state === "idle");
  const version = readJson<ProjectState>(projectFile)!.schemaVersion!;
  upgrade(version + 1);
  const refused = exec(["thread", "attach", "m4", plain.id, "--frontend", "tern", "--json"]);
  assert.notEqual(refused.status, 0);
  assert.match(JSON.parse(refused.stdout).viewError, new RegExp(`schemaVersion ${version + 1}`));
  assert.equal(existsSync(views), false, "no view files in a newer-format project");
  upgrade(version);

  // Upgraded after the view opened: native input, answers and cancels are refused and change nothing.
  const thread = json([...startArgs("m4", source, "blocked"), "--frontend", "tern"], { input: "Fixture task.", ...waiting });
  await eventually(() => show("m4", thread.id).live.state === "blocked");
  const { session, turn } = show("m4", thread.id).live;
  const view = openView(context, root, "m4", thread.launch.id);
  await view.load(session);
  const [asked] = await eventually(() => view.requests("session/request_permission").length && view.requests("session/request_permission")) as AcpMessage[];
  const location = join(root, "m4", ".state", "runs", thread.launch.id);
  const files = (folder: string) => existsSync(join(location, folder)) ? readdirSync(join(location, folder)) : [];
  const queued = files("queue").length + files("sent").length + files("claimed").length;
  upgrade(version + 1);
  view.send({ id: 3, method: "session/prompt", params: { sessionId: session, prompt: [{ type: "text", text: "Summary" }] } });
  assert.match((await view.reply(3)).error!.message!, new RegExp(`schemaVersion ${version + 1}`));
  view.send({ id: asked.id, result: { outcome: { outcome: "selected", optionId: "allow" } } });
  view.send({ method: "session/cancel", params: { sessionId: session } });
  await sleep(600);
  assert.equal(files("queue").length + files("sent").length + files("claimed").length, queued);
  const interaction = (asked.id as string).slice("tp-interaction-".length);
  assert.equal(interactions.read(location, interaction)!.state, "pending");
  assert.equal(existsSync(join(location, "interrupt.json")), false);
  assert.deepEqual([show("m4", thread.id).live.state, show("m4", thread.id).live.turn], ["blocked", turn]);

  // Back to this format, the same native answer is taken.
  upgrade(version);
  view.send({ id: asked.id, result: { outcome: { outcome: "selected", optionId: "allow" } } });
  await eventually(() => show("m4", thread.id).live.state === "idle");
  assert.match(show("m4", thread.id).report, /Approved in fixture/);

  // A view of a launch its thread no longer runs cannot send input to it.
  tp(["thread", "resolve", "m4", thread.id]);
  view.send({ id: 4, method: "session/prompt", params: { sessionId: session, prompt: [{ type: "text", text: "Summary" }] } });
  assert.match((await view.reply(4)).error!.message!, /resolved|ended|exited/);
  assert.equal(runDirs("m4").length, 2);
});

test("#7 M5: an explicit Tern frontend is used for probing, the pane, lookup, focus and restart, with one view record per endpoint", async (context) => {
  const { root, temp, tp, json, repo, ternd, show } = setup(context);
  const source = repo("m5-repo");
  tp(["new", "m5", "--repo", source]);
  const aa = join(temp, "tern-aa"), bb = join(temp, "tern-bb");
  mkdirSync(aa);
  mkdirSync(bb);
  const config = join(root, "config.json");
  writeJson(config, { ...readJson(config, {}), defaults: { frontend: "aa" }, frontends: { aa: { adapter: "tern", config_dir: aa }, bb: { adapter: "tern", config_dir: bb } } });
  const panes = (dir: string, launchId: string) => ternd.read(dir).panes.filter(({ args }) => args.includes(`tp-launch-${launchId}`));

  const thread = json([...startArgs("m5", source, "m5"), "--frontend", "bb"], { input: "Fixture task." });
  assert.equal(panes(aa, thread.launch.id).length, 0, "the preferred aa is not used");
  assert.equal(panes(bb, thread.launch.id).length, 1);
  assert.equal(thread.view.frontend, "bb");
  assert.equal(panes(bb, thread.launch.id)[0].pane, thread.view.block);
  await eventually(() => show("m5", thread.id).live.state === "idle");

  // The other endpoint gets its own pane and record; neither replaces the other.
  const inAa = json(["thread", "attach", "m5", thread.id, "--frontend", "aa"]).view;
  assert.equal(inAa.frontend, "aa");
  assert.equal(panes(aa, thread.launch.id).length, 1);
  assert.equal(json(["thread", "attach", "m5", thread.id, "--frontend", "bb"]).view.reused, true);
  assert.equal(readdirSync(join(root, "m5", ".state", "views", "tern", thread.launch.id)).length, 2);
  const views = () => json<ViewRef[]>(["view", "list", "m5", thread.id]);
  const aaView = views().find(({ frontendId }) => frontendId === "aa")!;

  // An older binding used this whole directory as its pane's configuration parent.
  const saved = join(root, "m5", ".state", "views", "tern", thread.launch.id);
  const oldDir = join(saved, sha256(`\0${aa}`).slice(0, 16));
  renameSync(join(saved, aaView.endpointKey), oldDir);
  const oldSettings = join(oldDir, "tern", "settings.json");
  const oldConfig = readFileSync(oldSettings);
  assert.ok(existsSync(join(oldDir, ".view.lock")));
  const alias = join(temp, "aa-link");
  symlinkSync(aa, alias);
  const settings = JSON.stringify({ socket: join(alias, "daemon.sock"), config_dir: join(temp, "other-plugin-config") });
  tp(["frontend", "add", "aa-link", "--adapter", "tern", "--settings", settings]);
  assert.deepEqual(json<ViewRef[]>(["view", "list", "m5", thread.id, "--frontend", "aa-link"]), [aaView]);
  const reused = json(["thread", "attach", "m5", thread.id, "--frontend", "aa-link"]).view;
  assert.deepEqual([reused.block, reused.reused], [inAa.block, true]);
  const registered = views();
  assert.equal(registered.length, 2);
  assert.equal(registered.find(({ frontendId }) => frontendId === "aa-link")?.endpointKey, aaView.endpointKey);
  assert.notEqual(registered.find(({ frontendId }) => frontendId === "bb")?.endpointKey, aaView.endpointKey);
  assert.equal(existsSync(join(oldDir, "view.json")), false);
  assert.ok(existsSync(join(oldDir, ".view.lock")));
  assert.deepEqual(readFileSync(oldSettings), oldConfig);
  assert.equal(panes(aa, thread.launch.id).length, 1);

  // Install dispatches to the selected frontend even though aa is preferred.
  tp(["dashboard", "install", "m5", "--frontend", "bb"]);
  const installed = readJson<{ root: string; quickProject: { dir: string } }>(join(bb, "plugin-data", "tp-dashboard", "tp.json"))!;
  assert.equal(installed.root, root);
  assert.equal(installed.quickProject.dir, join(root, "m5"));
  assert.equal(existsSync(join(aa, "plugin-data", "tp-dashboard", "tp.json")), false);
  // Observers read the preferred frontend's view; focus uses the requested one.
  assert.equal(show("m5", thread.id).live.block, inAa.block);
  tp(["thread", "focus", "m5", thread.id, "--frontend", "bb"]);
  assert.deepEqual([ternd.read(bb).focused, ternd.read(aa).focused], [[thread.view.block], []]);

  // restart shows the thread in the requested frontend too.
  const plain = json([...startArgs("m5", source, "plain", "Plain"), "--frontend", "cli"], { input: "Fixture task." });
  await eventually(() => show("m5", plain.id).live.state === "idle");
  const restarted = json(["thread", "restart", "m5", plain.id, "--frontend", "bb"]);
  assert.equal(restarted.view.frontend, "bb");
  assert.equal(panes(bb, restarted.launch.id).length, 1);
  assert.equal(panes(aa, restarted.launch.id).length, 0);

  // Resolving closes the views at both endpoints.
  tp(["thread", "resolve", "m5", thread.id]);
  assert.deepEqual([panes(aa, thread.launch.id).length, panes(bb, thread.launch.id).length], [0, 0]);
});

test("Tern resolves Linux XDG defaults and upgrades implicit endpoint keys without removing other files", async (context) => {
  assert.equal(defaultConfigDir("linux", "/home/user", "/local/config"), "/local/config/tern");
  assert.equal(defaultConfigDir("linux", "/home/user", ""), "/home/user/.config/tern");
  assert.equal(defaultConfigDir("linux", "/home/user", "relative"), "/home/user/.config/tern");
  assert.equal(defaultConfigDir("darwin", "/Users/user", "/local/config"), "/Users/user/Library/Application Support/Tern");
  const { root, repo, tp, json, show } = setup(context);
  const source = repo("implicit"), slug = "implicit";
  tp(["new", slug, "--repo", source]);
  const thread = json<ThreadRecord>([...startArgs(slug, source, "implicit"), "--frontend", "tern"], { input: "Fixture task." });
  await eventually(() => show(slug, thread.id).live.state === "idle");
  const saved = join(root, slug, ".state", "views", "tern", thread.launch!.id), current = endpointKey({ socket: "", configDir: "" });
  const old = join(saved, sha256("").slice(0, 16));
  mkdirSync(old);
  renameSync(join(saved, current, "view.json"), join(old, "view.json"));
  writeFileSync(join(old, "other-data"), "preserve");
  assert.equal(json<ViewRef[]>(["view", "list", slug, thread.id])[0].endpointKey, current);
  tp(["thread", "attach", slug, thread.id, "--frontend", "tern"]);
  assert.equal(existsSync(join(old, "view.json")), false);
  assert.equal(existsSync(join(old, "other-data")), true);
});

test("#7 S1: a view that cannot be opened reports the full command that retries it", async (context) => {
  const { root, tp, json, exec, repo, runDirs, ternd, show } = setup(context);
  const source = repo("s1-repo");
  tp(["new", "s1", "--repo", source]);
  ternd.failNew(true);
  const start = exec([...startArgs("s1", source, "s1"), "--frontend", "tern", "--json"], { input: "Fixture task." });
  assert.equal(start.status, 1, start.stderr);
  const thread = JSON.parse(start.stdout) as ThreadRecord & { viewError: string };
  await eventually(() => show("s1", thread.id).live.state === "idle");
  const pid = show("s1", thread.id).live.pid;
  const launcher = join(import.meta.dirname, "..", "bin", "tp");
  const retryThread = `retry with: '${launcher}' --root '${root}' thread attach s1 ${thread.id} --frontend tern`;
  assert.ok(thread.viewError.includes(retryThread));
  const attach = exec(["thread", "attach", "s1", thread.id, "--frontend", "tern"]);
  assert.notEqual(attach.status, 0);
  assert.ok(attach.stderr.includes(retryThread), attach.stderr);
  const open = exec(["open", "s1", "--frontend", "tern", "--no-ticker", "--json"]);
  assert.notEqual(open.status, 0);
  const { coordinator, viewError } = JSON.parse(open.stdout);
  assert.ok(viewError.includes(`retry with: '${launcher}' --root '${root}' open s1 --frontend tern`), viewError);
  assert.equal(show("s1", thread.id).live.pid, pid);
  await eventually(() => json(["board", "s1"]).coordinator.state === "idle");
  assert.deepEqual(runDirs("s1").sort(), [thread.launch!.id, coordinator.launchId].sort());
  // Running the printed command once Tern can open panes attaches the same launches.
  ternd.failNew(false);
  assert.equal(json(["thread", "attach", "s1", thread.id, "--frontend", "tern"]).view.launchId, thread.launch!.id);
  assert.equal(json(["open", "s1", "--frontend", "tern", "--no-ticker"]).view.launchId, coordinator.launchId);
});

test("#7 S2: a lost pane reply still records the one view; a split that stays open fails resolve, which a retry completes", async (context) => {
  const { tp, json, fail, repo, ternd, show, tern } = setup(context);
  const source = repo("s2-repo");
  tp(["new", "s2", "--repo", source]);
  ternd.dropReply();
  const thread = json([...startArgs("s2", source, "s2"), "--frontend", "tern"], { input: "Fixture task." });
  const marker = `tp-launch-${thread.launch.id}`;
  const [pane] = ternd.read().panes.filter(({ args }) => args.includes(marker));
  assert.equal(thread.view.block, pane.pane);
  assert.equal(ternd.read().panes.filter(({ args }) => args.includes(marker)).length, 1);
  assert.equal(json(["thread", "attach", "s2", thread.id, "--frontend", "tern"]).view.reused, true);
  await eventually(() => show("s2", thread.id).live.state === "idle");
  // Tern keeps the split open: resolve reports it and leaves the thread open.
  tern("split", String(thread.view.block));
  const split = ternd.read().panes.find(({ pane }) => pane !== thread.view.block)!.pane;
  ternd.keepBlock(split);
  assert.match(fail(["thread", "resolve", "s2", thread.id]).stderr, new RegExp(`Tern block ${split} is still open`));
  assert.equal(show("s2", thread.id).status, "open");
  ternd.keepBlock();
  assert.equal(json(["thread", "resolve", "s2", thread.id]).status, "resolved");
  assert.equal(ternd.read().panes.some(({ args }) => args.includes(marker)), false);
  assert.equal(ternd.read().panes.some(({ pane }) => pane === split), false);
});

test("attach rechecks a replaced launch and rolls back only its own confirmed creation", async (context) => {
  const { root, tp, json, background, repo, ternd, show } = setup(context);
  const source = repo("stale-attach-repo");
  tp(["new", "stale-attach", "--repo", source]);
  for (const other of [false, true]) {
    const thread = json([...startArgs("stale-attach", source, other ? "other" : "own"), "--frontend", "cli"], { input: "Fixture task." });
    await eventually(() => show("stale-attach", thread.id).live.state === "idle");
    ternd.holdNew();
    ternd.dropReply(other);
    const lock = join(root, "stale-attach", ".state", ".project.lock");
    const attach = background(["thread", "attach", "stale-attach", thread.id, "--frontend", "tern", "--json"], { env: { TP_FIXTURE_FREE_PROJECT_LOCK: lock } });
    let restarted;
    try {
      await eventually(ternd.waitingForNew);
      restarted = json(["thread", "restart", "stale-attach", thread.id, "--fresh", "--frontend", "cli"]);
    } finally {
      ternd.releaseNew();
    }
    assert.notEqual(restarted.launch.id, thread.launch.id);
    const result = await attach;
    assert.equal(result.status, 1, result.stderr);
    assert.match(JSON.parse(result.stdout).viewError, /no longer the current launch/);
    const previous = `tp-launch-${thread.launch.id}`;
    assert.equal(ternd.read().panes.some(({ args }) => args.includes(previous)), other);
    const dirs = join(root, "stale-attach", ".state", "views", "tern", thread.launch.id);
    assert.ok(readdirSync(dirs).every((key) => !existsSync(join(dirs, key, "view.json"))));
  }
});

test("manual resolve retries a view left at an offline endpoint after the thread was archived", async (context) => {
  const { tp, json, repo, ternd, show } = setup(context);
  const source = repo("offline-resolve-repo");
  tp(["new", "offline-resolve", "--repo", source]);
  const thread = json<ThreadRecord & { view: ViewRecord }>([...startArgs("offline-resolve", source, "resolve"), "--frontend", "tern"], { input: "Fixture task." });
  await eventually(() => show("offline-resolve", thread.id).live.state === "idle");
  const resolve = ["thread", "resolve", "offline-resolve", thread.id];
  ternd.quit();
  const resolved = json<ThreadRecord>(resolve);
  assert.equal(resolved.status, "resolved");
  assert.equal(resolved.resolved_reason, "manual");
  assert.ok(ternd.read().panes.some(({ pane }) => pane === thread.view.block));

  ternd.start();
  assert.equal(json<ThreadRecord>(resolve).archived_at, resolved.archived_at);
  assert.equal(ternd.read().panes.some(({ pane }) => pane === thread.view.block), false);
  tp(resolve);
  assert.deepEqual(ternd.read().closed, [thread.view.block]);
});
