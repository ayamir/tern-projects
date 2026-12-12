// #43: tp thread restart --profile switches an open thread's profile in place. The same client
// resumes its session with the new model, thinking setting and mode; another client needs --fresh;
// a refused switch leaves the thread record and its launch untouched.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readJson, writeJson } from "../orchestrator/lib.ts";
import { eventually, fixture, startArgs } from "./fixtures/runs.ts";
import type { AcpMessage, TranscriptEvent } from "../orchestrator/acp-client.ts";
import type { ThreadRow } from "../orchestrator/thread-records.ts";
import type { LaunchConfig, LaunchRecord } from "../orchestrator/types.ts";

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
  const profiles: Record<string, object> = { "locked-codex": { provider: "codex/another-model" } };
  for (const { client, mode } of clients) {
    profiles[`l1-${client}`] = { provider: `${client}/fixture-model` };
    profiles[`l2-${client}`] = { provider: `${client}/another-model`, thinking: "high", ...(mode && { mode }) };
  }
  writeJson(file, { ...readJson<object>(file, {}), profiles });
  run.tp(["set", slug, "thread_profiles", Object.keys(profiles).filter((name) => name !== "locked-codex").join(",")]);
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
