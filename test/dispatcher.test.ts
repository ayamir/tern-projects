import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { quote, readJson, writeJson } from "../src/core/lib.ts";
import { prefix, Project } from "../src/core/project.ts";
import * as inbox from "../src/core/inbox.ts";
import { deliveries } from "../src/runtime/prompt-queue.ts";
import { tick } from "../src/runtime/ticker.ts";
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

async function completeThread(run: Fixture, slug: string, repo: string, request: string, options: string[] = []) {
  const { id } = run.json<ThreadRecord>([...startArgs(slug, repo, request), ...options], { input: "Fixture work." });
  await eventually(() => {
    const { live, report } = run.json(["thread", "show", slug, id]);
    return live.state === "idle" && /Approved in fixture/.test(report ?? "");
  });
  run.tp(["report", "--thread", `${slug}/${id}`, "--percent", "100", "--activity", "Done"]);
  run.tp(["ticker", "tick", slug]);
  return id;
}

test("a researcher report reaches only the coordinator while the dispatcher is blocked", async (context) => {
  const run = fixture(context), slug = "research", repo = run.repo("source");
  run.tp(["init", slug, "--repo", repo]);
  const coordinator = await readyCoordinator(run, slug);
  const { launch } = run.json<Status>(["dispatcher", "start", slug]);
  run.tp(["dispatcher", "prompt", slug, "--text", "ask structured"]);
  const status = () => run.json<Status>(["dispatcher", "status", slug]);
  await eventually(() => status().state === "blocked");

  const id = await completeThread(run, slug, repo, "research", ["--role", "researcher", "--title", "Timing study"]);
  const project = Project.open(run.root, slug);
  const completion = inbox.unhandled(project).find(({ kind, subject }) => kind === "thread-completion" && subject === id)!;
  const received = () => nudges(run, slug, coordinator.launchId);
  const delivery = await eventually(() => received().find(({ completed }) => completed), 5_000);
  assert.ok(delivery.text.includes(`${id} · Timing study`));
  assert.ok(delivery.text.includes(`threads/${id}.md`));
  assert.ok(delivery.text.includes("Approved in fixture."));
  assert.match(delivery.text, /## Next\n\n- Review the result/);

  const worker = await completeThread(run, slug, repo, "also-pending");
  assert.deepEqual(nudges(run, slug, launch!.id), []);
  assert.equal(status().state, "blocked");
  assert.ok(existsSync(project.path("inbox", "done", `${completion.id}.md`)));
  assert.ok(!inbox.unhandled(project).some((item) => item.id === completion.id));
  const later = Date.now() + 8 * 86_400_000;
  tick(project, { at: later, started: "2026-01-01T00:00:00.000Z" });
  const thread = run.json<ThreadRecord>(["thread", "show", slug, id]);
  assert.equal(thread.acked_report_hash, thread.report_hash);
  assert.equal(thread.status, "open");
  assert.equal(received().length, 1);

  const input = status().interactions![0] as { id: string };
  run.tp(["interaction", "answer", slug, input.id, "--text", "yaml"]);
  await eventually(() => status().state === "idle");
  run.tp(["ticker", "tick", slug]);
  const sent = await eventually(() => nudges(run, slug, launch!.id).find(({ completed }) => completed));
  assert.match(sent.text, new RegExp(`${worker} completed`));
  assert.ok(!sent.text.includes(id));
});

test("research waits for a coordinator and each receipt acknowledges only its own report", async (context) => {
  const run = fixture(context), slug = "research-versions", repo = run.repo("source");
  run.tp(["init", slug, "--repo", repo]);
  const dispatcher = run.json<Status>(["dispatcher", "start", slug]);
  const id = await completeThread(run, slug, repo, "versions", ["--role", "researcher"]);
  const project = Project.open(run.root, slug);
  const completions = () => inbox.unhandled(project).filter(({ kind }) => kind === "thread-completion");
  assert.equal(completions().length, 1);
  assert.deepEqual(nudges(run, slug, dispatcher.launch!.id), []);

  const coordinator = await readyCoordinator(run, slug);
  const pid = run.json<{ coordinator: LiveState }>(["board", slug]).coordinator.pid!;
  const received = () => nudges(run, slug, coordinator.launchId);
  const show = () => run.json<ThreadRecord>(["thread", "show", slug, id]);
  const tickNow = () => run.tp(["ticker", "tick", slug]);
  process.kill(-pid, "SIGSTOP");
  try {
    tickNow();
    assert.deepEqual(received().map(({ state }) => state), ["queued"]);
    const thread = show();
    writeFileSync(join(thread.thread_dir, "report.md"), "## Report\n\nUpdated results.\n\n## Next\n\n1. Check again\n");
    tickNow();
    assert.equal(completions().length, 2);
    assert.equal(show().acked_report_hash, undefined);
  } finally { process.kill(-pid, "SIGCONT"); }

  // The delivery receipt can be visible before the runner publishes its idle state.
  await eventually(() => received()[0]?.completed && run.json<{ coordinator: LiveState }>(["board", slug]).coordinator.state === "idle");
  process.kill(-pid, "SIGSTOP");
  try {
    tickNow();
    assert.equal(completions().length, 1);
    assert.notEqual(show().acked_report_hash, show().report_hash);
    assert.match(received()[0].text, /Approved in fixture\./);
    assert.match(received()[1].text, /Updated results\.[\s\S]*1\. Check again/);
  } finally { process.kill(-pid, "SIGCONT"); }

  await eventually(() => received()[1]?.completed);
  tickNow();
  assert.equal(show().acked_report_hash, show().report_hash);
  assert.equal(completions().length, 0);
  assert.deepEqual(nudges(run, slug, dispatcher.launch!.id), []);
});

test("with the coordinator busy, worker and reviewer PR reports still reach the dispatcher", async (context) => {
  const run = fixture(context), slug = "pr-routing", repo = run.repo("source");
  run.tp(["init", slug, "--repo", repo]);
  assert.equal(spawnSync("git", ["-C", repo, "remote", "add", "origin", "https://github.com/fixture/source.git"]).status, 0);
  const prData = join(run.temp, "pr.json");
  writeFileSync(join(run.tools, "gh"), `#!/bin/sh
case "$*" in
  'pr view '*) cat ${quote(prData)} ;;
  'pr list '*) echo '[]' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const pr = "https://github.com/fixture/source/pull/1";
  const coordinator = await readyCoordinator(run, slug);
  const { launch } = run.json<Status>(["dispatcher", "start", slug]);
  run.tp(["coordinator", "prompt", slug, "--text", "wait for interrupt"]);
  await eventually(() => run.json(["board", slug]).coordinator.state === "working");

  for (const role of ["worker", "reviewer"]) {
    const { id, thread_dir, branch } = run.json<ThreadRecord>([...startArgs(slug, repo, role), "--role", role,
      ...(role === "reviewer" ? ["--reviews", pr] : [])], { input: "Fixture PR work." });
    await eventually(() => run.json(["thread", "show", slug, id]).live.state === "idle");
    if (role === "worker") writeFileSync(join(thread_dir, "report.md"), `PR: ${pr}\n\n## Report\n\nCandidate change.\n`);
    writeJson(prData, { state: "OPEN", headRefName: branch, headRepositoryOwner: { login: "fixture" }, headRepository: { name: "source" } });
    run.tp(["ticker", "tick", slug]);
    await eventually(() => nudges(run, slug, launch!.id).some(({ completed, text }) => completed && text.includes(`${id} completed`)));
    const thread = run.json<ThreadRecord>(["thread", "show", slug, id]);
    assert.equal(role === "worker" ? thread.pr : thread.reviewed_pr?.url, pr);
  }
  assert.deepEqual(nudges(run, slug, coordinator.launchId), []);
});

test("external activity ask reaches the coordinator once and the coordinator's own ask stays quiet", async (context) => {
  const run = fixture(context), slug = "questions", repo = run.repo("source");
  run.tp(["init", slug, "--repo", repo]);
  const id = await completeThread(run, slug, repo, "question", ["--title", "Rollout decision", "--quiet"]);
  const question = "Enable the pilot?\n- Region A\n- Region B";
  const ask = (text: string, key: string) => ["activity", "ask", slug, id, "--request-id", key, "--text", text];
  run.tp(ask(question, "pilot"));
  run.tp(["ticker", "tick", slug]);
  const coordinator = await readyCoordinator(run, slug);
  const received = () => deliveries(runPath(run, slug, coordinator.launchId), { write: false });
  const fromCoordinator = (command: string, key: string, args: string[]) => {
    run.tp(["coordinator", "prompt", slug, "--request-id", key, "--text", `${command} ${JSON.stringify(args)}`]);
    return eventually(() => received().some((entry) => entry.key === key && entry.completed));
  };
  await fromCoordinator("record fixture question", "fixture-self", ask("Which date works for you?", "user-date"));
  // The dispatcher asks before its start command returns, while it is still a descendant of the coordinator.
  await fromCoordinator("start fixture dispatcher", "fixture-dispatcher", ask("Who owns the rollout?", "owner"));
  const handoffs = () => received().filter(({ key }) => !["launch", "fixture-self", "fixture-dispatcher"].includes(key));
  for (const text of [question, "Who owns the rollout?"]) {
    await eventually(() => {
      run.tp(["ticker", "tick", slug]);
      return handoffs().some((entry) => entry.completed && entry.text.includes(text));
    }, 5_000);
  }

  run.tp(ask(question, "pilot"));
  run.tp(ask("Which date works for you?", "user-date"));
  for (let i = 0; i < 3; i++) run.tp(["ticker", "tick", slug]);
  assert.equal(handoffs().length, 2);
  for (const { text } of handoffs()) {
    assert.ok(text.includes(`${id} · Rollout decision`));
    assert.ok(text.includes(`threads/${id}.md`));
  }
  assert.ok(!handoffs().some(({ text }) => text.includes("Which date works for you?")));
  const entries = run.json<{ entries: { text: string }[] }>(["activity", "show", slug, id]).entries;
  assert.equal(entries.filter(({ text }) => [question, "Who owns the rollout?", "Which date works for you?"].includes(text)).length, 3);
});

test("the dispatcher refreshes after its turn limit once idle and its Inbox is drained", async (context) => {
  const run = fixture(context), slug = "refresh";
  run.tp(["init", slug]);
  run.tp(["set", slug, "dispatcher_fresh_after_turns", "1"]);
  const coordinator = await readyCoordinator(run, slug);
  const command = (action: string, ...args: string[]) => run.json<Status>(["dispatcher", action, slug, ...args]);
  const { launch } = command("start");
  const initial = await eventually(() => {
    const status = command("status");
    return status.state === "idle" && status;
  });
  const tickNow = () => run.tp(["ticker", "tick", slug]);
  tickNow();
  assert.equal(command("status").launch?.id, launch!.id, "the bootstrap does not count");

  command("prompt", "--text", "First completed turn");
  await eventually(() => deliveries(runPath(run, slug, launch!.id), { write: false }).some(({ completed, text }) => completed && text === "First completed turn"));
  const hold = 'play fixture turn {"release":"release-turn"}';
  command("prompt", "--text", hold);
  await eventually(() => {
    const turns = deliveries(runPath(run, slug, launch!.id), { write: false });
    return command("status").state === "working" && turns.some(({ state, text }) => state === "accepted" && text === hold);
  });
  tickNow();
  assert.equal(command("status").launch?.id, launch!.id, "an active turn is never interrupted");

  const project = Project.open(run.root, slug);
  inbox.submitPr(project, "https://github.com/fixture/source/pull/1", {});
  writeFileSync(project.path("release-turn"), "");
  await eventually(() => command("status").state === "idle");
  tickNow();
  assert.equal(command("status").launch?.id, launch!.id, "the pending Inbox goes first");
  await eventually(() => nudges(run, slug, launch!.id).some(({ completed }) => completed));

  run.tp(["set", slug, "dispatcher_fresh_after_turns", "0"]);
  tickNow();
  assert.equal(command("status").launch?.id, launch!.id, "zero disables automatic refresh");
  run.tp(["set", slug, "dispatcher_fresh_after_turns", "1"]);
  const interrupted = run.fail(["ticker", "tick", slug], { env: { TP_FAULT_POINT: "after-intent" } });
  assert.equal(interrupted.status, 86);
  const intent = command("status").launch!;
  assert.equal(intent.fresh_from?.launch, launch!.id);
  assert.equal(intent.confirmed, false);
  tickNow();
  const refreshed = await eventually(() => {
    const status = command("status");
    return status.state === "idle" && status.launch?.id !== launch!.id && status;
  }, 5_000);
  assert.equal(refreshed.launch?.id, intent.id);
  assert.ok(refreshed.session && refreshed.session !== initial.session);
  tickNow();
  assert.equal(command("status").launch?.id, refreshed.launch?.id);
  assert.deepEqual(await readyCoordinator(run, slug), coordinator);
});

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
