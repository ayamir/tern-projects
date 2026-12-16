// #8: each of the three clients records the session ID, model, mode and thinking setting it opened;
// an explicit restart resumes exactly that session and 档位 or fails with an actionable reason;
// --fresh opens a new session that keeps its provenance. Also #4 S-2 (recover observes the
// restarted session) and the #6 runs.live() window between claiming a prompt and marking it working.
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readJson, sha256, writeJson } from "../orchestrator/lib.ts";
import { dirIdentity } from "../orchestrator/working-copy.ts";
import { released } from "../orchestrator/lifecycle-lock.ts";
import { promptReceipt, queuePrompt, requestShutdown } from "../orchestrator/prompt-queue.ts";
// A namespace import keeps each case reporting its own gap on a baseline without these exports.
import * as promptQueue from "../orchestrator/prompt-queue.ts";
import * as runs from "../orchestrator/runs.ts";
import { Project } from "../orchestrator/project.ts";
import { base, eventually, fixture, startArgs } from "./fixtures/runs.ts";
import type { TestContext } from "node:test";
import type { AcpError, AcpMessage, PromptParams, SessionResult, TranscriptEvent } from "../orchestrator/acp-client.ts";
import type { RecoverResult } from "../orchestrator/coordinator.ts";
import type { Delivery } from "../orchestrator/prompt-queue.ts";
import type { ThreadRow } from "../orchestrator/thread-records.ts";
import type { CoordinatorRecord, LaunchConfig, LaunchRecord, RuntimeRecord, SessionConfig } from "../orchestrator/types.ts";

type Run = ReturnType<typeof fixture>;
// `thread show --json`: a board row with the current report.
type ShownThread = ThreadRow & { report?: string; launch: LaunchRecord };

const acpFixture = fileURLToPath(new URL("fixtures/acp.ts", import.meta.url));
const lifecycle = fileURLToPath(new URL("../orchestrator/lifecycle-lock.ts", import.meta.url));

// One non-native profile per client, each with a model, a thinking setting and (where the client
// takes one from the profile) a mode; `expect` is what the opened session must report.
const clients = [
  { client: "codex", profile: "fx-codex", mode: "plan", expect: { model: "another-model", mode: "plan", thinking: "high" } },
  { client: "claude", profile: "fx-claude", expect: { model: "another-model", mode: "default", thinking: "high" } },
  { client: "antigravity", profile: "fx-agy", mode: "default", expect: { model: "another-model", mode: "default", thinking: "high" } },
];

function configure(root: string) {
  const file = join(root, "config.json");
  writeJson(file, { ...readJson<object>(file, {}), profiles: Object.fromEntries(clients.map(({ client, profile, mode }) =>
    [profile, { provider: `${client}/another-model`, thinking: "high", ...(mode && { mode }) }])) });
}

function threadTools(run: Run, slug: string, id: string) {
  const { json, tp, root } = run;
  const show = () => json<ShownThread>(["thread", "show", slug, id]);
  // eventually() resolves only with the row or record once it matches.
  const state = (...wanted: string[]) => eventually(() => { const row = show(); return wanted.includes(row.live.state) && row; }) as Promise<ShownThread>;
  const delivery = (key: string) => json<Delivery | null>(["thread", "delivery", slug, id, "--request-id", key]);
  const until = (key: string, check: (record: Delivery) => unknown) => eventually(() => { const record = delivery(key); return record && check(record) && record; }) as Promise<Delivery>;
  const prompt = (key: string, text: string) => json(["thread", "prompt", slug, id, "--request-id", key, "--text", text]);
  const launchFile = (launch: string = show().launch!.id) => readJson<LaunchConfig>(join(root, slug, ".state", "runs", launch, "launch.json"))!;
  // Methods the runner's client sent in the current launch, optionally only those carrying `text`.
  const outbound = (text?: string): AcpMessage[] => json<{ events: TranscriptEvent[] }>(["thread", "events", slug, id]).events
    .filter(({ direction, message }) => direction === "out" && message.method
      && (text === undefined || (message.params as Partial<PromptParams> | undefined)?.prompt?.some((part: { text?: string }) => part.text === text)))
    .map(({ message }) => message);
  const kill = async () => {
    process.kill(-show().live.pid!, "SIGKILL");
    await state("gone");
  };
  return { show, state, delivery, until, prompt, launchFile, outbound, kill, stop: () => tp(["thread", "stop", slug, id]) };
}

for (const { client, profile, expect } of clients) {
  test(`#8 ${client}: new and resumed sessions keep their ID and 档位; steering, a declined steer and a stopped turn; a mismatched resume is refused and --fresh keeps provenance`, async (context) => {
    const run = fixture(context);
    const { tp, json, fail, repo, runDirs } = run;
    const source = repo(`${client}-repo`);
    tp(["new", "alpha", "--repo", source]);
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
  tp(["new", slug]);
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
    tp(["new", client, "--repo", source]);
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

test("#8 S-2: recover observes each restarted session; an expired session or a crashed adapter fails with its reason and exit code, never a new session", async (context) => {
  const run = fixture(context);
  const { temp, root, tp, json, fail, repo, tools } = run;
  const source = repo("recover-repo");
  tp(["new", "alpha", "--repo", source]);
  const coordinator = json(["open", "alpha", "--frontend", "cli", "--no-ticker"]).coordinator.launchId;
  const thread = json(startArgs("alpha", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "alpha", thread.id);
  const original = (await t.state("idle")).live.session;
  const runtime = (id: string) => readJson<RuntimeRecord>(join(root, "alpha", ".state", "runs", id, "runtime.json"));
  await eventually(() => runtime(coordinator)?.state === "idle");
  const coordinatorSession = runtime(coordinator)!.session;
  const killAll = async () => {
    for (const id of [readJson<CoordinatorRecord>(join(root, "alpha", ".state", "coordinator.json"))!.launch!.id, t.show().launch!.id]) {
      const pid = runtime(id)?.pid;
      if (pid && !released(join(root, "alpha", ".state", "runs", id))) try { process.kill(-pid, "SIGKILL"); } catch {}
    }
    await eventually(() => !["idle", "working", "starting"].includes(t.show().live.state));
  };
  const newSessions = (id: string) => readFileSync(join(root, "alpha", ".state", "runs", id, "events.jsonl"), "utf8")
    .split("\n").filter((line) => line.includes('"session/new"')).length;
  const recover = (env: Record<string, string>) => {
    const result = fail(["recover", "alpha", "--json"], { env });
    return { result, targets: Object.fromEntries(JSON.parse(result.stdout).map((target: RecoverResult) => [target.id, target])) as Record<string, RecoverResult> };
  };

  await killAll();
  const expired = join(temp, "expired");
  writeFileSync(expired, "");
  const lost = recover(run.adapter("codex", { TP_FIXTURE_EXPIRED_SESSION: expired }));
  assert.equal(lost.result.status, 1);
  for (const id of ["coordinator", thread.id]) {
    const target = lost.targets[id];
    assert.equal(target.outcome, "error", JSON.stringify(target));
    assert.equal(target.state, "error");
    assert.match(target.error!, /Fixture session expired/);
    assert.match(target.error!, /--fresh/);
    assert.equal(newSessions(target.launchId!), 0);
  }
  rmSync(expired);

  // The restarted launches ended with the original session, so the next recover resumes it again.
  const crashed = recover({ TP_CODEX_ACP: join(tools, "acp-crash") });
  for (const id of ["coordinator", thread.id]) assert.match(crashed.targets[id].error!, /ACP adapter exited \(3\)/);

  const healed: Record<string, RecoverResult> = Object.fromEntries(json<RecoverResult[]>(["recover", "alpha"]).map((target) => [target.id, target]));
  for (const id of ["coordinator", thread.id]) {
    assert.equal(healed[id].outcome, "restarted");
    assert.ok(["idle", "working"].includes(healed[id].state), healed[id].state);
  }
  assert.equal(runtime(healed.coordinator.launchId!)!.session, coordinatorSession);
  assert.equal(t.show().live.session, original);

  // Reopening an ended coordinator resumes it the same way: a session that cannot be resumed fails the open.
  await eventually(() => runtime(healed.coordinator.launchId!)?.state === "idle");
  process.kill(-runtime(healed.coordinator.launchId!)!.pid!, "SIGKILL");
  await eventually(() => json(["board", "alpha"]).coordinator.state === "gone");
  writeFileSync(expired, "");
  const reopened = fail(["open", "alpha", "--frontend", "cli", "--no-ticker"], { env: run.adapter("codex", { TP_FIXTURE_EXPIRED_SESSION: expired }) });
  assert.match(reopened.stderr, new RegExp(`could not resume session ${coordinatorSession}: ACP session: Fixture session expired`));
  assert.match(reopened.stderr, /open alpha --fresh/);
});

test("#8: a research recheck whose session cannot be resumed keeps its controlled fallback to a fresh session and records the provenance", async (context) => {
  const run = fixture(context);
  const { temp, tp, json, repo } = run;
  const source = repo("recheck-repo");
  tp(["new", "gamma", "--repo", source]);
  const thread = json(startArgs("gamma", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "gamma", thread.id);
  const original = (await eventually(() => { const row = t.show(); return row.live.state === "idle" && /Approved/.test(row.report ?? "") && row; }) as ShownThread).live.session;
  tp(["thread", "defer", "gamma", thread.id, "--github", "https://github.com/fixtures/example/issues/1", "--base", thread.base, "--text", "Run the fixture"]);
  const deferredLaunch = t.show().launch!.id;
  const expired = join(temp, "expired");
  writeFileSync(expired, "");
  const rechecked = json(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: run.adapter("codex", { TP_FIXTURE_EXPIRED_SESSION: expired }) });
  assert.equal(rechecked.recheck.commit, thread.base);
  const resumeAttempt = rechecked.launch.fresh_from?.launch;
  assert.ok(resumeAttempt && resumeAttempt !== deferredLaunch);
  assert.equal(t.launchFile(resumeAttempt).resume, original);
  assert.deepEqual(rechecked.launch.fresh_from, { launch: resumeAttempt, session: original });
  const renewed = await t.state("idle");
  assert.notEqual(renewed.live.session, original);
});

for (const { client } of clients) {
  test(`#8 ${client}: a frontend prompt with an image attachment reaches the client and its delivery is recorded`, async (context) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tp-attach-")));
    const config = join(cwd, "launch.json");
    const native = join(cwd, "tern");
    for (const directory of [native, join(cwd, "queue"), join(cwd, "sent")]) mkdirSync(directory);
    writeJson(config, {
      id: "attach", cwd, profile: client, identity: dirIdentity(cwd),
      adapter: { command: process.execPath, args: [acpFixture, client], env: client === "codex" ? { INITIAL_AGENT_MODE: "workspace-write" } : {} },
      tern: { command: "/usr/bin/true" },
    });
    const runner = spawn(process.execPath, [join(base, "bin", "acp-agent.ts"), config, "tp-launch-attach"], {
      cwd, env: { ...process.env, TERN_PANE: "1", TERN_CONFIG_DIR: native }, stdio: ["pipe", "ignore", "inherit"],
    });
    context.after(async () => {
      if (runner.exitCode === null && runner.signalCode === null) {
        const exited = once(runner, "exit");
        runner.stdin.end();
        await exited;
      }
      rmSync(cwd, { force: true, recursive: true });
    });
    const request = (id: number, method: string, params: unknown) => runner.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const runtime = () => readJson<RuntimeRecord>(join(cwd, "runtime.json"));
    request(1, "session/new", { cwd });
    const sessionId = await eventually(() => runtime()?.state === "idle" && runtime()!.session);
    const text = "Compare with the attached screenshot";
    queuePrompt(cwd, text, "attached");
    await eventually(() => runtime()?.state === "working");
    request(2, "session/prompt", { sessionId, prompt: [
      { type: "text", text },
      { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aBC0AAAAASUVORK5CYII=" },
    ] });
    await eventually(() => existsSync(join(cwd, "attachments.jsonl")));
    assert.deepEqual(JSON.parse(readFileSync(join(cwd, "attachments.jsonl"), "utf8")), [{ type: "image", mimeType: "image/png" }]);
    assert.equal(promptReceipt(cwd, "attached", { sentOnly: true })?.text, text);
    await eventually(() => runtime()?.state === "idle");
  });
}

test("#6 race: a prompt the runner claimed but has not yet marked working keeps the launch working, not idle", async (context) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tp-live-")));
  const id = "00000000-0000-4000-8000-000000000001";
  // Only path() is read on this route.
  const project = { path: (...parts: string[]) => join(dir, ...parts) } as Project;
  const location = runs.runPath(project, id);
  for (const folder of ["queue", "claimed", "sent"]) mkdirSync(join(location, folder), { recursive: true });
  writeJson(join(location, "launch.json"), { id, executor: "run" });
  // The runner's last state write was idle; it has since moved the prompt from queue/ to claimed/.
  writeJson(join(location, "runtime.json"), { state: "idle", session: "s", ended: false });
  const file = `${sha256("next")}.json`;
  writeJson(join(location, "claimed", file), { key: "next", text: "Next", at: Date.now(), state: "delivering" });
  // The runner holds the launch's agent lock for its whole life.
  const ready = join(dir, "ready");
  const holder = spawn(process.execPath, ["--input-type=module", "-e", `
    import { writeFileSync } from "node:fs";
    import { withLifecycleLock } from ${JSON.stringify(lifecycle)};
    withLifecycleLock({ root: ${JSON.stringify(location)} }, () => { writeFileSync(${JSON.stringify(ready)}, ""); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000); }, ".agent.lock");
  `], { stdio: "inherit" });
  context.after(() => { holder.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(location, "started"), String(holder.pid));
  await eventually(() => existsSync(ready));
  const launch = { id, confirmed: true, ui: "run" };
  assert.equal(runs.live(project, launch).state, "working");
  // A claim that ended (the client never got it) no longer counts as work in flight.
  writeJson(join(location, "claimed", file), { key: "next", text: "Next", at: Date.now(), state: "failed" });
  assert.equal(runs.live(project, launch).state, "idle");
});

test("#8: a configuration change a frontend makes during the session is what a later resume must match", async (context) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tp-config-")));
  const config = join(cwd, "launch.json");
  const native = join(cwd, "tern");
  for (const directory of [native, join(cwd, "queue"), join(cwd, "sent")]) mkdirSync(directory);
  writeJson(config, {
    id: "config", cwd, profile: "codex", identity: dirIdentity(cwd),
    adapter: { command: process.execPath, args: [acpFixture, "codex"], env: { INITIAL_AGENT_MODE: "workspace-write" } },
    tern: { command: "/usr/bin/true" },
  });
  const runner = spawn(process.execPath, [join(base, "bin", "acp-agent.ts"), config, "tp-launch-config"], {
    cwd, env: { ...process.env, TERN_PANE: "1", TERN_CONFIG_DIR: native }, stdio: ["pipe", "ignore", "inherit"],
  });
  context.after(async () => {
    if (runner.exitCode === null && runner.signalCode === null) {
      const exited = once(runner, "exit");
      runner.stdin.end();
      await exited;
    }
    rmSync(cwd, { force: true, recursive: true });
  });
  const request = (id: number, method: string, params: unknown) => runner.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  const runtime = () => readJson<RuntimeRecord>(join(cwd, "runtime.json"));
  request(1, "session/new", { cwd });
  const sessionId = await eventually(() => runtime()?.state === "idle" && runtime()!.session);
  assert.deepEqual(runtime()!.session_config, { model: "fixture-model", mode: "workspace-write", thinking: "default" });
  request(2, "session/set_config_option", { sessionId, configId: "model", value: "another-model" });
  await eventually(() => runtime()?.session_config?.model === "another-model");
  assert.deepEqual(runtime()!.session_config, { model: "another-model", mode: "workspace-write", thinking: "default" });
});

// Round 2 (review t-0228).

test("#8 M-1: --fresh on a live thread replaces its session; during a turn it is refused unless --revoke ends the turn", async (context) => {
  const run = fixture(context);
  const { tp, json, fail, repo, runDirs } = run;
  const source = repo("fresh-repo");
  tp(["new", "alpha", "--repo", source]);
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
  tp(["new", "alpha"]);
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

// A Tern-path runner for `launch` (written into its own directory under `cwd`); returns its controls.
function relay(context: TestContext, cwd: string, launch: Partial<LaunchConfig> & { id: string }) {
  const location = join(cwd, launch.id);
  mkdirSync(join(location, "queue"), { recursive: true });
  mkdirSync(join(location, "sent"));
  writeJson(join(location, "launch.json"), { cwd, identity: dirIdentity(cwd), tern: { command: "/usr/bin/true" }, ...launch });
  const runner = spawn(process.execPath, [join(base, "bin", "acp-agent.ts"), join(location, "launch.json"), `tp-launch-${launch.id}`], {
    cwd, env: { ...process.env, TERN_PANE: "1", TERN_CONFIG_DIR: join(cwd, "tern") }, stdio: ["pipe", "pipe", "inherit"],
  });
  const replies = new Map<unknown, AcpMessage>();
  createInterface({ input: runner.stdout }).on("line", (line) => { const message = JSON.parse(line); if (message.id !== undefined) replies.set(message.id, message); });
  const exited = once(runner, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  // Stopped before relayWorkspace removes the directory the runner still writes to.
  relayStops.get(context)!.push(async () => {
    if (runner.exitCode === null && runner.signalCode === null) { runner.stdin.end(); await exited; }
  });
  return {
    request: (id: number, method: string, params: unknown) => runner.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`),
    reply: (id: number) => eventually(() => replies.get(id)),
    runtime: () => readJson<RuntimeRecord>(join(location, "runtime.json")),
    // Ends the runner and returns its exit code.
    end: async () => { runner.stdin.end(); return (await exited)[0]; },
    exited,
  };
}

// Runners of a test's relay workspace, stopped before the workspace is removed.
const relayStops = new WeakMap<TestContext, (() => Promise<void>)[]>();

function relayWorkspace(context: TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tp-relay-")));
  mkdirSync(join(cwd, "tern"));
  // The fixture agent reads its Tern-path settings from here.
  writeJson(join(cwd, "launch.json"), {});
  const stops: (() => Promise<void>)[] = [];
  relayStops.set(context, stops);
  context.after(async () => {
    for (const stop of stops) await stop();
    rmSync(cwd, { force: true, recursive: true });
  });
  return cwd;
}

test("#8 S-1: a Claude session without a configured mode that switched to plan resumes in plan", async (context) => {
  const cwd = relayWorkspace(context);
  const adapter = { command: process.execPath, args: [acpFixture, "claude"], env: {} };
  const first = relay(context, cwd, { id: "first", profile: "claude", adapter });
  first.request(1, "session/new", { cwd });
  const sessionId = ((await first.reply(1)).result as SessionResult).sessionId;
  first.request(2, "session/set_config_option", { sessionId, configId: "mode", value: "plan" });
  await eventually(() => first.runtime()?.session_config?.mode === "plan");
  const original = first.runtime()!.session_config!;
  assert.equal(await first.end(), 0);

  const second = relay(context, cwd, { id: "second", profile: "claude", adapter, resume: sessionId, original });
  second.request(1, "session/load", { cwd, sessionId });
  const loaded = await second.reply(1);
  assert.equal(loaded.error, undefined, JSON.stringify(loaded.error));
  assert.equal((loaded.result as SessionResult).configOptions!.find(({ id }: { id: string }) => id === "mode")!.currentValue, "plan");
  await eventually(() => second.runtime()?.state === "idle");
  assert.deepEqual(second.runtime()!.session_config, original);
  assert.equal(await second.end(), 0);
  assert.equal(second.runtime()!.state, "exited");
});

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

test("a session open request from the frontend without a usable cwd, sessionId or configOptions is refused with the reason, not a TypeError", async (context) => {
  const cwd = relayWorkspace(context);
  const adapter = { command: process.execPath, args: [acpFixture, "codex"], env: {} };
  const options = 'configOptions must be an array of { configId, value } with a string ID and a string value, or a boolean one marked type: "boolean"';
  for (const [id, method, params, reason] of [
    ["no-cwd", "session/new", {}, "session/new: cwd must be a path"],
    ["load-no-session", "session/load", { cwd }, "session/load: sessionId must be a nonempty string"],
    ["load-empty-session", "session/load", { cwd, sessionId: "" }, "session/load: sessionId must be a nonempty string"],
    ["resume-no-session", "session/resume", { cwd }, "session/resume: sessionId must be a nonempty string"],
    ["fork-no-session", "session/fork", { cwd }, "session/fork: sessionId must be a nonempty string"],
    ["fork-null-session", "session/fork", { cwd, sessionId: null }, "session/fork: sessionId must be a nonempty string"],
    ["fork-empty-session", "session/fork", { cwd, sessionId: "" }, "session/fork: sessionId must be a nonempty string"],
    ["options-not-array", "session/new", { cwd, configOptions: "plan" }, `session/new: ${options}`],
    ["option-empty", "session/new", { cwd, configOptions: [{}] }, `session/new: ${options}`],
    ["option-null", "session/new", { cwd, configOptions: [null] }, `session/new: ${options}`],
    ["option-bad-id", "session/new", { cwd, configOptions: [{ configId: 7, value: "plan" }] }, `session/new: ${options}`],
    ["option-bad-value", "session/new", { cwd, configOptions: [{ configId: "mode", value: { id: "plan" } }] }, `session/new: ${options}`],
    // A boolean value is marked `type: "boolean"`; an unmarked value is a value ID.
    ["option-boolean-string", "session/new", { cwd, configOptions: [{ configId: "flag", type: "boolean", value: "false" }] }, `session/new: ${options}`],
    ["option-unmarked-boolean", "session/new", { cwd, configOptions: [{ configId: "flag", value: true }] }, `session/new: ${options}`],
  ] as const) {
    const runner = relay(context, cwd, { id, profile: "codex", adapter });
    runner.request(1, method, params);
    assert.deepEqual((await runner.reply(1)).error, { code: -32602, message: reason });
    await runner.exited;
    assert.equal(runner.runtime()!.error, reason);
  }
  // Both shapes the pinned ACP SDK schema allows pass the check.
  const recording = { command: process.execPath, args: [join(base, "test", "fixtures", "recording-acp.ts")], env: {} };
  const runner = relay(context, cwd, { id: "options-valid", profile: "codex", adapter: recording });
  runner.request(1, "session/new", { cwd, configOptions: [{ configId: "mode", value: "plan" }, { configId: "flag", type: "boolean", value: false }] });
  const opened = await runner.reply(1);
  assert.equal(opened.error, undefined, JSON.stringify(opened.error));
  assert.equal(await runner.end(), 0);
});

// Round 3 (review t-0230).

test("#8 M-1: an idle-only close is refused while a prompt is queued, claimed or in a running turn; the runner keeps going", async (context) => {
  const run = fixture(context);
  const { root, tp, json, fail, repo, runDirs } = run;
  const source = repo("idle-repo");
  tp(["new", "alpha", "--repo", source]);
  // A slow poll keeps a queued prompt unclaimed until the runner's next poll.
  const started = json(startArgs("alpha", source, "first"), { input: "Fixture task.", env: { TP_RUNNER_POLL_MS: "1000" } });
  const t = threadTools(run, "alpha", started.id);
  const { launch, live: { pid } } = await t.state("idle");
  const project = Project.open(root, "alpha");
  const location = runs.runPath(project, launch.id);
  const closeIfIdle = () => runs.close(project, launch, { ifIdle: true });

  // Queued: the runner checks the request before it claims anything, and refuses it.
  queuePrompt(location, "Summary", "queued");
  assert.throws(closeIfIdle, /is busy/);
  assert.equal((await t.until("queued", ({ completed }) => completed)).completed!.stopReason, "end_turn");
  await t.state("idle");
  // Claimed and not yet settled.
  const claim = join(location, "claimed", `${sha256("claimed")}.json`);
  writeJson(claim, { key: "claimed", text: "Claimed", at: Date.now(), state: "delivering" });
  assert.throws(closeIfIdle, /is busy: a prompt is claimed/);
  writeJson(claim, { key: "claimed", text: "Claimed", at: Date.now(), state: "failed" });
  // A running turn.
  t.prompt("held", "hold for steering");
  await t.until("held", ({ state }) => state === "accepted");
  assert.throws(closeIfIdle, /is busy: a turn is running/);
  // Through the CLI: --fresh without --revoke leaves the launch and its turn alone.
  const before = runDirs("alpha");
  assert.match(fail(["thread", "restart", "alpha", started.id, "--fresh"]).stderr, /working/);
  assert.deepEqual(runDirs("alpha"), before);
  assert.equal(t.show().live.pid, pid);
  t.stop();
  assert.equal((await t.until("held", ({ completed }) => completed)).completed!.stopReason, "cancelled");
  await t.state("idle");
  assert.equal(t.show().live.pid, pid, "every refused close left the same runner running");

  // Idle: accepted, and the runner exits.
  closeIfIdle();
  assert.equal(released(location), true);
  assert.equal(t.show().live.state, "exited");
});

test("#8 M-2: a session that is still opening when open, restart or recover stop waiting fails them with its launch ID; it finishes on its own and no second runner starts", async (context) => {
  const run = fixture(context);
  const { root, tp, json, fail, repo, tools, runDirs } = run;
  const source = repo("slow-repo");
  tp(["new", "alpha", "--repo", source]);
  // An adapter that takes two seconds before it answers, against a half-second wait.
  writeFileSync(join(tools, "acp-slow"), `#!/bin/sh\nsleep 2\nexec ${join(tools, "acp-complete")}\n`, { mode: 0o755 });
  const slow = { TP_CODEX_ACP: join(tools, "acp-slow"), TP_READY_TIMEOUT_MS: "500" };
  const runtime = (id: string) => readJson<RuntimeRecord>(join(root, "alpha", ".state", "runs", id, "runtime.json"));

  const opened = fail(["open", "alpha", "--frontend", "cli", "--no-ticker"], { env: slow });
  const [coordinator] = runDirs("alpha");
  assert.match(opened.stderr, new RegExp(`launch ${coordinator} has not opened its session.*board alpha`));
  await eventually(() => runtime(coordinator)?.state === "idle");
  assert.deepEqual(runDirs("alpha"), [coordinator]);

  const thread = json(startArgs("alpha", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "alpha", thread.id);
  const session = (await t.state("idle")).live.session;
  await t.kill();
  const restarted = fail(["thread", "restart", "alpha", thread.id], { env: slow });
  const second = t.show().launch.id;
  assert.match(restarted.stderr, new RegExp(`launch ${second} has not opened its session.*thread show alpha ${thread.id}`));
  assert.equal((await t.state("idle")).live.session, session);
  assert.equal(t.show().launch.id, second);

  await t.kill();
  const recovered = fail(["recover", "alpha", "--json"], { env: slow });
  const target: RecoverResult = JSON.parse(recovered.stdout).find(({ id }: RecoverResult) => id === thread.id);
  assert.deepEqual([target.outcome, target.state], ["needs_reconcile", "starting"]);
  assert.match(target.reason!, new RegExp(`launch ${target.launchId} has not opened its session`));
  assert.equal((await t.state("idle")).live.session, session);
  assert.equal(t.show().launch.id, target.launchId);
  assert.equal(runDirs("alpha").length, 4);
});

test("#8 S-1: after a coordinator launch ended without a session, tp open needs --fresh even when the default profile changed", async (context) => {
  const run = fixture(context);
  const { tp, json, fail, tools, runDirs } = run;
  tp(["new", "alpha"]);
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

test("#8 O-1: a recheck whose resume fails for another reason than an unknown session fails visibly and opens no new session", async (context) => {
  const run = fixture(context);
  const { tp, json, fail, repo, runDirs } = run;
  const source = repo("recheck-fail-repo");
  tp(["new", "gamma", "--repo", source]);
  const thread = json(startArgs("gamma", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "gamma", thread.id);
  await eventually(() => { const row = t.show(); return row.live.state === "idle" && /Approved/.test(row.report ?? "") && row; });
  tp(["thread", "defer", "gamma", thread.id, "--github", "https://github.com/fixtures/example/issues/1", "--base", thread.base, "--text", "Run the fixture"]);
  const failed = fail(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: run.adapter("codex", { TP_FIXTURE_RESUME_OTHER: "1" }) });
  assert.match(failed.stderr, /resumed a different session/);
  assert.equal(runDirs("gamma").length, 2);
  assert.equal(t.show().live.state, "error");
});

// Round 4 (review t-0232).
test("#8 M-1 r4: a caller withdrawing an idle-only close and the runner taking it never both win; a prompt queued after the withdrawal is delivered by the same runner", async (context) => {
  const run = fixture(context);
  const { root, tp, json, repo, temp } = run;
  const source = repo("withdraw-repo");
  tp(["new", "alpha", "--repo", source]);
  // The runner stops, while this file exists, right after finding itself idle for a request.
  const hold = join(temp, "shutdown-hold");
  const started = json(startArgs("alpha", source, "first"), { input: "Fixture task.", env: { TP_RUNNER_SHUTDOWN_HOLD: hold } });
  const t = threadTools(run, "alpha", started.id);
  const { launch, live: { pid } } = await t.state("idle");
  const project = Project.open(root, "alpha");
  const location = runs.runPath(project, launch.id);

  // The runner found itself idle, then is suspended past the caller's wait: the caller withdraws.
  writeFileSync(hold, "");
  assert.throws(() => runs.close(project, launch, { ifIdle: true }), /stop could not be confirmed/);
  assert.equal(existsSync(`${hold}.held`), true);
  // A prompt right after the caller gave up is queued for that runner, which then resumes.
  t.prompt("after", "Summary");
  assert.equal(t.delivery("after")!.state, "queued");
  rmSync(hold);
  assert.equal((await t.until("after", ({ completed }) => completed)).completed!.stopReason, "end_turn");
  await t.state("idle");
  assert.equal(t.show().live.pid, pid);
  assert.equal(released(location), false);

  // The runner takes the request, but a prompt arrived after it found itself idle: refused, it goes on.
  rmSync(`${hold}.held`);
  writeFileSync(hold, "");
  const refused = requestShutdown(location, true);
  await eventually(() => existsSync(`${hold}.held`));
  queuePrompt(location, "Summary", "raced");
  rmSync(hold);
  assert.equal(await eventually(() => refused()), "a prompt is queued");
  assert.equal((await t.until("raced", ({ completed }) => completed)).completed!.stopReason, "end_turn");
  assert.equal(t.show().live.pid, pid);

  // Exactly one side wins the same request.
  requestShutdown(join(temp), true);
  assert.equal(promptQueue.acceptShutdown(temp), true);
  assert.equal(promptQueue.withdrawShutdown(temp), false);
  requestShutdown(join(temp), true);
  assert.equal(promptQueue.withdrawShutdown(temp), true);
  assert.equal(promptQueue.acceptShutdown(temp), false);
});

test("#8 M-2 r4: running tp recover again while a session is still opening waits for it: still opening fails with needs_reconcile, opened is running; never a second runner", async (context) => {
  const run = fixture(context);
  const { tp, json, fail, repo, tools, runDirs } = run;
  const source = repo("slow-again-repo");
  tp(["new", "alpha", "--repo", source]);
  writeFileSync(join(tools, "acp-slower"), `#!/bin/sh\nsleep 4\nexec ${join(tools, "acp-complete")}\n`, { mode: 0o755 });
  const slow = { TP_CODEX_ACP: join(tools, "acp-slower"), TP_READY_TIMEOUT_MS: "300" };
  const row = (results: RecoverResult[], id: string) => results.find((result) => result.id === id)!;
  const stillOpening = (id: string, launchId: string) => {
    const again = row(JSON.parse(fail(["recover", "alpha", "--json"], { env: { TP_READY_TIMEOUT_MS: "300" } }).stdout), id);
    assert.deepEqual([again.outcome, again.state, again.launchId], ["needs_reconcile", "starting", launchId]);
    assert.match(again.reason!, new RegExp(`launch ${launchId} has not opened its session`));
  };
  const opened = (id: string, launchId: string) => {
    const again = row(json(["recover", "alpha", "--json"]), id);
    assert.deepEqual([again.outcome, again.launchId], ["running", launchId]);
    assert.ok(["idle", "working"].includes(again.state), again.state);
  };

  // After tp open timed out.
  fail(["open", "alpha", "--frontend", "cli", "--no-ticker"], { env: slow });
  const [coordinator] = runDirs("alpha");
  stillOpening("coordinator", coordinator);
  opened("coordinator", coordinator);
  assert.deepEqual(runDirs("alpha"), [coordinator]);

  // After thread restart timed out.
  const thread = json(startArgs("alpha", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "alpha", thread.id);
  await t.state("idle");
  await t.kill();
  fail(["thread", "restart", "alpha", thread.id], { env: slow });
  const restarted = t.show().launch!.id;
  stillOpening(thread.id, restarted);
  opened(thread.id, restarted);

  // After tp recover itself timed out.
  await t.kill();
  const first = row(JSON.parse(fail(["recover", "alpha", "--json"], { env: slow }).stdout), thread.id);
  assert.equal(first.outcome, "needs_reconcile");
  stillOpening(thread.id, first.launchId!);
  opened(thread.id, first.launchId!);
  assert.equal(runDirs("alpha").length, 4);
});

test("#8 M-3 r4: a recheck whose resume hits a temporary service error fails visibly; only a session the client no longer knows falls back to a new one", async (context) => {
  const run = fixture(context);
  const { temp, tp, json, fail, repo, runDirs } = run;
  const source = repo("recheck-transient-repo");
  tp(["new", "gamma", "--repo", source]);
  const thread = json(startArgs("gamma", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "gamma", thread.id);
  const original = (await eventually(() => { const row = t.show(); return row.live.state === "idle" && /Approved/.test(row.report ?? "") && row; }) as ShownThread).live.session;
  tp(["thread", "defer", "gamma", thread.id, "--github", "https://github.com/fixtures/example/issues/1", "--base", thread.base, "--text", "Run the fixture"]);

  // -32603: the session may still exist, so it is not replaced.
  const failed = fail(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: run.adapter("codex", { TP_FIXTURE_LOAD_UNAVAILABLE: "1" }) });
  assert.match(failed.stderr, new RegExp(`could not resume session ${original}: Session service temporarily unavailable`));
  assert.match(failed.stderr, /thread recheck gamma \S+ --ref \S+ --fresh/);
  assert.equal(runDirs("gamma").length, 2);
  assert.equal(t.show().live.state, "error");
  assert.equal(t.show().live.resume_failed, false);

  // An expired session: the controlled fallback to a new session.
  const expired = join(temp, "expired");
  writeFileSync(expired, "");
  const rechecked = json(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: run.adapter("codex", { TP_FIXTURE_EXPIRED_SESSION: expired }) });
  assert.equal(runDirs("gamma").length, 4);
  assert.equal(rechecked.launch.fresh_from.session, original);
  assert.notEqual((await t.state("idle")).live.session, original);
});

test("#8 S-1 r4: a recheck whose session is still opening when the wait ends fails with its launch ID and leaves it running", async (context) => {
  const run = fixture(context);
  const { tp, json, fail, repo, tools, runDirs } = run;
  const source = repo("recheck-stall-repo");
  tp(["new", "gamma", "--repo", source]);
  const thread = json(startArgs("gamma", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "gamma", thread.id);
  await eventually(() => { const row = t.show(); return row.live.state === "idle" && /Approved/.test(row.report ?? "") && row; });
  tp(["thread", "defer", "gamma", thread.id, "--github", "https://github.com/fixtures/example/issues/1", "--base", thread.base, "--text", "Run the fixture"]);
  // An adapter that does not answer within the recheck's 15-second wait.
  writeFileSync(join(tools, "acp-stall"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
  const failed = fail(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: { TP_CODEX_ACP: join(tools, "acp-stall"), TP_READY_TIMEOUT_MS: "500" } });
  const launch = t.show().launch.id;
  assert.match(failed.stderr, new RegExp(`launch ${launch} has not opened its session.*thread show gamma ${thread.id}`));
  assert.equal(runDirs("gamma").length, 2);
  assert.equal(t.show().live.state, "starting");
});

// Round 5 (review t-0233).
test("#8 M-1 r5: once the runner accepted a close, nothing more is queued for it, even after the caller stopped waiting; a refusal reopens it", async (context) => {
  const run = fixture(context);
  const { root, tp, json, fail, repo, temp } = run;
  const source = repo("accepted-repo");
  tp(["new", "alpha", "--repo", source]);
  const hold = join(temp, "shutdown-hold");
  const started = json(startArgs("alpha", source, "first"), { input: "Fixture task.", env: { TP_RUNNER_SHUTDOWN_HOLD: hold } });
  const t = threadTools(run, "alpha", started.id);
  const { launch, live: { pid } } = await t.state("idle");
  const project = Project.open(root, "alpha");
  const location = runs.runPath(project, launch.id);
  const queued = () => readdirSync(join(location, "queue")).length;

  // The test takes the request in the runner's place while the runner is held before taking it:
  // with the request accepted, a prompt is refused and nothing is queued.
  writeFileSync(hold, "");
  requestShutdown(location, true);
  await eventually(() => existsSync(`${hold}.held`));
  assert.equal(promptQueue.acceptShutdown(location), true);
  assert.match(fail(["thread", "prompt", "alpha", started.id, "--request-id", "early", "--text", "Summary"]).stderr, new RegExp(`launch ${launch.id} is stopping`));
  assert.equal(queued(), 0);
  // Without the accepted request the runner takes prompts again.
  rmSync(join(location, "shutdown-accepted.json"));
  rmSync(hold);
  rmSync(`${hold}.held`);
  t.prompt("again", "Summary");
  assert.equal((await t.until("again", ({ completed }) => completed)).completed!.stopReason, "end_turn");
  await t.state("idle");

  // The runner took the request, then is suspended past both of the caller's waits.
  writeFileSync(hold, "accepted");
  assert.throws(() => runs.close(project, launch, { ifIdle: true }), /stop could not be confirmed/);
  assert.equal(existsSync(join(location, "shutdown-accepted.json")), true);
  assert.equal(t.show().live.stopping, true);
  assert.match(fail(["thread", "prompt", "alpha", started.id, "--request-id", "late", "--text", "Summary"]).stderr, new RegExp(`launch ${launch.id} is stopping`));
  assert.equal(queued(), 0);
  assert.equal(t.delivery("late"), null);
  // Released, it exits as accepted; nothing was left behind.
  rmSync(hold);
  await t.state("exited");
  assert.equal(released(location), true);
  assert.equal(queued(), 0);
  assert.equal(pid, t.show().live.pid);

});

test("#8 M-3 r5 (unit): only an error about the session itself is an unknown session; \"an unknown error\" from the session service is not", async () => {
  const { unknownSession } = await import("../orchestrator/acp-client.ts");
  for (const error of [{ code: -32002, message: "Resource not found" }, { code: -32602, message: "Unknown session" }, { code: -32602, message: "Fixture session expired" },
    { message: "Session not found" }, { message: "session id was not found" }, { message: "No such session: abc" }, { message: "Session does not exist" }]) {
    assert.equal(unknownSession(error), true, error.message);
  }
  for (const error of [{ code: -32603, message: "Session service returned an unknown error" }, { code: -32603, message: "Session service temporarily unavailable" },
    { message: "unknown error while loading the session" }, { message: "Internal error" }, {}]) {
    assert.equal(unknownSession(error), false, error.message);
  }

});

test("#8 M-3 r5: a recheck whose load fails with \"an unknown error\" from the session service fails visibly; \"Unknown session\" (-32002) falls back", async (context) => {
  const run = fixture(context);
  const { tp, json, fail, repo, runDirs } = run;
  const source = repo("recheck-unknown-error-repo");
  tp(["new", "gamma", "--repo", source]);
  const thread = json(startArgs("gamma", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "gamma", thread.id);
  const original = (await eventually(() => { const row = t.show(); return row.live.state === "idle" && /Approved/.test(row.report ?? "") && row; }) as ShownThread).live.session;
  tp(["thread", "defer", "gamma", thread.id, "--github", "https://github.com/fixtures/example/issues/1", "--base", thread.base, "--text", "Run the fixture"]);
  const loadError = (error: AcpError) => run.adapter("codex", { TP_FIXTURE_LOAD_ERROR: JSON.stringify(error) });
  const failed = fail(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: loadError({ code: -32603, message: "Session service returned an unknown error" }) });
  assert.match(failed.stderr, new RegExp(`could not resume session ${original}: Session service returned an unknown error`));
  assert.equal(runDirs("gamma").length, 2);
  assert.deepEqual([t.show().live.state, t.show().live.resume_failed, t.show().live.session], ["error", false, original]);
  // "Unknown session" with ACP's resource-not-found code: the controlled fallback.
  const rechecked = json(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: loadError({ code: -32002, message: "Unknown session" }) });
  assert.equal(runDirs("gamma").length, 4);
  assert.equal(rechecked.launch.fresh_from.session, original);
});

test("#8 S-2 r5: retrying a recheck whose fallback session failed to open keeps the original session as its source", async (context) => {
  const run = fixture(context);
  const { temp, tp, json, fail, repo, runDirs } = run;
  const source = repo("recheck-retry-repo");
  tp(["new", "gamma", "--repo", source]);
  const thread = json(startArgs("gamma", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "gamma", thread.id);
  const original = (await eventually(() => { const row = t.show(); return row.live.state === "idle" && /Approved/.test(row.report ?? "") && row; }) as ShownThread).live.session;
  tp(["thread", "defer", "gamma", thread.id, "--github", "https://github.com/fixtures/example/issues/1", "--base", thread.base, "--text", "Run the fixture"]);
  const expired = join(temp, "expired");
  writeFileSync(expired, "");
  // The session expired, and the fallback's new session cannot be opened either.
  fail(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: run.adapter("codex", { TP_FIXTURE_EXPIRED_SESSION: expired, TP_FIXTURE_NEW_ERROR: "1" }) });
  assert.equal(runDirs("gamma").length, 3);
  const fallback = t.show().launch;
  assert.equal(fallback.fresh_from!.session, original);
  assert.equal(t.show().live.state, "error");
  // The retry opens a new session that still records the original one as its source.
  const retried = json(["thread", "recheck", "gamma", thread.id, "--ref", thread.base]);
  assert.equal(runDirs("gamma").length, 4);
  assert.notEqual(retried.launch.id, fallback.id);
  assert.deepEqual(retried.launch.fresh_from, fallback.fresh_from);
  assert.deepEqual(t.launchFile().fresh_from, fallback.fresh_from);
  assert.notEqual((await t.state("idle")).live.session, original);
});

// The preflight read itself has no point a test can stop at (and ensure() starts no runner while a
// request is waiting), so this covers the request reaching a freshly resumed runner, not that race.
test("#8 S-3 r5: an idle-only request that reaches a freshly resumed runner is answered by its poll without a runner error", async (context) => {
  const run = fixture(context);
  const { root, tp, json, repo } = run;
  const source = repo("early-request-repo");
  tp(["new", "alpha", "--repo", source]);
  const started = json(startArgs("alpha", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "alpha", started.id);
  const { launch } = await t.state("idle");
  await t.kill();
  const resumed = json(["thread", "restart", "alpha", started.id], { env: { TP_RUNNER_POLL_MS: "1000" } });
  const project = Project.open(root, "alpha");
  const location = runs.runPath(project, resumed.launch.id);
  const refused = requestShutdown(location, true);
  await eventually(() => refused() || released(location));
  assert.notEqual(resumed.launch.id, launch.id);
  assert.equal(readJson<RuntimeRecord>(join(location, "runtime.json"))!.error ?? "", "");
});

// Round 6 (review t-0234).
test("#8 M-3 r6 (unit): an invalid session configuration is not an unknown session; a session that has expired is", async () => {
  const { unknownSession } = await import("../orchestrator/acp-client.ts");
  for (const error of [{ code: -32602, message: "Session has expired" }, { message: "session was expired" }, { message: "Session is missing" },
    { message: "Session no longer exists" }, { message: "session id does not exist" }, { message: "Unknown session: abc" }, { message: "nonexistent session" }]) {
    assert.equal(unknownSession(error), true, error.message);
  }
  for (const error of [{ code: -32603, message: "Invalid session configuration" }, { message: "Unknown session mode" }, { message: "missing session token" },
    { message: "expired session parameters" }, { message: "Invalid session" }, { code: -32603, message: "Session service returned an unknown error" }]) {
    assert.equal(unknownSession(error), false, error.message);
  }
});

test("#8 M-3 r6: a recheck whose load fails with an invalid session configuration fails visibly and keeps the session; \"Session has expired\" falls back with its source", async (context) => {
  const run = fixture(context);
  const { tp, json, fail, repo, runDirs } = run;
  const source = repo("recheck-invalid-config-repo");
  tp(["new", "gamma", "--repo", source]);
  const thread = json(startArgs("gamma", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "gamma", thread.id);
  const original = (await eventually(() => { const row = t.show(); return row.live.state === "idle" && /Approved/.test(row.report ?? "") && row; }) as ShownThread).live.session;
  tp(["thread", "defer", "gamma", thread.id, "--github", "https://github.com/fixtures/example/issues/1", "--base", thread.base, "--text", "Run the fixture"]);
  const loadError = (error: AcpError) => run.adapter("codex", { TP_FIXTURE_LOAD_ERROR: JSON.stringify(error) });
  const failed = fail(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: loadError({ code: -32603, message: "Invalid session configuration" }) });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, new RegExp(`could not resume session ${original}: Invalid session configuration`));
  assert.equal(runDirs("gamma").length, 2);
  assert.deepEqual([t.show().live.state, t.show().live.resume_failed, t.show().live.session], ["error", false, original]);
  const attempt = t.show().launch.id;
  const rechecked = json(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: loadError({ code: -32602, message: "Session has expired" }) });
  assert.equal(runDirs("gamma").length, 4);
  const resumeAttempt = rechecked.launch.fresh_from.launch;
  assert.notEqual(resumeAttempt, attempt);
  assert.deepEqual(rechecked.launch.fresh_from, { launch: resumeAttempt, session: original });
  assert.notEqual((await t.state("idle")).live.session, original);
});

// #15 (review t-0234 r6 M-3): "missing" with an object names a missing argument, not a missing session.
test("#15 M-3 (unit): \"Session is missing a required token\" is not an unknown session; the session-gone messages still are", async () => {
  const { unknownSession } = await import("../orchestrator/acp-client.ts");
  for (const error of [{ code: -32002, message: "Resource not found" }, { message: "Unknown session" }, { message: "Session has expired" },
    { message: "Session not found" }, { message: "Session does not exist" }, { message: "Session no longer exists" }, { message: "no such session" },
    { message: "Session is missing" }, { message: "session was missing." }]) {
    assert.equal(unknownSession(error), true, error.message);
  }
  for (const error of [{ code: -32602, message: "Session is missing a required token" }, { message: "session was missing its credentials" },
    { message: "Session missing required parameter cwd" }]) {
    assert.equal(unknownSession(error), false, error.message);
  }
});

test("#15 M-3: a recheck whose load fails with \"Session is missing a required token\" fails visibly and keeps the original session", async (context) => {
  const run = fixture(context);
  const { tp, json, fail, repo, runDirs } = run;
  const source = repo("recheck-missing-token-repo");
  tp(["new", "gamma", "--repo", source]);
  const thread = json(startArgs("gamma", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "gamma", thread.id);
  const original = (await eventually(() => { const row = t.show(); return row.live.state === "idle" && /Approved/.test(row.report ?? "") && row; }) as ShownThread).live.session;
  tp(["thread", "defer", "gamma", thread.id, "--github", "https://github.com/fixtures/example/issues/1", "--base", thread.base, "--text", "Run the fixture"]);
  const failed = fail(["thread", "recheck", "gamma", thread.id, "--ref", thread.base],
    { env: run.adapter("codex", { TP_FIXTURE_LOAD_ERROR: JSON.stringify({ code: -32602, message: "Session is missing a required token" }) }) });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, new RegExp(`could not resume session ${original}: Session is missing a required token`));
  // The resume attempt is the only new launch: no fallback session was opened.
  assert.equal(runDirs("gamma").length, 2);
  assert.deepEqual([t.show().live.state, t.show().live.resume_failed, t.show().live.session], ["error", false, original]);
});

// #15 review t-0237 S-4: the clause must name the session as gone; an attribute, token or
// parameter of the session is a configuration error that keeps the original session.
test("#15 r1 S-4 (unit): \"Unknown session attribute\" keeps the session; \"Session is missing from storage\" does not", async () => {
  const { unknownSession } = await import("../orchestrator/acp-client.ts");
  for (const message of ["Unknown session", "Unknown session: abc", "Unknown session 4b391461-00bb", "Session not found", "Session not found in storage",
    "Session has expired", "Session is missing from storage", "session id was not found", "Session no longer exists"]) {
    assert.equal(unknownSession({ message }), true, message);
  }
  for (const message of ["Unknown session attribute", "Unknown session attribute: color", "Session is missing a required token", "Unknown session mode",
    "Invalid session configuration", "Session has expired credentials", "Session not found handler", "Session parameter cwd is missing"]) {
    assert.equal(unknownSession({ code: -32602, message }), false, message);
  }
});

// #15 review t-0244 S-1: -32002 is about the session only unless it names another resource
// (ACP resourceNotFound carries data.uri; sessionNotFound carries data.sessionId).
test("#15 r2 S-1 (unit): a -32002 that names a missing file keeps the session; sessionNotFound and a bare -32002 do not", async () => {
  const { unknownSession } = await import("../orchestrator/acp-client.ts");
  for (const error of [{ code: -32002, message: "Resource not found", data: { sessionId: "s-1" } }, { code: -32002, message: "Resource not found" },
    { code: -32002, message: "Resource not found", data: { uri: "file:///x", sessionId: "s-1" } }, { message: "Unknown session ID: abc-123" },
    { message: "No such session: abc" }, { message: "no such session" }]) {
    assert.equal(unknownSession(error), true, JSON.stringify(error));
  }
  for (const error of [{ code: -32002, message: "Resource not found: file:///fixture/missing-input", data: { uri: "file:///fixture/missing-input" } },
    { message: "No such session attribute" }, { message: "No such session option mode" }]) {
    assert.equal(unknownSession(error), false, JSON.stringify(error));
  }
});

test("#15 r2 S-1: a recheck whose load reports a missing file (-32002 with data.uri) fails visibly and keeps the session", async (context) => {
  const run = fixture(context);
  const { tp, json, fail, repo, runDirs } = run;
  const source = repo("recheck-missing-file-repo");
  tp(["new", "gamma", "--repo", source]);
  const thread = json(startArgs("gamma", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "gamma", thread.id);
  const original = (await eventually(() => { const row = t.show(); return row.live.state === "idle" && /Approved/.test(row.report ?? "") && row; }) as ShownThread).live.session;
  tp(["thread", "defer", "gamma", thread.id, "--github", "https://github.com/fixtures/example/issues/1", "--base", thread.base, "--text", "Run the fixture"]);
  const missing = { code: -32002, message: "Resource not found: file:///fixture/missing-input", data: { uri: "file:///fixture/missing-input" } };
  const failed = fail(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: run.adapter("codex", { TP_FIXTURE_LOAD_ERROR: JSON.stringify(missing) }) });
  assert.match(failed.stderr, new RegExp(`could not resume session ${original}: Resource not found: file:///fixture/missing-input`));
  assert.equal(runDirs("gamma").length, 2);
  assert.deepEqual([t.show().live.state, t.show().live.resume_failed, t.show().live.session], ["error", false, original]);
});
