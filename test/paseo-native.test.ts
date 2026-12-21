import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { endpointKey } from "../orchestrator/frontends/paseo-host.ts";
import { released, withLifecycleLock } from "../orchestrator/lifecycle-lock.ts";
import { readJson, writeJson } from "../orchestrator/lib.ts";
import { commands } from "../paseo-plugin/server/commands.ts";
import { openBridge, openPaseo, prompt } from "./fixtures/paseo-acp.ts";
import { mockPaseo, type Agent } from "./fixtures/paseo.ts";
import { base, eventually, fixture, startArgs, type BackgroundResult } from "./fixtures/runs.ts";
import type { AcpMessage, SessionResult } from "../orchestrator/acp-client.ts";
import type { FrontendListing } from "../orchestrator/frontends.ts";
import type { ViewRef } from "../orchestrator/frontends/contract.ts";
import type { Interaction } from "../orchestrator/interactions.ts";
import type { Delivery } from "../orchestrator/prompt-queue.ts";
import type { ThreadRow } from "../orchestrator/thread-records.ts";
import type { GrantStatus } from "../orchestrator/threads.ts";
import type { ThreadRecord } from "../orchestrator/types.ts";

const slug = "native-paseo";
const launchId = (thread: ThreadRecord) => thread.launch!.id;
const tp = join(base, "bin", "tp.ts");
const bridge = join(base, "bin", "acp-attach.ts");
const acpCommand = [process.execPath, bridge, "--paseo"] as const;
type Attached = ViewRef & { reused: boolean };
type Shown = ThreadRow & { grant_status: GrantStatus };

function parse<T>(result: BackgroundResult): T {
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return JSON.parse(result.stdout);
}

async function setup(context: TestContext, version: string) {
  const s = fixture(context), host = await mockPaseo(context), home = join(s.temp, "paseo");
  mkdirSync(home);
  s.env.PASEO_HOME = home;
  host.version = version;
  const publish = () => writeJson(join(home, "paseo.pid"), {
    listen: host.address, serverId: host.serverId, pid: process.pid, startedAt: String(host.instance),
  });
  publish();
  const repo = s.repo("repo");
  s.tp(["new", slug, "--repo", repo]);
  const register = (id: string, settings: object) => s.tp(["frontend", "add", id, "--adapter", "paseo", "--settings", JSON.stringify(settings)]);
  register("paseo", { url: host.url, native_chat: true });
  const install = () => s.background(["frontend", "install-native", "paseo"]);
  const probe = async () => parse<FrontendListing[]>(await s.background(["frontend", "list", "--json"])).find(({ id }) => id === "paseo")!;
  const start = (request = "run", env?: Record<string, string>) => s.json<ThreadRecord>(startArgs(slug, repo, request), { input: "Fixture task.", env });
  const show = (id: string) => s.json<Shown>(["thread", "show", slug, id, "--frontend", "cli"]);
  const state = (id: string, expected: string) => eventually(() => {
    const thread = show(id);
    const active = expected === "working" || expected === "blocked";
    return thread.live.state === expected && (!active || thread.live.turn) && thread;
  });
  const attach = (id: string, frontend = "paseo", extra: string[] = []) =>
    s.background(["view", "native", slug, id, "--frontend", frontend, "--json", ...extra]);
  const recordDir = (launchId: string) => join(s.root, slug, ".state", "views", "paseo", launchId, endpointKey(host.url));
  const events = (id: string) => s.json<{ events: { direction: string; message: AcpMessage }[] }>(["thread", "events", slug, id, "--frontend", "cli"]).events;
  const plugin = commands({ node: process.execPath, tp, root: s.root, frontend: "paseo" });
  return { s, host, repo, register, publish, install, probe, start, show, state, attach, recordDir, events, plugin };
}

test("only a historical native create confirmed absent by its daemon can be cleared explicitly", async (context) => {
  const { s, host, install, start, state, attach, recordDir } = await setup(context, "0.13.2");
  assert.equal((await install()).status, 0);
  const thread = start();
  await state(thread.id, "idle");
  host.beforeAgentCreate = async () => null;
  assert.match((await attach(thread.id)).stderr, /creation is unconfirmed/);
  const old = launchId(thread), dir = recordDir(old);
  const intent = join(dir, "agent-creation.json"), attempt = readJson<{ agentId: string; cwd: string }>(intent)!;
  const pointer = join(attempt.cwd, `.${attempt.agentId}.json`);
  const close = () => s.background(["view", "close", slug, thread.id, "--frontend", "paseo", "--launch-id", old, "--json"]);
  assert.match((await close()).stderr, /still unconfirmed/);
  const restarted = parse<ThreadRecord>(await s.background(["thread", "restart", slug, thread.id, "--fresh", "--frontend", "cli", "--json"]));
  assert.notEqual(launchId(restarted), old);
  assert.deepEqual(readJson(pointer), { dir });
  const { serverId } = host;
  host.serverId = "replacement";
  assert.match((await close()).stderr, /still unconfirmed/);
  assert.ok(existsSync(intent));
  host.serverId = serverId;
  const [cleared] = parse<Attached[]>(await close());
  assert.equal(cleared.viewId, attempt.agentId);
  assert.equal(existsSync(intent), false);
  assert.equal(existsSync(pointer), false);
  assert.deepEqual(host.archived, []);
});

test("historical native close reconciles an already archived agent after verifying its binding", async (context) => {
  const { s, host, install, start, state, attach, recordDir } = await setup(context, "0.13.2");
  assert.equal((await install()).status, 0);
  const thread = start();
  await state(thread.id, "idle");
  host.beforeAgentCreate = async (agent) => ({ ...agent, archivedAt: new Date().toISOString() });
  assert.match((await attach(thread.id)).stderr, /creation is unconfirmed/);
  const [agent] = host.agents.values();
  const old = launchId(thread), dir = recordDir(old), intent = join(dir, "agent-creation.json");
  const pointer = join(agent.cwd, `.${agent.id}.json`);
  const close = () => s.background(["view", "close", slug, thread.id, "--frontend", "paseo", "--launch-id", old, "--json"]);
  assert.match((await close()).stderr, /still unconfirmed/);
  parse<ThreadRecord>(await s.background(["thread", "restart", slug, thread.id, "--fresh", "--frontend", "cli", "--json"]));
  assert.ok(existsSync(intent));
  assert.deepEqual(readJson(pointer), { dir });
  host.agents.set(agent.id, { ...agent, labels: {} });
  assert.match((await close()).stderr, /still unconfirmed/);
  assert.ok(existsSync(intent));
  host.agents.set(agent.id, agent);
  const [cleared] = parse<Attached[]>(await close());
  assert.equal(cleared.viewId, agent.id);
  assert.equal(existsSync(intent), false);
  assert.equal(existsSync(pointer), false);
  assert.deepEqual(host.archived, []);
});

test("native rollback cannot delete receipts after the project format changes", { timeout: 90_000 }, async (context) => {
  const { s, host, install, start, show, state, attach, recordDir } = await setup(context, "0.13.2");
  assert.equal((await install()).status, 0);
  const thread = start();
  await state(thread.id, "idle");
  const creating = Promise.withResolvers<Agent>(), finish = Promise.withResolvers<void>();
  host.beforeAgentCreate = async (agent) => {
    creating.resolve(agent);
    await finish.promise;
    return agent;
  };
  const format = join(s.root, slug, ".state", "project.json"), original = readJson<object>(format)!;
  host.beforeArchive = async () => { writeJson(format, { ...original, schemaVersion: 100 }); };
  const attaching = attach(thread.id);
  const created = await creating.promise;
  const restarting = s.background(["thread", "restart", slug, thread.id, "--fresh", "--frontend", "cli", "--json"]);
  try {
    try { await eventually(() => show(thread.id).launch?.id !== launchId(thread), 45_000); }
    finally { finish.resolve(); }
    assert.match((await attaching).stderr, /no longer the current launch/);
    assert.deepEqual(host.archived, [created.id]);
    const dir = recordDir(launchId(thread));
    assert.ok(existsSync(join(dir, "agent-creation.json")));
    assert.deepEqual(readJson(join(created.cwd, `.${created.id}.json`)), { dir });
  } finally {
    writeJson(format, original);
    await restarting;
  }
});

for (const version of ["0.13.2", "0.16.2"]) {
  test(`Paseo ${version}: fixed native provider, launch binding and one view per endpoint`, { timeout: 45_000 }, async (context) => {
    const { s, host, register, install, probe, start, state, attach, recordDir } = await setup(context, version);
    const failSettings = (settings: object) => s.fail(["frontend", "add", "bad", "--adapter", "paseo", "--settings", JSON.stringify(settings)]).stderr;
    for (const settings of [{ command: ["/bin/sh"] }, { provider: "codex" }, { env: { TOKEN: "injected" } }, { password: "injected" }]) {
      assert.match(failSettings(settings), /not supported/);
    }
    assert.match(failSettings({ native_chat: "true" }), /must be a boolean/);
    assert.match(failSettings({ url: "http://user:password@localhost:6767" }), /without credentials/);
    assert.match((await probe()).nativeChatError!, /install-native/);
    const installed = await install();
    assert.equal(installed.status, 0, installed.stderr);
    assert.equal((await install()).status, 0);
    assert.equal(host.calls.filter((op) => op === "set_daemon_config_request").length, 1);
    const fixed = host.providers["tp-view-acp"] as Record<string, unknown>;
    assert.deepEqual(fixed, { extends: "acp", label: "TP View", command: acpCommand, enabled: true,
      options: { auto_accept: false }, paseoTools: { enabled: false } });
    for (const patch of [{ command: ["/bin/sh"] }, { env: { TOKEN: "injected" } }, { options: { auto_accept: true } }]) {
      host.providers["tp-view-acp"] = { ...fixed, ...patch };
      const rejected = await probe();
      assert.ok(!rejected.operations.includes("native-chat") && rejected.operations.includes("terminal-view"));
      assert.match(rejected.nativeChatError!, /fixed configuration/);
      assert.equal((await install()).status, 1);
    }
    host.providers["tp-view-acp"] = fixed;
    host.version = "0.15.1";
    assert.ok(!(await probe()).operations.includes("native-chat"));
    host.version = version;
    assert.deepEqual((await probe()).nativeChat, ["text", "history", "tool-updates"]);
    register("alias", { url: host.url.replace("127.0.0.1", "localhost"), native_chat: true });
    register("terminals", { url: host.url });

    const thread = start("run", s.adapter("codex", { TP_FIXTURE_PROMPT_CAPABILITIES: '{"image":true}' }));
    const { cwd } = await state(thread.id, "idle");
    assert.equal((await attach(thread.id, "terminals")).status, 1);
    assert.equal(host.agentCreates.length, 0);
    host.beforeAgentCreate = async (agent) => {
      await eventually(() => released(join(s.root, slug, ".state"), ".project.lock"), 2000);
      assert.notEqual(agent.cwd, cwd);
      assert.deepEqual(readJson(join(agent.cwd, `.${agent.id}.json`)), { dir: recordDir(launchId(thread)) });
      return agent;
    };
    const attached = (await Promise.all([attach(thread.id), attach(thread.id, "alias"), attach(thread.id), attach(thread.id, "alias")])).map(parse<Attached>);
    assert.equal(new Set(attached.map((view) => view.viewId)).size, 1);
    assert.equal(attached.filter((view) => !view.reused).length, 1);
    assert.equal(host.agentCreates.length, 1);
    const [view] = attached;
    const agent = host.agents.get(view.viewId)!;
    const terminal = parse<{ view: Attached }>(await s.background(["thread", "attach", slug, thread.id, "--frontend", "terminals", "--json"]));
    const binding = readJson<{ native: { agentId: string }; terminal: { id: string } }>(join(recordDir(launchId(thread)), "view.json"))!;
    assert.equal(binding.native.agentId, view.viewId);
    assert.equal(binding.terminal.id, terminal.view.viewId);

    const format = join(s.root, slug, ".state", "project.json"), original = readJson<object>(format)!;
    for (const [override, error] of [[{ PASEO_AGENT_ID: randomUUID() }, /binding path/],
      [{ PASEO_AGENT_ID: undefined, NO_BROWSER: undefined }, /host agent ID/]] as const) {
      const unbound = openPaseo(context, agent, s.env, override);
      assert.equal((await unbound.closed)[0], 2);
      assert.match(unbound.errors(), error);
    }
    writeJson(format, { ...original, schemaVersion: 100 });
    const upgraded = openPaseo(context, agent, s.env);
    assert.equal((await upgraded.closed)[0], 2);
    assert.match(upgraded.errors(), /schemaVersion 100/);
    writeJson(format, original);

    const native = openPaseo(context, agent, s.env);
    assert.deepEqual(await native.initialize(), { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: {} }, authMethods: [] });
    assert.match((await native.open("some-other-session")).error!.message!, /does not match/);
    const session = (await native.open(undefined, 3)).result as SessionResult;
    assert.equal(session.sessionId, `tp-launch-${launchId(thread)}`);
    native.send({ id: 5, method: "session/prompt", params: { sessionId: session.sessionId, prompt: [
      { type: "text", text: "must not queue" }, { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
    ] } });
    assert.match((await native.reply(5)).error!.message!, /only text input/);
    prompt(native, "wrong-session", 4, "must not queue");
    assert.equal((await native.reply(4)).error?.code, -32602);
    assert.equal((await attach(thread.id, "paseo", ["--launch-id", randomUUID()])).status, 1);

    const diagnostic = openPaseo(context, agent, s.env, { PASEO_AGENT_ID: undefined, NO_BROWSER: "true" });
    assert.deepEqual(await diagnostic.initialize(), { protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
    const probeSession = (await diagnostic.open()).result as SessionResult;
    prompt(diagnostic, probeSession.sessionId!, 3, "must not queue");
    assert.equal((await diagnostic.reply(3)).error?.code, -32601);
    assert.ok(!s.json<Delivery[]>(["thread", "delivery", slug, thread.id]).some(({ text }) => text === "must not queue"));
  });

  test(`Paseo ${version}: lost creation replies retry the same ID and only this call's confirmed agent is rolled back`, { timeout: 90_000 }, async (context) => {
    const { s, host, install, start, show, state, attach, recordDir } = await setup(context, version);
    assert.equal((await install()).status, 0);
    const lost = start("lost");
    await state(lost.id, "idle");
    const awaiting = Promise.withResolvers<Agent>(), late = Promise.withResolvers<void>();
    host.beforeAgentCreate = async (agent, peer) => {
      if (host.agentCreates.length === 1) {
        awaiting.resolve(agent);
        peer.terminate();
        await late.promise;
      }
      return agent;
    };
    try {
      const first = attach(lost.id);
      const unconfirmed = await awaiting.promise;
      assert.match((await first).stderr, /creation is unconfirmed/);
      const dir = recordDir(launchId(lost));
      assert.ok(existsSync(join(dir, "agent-creation.json")));
      const retry = parse<Attached>(await attach(lost.id));
      assert.equal(retry.viewId, unconfirmed.id);
      assert.equal(host.agentCreates.length, 2);
      assert.equal(host.agentCreates[0].idempotencyKey, host.agentCreates[1].idempotencyKey);
      assert.equal(host.agents.size, 1);
      assert.ok(!existsSync(join(dir, "agent-creation.json")));
      assert.ok(parse<Attached>(await attach(lost.id)).reused);
    } finally { late.resolve(); }

    const stale = start("stale");
    await state(stale.id, "idle");
    const received = Promise.withResolvers<Agent>(), release = Promise.withResolvers<void>();
    host.beforeAgentCreate = async (agent, peer) => {
      received.resolve(agent);
      await release.promise;
      // The success response is lost but the exact newly created agent can be reconciled.
      peer.terminate();
      return agent;
    };
    const attaching = attach(stale.id);
    const created = await received.promise;
    const unrelated = { ...created, id: randomUUID() };
    host.agents.set(unrelated.id, unrelated);
    const restarting = s.background(["thread", "restart", slug, stale.id, "--fresh", "--frontend", "cli", "--json"]);
    try { await eventually(() => show(stale.id).launch?.id !== launchId(stale), 45_000); }
    finally { release.resolve(); }
    assert.match((await attaching).stderr, /no longer the current launch/);
    parse<ThreadRecord>(await restarting);
    assert.deepEqual(host.archived, [created.id]);
    assert.equal(host.agents.get(unrelated.id)?.archivedAt, undefined);
    const old = openPaseo(context, created, s.env);
    assert.equal((await old.closed)[0], 2);
    assert.match(old.errors(), /binding/);
  });

  test(`Paseo ${version}: cancel from window close, archival and daemon restart is view-local in working and blocked`, { timeout: 65_000 }, async (context) => {
    const { s, host, repo, install, start, show, state, attach, events, plugin, publish } = await setup(context, version);
    assert.equal((await install()).status, 0);
    s.tp(["set", slug, "max_parallel_threads", "1"]);
    const thread = start(), id = thread.id, launch = { project: slug, owner: id, launchId: launchId(thread) };
    const { cwd } = await state(id, "idle");
    const sentinel = join(cwd, "untouched.txt");
    writeFileSync(sentinel, "A TP worktree file\n");
    const describe = () => {
      const { live, grant_status, launch, cwd } = show(id);
      const { dev, ino } = statSync(cwd);
      return { launch: launch?.id, state: live.state, pid: live.pid, turn: live.turn, grant: grant_status.effective?.fingerprint,
        interactions: (live.interactions as Interaction[] | undefined)?.map((request) => request.id), worktree: [cwd, dev, ino, readFileSync(sentinel, "utf8")],
        runs: s.runDirs(slug), cancels: events(id).filter(({ message }) => message.method === "session/cancel").length };
    };
    for (const phase of ["working", "blocked"]) {
      for (const action of ["window", "archive", "daemon"]) {
        const { viewId } = parse<Attached>(await attach(id));
        const native = openPaseo(context, host.agents.get(viewId)!, s.env);
        await native.initialize();
        const sessionId = ((await native.open()).result as SessionResult).sessionId!;
        prompt(native, sessionId, 3, phase === "working" ? "wait for interrupt" : "wait for permission");
        await state(id, phase);
        const before = describe();
        assert.ok(before.pid && before.turn && before.grant);
        const hostClose = async () => {
          native.send({ method: "session/cancel", params: { sessionId } });
          // Wait for the bridge to consume the cancel before disconnecting it.
          native.send({ id: 4, method: "session/cancel", params: { sessionId, intent: "stop", turnId: before.turn } });
          assert.equal((await native.reply(4)).error?.code, -32601);
          await native.close();
        };
        if (action === "window") await hostClose();
        if (action === "archive") {
          host.beforeArchive = async (view) => { assert.equal(view.id, viewId); await hostClose(); };
          parse(await s.background(["view", "close", slug, id, "--frontend", "paseo", "--json"]));
          assert.ok(host.archived.includes(viewId));
        }
        if (action === "daemon") {
          await hostClose();
          await host.disconnected();
          assert.deepEqual(describe(), before);
          await host.start();
          publish();
        }
        assert.deepEqual(describe(), before, `${phase} ${action}`);
        assert.match(s.fail(startArgs(slug, repo, "extra"), { input: "Occupied slot." }).stderr, /parallel thread limit reached/);
        assert.match(s.fail(["thread", "stop", slug, id, "--launch-id", launch.launchId, "--turn", "wrong"]).stderr, /not the active turn/);
        const beforeStop = events(id);
        if (action === "archive") await plugin.stop(launch, before.turn!);
        else s.tp(["thread", "stop", slug, id, "--launch-id", launch.launchId, "--turn", before.turn!]);
        await state(id, "idle");
        assert.equal(describe().cancels, before.cancels + 1);
        const afterStop = events(id).slice(beforeStop.length);
        if (phase === "blocked") {
          const approval = beforeStop.findLast(({ direction, message }) => direction === "in" && message.method === "session/request_permission")!;
          const frames = afterStop.filter(({ direction, message }) => direction === "out" &&
            (message.method === "session/cancel" || message.id === approval.message.id));
          assert.deepEqual(frames.map(({ message }) => message.method ?? message.result), ["session/cancel", { outcome: { outcome: "cancelled" } }]);
        }
        assert.equal(show(id).live.pid, before.pid);
        for (const request of before.interactions ?? []) {
          const result = s.json<Interaction>(["interaction", "show", slug, request]);
          assert.equal(result.state, "cancelled");
        }
      }
    }
  });

  test(`Paseo ${version}: replay and streaming agree with Tern while TP arbitrates approvals, forms and steering`, { timeout: 65_000 }, async (context) => {
    const { s, host, install, start, state, attach, events, plugin } = await setup(context, version);
    assert.equal((await install()).status, 0);
    const thread = start(), id = thread.id, launch = { project: slug, owner: id, launchId: launchId(thread) };
    const running = await state(id, "idle");
    const { viewId } = parse<Attached>(await attach(id));
    const native = openPaseo(context, host.agents.get(viewId)!, s.env);
    const file = join(s.root, slug, ".state", "runs", launch.launchId, "launch.json");
    const tern = openBridge(context, [process.execPath, join(base, "bin", "acp-attach.mjs"), file, `tp-launch-${launch.launchId}`], { env: s.env });
    await Promise.all([tern.initialize(), native.initialize()]);
    const [, opened] = await Promise.all([tern.open(running.live.session), native.open()]);
    const sessionId = (opened.result as SessionResult).sessionId!;
    const updates = (view: typeof native) => view.updates().filter(({ sessionUpdate }) =>
      ["agent_message_chunk", "user_message_chunk", "tool_call", "tool_call_update"].includes(sessionUpdate ?? ""));
    const sameUpdates = async () => {
      await eventually(() => updates(tern).length && updates(tern).length === updates(native).length);
      assert.deepEqual(updates(native), updates(tern));
    };
    await sameUpdates();
    await plugin.prompt(launch, "stream fixture output");
    await eventually(() => native.updates().some(({ content }) => content?.text === "end"));
    await sameUpdates();
    assert.deepEqual(native.updates().filter(({ content }) => ["stream ", "🙂 middle ", "end"].includes(content?.text ?? ""))
      .map(({ content }) => content?.text), ["stream ", "🙂 middle ", "end"]);

    for (const kind of ["permission", "form"] as const) {
      await state(id, "idle");
      await plugin.prompt(launch, kind === "permission" ? "race for permission" : "ask structured");
      const method = kind === "permission" ? "session/request_permission" : "elicitation/create";
      const request = await eventually(() => tern.requests(method)[0]);
      const blocked = await state(id, "blocked"), interaction = blocked.live.interactions![0] as Interaction;
      assert.equal(request.id, `tp-interaction-${interaction.id}`);
      const allow = { outcome: { outcome: "selected", optionId: "allow" } };
      native.send({ id: request.id, result: allow }); // Indistinguishable from host-side Auto Accept.
      native.send({ id: 5, method: "session/set_config_option", params: { sessionId, configId: "auto_accept", value: true } });
      assert.equal((await native.reply(5)).error?.code, -32601);
      assert.equal(native.requests(method).length, 0);
      assert.equal(s.json<Interaction>(["interaction", "show", slug, interaction.id]).state, "pending");
      let answeringTern = tern, ternRequest = request;
      if (kind === "permission") {
        tern.send({ id: request.id, result: { outcome: { outcome: "cancelled" } } });
        tern.send({ id: 7, method: "initialize" });
        await tern.reply(7);
        assert.equal(s.json<Interaction>(["interaction", "show", slug, interaction.id]).state, "pending");
        answeringTern = openBridge(context, [process.execPath, bridge, file, `tp-launch-${launch.launchId}`]);
        await answeringTern.initialize();
        await answeringTern.open(running.live.session);
        ternRequest = await eventually(() => answeringTern.requests(method)[0]);
      }
      const ternDecision = kind === "permission" ? { outcome: { outcome: "selected", optionId: "reject-always" } }
        : { action: "accept", content: { format: "yaml" } };
      const submissions = await withLifecycleLock({ root: join(s.root, slug, ".state") }, async () => {
        const cli = s.background(["interaction", "answer", slug, interaction.id, "--launch-id", launch.launchId,
          kind === "permission" ? "--option=reject" : "--option=decline", "--json"]);
        const dashboard = plugin.answer({ ...launch, id: interaction.id, kind: kind === "permission" ? "option" : "text",
          value: kind === "permission" ? "allow" : "json" }).catch((error: Error) => error);
        answeringTern.send({ id: ternRequest.id, result: ternDecision });
        await sleep(180);
        return { cli, dashboard };
      }, ".project.lock");
      const [cli, dashboard] = await Promise.all([submissions.cli, submissions.dashboard]);
      await state(id, "idle");
      const winner = s.json<Interaction>(["interaction", "show", slug, interaction.id]).decision!;
      const wins = kind === "permission" ? winner.option : winner.content?.format ?? winner.action;
      const [cliChoice, dashboardChoice, ternChoice] = kind === "permission" ? ["reject", "allow", "reject-always"] : ["decline", "json", "yaml"];
      assert.ok([cliChoice, dashboardChoice, ternChoice].includes(wins as string));
      assert.equal(cli.status === 0, wins === cliChoice);
      assert.equal(!(dashboard instanceof Error), wins === dashboardChoice);
      if (wins !== cliChoice) assert.match(cli.stderr, /already answered/);
      if (dashboard instanceof Error) assert.match(dashboard.message, /already answered/);
      if (wins !== ternChoice) await eventually(() => /already answered/.test(answeringTern.errors()));
      const history = events(id);
      const rpc = history.findLast(({ direction, message }) => direction === "in" && message.method === method)?.message.id;
      assert.ok(rpc);
      const delivered = history.filter(({ direction, message }) => direction === "out" && message.id === rpc && message.result);
      assert.equal(delivered.length, 1);
      if (kind === "permission") await eventually(() => tern.requests("$/cancel_request").some(({ params }) => (params as { requestId: string }).requestId === request.id));
    }
    await sameUpdates();
    assert.ok(native.updates().some(({ sessionUpdate }) => sessionUpdate === "tool_call_update"));
    const reopened = openPaseo(context, host.agents.get(viewId)!, s.env);
    await reopened.initialize();
    const replay = await reopened.open(sessionId);
    assert.ok(replay.result);
    assert.deepEqual(updates(reopened), updates(tern));

    prompt(native, sessionId, 10, "hold for steering");
    const working = await state(id, "working");
    native.send({ id: 11, method: "_session/steering", params: { sessionId, prompt: [{ type: "text", text: "opaque steer" }] } });
    assert.equal((await native.reply(11)).error?.code, -32601);
    prompt(native, sessionId, 12, "Summary", "same-host-request");
    prompt(native, sessionId, 13, "Summary", "same-host-request");
    const deliveries = () => s.json<Delivery[]>(["thread", "delivery", slug, id]);
    await eventually(() => deliveries().some(({ text, state }) => text === "Summary" && state === "queued"));
    assert.equal(deliveries().filter(({ text }) => text === "Summary").length, 1);
    await plugin.prompt(launch, "steer into the same turn");
    await eventually(() => events(id).some(({ message }) => message.method === "_session/steering"));
    const turning = await state(id, "working");
    assert.equal(turning.live.turn, working.live.turn);
    await plugin.stop(launch, turning.live.turn!);
    const receipts = await Promise.all([native.reply(10), native.reply(12), native.reply(13)]);
    assert.deepEqual(receipts.map(({ result }) => result), [{ stopReason: "cancelled" }, { stopReason: "end_turn" }, { stopReason: "end_turn" }]);
    assert.equal(deliveries().filter(({ text }) => text === "Summary").length, 1);
  });
}
