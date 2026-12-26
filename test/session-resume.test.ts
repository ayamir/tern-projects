// #8: each of the three clients records the session ID, model, mode and thinking setting it opened;
// an explicit restart resumes exactly that session and 档位 or fails with an actionable reason;
// --fresh opens a new session that keeps its provenance. Also #4 S-2 (recover observes the
// restarted session) and the #6 runs.live() window between claiming a prompt and marking it working.
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readJson, writeJson } from "../src/core/lib.ts";
import { dirIdentity } from "../src/core/worktree.ts";
import { released } from "../src/core/lock.ts";
// A namespace import keeps each case reporting its own gap on a baseline without these exports.
import * as runs from "../src/runtime/runs.ts";
import { Project } from "../src/core/project.ts";
import { base, eventually, fixture, startArgs } from "./fixtures/runs.ts";
import type { TestContext } from "node:test";
import type { CoordinatorRecord, LaunchConfig, RuntimeRecord, SessionConfig } from "../src/core/types.ts";

import { acpFixture, clients, configure, threadTools } from "./fixtures/sessions.ts";

for (const { client, profile, expect } of clients) {
  test(`#8 ${client}: new and resumed sessions keep their ID and 档位; steering, a declined steer and a stopped turn; a mismatched resume is refused and --fresh keeps provenance`, async (context) => {
    const run = fixture(context);
    const { tp, json, fail, repo, runDirs } = run;
    const source = repo(`${client}-repo`);
    tp(["init", "alpha", "--repo", source]);
    configure(run.root);
    const started = json([...startArgs("alpha", source, "first"), "--profile", profile], { input: "Fixture task." });
    const t = threadTools(run, "alpha", started.id);

    // New session: its ID, model, mode and thinking setting are recorded.
    const opened = await t.state("idle");
    const original = opened.live.session;
    assert.match(original ?? "", /^[0-9a-f-]{36}$/);
    assert.deepEqual(opened.live.session_config, expect);
    assert.equal(t.launchFile().resume, undefined);
    assert.deepEqual(t.outbound().filter(({ method }) => method!.startsWith("session/") && method !== "session/prompt").map(({ method }) => method), ["session/new"]);

    // A steer joins the running turn; a steer the client declines goes out as an ordinary prompt
    // once the stopped turn ends, and the session takes the next turn.
    t.prompt("held", "hold for steering");
    await t.until("held", ({ state }) => state === "accepted");
    t.prompt("steer", "Use the updated instructions");
    const steered = await t.until("steer", ({ state }) => state === "accepted");
    assert.equal(steered.completed, undefined);
    assert.deepEqual(t.outbound("Use the updated instructions").map(({ method }) => method), ["_session/steering"]);
    t.prompt("declined", "decline steering");
    await eventually(() => t.outbound("decline steering").length === 1);
    t.stop();
    assert.equal((await t.until("held", ({ completed }) => completed)).completed!.stopReason, "cancelled");
    assert.equal((await t.until("declined", ({ completed }) => completed)).completed!.stopReason, "end_turn");
    assert.deepEqual(t.outbound("decline steering").map(({ method }) => method), ["_session/steering", "session/prompt"]);
    t.prompt("next", "Summary");
    assert.equal((await t.until("next", ({ completed }) => completed)).completed!.stopReason, "end_turn");
    await t.state("idle");

    // Resume: the original session with its original configuration.
    await t.kill();
    const first = t.show().launch.id;
    const resumed = json(["thread", "restart", "alpha", started.id]);
    assert.notEqual(resumed.launch.id, first);
    assert.equal(t.launchFile().resume, original);
    const back = await t.state("idle");
    assert.equal(back.live.session, original);
    assert.deepEqual(back.live.session_config, expect);
    assert.deepEqual(t.outbound().filter(({ method }) => ["session/new", "session/load"].includes(method!))
      .map(({ method, params }) => [method, (params as { sessionId?: string }).sessionId]), [["session/load", original]]);

    // The client answers the load with another session: refused, nothing new is opened.
    await t.kill();
    const other = fail(["thread", "restart", "alpha", started.id], { env: run.adapter(client, { TP_FIXTURE_RESUME_OTHER: "1" }) });
    assert.match(other.stderr, /resumed a different session/);
    assert.match(other.stderr, /--fresh/);
    const refused = t.show();
    assert.equal(refused.live.state, "error");
    assert.equal(refused.live.session, original);
    assert.equal(t.outbound().filter(({ method }) => method === "session/new").length, 0);

    // The client loses the session's configuration on load: Codex and Claude resume only the
    // session (and mode), so the drift is refused; Antigravity re-applies the profile and recovers it.
    const drift = ["thread", "restart", "alpha", started.id];
    if (client === "antigravity") {
      json(drift, { env: run.adapter(client, { TP_FIXTURE_RESUME_DRIFT: "1" }) });
      const restored = await t.state("idle");
      assert.equal(restored.live.session, original);
      assert.deepEqual(restored.live.session_config, expect);
      await t.kill();
    } else {
      const changed = fail(drift, { env: run.adapter(client, { TP_FIXTURE_RESUME_DRIFT: "1" }) });
      assert.match(changed.stderr, new RegExp(`${original}.*model "fixture-model".*"another-model"`));
      assert.match(changed.stderr, /--fresh/);
      assert.equal(t.show().live.state, "error");
    }

    // --fresh: a new session that records where it came from.
    const previous = t.show().launch.id;
    const before = runDirs("alpha").length;
    const fresh = json([...drift, "--fresh"]);
    assert.equal(runDirs("alpha").length, before + 1);
    assert.deepEqual(fresh.launch.fresh_from, { launch: previous, session: original });
    assert.deepEqual(t.launchFile().fresh_from, { launch: previous, session: original });
    assert.equal(t.launchFile().resume, undefined);
    const renewed = await t.state("idle");
    assert.notEqual(renewed.live.session, original);
    assert.deepEqual(renewed.live.session_config, expect);
  });
}

test("coordinator restart refuses active rounds and preserves an idle session unless fresh or switching profile", async (context) => {
  const run = fixture(context), slug = "alpha";
  const { tp, json, fail, root, runDirs } = run;
  tp(["init", slug]);
  configure(root);
  const project = Project.open(root, slug);
  const launch = () => project.coordinator()!.launch!;
  const location = (id = launch().id) => runs.runPath(project, id);
  const runtime = (id = launch().id) => readJson<RuntimeRecord>(join(location(id), "runtime.json"))!;
  const waitFor = (state: string) => eventually(() => runs.live(project, launch()).state === state);
  const restart = ["coordinator", "restart", slug];
  type Restarted = { coordinator: { launchId: string; profile: string }; frontend: string };
  tp(["open", slug, "--no-ticker", "--profile", "fx-codex"]);
  await waitFor("idle");
  const first = launch().id, original = runtime();
  const before = runDirs(slug);
  tp(["coordinator", "prompt", slug, "--text", "hold for steering"]);
  await waitFor("working");
  assert.match(fail(restart).stderr, /coordinator is working.*wait for its current turn/);
  assert.match(fail([...restart, "--fresh"]).stderr, /coordinator is working/);
  assert.deepEqual(runDirs(slug), before);
  tp(["coordinator", "stop", slug]);
  await waitFor("idle");
  tp(["coordinator", "prompt", slug, "--text", "ask structured"]);
  await waitFor("blocked");
  assert.match(fail([...restart, "--profile", "fx-claude"]).stderr, /coordinator is blocked/);
  assert.equal(launch().id, first);
  assert.notEqual(runtime().ended, true);
  assert.deepEqual(runDirs(slug), before);
  tp(["coordinator", "stop", slug]);
  await waitFor("idle");

  const resume = json<Restarted>([...restart, "--profile", "fx-codex"]);
  assert.notEqual(resume.coordinator.launchId, first);
  assert.equal(resume.frontend, "cli");
  assert.ok(released(location(first)) && runtime(first).ended);
  assert.equal(runtime(first).session, original.session);
  assert.deepEqual(runtime(first).session_config, original.session_config);
  assert.equal(runtime().session, original.session);
  assert.deepEqual(runtime().session_config, original.session_config);
  const sessionRequests = () => runs.events(project, launch()).events.filter(({ direction, message }) =>
    direction === "out" && ["session/new", "session/load"].includes(message.method ?? "")).map(({ message }) => message);
  assert.deepEqual(sessionRequests().map(({ method, params }) => [method, (params as { sessionId?: string }).sessionId]), [["session/load", original.session]]);

  await waitFor("idle");
  const fresh = json<Restarted>([...restart, "--fresh"]);
  assert.equal(fresh.coordinator.profile, "fx-codex");
  assert.notEqual(runtime().session, original.session);
  assert.deepEqual(sessionRequests().map(({ method }) => method), ["session/new"]);
  assert.deepEqual(launch().fresh_from, { launch: resume.coordinator.launchId, session: original.session });

  await waitFor("idle");
  const freshSession = runtime().session;
  const switched = json<Restarted>([...restart, "--profile", "fx-claude"]);
  assert.equal(switched.coordinator.profile, "fx-claude");
  assert.notEqual(runtime().session, freshSession);
  assert.deepEqual(sessionRequests().map(({ method }) => method), ["session/new"]);
  assert.deepEqual(launch().fresh_from, { launch: fresh.coordinator.launchId, session: freshSession });
});

test("#8: Codex and Claude without declared steering refuse a follow-up during a turn visibly; the stopped turn leaves the session usable", async (context) => {
  const run = fixture(context);
  const { tp, json, fail, repo } = run;
  const source = repo("nosteer-repo");
  for (const { client, profile } of clients.filter(({ client }) => client !== "antigravity")) {
    tp(["init", client, "--repo", source]);
    configure(run.root);
    const started = json([...startArgs(client, source, "first"), "--profile", profile], { input: "Fixture task.", env: run.adapter(client, { TP_FIXTURE_NO_STEERING: "1" }) });
    const t = threadTools(run, client, started.id);
    assert.equal((await t.state("idle")).live.steering, false);
    t.prompt("held", "hold for steering");
    await t.until("held", ({ state }) => state === "accepted");
    assert.match(fail(["thread", "prompt", client, started.id, "--request-id", "steer", "--text", "Use the updated instructions"]).stderr,
      /does not support steering/);
    assert.equal(t.delivery("steer"), null);
    t.stop();
    assert.equal((await t.until("held", ({ completed }) => completed)).completed!.stopReason, "cancelled");
    t.prompt("next", "Summary");
    assert.equal((await t.until("next", ({ completed }) => completed)).completed!.stopReason, "end_turn");
  }
});

// Round 2 (review t-0228).

test("#8 M-1: --fresh on a live thread replaces its session; during a turn it is refused unless --revoke ends the turn", async (context) => {
  const run = fixture(context);
  const { tp, json, fail, repo, runDirs } = run;
  const source = repo("fresh-repo");
  tp(["init", "alpha", "--repo", source]);
  const started = json(startArgs("alpha", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "alpha", started.id);
  const idle = await t.state("idle");

  // Idle, the usual steady state: no need to stop the runner first.
  const fresh = json(["thread", "restart", "alpha", started.id, "--fresh"]);
  assert.notEqual(fresh.launch.id, idle.launch.id);
  assert.deepEqual(fresh.launch.fresh_from, { launch: idle.launch.id, session: idle.live.session });
  const renewed = await t.state("idle");
  assert.notEqual(renewed.live.session, idle.live.session);
  assert.equal(json(["thread", "show", "alpha", started.id]).launch.id, fresh.launch.id);

  // Working: refused, nothing changes.
  t.prompt("held", "hold for steering");
  await t.until("held", ({ state }) => state === "accepted");
  const before = runDirs("alpha").length;
  const refused = fail(["thread", "restart", "alpha", started.id, "--fresh"]);
  assert.match(refused.stderr, /working.*thread stop.*--revoke/);
  assert.equal(t.show().launch.id, fresh.launch.id);
  assert.equal(runDirs("alpha").length, before);
  // --revoke ends the turn, then opens the new session.
  const revoked = json(["thread", "restart", "alpha", started.id, "--fresh", "--revoke"]);
  assert.deepEqual(revoked.launch.fresh_from, { launch: fresh.launch.id, session: renewed.live.session });
  assert.notEqual((await t.state("idle")).live.session, renewed.live.session);
});

test("#8 S-2: tp open does not quietly open a new coordinator session when the previous one ended before opening any", async (context) => {
  const run = fixture(context);
  const { root, tp, json, fail, tools, runDirs } = run;
  tp(["init", "alpha"]);
  const crashed = fail(["open", "alpha", "--frontend", "cli", "--no-ticker"], { env: { TP_CODEX_ACP: join(tools, "acp-crash") } });
  assert.match(crashed.stderr, /ended before its session opened: ACP adapter exited \(3\)/);
  const [first] = runDirs("alpha");
  const refused = fail(["open", "alpha", "--frontend", "cli", "--no-ticker"]);
  assert.match(refused.stderr, new RegExp(`launch ${first} has no saved session to resume.*open alpha --fresh`));
  assert.deepEqual(runDirs("alpha"), [first]);
  const opened = json(["open", "alpha", "--frontend", "cli", "--no-ticker", "--fresh"]);
  assert.notEqual(opened.coordinator.launchId, first);
  assert.deepEqual(readJson<CoordinatorRecord>(join(root, "alpha", ".state", "coordinator.json"))!.launch!.fresh_from, { launch: first });
});

// A runner for `launch` (written into its own directory under `cwd`); returns its controls.
function relay(context: TestContext, cwd: string, launch: Partial<LaunchConfig> & { id: string }) {
  const location = join(cwd, launch.id);
  mkdirSync(join(location, "queue"), { recursive: true });
  mkdirSync(join(location, "sent"));
  writeJson(join(location, "launch.json"), { cwd, identity: dirIdentity(cwd), ...launch });
  const runner = spawn(process.execPath, [join(base, "src", "cli", "acp-agent.ts"), join(location, "launch.json"), `tp-launch-${launch.id}`], {
    cwd, env: process.env, stdio: ["ignore", "ignore", "inherit"],
  });
  const exited = once(runner, "exit");
  // Stopped before relayWorkspace removes the directory the runner still writes to.
  relayStops.get(context)!.push(async () => {
    if (runner.exitCode === null && runner.signalCode === null) { runner.kill(); await exited; }
  });
  return { runtime: () => readJson<RuntimeRecord>(join(location, "runtime.json")), exited };
}

// Runners of a test's relay workspace, stopped before the workspace is removed.
const relayStops = new WeakMap<TestContext, (() => Promise<void>)[]>();

function relayWorkspace(context: TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tp-relay-")));
  const stops: (() => Promise<void>)[] = [];
  relayStops.set(context, stops);
  context.after(async () => {
    for (const stop of stops) await stop();
    rmSync(cwd, { force: true, recursive: true });
  });
  return cwd;
}

test("#8 S-3: a resumed launch that fails before its session opens keeps the original configuration for the next attempt", async (context) => {
  const cwd = relayWorkspace(context);
  const original: SessionConfig = { model: "another-model", mode: "plan", thinking: "high" };
  const adapter = { command: process.execPath, args: [acpFixture, "codex"], env: {} };
  // The working directory no longer matches the recorded identity: the runner stops before relaying.
  const failed = relay(context, cwd, { id: "moved", profile: "codex", adapter, resume: "original-session", original, identity: "changed" });
  await failed.exited;
  assert.match(failed.runtime()!.error!, /unexpected working directory/);
  assert.equal(failed.runtime()!.session, "original-session");
  assert.deepEqual(failed.runtime()!.session_config, original);
  // A shutdown requested before the runner started ends it the same way.
  const location = join(cwd, "closed");
  mkdirSync(location);
  writeJson(join(location, "shutdown.json"), { at: 1 });
  const closed = relay(context, cwd, { id: "closed", profile: "codex", adapter, resume: "original-session", original });
  await closed.exited;
  assert.equal(closed.runtime()!.state, "exited");
  assert.deepEqual(closed.runtime()!.session_config, original);
});

test("#8 S-1: after a coordinator launch ended without a session, tp open needs --fresh even when the default profile changed", async (context) => {
  const run = fixture(context);
  const { tp, json, fail, tools, runDirs } = run;
  tp(["init", "alpha"]);
  fail(["open", "alpha", "--frontend", "cli", "--no-ticker"], { env: { TP_CODEX_ACP: join(tools, "acp-crash") } });
  const [first] = runDirs("alpha");
  // The previous profile is no longer allowed, so open would pick the new default.
  tp(["set", "alpha", "coordinator_profiles", "claude"]);
  tp(["set", "alpha", "coordinator_profile", "claude"]);
  assert.match(fail(["open", "alpha", "--frontend", "cli", "--no-ticker"]).stderr, new RegExp(`launch ${first} has no saved session.*open alpha --fresh`));
  assert.deepEqual(runDirs("alpha"), [first]);
  assert.equal(json(["open", "alpha", "--frontend", "cli", "--no-ticker", "--fresh"]).coordinator.profile ?? "claude", "claude");
  assert.equal(runDirs("alpha").length, 2);
});
