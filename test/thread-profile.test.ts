// #43: tp thread restart --profile switches an open thread's profile in place. The same client
// resumes its session with the new model, thinking setting and mode; another client needs --fresh;
// a refused switch leaves the thread record and its launch untouched.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { readJson, writeJson } from "../orchestrator/lib.ts";
import { eventually, fixture, startArgs } from "./fixtures/runs.ts";
import type { AcpMessage, TranscriptEvent } from "../orchestrator/acp-client.ts";
import type { ThreadRow } from "../orchestrator/thread-records.ts";
import type { LaunchConfig, LaunchRecord, ThreadRecord } from "../orchestrator/types.ts";

type Run = ReturnType<typeof fixture>;
type Shown = ThreadRow & { launch: LaunchRecord };

// l1-* opens with the fixture's defaults; l2-* asks for another model, a high thinking setting and
// (where the client takes one from the profile) a mode the l1 session does not have.
const clients = [
  { client: "codex", mode: "plan" },
  { client: "claude", mode: undefined },
  { client: "antigravity", mode: "default" },
];
const l2 = (mode?: string) => ({ model: "another-model", thinking: "high", ...(mode && { mode }) });

function configure(run: Run, slug: string): void {
  const file = join(run.root, "config.json");
  const profiles: Record<string, object> = {
    "locked-codex": { provider: "codex/another-model" },
    // Antigravity's Orchestrator model offers no thinking level; orch-high asks for one anyway.
    "orch-antigravity": { provider: "antigravity/gemini-pro-orchestrator", mode: "default" },
    "orch-high": { provider: "antigravity/gemini-pro-orchestrator", thinking: "high", mode: "default" },
    "orch-nomode": { provider: "antigravity/gemini-pro-orchestrator" },
    // Codex profiles that leave the thinking level out: on the starting model, and on another one.
    "start-codex": { provider: "codex/fixture-model" },
    "other-codex": { provider: "codex/another-model" },
  };
  for (const { client, mode } of clients) {
    profiles[`l1-${client}`] = { provider: `${client}/fixture-model` };
    profiles[`l2-${client}`] = { provider: `${client}/another-model`, thinking: "high", ...(mode && { mode }) };
  }
  writeJson(file, { ...readJson<object>(file, {}), profiles });
  run.tp(["set", slug, "thread_profiles", ["codex", "claude", ...Object.keys(profiles).filter((name) => name !== "locked-codex")].join(",")]);
}

function tools(run: Run, slug: string, id: string) {
  const show = () => run.json<Shown>(["thread", "show", slug, id]);
  const state = (...wanted: string[]) => eventually(() => { const row = show(); return wanted.includes(row.live.state) && row; }) as Promise<Shown>;
  const launchFile = (launch = show().launch.id) => readJson<LaunchConfig>(join(run.root, slug, ".state", "runs", launch, "launch.json"))!;
  const record = () => readFileSync(join(run.root, slug, "threads", `${id}.json`), "utf8");
  const opened = () => run.json<{ events: TranscriptEvent[] }>(["thread", "events", slug, id]).events
    .filter(({ direction, message }) => direction === "out" && ["session/new", "session/load"].includes(message.method!)).map(({ message }) => message as AcpMessage);
  return { show, state, launchFile, record, opened };
}

async function begin(run: Run, slug: string, profile: string, env?: Record<string, string>) {
  const source = run.repo(`${slug}-repo`);
  run.tp(["new", slug, "--repo", source]);
  configure(run, slug);
  const started = run.json([...startArgs(slug, source, "first"), "--profile", profile, "--role", "reviewer"], { input: "Fixture task.", env });
  return { id: started.id as string, t: tools(run, slug, started.id) };
}

for (const { client, mode } of clients) {
  test(`#43 ${client}: --profile on the same client resumes the session with the new model, thinking and mode; repeating it changes nothing; --fresh opens a new session`, async (context) => {
    const run = fixture(context);
    const { id, t } = await begin(run, client, `l1-${client}`);
    const idle = await t.state("idle");
    const session = idle.live.session!;
    assert.equal(idle.live.session_config!.model, "fixture-model");
    assert.equal(idle.live.session_config!.thinking, "default");

    const switched = run.json<Shown>(["thread", "restart", client, id, "--profile", `l2-${client}`]);
    assert.notEqual(switched.launch.id, idle.launch.id);
    assert.equal(switched.profile, `l2-${client}`);
    assert.deepEqual(switched.agent_settings, { agent: client, ...l2(mode) });
    // Same thread, worktree, branch and role.
    assert.deepEqual([switched.cwd, switched.branch, switched.role], [idle.cwd, idle.branch, "reviewer"]);
    const config = t.launchFile();
    assert.equal(config.resume, session);
    assert.equal(config.reconfigure, true);
    assert.deepEqual([config.model, config.thinking, config.mode], ["another-model", "high", mode]);
    const resumed = await t.state("idle");
    assert.equal(resumed.live.session, session);
    assert.equal(resumed.live.session_config!.model, "another-model");
    assert.equal(resumed.live.session_config!.thinking, "high");
    if (mode) assert.equal(resumed.live.session_config!.mode, mode);
    assert.deepEqual(t.opened().map(({ method, params }) => [method, (params as { sessionId?: string }).sessionId]), [["session/load", session]]);
    // thread show and thread list report the new profile.
    assert.equal(run.json<Shown[]>(["thread", "list", client]).find((row) => row.id === id)!.profile, `l2-${client}`);
    assert.match(run.tp(["thread", "show", client, id]), new RegExp(`· l2-${client} ·`));

    // The same profile with the same settings: the idle launch stays as it is.
    const runs = run.runDirs(client).length;
    const again = run.json<Shown>(["thread", "restart", client, id, "--profile", `l2-${client}`]);
    assert.equal(again.launch.id, switched.launch.id);
    assert.equal(run.runDirs(client).length, runs);

    // --fresh with a profile on the same client: a new session that records where it came from.
    const fresh = run.json<Shown>(["thread", "restart", client, id, "--profile", `l1-${client}`, "--fresh"]);
    assert.deepEqual(fresh.launch.fresh_from, { launch: switched.launch.id, session });
    assert.equal(t.launchFile().resume, undefined);
    const renewed = await t.state("idle");
    assert.notEqual(renewed.live.session, session);
    assert.equal(renewed.live.session_config!.model, "fixture-model");
    assert.equal(renewed.profile, `l1-${client}`);
  });
}

test("#43: another client needs --fresh; without it nothing changes, with it a new session runs under the new client's grant", async (context) => {
  const run = fixture(context);
  const { id, t } = await begin(run, "alpha", "l1-codex");
  const idle = await t.state("idle");
  const before = t.record(), runs = run.runDirs("alpha");

  const refused = run.fail(["thread", "restart", "alpha", id, "--profile", "l2-claude"]);
  assert.match(refused.stderr, /profile l2-claude runs claude and cannot resume this thread's codex session.*--profile l2-claude --fresh/);
  assert.equal(t.record(), before);
  assert.deepEqual(run.runDirs("alpha"), runs);
  assert.equal(t.show().launch.id, idle.launch.id);
  assert.equal(t.show().live.state, "idle");

  const switched = run.json<Shown>(["thread", "restart", "alpha", id, "--profile", "l2-claude", "--fresh"]);
  assert.deepEqual(switched.launch.fresh_from, { launch: idle.launch.id, session: idle.live.session });
  assert.equal(switched.role, "reviewer");
  const config = t.launchFile();
  assert.equal(config.profile, "claude");
  assert.equal(config.grant!.client, "claude");
  assert.equal(config.resume, undefined);
  const renewed = await t.state("idle");
  assert.notEqual(renewed.live.session, idle.live.session);
  assert.equal(renewed.live.session_config!.model, "another-model");
  assert.equal(renewed.agent_settings!.agent, "claude");
  assert.deepEqual(run.json(["thread", "show", "alpha", id]).grant_status.changes, []);
});

test("#43: an empty, unknown or disallowed profile is refused before anything is written", async (context) => {
  const run = fixture(context);
  const { id, t } = await begin(run, "alpha", "l1-codex");
  const idle = await t.state("idle");
  const before = t.record(), runs = run.runDirs("alpha");
  for (const [profile, reason] of [["", /--profile requires a profile name/], ["nope", /unknown local profile nope/], ["locked-codex", /profile locked-codex is not allowed for threads/]] as const) {
    assert.match(run.fail(["thread", "restart", "alpha", id, "--profile", profile, "--revoke"]).stderr, reason);
    assert.equal(t.record(), before);
    assert.deepEqual(run.runDirs("alpha"), runs);
  }
  assert.equal(t.show().launch.id, idle.launch.id);
});

test("#43: during a turn --profile is refused without --revoke; --revoke ends the turn and resumes under the new profile", async (context) => {
  const run = fixture(context);
  const { id, t } = await begin(run, "alpha", "l1-codex");
  const idle = await t.state("idle");
  run.json(["thread", "prompt", "alpha", id, "--request-id", "held", "--text", "hold for steering"]);
  await t.state("working");
  const before = t.record(), runs = run.runDirs("alpha");

  const refused = run.fail(["thread", "restart", "alpha", id, "--profile", "l2-codex"]);
  assert.match(refused.stderr, /working.*thread stop.*--profile l2-codex.*--revoke/);
  // Another client is refused for --fresh first, whatever the launch is doing.
  assert.match(run.fail(["thread", "restart", "alpha", id, "--profile", "l2-claude", "--revoke"]).stderr, /--fresh/);
  assert.equal(t.record(), before);
  assert.deepEqual(run.runDirs("alpha"), runs);
  assert.equal(t.show().live.state, "working");

  const revoked = run.json<Shown>(["thread", "restart", "alpha", id, "--profile", "l2-codex", "--revoke"]);
  assert.notEqual(revoked.launch.id, idle.launch.id);
  assert.equal(revoked.profile, "l2-codex");
  const resumed = await t.state("idle");
  assert.equal(resumed.live.session, idle.live.session);
  assert.deepEqual(resumed.live.session_config, { model: "another-model", mode: "plan", thinking: "high" });
});

test("#43: a launch that ended without a session needs --fresh, which opens one under the new profile", async (context) => {
  const run = fixture(context);
  const crash = { TP_CODEX_ACP: join(run.tools, "acp-crash") };
  const { id, t } = await begin(run, "alpha", "l1-codex", crash);
  const ended = await t.state("error", "exited", "gone");
  assert.equal(ended.live.session, undefined);
  const before = t.record();
  assert.match(run.fail(["thread", "restart", "alpha", id, "--profile", "l2-codex"]).stderr, /no saved session.*--fresh --profile l2-codex/);
  assert.equal(t.record(), before);
  const fresh = run.json<Shown>(["thread", "restart", "alpha", id, "--profile", "l2-codex", "--fresh"]);
  assert.equal(fresh.profile, "l2-codex");
  assert.equal((await t.state("idle")).live.session_config!.model, "another-model");
});

// Review t-0363 round 1.

for (const client of ["codex", "claude"]) {
  test(`#43 r1 P1-1 ${client}: a profile that leaves thinking and mode out resumes the session with what a new session starts with`, async (context) => {
    const run = fixture(context);
    const { id, t } = await begin(run, client, `l2-${client}`);
    const idle = await t.state("idle");
    assert.equal(idle.live.session_config!.thinking, "high");
    run.json(["thread", "restart", client, id, "--profile", `l1-${client}`]);
    const resumed = await t.state("idle");
    assert.equal(resumed.live.session, idle.live.session);
    // The same profile started fresh is the reference.
    run.json(["thread", "restart", client, id, "--fresh"]);
    const fresh = await t.state("idle");
    assert.notEqual(fresh.live.session, idle.live.session);
    assert.deepEqual(resumed.live.session_config, fresh.live.session_config);
    assert.deepEqual(fresh.live.session_config, { model: "fixture-model", mode: client === "claude" ? "default" : "workspace-write", thinking: "default" });
  });
}

test("#43 r1 P1-3: Antigravity resumes onto the Orchestrator model, which has no thinking level; a profile that asks for one there is refused", async (context) => {
  const run = fixture(context);
  const { id, t } = await begin(run, "alpha", "l2-antigravity");
  const idle = await t.state("idle");
  run.json(["thread", "restart", "alpha", id, "--profile", "orch-antigravity"]);
  const resumed = await t.state("idle");
  assert.equal(resumed.live.session, idle.live.session);
  assert.deepEqual(resumed.live.session_config, { model: "gemini-pro-orchestrator", mode: "default" });
  // An explicit request the client cannot apply still fails, with the --fresh alternative.
  const refused = run.fail(["thread", "restart", "alpha", id, "--profile", "orch-high"]);
  assert.match(refused.stderr, /thought_level.*--fresh/s);
  assert.equal(t.show().live.state, "error");
});

for (const retry of ["--profile", "plain"]) {
  test(`#43 r1 P1-2: after a switch fails to resume, a ${retry} retry applies the new profile; once it is confirmed, a plain restart resumes as before`, async (context) => {
    const run = fixture(context);
    const { id, t } = await begin(run, "alpha", "l1-codex");
    const idle = await t.state("idle");
    const failed = run.fail(["thread", "restart", "alpha", id, "--profile", "l2-codex"], { env: run.adapter("codex", { TP_FIXTURE_LOAD_UNAVAILABLE: "1" }) });
    assert.match(failed.stderr, /could not resume session/);
    assert.equal(t.show().live.state, "error");
    run.json(["thread", "restart", "alpha", id, ...(retry === "plain" ? [] : ["--profile", "l2-codex"])]);
    assert.equal(t.launchFile().reconfigure, true);
    const applied = await t.state("idle");
    assert.equal(applied.live.session, idle.live.session);
    assert.deepEqual(applied.live.session_config, { model: "another-model", mode: "plan", thinking: "high" });
    // Confirmed: the next plain restart keeps the session's own configuration again.
    process.kill(-applied.live.pid!, "SIGKILL");
    await t.state("gone");
    run.json(["thread", "restart", "alpha", id]);
    assert.equal(t.launchFile().reconfigure, undefined);
    assert.deepEqual((await t.state("idle")).live.session_config, applied.live.session_config);
  });
}

test("#43 r1 P2-1: a record without agent_settings is checked against the client its launch ran", async (context) => {
  const run = fixture(context);
  const { id, t } = await begin(run, "alpha", "l1-codex");
  const idle = await t.state("idle");
  const file = join(run.root, "alpha", "threads", `${id}.json`);
  const { agent_settings: _, ...older } = readJson<ThreadRecord>(file)!;
  writeJson(file, older);
  const before = t.record(), runs = run.runDirs("alpha");
  assert.match(run.fail(["thread", "restart", "alpha", id, "--profile", "l2-claude"]).stderr, /runs claude and cannot resume this thread's codex session.*--fresh/);
  assert.equal(t.record(), before);
  assert.deepEqual(run.runDirs("alpha"), runs);
  assert.deepEqual([t.show().launch.id, t.show().live.state], [idle.launch.id, "idle"]);
});

test("#43 r1 P2-2: recovering a planned worktree saves only the worktree; the switch is recorded with the new launch", async (context) => {
  const run = fixture(context);
  const source = run.repo("planned-repo");
  run.tp(["new", "alpha", "--repo", source]);
  configure(run, "alpha");
  // A start interrupted before its launch intent leaves a ready worktree and no launch.
  assert.equal(run.fail([...startArgs("alpha", source, "first"), "--profile", "l1-codex"], { input: "Fixture task.", env: { TP_FAULT_POINT: "before-intent" } }).status, 86);
  const file = join(run.root, "alpha", "threads", "t-0001.json");
  const record = readJson<ThreadRecord>(file)!;
  // Back to an interrupted creation: planned, with Git's creation lock still on the checkout.
  const copy = record.working_copy!;
  assert.equal(spawnSync("git", ["-C", copy.path, "worktree", "lock", "--reason", `pp creation ${copy.nonce}`, copy.path]).status, 0);
  writeJson(file, { ...record, working_copy: { ...copy, phase: "planned", identity: undefined } });
  assert.equal(run.fail(["thread", "restart", "alpha", "t-0001", "--profile", "l2-codex"], { env: { TP_FAULT_POINT: "before-intent" } }).status, 86);
  const recovered = readJson<ThreadRecord>(file)!;
  assert.equal(recovered.working_copy!.phase, "ready");
  assert.equal(recovered.launch, null);
  assert.deepEqual([recovered.profile, recovered.agent_settings, recovered.role], ["l1-codex", record.agent_settings, record.role]);
  assert.deepEqual(run.runDirs("alpha"), []);
  const switched = run.json<Shown>(["thread", "restart", "alpha", "t-0001", "--profile", "l2-codex"]);
  assert.equal(switched.profile, "l2-codex");
  assert.equal((await tools(run, "alpha", "t-0001").state("idle")).live.session_config!.model, "another-model");
});

// Review t-0363 round 2.

// The thinking levels and session/options of the pinned Codex ACP: no "default" choice.
const pinnedCodex = (run: Run) => run.adapter("codex", { TP_FIXTURE_EFFORTS: "low,medium,high,xhigh" });

test("#43 r2 P1-1: with the pinned Codex option shape, a switch that leaves the thinking level out resumes at the level the working directory starts with", async (context) => {
  const run = fixture(context);
  const env = pinnedCodex(run);
  const { id, t } = await begin(run, "alpha", "l2-codex", env);
  const idle = await t.state("idle");
  assert.deepEqual(idle.live.session_config, { model: "another-model", mode: "plan", thinking: "high" });
  // The workspace configures new sessions to start at medium.
  writeFileSync(join(idle.cwd, ".fixture-effort"), "medium\n");
  run.json(["thread", "restart", "alpha", id, "--profile", "start-codex"], { env });
  const resumed = await t.state("idle");
  assert.equal(resumed.live.session, idle.live.session);
  assert.deepEqual(resumed.live.session_config, { model: "fixture-model", mode: "workspace-write", thinking: "medium" });
  run.json(["thread", "restart", "alpha", id, "--fresh"], { env });
  const fresh = await t.state("idle");
  assert.notEqual(fresh.live.session, idle.live.session);
  assert.deepEqual(fresh.live.session_config, resumed.live.session_config);
});

test("#43 r2 P1-1: when the client cannot tell the starting thinking level of the target model, the switch fails and asks for --fresh", async (context) => {
  const run = fixture(context);
  const env = pinnedCodex(run);
  const { id, t } = await begin(run, "alpha", "l2-codex", env);
  await t.state("idle");
  const refused = run.fail(["thread", "restart", "alpha", id, "--profile", "other-codex"], { env });
  assert.match(refused.stderr, /does not report the reasoning_effort a new session starts with on another-model.*--fresh/s);
  run.json(["thread", "restart", "alpha", id, "--profile", "other-codex", "--fresh"], { env });
  assert.deepEqual((await t.state("idle")).live.session_config, { model: "another-model", mode: "workspace-write", thinking: "low" });
});

for (const client of ["codex", "claude"]) {
  test(`#43 r2 P1-2 ${client}: switching to the built-in profile, which names no model, resumes on the model a new session starts with`, async (context) => {
    const run = fixture(context);
    const { id, t } = await begin(run, client, `l2-${client}`);
    const idle = await t.state("idle");
    run.json(["thread", "restart", client, id, "--profile", client]);
    const resumed = await t.state("idle");
    assert.equal(resumed.live.session, idle.live.session);
    run.json(["thread", "restart", client, id, "--fresh"]);
    const fresh = await t.state("idle");
    assert.notEqual(fresh.live.session, idle.live.session);
    assert.deepEqual(resumed.live.session_config, fresh.live.session_config);
    assert.equal(fresh.live.session_config!.model, "fixture-model");
  });
}

test("#43 r2 P2: Antigravity, which does not report a new session's options, refuses a switch that leaves the mode out", async (context) => {
  const run = fixture(context);
  const { id, t } = await begin(run, "alpha", "l2-antigravity");
  await t.state("idle");
  const refused = run.fail(["thread", "restart", "alpha", id, "--profile", "orch-nomode"]);
  assert.match(refused.stderr, /does not report the mode a new session starts with.*--fresh/s);
  run.json(["thread", "restart", "alpha", id, "--profile", "orch-nomode", "--fresh"]);
  assert.equal((await t.state("idle")).live.session_config!.model, "gemini-pro-orchestrator");
});
