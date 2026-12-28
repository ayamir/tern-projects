import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { quote, readJson, writeJson } from "../src/core/lib.ts";
import { prefix } from "../src/core/project.ts";
import { deliveries } from "../src/runtime/prompt-queue.ts";
import type { LaunchRecord, LiveState, ThreadRecord } from "../src/core/types.ts";
import { eventually, fixture, startArgs } from "./fixtures/runs.ts";

type Status = LiveState & { enabled: boolean; profile: string; launch: LaunchRecord | null };
type Fixture = ReturnType<typeof fixture>;

const runPath = (run: Fixture, slug: string, id: string) => join(run.root, slug, ".state", "runs", id);
const nudges = (run: Fixture, slug: string, id: string) => deliveries(runPath(run, slug, id), { write: false })
  .filter(({ text }) => text.startsWith("[tp inbox]"));

async function readyCoordinator(run: Fixture, slug: string) {
  const { coordinator: { launchId } } = run.json<{ coordinator: { launchId: string } }>(["open", slug, "--frontend", "cli", "--no-ticker"]);
  const idle = await eventually(() => {
    const data = run.json<{ coordinator: LiveState }>(["board", slug, "--frontend", "cli"]).coordinator;
    return data.state === "idle" && data;
  });
  return { launchId, session: idle.session };
}

async function completeThread(run: Fixture, slug: string, repo: string, request: string) {
  const { id } = run.json<ThreadRecord>(startArgs(slug, repo, request), { input: "Fixture work." });
  await eventually(() => {
    const { live, report } = run.json(["thread", "show", slug, id]);
    return live.state === "idle" && /Approved in fixture/.test(report ?? "");
  });
  run.tp(["report", "--thread", `${slug}/${id}`, "--percent", "100", "--activity", "Done"]);
  run.tp(["ticker", "tick", slug]);
  return id;
}

test("without a dispatcher an ordinary thread completion still nudges the coordinator", async (context) => {
  const run = fixture(context), slug = "legacy", repo = run.repo("worker");
  run.tp(["init", slug, "--repo", repo]);
  const coordinator = await readyCoordinator(run, slug);
  const id = await completeThread(run, slug, repo, "legacy");
  await eventually(() => nudges(run, slug, coordinator.launchId).some(({ completed, text }) => completed && text.includes(`${id} completed`)));
  assert.doesNotMatch(nudges(run, slug, coordinator.launchId)[0].text, /coordinator prompt/);
});

test("a project opts in to a separate dispatcher and reuses its launch", async (context) => {
  const run = fixture(context), slug = "dispatch";
  run.tp(["init", slug, "--coordinator-profile", "claude"]);
  const status = () => run.json<Status>(["dispatcher", "status", slug]);
  assert.deepEqual(status(), { enabled: false, profile: "claude", state: "unstarted", ended: false, launch: null });

  const [first, second] = await Promise.all([1, 2].map(() => run.background(["dispatcher", "start", slug, "--json"])));
  for (const result of [first, second]) assert.equal(result.status, 0, result.stderr);
  const active = await eventually(() => {
    const data = status();
    return data.state === "idle" && data;
  });
  assert.equal(active.enabled, true);
  assert.ok(active.pid);
  assert.equal(JSON.parse(first.stdout).launch.id, active.launch?.id);
  assert.equal(JSON.parse(second.stdout).launch.id, active.launch?.id);
  assert.deepEqual(run.runDirs(slug), [active.launch?.id]);
  assert.equal(readJson(join(run.root, slug, ".state", "coordinator.json")), null);
});

test("the ticker delivers completion nudges only to the enabled dispatcher and falls back after stop", async (context) => {
  const run = fixture(context), slug = "routing", repo = run.repo("worker");
  run.tp(["init", slug, "--repo", repo]);
  const coordinator = await readyCoordinator(run, slug);
  const dispatcher = run.json<Status>(["dispatcher", "start", slug]);
  const status = () => run.json<Status>(["dispatcher", "status", slug]);
  await eventually(() => status().state === "idle");
  run.tp(["dispatcher", "prompt", slug, "--text", "ask structured"]);
  const input = await eventually(() => status().interactions?.[0]) as { id: string };
  const id = await completeThread(run, slug, repo, "dispatcher");
  const received = () => nudges(run, slug, dispatcher.launch!.id);
  assert.deepEqual(received(), [], "a blocked dispatcher does not receive a nudge");
  assert.deepEqual(nudges(run, slug, coordinator.launchId), []);
  run.tp(["interaction", "answer", slug, input.id, "--text", "yaml"]);
  await eventually(() => status().state === "idle");
  run.tp(["ticker", "tick", slug]);
  await eventually(() => received().some(({ completed, text }) => completed && text.includes(`${id} completed`)));
  run.tp(["ticker", "tick", slug]);
  assert.equal(received().length, 1, "the same completion is only queued once");
  assert.deepEqual(nudges(run, slug, coordinator.launchId), []);

  // The handoff line is a command the dispatcher can run as printed, from the project directory.
  const [, refresh, handoff] = received()[0].text.split("\n");
  assert.match(refresh, /^Run .+ context --active$/);
  assert.equal(handoff, `Handoff to coordinator: ${prefix(run.root)} coordinator prompt ${slug} --text …`);
  writeFileSync(join(run.tools, "mise"), `#!/bin/sh\nprintf '%s\\n' ${quote(process.execPath)}\n`, { mode: 0o755 });
  const sent = spawnSync("/bin/sh", ["-c", handoff.slice("Handoff to coordinator: ".length).replace("…", "from-dispatcher")],
    { cwd: join(run.root, slug), env: run.env, encoding: "utf8" });
  assert.equal(sent.status, 0, sent.stderr);
  await eventually(() => deliveries(runPath(run, slug, coordinator.launchId), { write: false })
    .some(({ completed, text }) => completed && text === "from-dispatcher"));

  const stopped = run.json<Status>(["dispatcher", "stop", slug]);
  assert.equal(stopped.enabled, false);
  assert.equal(stopped.ended, true);
  const next = await completeThread(run, slug, repo, "fallback");
  await eventually(() => nudges(run, slug, coordinator.launchId).some(({ completed, text }) => completed && text.includes(`${next} completed`)));
  assert.doesNotMatch(nudges(run, slug, coordinator.launchId).map(({ text }) => text).join("\n"), new RegExp(`${id} completed|coordinator prompt`));
});

test("re-enabling a dispatcher does not replay an undelivered nudge already handed to the coordinator", async (context) => {
  const run = fixture(context), slug = "handoff", repo = run.repo("worker");
  run.tp(["init", slug, "--repo", repo]);
  const coordinator = await readyCoordinator(run, slug);
  run.json(["dispatcher", "start", slug]);
  const status = () => run.json<Status>(["dispatcher", "status", slug]);
  const prior = await eventually(() => {
    const data = status();
    return data.state === "idle" && data;
  });
  assert.ok(prior.pid);
  process.kill(-prior.pid, "SIGSTOP");
  const id = await completeThread(run, slug, repo, "handoff");
  assert.deepEqual(nudges(run, slug, prior.launch!.id).map(({ state }) => state), ["queued"]);
  process.kill(-prior.pid, "SIGKILL");
  await eventually(() => status().ended);

  run.tp(["dispatcher", "stop", slug]);
  run.tp(["ticker", "tick", slug]);
  await eventually(() => nudges(run, slug, coordinator.launchId).some(({ completed, text }) => completed && text.includes(`${id} completed`)));
  const next = run.json<Status>(["dispatcher", "start", slug]);
  await eventually(() => status().state === "idle");
  run.tp(["ticker", "tick", slug]);
  assert.deepEqual(nudges(run, slug, next.launch!.id), []);
});

test("dispatcher prompt deduplicates input and restart fresh leaves the coordinator session intact", async (context) => {
  const run = fixture(context), slug = "sessions";
  run.tp(["init", slug]);
  writeJson(join(run.root, "config.json"), { profiles: { ops: { provider: "codex" }, review: { provider: "claude" } } });
  run.tp(["set", slug, "coordinator_profiles", "codex"]);
  run.tp(["set", slug, "thread_profiles", "review"]);
  run.tp(["set", slug, "dispatcher_profile", "ops"]);
  const coordinator = await readyCoordinator(run, slug);
  const command = (action: string, ...args: string[]) => run.json<Status>(["dispatcher", action, slug, ...args]);
  command("start");
  const initial = await eventually(() => {
    const data = command("status");
    return data.state === "idle" && data;
  });
  assert.equal(initial.profile, "ops", "dispatcher profiles may come straight from the root registry");
  assert.ok(initial.session);
  const prompt = ["dispatcher", "prompt", slug, "--request-id", "dispatch-note", "--text-file", "-"];
  for (let i = 0; i < 2; i++) run.json(prompt, { input: "Coordinate the fixture rollout." });
  const receipts = () => deliveries(runPath(run, slug, initial.launch!.id), { write: false }).filter(({ key }) => key === "dispatch-note");
  await eventually(() => receipts()[0]?.completed);
  assert.equal(receipts().length, 1);
  assert.match(run.fail(prompt, { input: "Different input." }).stderr, /already has different text/);

  const resumed = command("restart");
  assert.notEqual(resumed.launch?.id, initial.launch?.id);
  assert.equal(resumed.session, initial.session);
  await eventually(() => command("status").state === "idle");
  const fresh = command("restart", "--fresh");
  assert.equal(fresh.launch?.fresh_from?.launch, resumed.launch?.id);
  assert.notEqual(fresh.session, initial.session);
  assert.ok(fresh.session);
  assert.deepEqual(await readyCoordinator(run, slug), coordinator);
  assert.deepEqual(deliveries(runPath(run, slug, coordinator.launchId), { write: false }).map(({ key }) => key), ["launch"]);

  await eventually(() => command("status").state === "idle");
  assert.equal(command("restart", "--profile", "review", "--fresh").profile, "review");
  command("stop");
  assert.match(run.fail(["dispatcher", "start", slug, "--if-enabled"]).stderr, /dispatcher is disabled/);
  assert.equal(command("status").enabled, false);
});

test("an ended dispatcher keeps its Inbox pending until recovery resumes its session", async (context) => {
  const run = fixture(context), slug = "recovery", repo = run.repo("worker");
  run.tp(["init", slug, "--repo", repo]);
  const coordinator = await readyCoordinator(run, slug);
  run.json(["dispatcher", "start", slug]);
  const status = () => run.json<Status>(["dispatcher", "status", slug]);
  const initial = await eventually(() => {
    const data = status();
    return data.state === "idle" && data;
  });
  assert.ok(initial.pid);
  process.kill(-initial.pid, "SIGKILL");
  await eventually(() => status().ended);

  const id = await completeThread(run, slug, repo, "offline");
  assert.deepEqual(nudges(run, slug, coordinator.launchId), []);
  const recovered = run.json<{ id: string; launchId: string; previousLaunchId?: string; outcome: string }[]>(["recover", slug]);
  const next = recovered.find((entry) => entry.id === "dispatcher");
  assert.equal(next?.outcome, "restarted");
  assert.equal(next?.previousLaunchId, initial.launch?.id);
  const resumed = await eventually(() => {
    const data = status();
    return data.state === "idle" && data;
  });
  assert.equal(resumed.launch?.id, next?.launchId);
  assert.equal(resumed.session, initial.session);
  run.tp(["ticker", "tick", slug]);
  await eventually(() => nudges(run, slug, next!.launchId).some(({ completed, text }) => completed && text.includes(`${id} completed`)));
  assert.deepEqual(nudges(run, slug, coordinator.launchId), []);
});

test("context shows the live dispatcher and pending gates", async (context) => {
  const run = fixture(context), slug = "blackboard";
  run.tp(["init", slug]);
  run.tp(["dispatcher", "start", slug]);
  await eventually(() => run.json<Status>(["dispatcher", "status", slug]).state === "idle");
  run.tp(["gate", "add", slug, "--kind", "merge", "--title", "测试发布", "--summary", "冻结候选版本", "--ref", "https://github.com/example/project/pull/8"]);
  run.tp(["gate", "add", slug, "--kind", "decision", "--title", "已处理事项", "--summary", "无"]);
  run.tp(["gate", "resolve", slug, "g-0002", "--action", "defer"]);
  const printed = run.tp(["context", slug, "--frontend", "cli"]);
  assert.match(printed, /^Dispatcher: codex · idle$/m);
  assert.match(printed, /## Pending Gates\n- g-0001 · merge · 测试发布 · https:\/\/github\.com\/example\/project\/pull\/8/);
  assert.doesNotMatch(printed, /g-0002/);
  assert.deepEqual(run.json(["context", slug]).pendingGates.map(({ id }: { id: string }) => id), ["g-0001"]);
  run.tp(["dispatcher", "stop", slug]);
  assert.doesNotMatch(run.tp(["context", slug]), /^Dispatcher:/m);
});
