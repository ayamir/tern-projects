import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { readEvents } from "../src/runtime/acp-client.ts";
import { type SessionResult, type SessionUpdate, type TurnResult } from "../src/core/acp.ts";
import { readJson, writeJson } from "../src/core/lib.ts";
import { acceptsConfigValue, configOption } from "../src/core/session-config.ts";
import type { ThreadRow } from "../src/core/thread.ts";
import type { RuntimeRecord, ThreadRecord } from "../src/core/types.ts";
import { eventually, fixture, startArgs } from "./fixtures/runs.ts";
import { fakeTern, openView } from "./fixtures/tern.ts";

const slug = "ui-config";
const setConfig = (view: ReturnType<typeof openView>, id: number, sessionId: string, configId: string, value: string) => {
  view.send({ id, method: "session/set_config_option", params: { sessionId, configId, value } });
  return view.reply(id);
};
const selected = (result: unknown, id: string) => (result as SessionResult).configOptions?.find((option) => option.id === id)?.currentValue;

test("a Tern thread switches its model and thinking on the live session and shares them with other views", async (context) => {
  const run = fixture(context);
  fakeTern(run);
  const source = run.repo("config-repo");
  run.tp(["init", slug, "--repo", source]);
  const thread = run.json<ThreadRecord>([...startArgs(slug, source, "worker"), "--frontend", "tern"], {
    input: "Fixture task.", env: { TP_EVENTS_LIMIT: "4500" },
  });
  const launch = thread.launch!.id;
  const { session } = await eventually(() => {
    const { live } = run.json<ThreadRow>(["thread", "show", slug, thread.id]);
    return live.state === "idle" && live;
  });
  const view = openView(context, run.root, slug, launch);
  const other = openView(context, run.root, slug, launch);
  assert.equal(selected((await view.load(session!)).result, "model"), "fixture-model");
  await other.load(session!);

  const changed = await setConfig(view, 3, session!, "model", "another-model");
  assert.equal(changed.error, undefined);
  assert.equal(selected(changed.result, "model"), "another-model");
  for (const [i, option] of ["effort", "thought_level", "reasoning_effort"].entries()) {
    const value = i % 2 === 0 ? "high" : "default";
    const reply = await setConfig(view, i + 4, session!, option, value);
    assert.equal(reply.error, undefined);
    assert.equal(selected(reply.result, "reasoning_effort"), value);
  }
  const observed = await eventually(() => other.requests("session/update").map(({ params }) => (params as SessionUpdate).update!).find((update) =>
    update.sessionUpdate === "config_option_update" && selected(update, "reasoning_effort") === "high"));
  assert.equal(selected(observed, "model"), "another-model");
  const log = join(run.root, slug, ".state", "runs", launch, "events.jsonl");
  const updates = () => readEvents(log).filter(({ direction, message }) => direction === "in" && message.method === "session/update")
    .map(({ message }) => (message.params as SessionUpdate).update!).filter(({ sessionUpdate }) => sessionUpdate === "config_option_update");
  assert.deepEqual(updates().at(-1)?.configOptions, observed.configOptions);
  const loadLatest = async () => {
    const reattached = openView(context, run.root, slug, launch);
    const reply = await reattached.load(session!);
    assert.equal(selected(reply.result, "model"), "another-model");
    assert.equal(selected(reply.result, "reasoning_effort"), "high");
    assert.ok(!reattached.text().includes("config_option_update:"), "the open result supersedes older option updates");
  };
  await loadLatest();

  const forbidden = await setConfig(view, 7, session!, "mode", "plan");
  assert.equal(forbidden.error?.code, -32602);
  assert.match(forbidden.error!.message!, /permission mode is managed by TP/);
  for (const [i, [option, value, reason]] of ([
    ["not-declared", "anything", /does not declare/], ["model", "not-offered", /does not offer/],
  ] as const).entries()) {
    const reply = await setConfig(view, i + 8, session!, option, value);
    assert.equal(reply.error?.code, -32602);
    assert.match(reply.error!.message!, reason);
  }
  assert.match((await setConfig(view, 10, "other-session", "model", "fixture-model")).error!.message!, /session does not match/);
  // Rotating the transcript can evict every configuration frame while the launch still runs.
  const text = "fixture history ".repeat(500);
  view.send({ id: 11, method: "session/prompt", params: { sessionId: session, prompt: [{ type: "text", text }] } });
  assert.equal(((await view.reply(11)).result as TurnResult).stopReason, "end_turn");
  assert.deepEqual(updates(), []);
  await loadLatest();
});

test("an Antigravity restart keeps a Tern-selected model that has no thinking option", async (context) => {
  const run = fixture(context);
  fakeTern(run);
  const source = run.repo("antigravity-repo");
  run.tp(["init", slug, "--repo", source]);
  writeJson(join(run.root, "config.json"), { profiles: {
    "ui-antigravity": { provider: "antigravity/fixture-model", thinking: "high", mode: "default" },
  } });
  run.tp(["set", slug, "thread_profiles", "ui-antigravity"]);
  const { id, launch } = run.json<ThreadRecord>([...startArgs(slug, source, "antigravity"), "--profile", "ui-antigravity", "--frontend", "tern"], {
    input: "Fixture task.",
  });
  const state = (name: string) => eventually(() => {
    const { live } = run.json<ThreadRow>(["thread", "show", slug, id]);
    return live.state === name && live;
  });
  const original = await state("idle");
  const view = openView(context, run.root, slug, launch!.id);
  await view.load(original.session!);
  const reply = await setConfig(view, 3, original.session!, "model", "gemini-pro-orchestrator");
  assert.equal(selected(reply.result, "model"), "gemini-pro-orchestrator");
  assert.equal(selected(reply.result, "thought_level"), undefined);
  assert.match((await setConfig(view, 4, original.session!, "effort", "high")).error!.message!, /does not declare/);
  process.kill(-original.pid!, "SIGKILL");
  await state("gone");
  run.json(["thread", "restart", slug, id]);
  const resumed = await state("idle");
  assert.equal(resumed.session, original.session);
  assert.deepEqual(resumed.session_config, { model: "gemini-pro-orchestrator", mode: "default" });
});

test("a native thread restart keeps the Tern selections until a profile or fresh session overrides them", async (context) => {
  const run = fixture(context);
  fakeTern(run);
  const source = run.repo("config-repo");
  run.tp(["init", slug, "--repo", source]);
  writeJson(join(run.root, "config.json"), { native: true, profiles: {
    "ui-default": { provider: "codex/fixture-model", thinking: "default", mode: "workspace-write" },
    "ui-profile": { provider: "codex/fixture-model", thinking: "default", mode: "plan" },
  } });
  run.tp(["set", slug, "thread_profiles", "ui-default,ui-profile"]);
  const { id, launch } = run.json<ThreadRecord>([...startArgs(slug, source, "restart"), "--profile", "ui-default", "--frontend", "tern"], { input: "Fixture task." });
  const show = () => run.json<ThreadRow & { launch: NonNullable<ThreadRecord["launch"]> }>(["thread", "show", slug, id]);
  const waitState = (state: string) => eventually(() => { const row = show(); return row.live.state === state && row; });
  const ended = async () => {
    process.kill(-(await waitState("idle")).live.pid!, "SIGKILL");
    await waitState("gone");
  };
  const session = (await waitState("idle")).live.session!;
  const view = openView(context, run.root, slug, launch!.id);
  await view.load(session);
  assert.equal((await setConfig(view, 3, session, "model", "another-model")).error, undefined);
  assert.equal((await setConfig(view, 4, session, "effort", "high")).error, undefined);
  await ended();
  assert.match((await setConfig(view, 5, session, "model", "fixture-model")).error?.message ?? "", /launch .*gone/);

  const restart = ["thread", "restart", slug, id, "--frontend", "tern"];
  run.json(restart);
  const resumed = await waitState("idle");
  assert.notEqual(resumed.launch.id, launch!.id);
  assert.equal(resumed.live.session, session);
  assert.deepEqual(resumed.live.session_config, { model: "another-model", thinking: "high", mode: "workspace-write" });
  assert.match((await setConfig(view, 6, session, "model", "fixture-model")).error?.message ?? "", /no longer the current launch/);

  run.json([...restart, "--profile", "ui-profile"]);
  const configured = (await waitState("idle")).live;
  assert.equal(configured.session, session);
  assert.deepEqual(configured.session_config, { model: "fixture-model", thinking: "default", mode: "plan" });

  const current = openView(context, run.root, slug, show().launch.id);
  await current.load(session);
  assert.equal((await setConfig(current, 3, session, "model", "another-model")).error, undefined);
  assert.equal((await setConfig(current, 4, session, "thought_level", "high")).error, undefined);
  run.json([...restart, "--fresh"]);
  const fresh = (await waitState("idle")).live;
  assert.notEqual(fresh.session, session);
  assert.deepEqual(fresh.session_config, configured.session_config);
});

test("a Tern coordinator uses the agent's declared model and thinking categories", async (context) => {
  const run = fixture(context);
  fakeTern(run);
  run.tp(["init", slug]);
  const { coordinator: { launchId } } = run.json<{ coordinator: { launchId: string } }>(["open", slug, "--frontend", "tern", "--no-ticker"], {
    env: run.adapter("codex", { TP_FIXTURE_CUSTOM_CONFIG_IDS: "1" }),
  });
  const path = join(run.root, slug, ".state", "runs", launchId, "runtime.json");
  const { session } = await eventually(() => { const state = readJson<RuntimeRecord>(path); return state?.state === "idle" && state; });
  const view = openView(context, run.root, slug, launchId);
  await view.load(session!);
  assert.equal(selected((await setConfig(view, 3, session!, "engine", "another-model")).result, "engine"), "another-model");
  assert.equal(selected((await setConfig(view, 4, session!, "effort", "high")).result, "thinking-budget"), "high");
  assert.equal(selected((await setConfig(view, 5, session!, "thinking-budget", "default")).result, "thinking-budget"), "default");
  assert.match((await setConfig(view, 6, session!, "access-policy", "plan")).error!.message!, /permission mode is managed by TP/);
  const another = openView(context, run.root, slug, launchId);
  assert.equal(selected((await another.load(session!)).result, "engine"), "another-model");
});

test("an ACP refusal or timeout during a turn leaves the turn and its permission request intact", async (context) => {
  const run = fixture(context);
  fakeTern(run);
  const source = run.repo("busy-repo");
  run.tp(["init", slug, "--repo", source]);
  const { id, launch } = run.json<ThreadRecord>([...startArgs(slug, source, "busy"), "--frontend", "tern"], {
    input: "Fixture task.", env: run.adapter("codex", { TP_FIXTURE_BUSY_CONFIG: "1" }),
  });
  const show = () => run.json<ThreadRow>(["thread", "show", slug, id]).live;
  const state = (name: string) => eventually(() => { const live = show(); return live.state === name && live; });
  const session = (await state("idle")).session!;
  const view = openView(context, run.root, slug, launch!.id);
  await view.load(session);
  const prompt = (id: number, text: string) => view.send({ id, method: "session/prompt", params: { sessionId: session, prompt: [{ type: "text", text }] } });
  prompt(3, "hold for steering");
  // A claimed prompt already counts as working before its turn starts.
  const turn = await eventually(() => show().turn);
  assert.equal(selected((await setConfig(view, 4, session, "effort", "high")).result, "reasoning_effort"), "high");
  view.send({ id: 5, method: "session/set_config_option", params: { sessionId: session, configId: "model", value: "another-model" } });
  const timeout = await eventually(() => view.frames.find(({ id, method }) => id === 5 && !method), 20_000);
  assert.equal(timeout.error?.code, -32000);
  assert.match(timeout.error!.message!, /ACP did not respond to session\/set_config_option/);
  assert.deepEqual([show().state, show().turn], ["working", turn]);
  run.tp(["thread", "stop", slug, id]);
  assert.equal(((await view.reply(3)).result as TurnResult).stopReason, "cancelled");

  prompt(6, "wait for permission");
  const blocked = await state("blocked");
  const permission = await eventually(() => view.requests("session/request_permission")[0]);
  const refused = await setConfig(view, 7, session, "model", "another-model");
  assert.deepEqual(refused.error, { code: -32004, message: "Fixture cannot switch model with a pending permission", data: { sessionId: session } });
  assert.equal(selected((await setConfig(view, 8, session, "thought_level", "default")).result, "reasoning_effort"), "default");
  assert.deepEqual([show().state, show().turn], ["blocked", blocked.turn]);
  view.send({ id: permission.id, result: { outcome: { outcome: "selected", optionId: "allow" } } });
  assert.equal(((await view.reply(6)).result as TurnResult).stopReason, "end_turn");
});

test("a thinking alias resolves to one advertised option and a grouped value must be declared", () => {
  const option = { id: "thinking-budget", category: "thought_level", type: "select", options: [{ options: [{ value: "high" }] }] };
  assert.equal(configOption([option], "effort"), option);
  assert.equal(configOption([option, { ...option, id: "reasoning_effort" }], "effort"), undefined);
  assert.equal(acceptsConfigValue(option, { configId: "effort", value: "high" }), true);
  assert.equal(acceptsConfigValue(option, { configId: "effort", value: "very-high" }), false);
});
