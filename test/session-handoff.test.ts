// #8 and #6: ending, replacing or observing a launch while a prompt, turn or session open is in flight.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readJson, sha256, writeJson } from "../src/core/lib.ts";
import { released } from "../src/core/lock.ts";
import { queuePrompt, requestShutdown } from "../src/runtime/prompt-queue.ts";
// A namespace import keeps each case reporting its own gap on a baseline without these exports.
import * as promptQueue from "../src/runtime/prompt-queue.ts";
import * as runs from "../src/runtime/runs.ts";
import { Project } from "../src/core/project.ts";
import { eventually, fixture, startArgs } from "./fixtures/runs.ts";
import type { RecoverResult } from "../src/runtime/coordinator.ts";
import type { CoordinatorRecord, RuntimeRecord } from "../src/core/types.ts";

import { lifecycle, threadTools } from "./fixtures/sessions.ts";

test("#8 S-2: recover observes each restarted session; an expired session or a crashed adapter fails with its reason and exit code, never a new session", async (context) => {
  const run = fixture(context);
  const { temp, root, tp, json, fail, repo, tools } = run;
  const source = repo("recover-repo");
  tp(["init", "alpha", "--repo", source]);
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

// Round 3 (review t-0230).

test("#8 M-1: an idle-only close is refused while a prompt is queued, claimed or in a running turn; the runner keeps going", async (context) => {
  const run = fixture(context);
  const { root, tp, json, fail, repo, runDirs } = run;
  const source = repo("idle-repo");
  tp(["init", "alpha", "--repo", source]);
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
  tp(["init", "alpha", "--repo", source]);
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

// Round 4 (review t-0232).
test("#8 M-1 r4: a caller withdrawing an idle-only close and the runner taking it never both win; a prompt queued after the withdrawal is delivered by the same runner", async (context) => {
  const run = fixture(context);
  const { root, tp, json, repo, temp } = run;
  const source = repo("withdraw-repo");
  tp(["init", "alpha", "--repo", source]);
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
  tp(["init", "alpha", "--repo", source]);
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

// Round 5 (review t-0233).
test("#8 M-1 r5: once the runner accepted a close, nothing more is queued for it, even after the caller stopped waiting; a refusal reopens it", async (context) => {
  const run = fixture(context);
  const { root, tp, json, fail, repo, temp } = run;
  const source = repo("accepted-repo");
  tp(["init", "alpha", "--repo", source]);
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

// The preflight read itself has no point a test can stop at (and ensure() starts no runner while a
// request is waiting), so this covers the request reaching a freshly resumed runner, not that race.
test("#8 S-3 r5: an idle-only request that reaches a freshly resumed runner is answered by its poll without a runner error", async (context) => {
  const run = fixture(context);
  const { root, tp, json, repo } = run;
  const source = repo("early-request-repo");
  tp(["init", "alpha", "--repo", source]);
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
