import assert from "node:assert/strict";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { quotaTurnError } from "../src/core/acp.ts";
import type { DashboardProject } from "../src/frontends/dashboard.ts";
import type { Status } from "../src/runtime/dispatcher.ts";
import type { InboxItem } from "../src/core/inbox.ts";
import { readJson } from "../src/core/lib.ts";
import { Project } from "../src/core/project.ts";
import { tick } from "../src/runtime/ticker.ts";
import { deliveries, type Delivery } from "../src/runtime/prompt-queue.ts";
import type { ThreadRow } from "../src/core/thread.ts";
import type { RuntimeRecord, ThreadRecord } from "../src/core/types.ts";
import { eventually, fixture, startArgs } from "./fixtures/runs.ts";

const warning = "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription. Resets in 152h.";
const reportText = `## Report\n\nQuota reached in the earlier run.\n${"The test results and follow-up actions are documented here. ".repeat(15)}\n\n> ${warning}\n`;
const stopped = "stopped without report";
type Fixture = ReturnType<typeof fixture>;

async function project(run: Fixture, slug: string) {
  const { json, tp, root } = run;
  const source = run.repo("worker");
  tp(["init", slug, "--repo", source]);
  tp(["set", slug, "idle_grace_seconds", "0"]);
  tp(["open", slug, "--frontend", "cli", "--no-ticker"]);
  const { launch } = json<Status>(["dispatcher", "start", slug]);
  await eventually(() => json<Status>(["dispatcher", "status", slug]).state === "idle");
  const location = (id: string) => join(root, slug, ".state", "runs", id);
  const nudges = () => deliveries(location(launch!.id), { write: false }).filter(({ key }) => key.startsWith("inbox:"));
  const items = (event: string) => json<InboxItem[]>(["inbox", "list", slug]).filter((item) => item.event === event);
  const start = (key: string, args: string[] = [], env?: Record<string, string>) =>
    json<ThreadRecord>([...startArgs(slug, source, key), ...args], { input: "Fixture work.", env });
  return { location, nudges, items, start, tick: () => tp(["ticker", "tick", slug]) };
}

function thread(run: Fixture, slug: string, { id }: ThreadRecord) {
  const { json, tp } = run;
  const command = (action: string, ...args: string[]) => ["thread", action, slug, id, ...args];
  const show = () => json<ThreadRow>(command("show"));
  const prompt = (key: string, turn: object) => tp(command("prompt", "--request-id", key, "--text", `play fixture turn ${JSON.stringify(turn)}`));
  const delivery = (key: string) => eventually(() => json<Delivery | null>(command("delivery", "--request-id", key))?.completed);
  const state = (...expected: string[]) => eventually(() => { const row = show(); return expected.includes(row.live.state) && row; });
  const progress = (percent: number, activity: string, ...flags: string[]) => tp(["report", "--thread", `${slug}/${id}`, "--percent", String(percent), "--activity", activity, ...flags]);
  return { show, state, prompt, delivery, progress };
}

test("Antigravity quota end_turn records the reason and wakes the Dispatcher", async (context) => {
  const run = fixture(context), slug = "quota-turn";
  const p = await project(run, slug);
  const worker = p.start("agy", ["--profile", "antigravity"], run.adapter("antigravity", { TP_FIXTURE_LAUNCH_TURN: "{}" }));
  const t = thread(run, slug, worker);
  await t.delivery("launch");
  t.progress(60, "Checking the fixture");
  t.prompt("quota", { chunks: ["⚠ Third-party ", warning.slice("⚠ Third-party ".length)] });
  const receipt = await t.delivery("quota");
  const row = await t.state("idle", "error");
  const runtime = readJson<RuntimeRecord>(join(p.location(worker.launch!.id), "runtime.json"));
  p.tick();
  assert.equal(runtime?.state, "error", `runtime state after the quota message: ${runtime?.state}`);
  assert.equal(runtime?.error, warning);
  assert.equal(receipt.stopReason, "end_turn");
  assert.equal(receipt.error, warning);
  assert.equal(row.group, "waiting-on-you");
  assert.equal(row.live.error, warning);
  const { project: board } = run.json<{ project: DashboardProject }>(["dashboard", slug]);
  assert.equal(board.threads.find(({ id }) => id === worker.id)?.group, "waiting-on-you");
  assert.equal(board.threads.find(({ id }) => id === worker.id)?.error, warning);
  const [item] = p.items("waiting on you");
  assert.equal(item.subject, worker.id);
  assert.ok(item.summary.includes(warning));
  await eventually(() => p.nudges().some(({ completed, text }) => completed && text.includes(`${worker.id} waiting on you`)));
  assert.equal(p.items(stopped).length, 0);

  t.prompt("continue", { release: "continue" });
  const working = await eventually(() => {
    const state = readJson<RuntimeRecord>(join(p.location(worker.launch!.id), "runtime.json"));
    return state?.state === "working" && state.turn && state;
  });
  assert.equal(working.error, "");
  assert.equal(t.show().group, "working");
  assert.equal(t.show().launch?.id, worker.launch!.id);
  writeFileSync(join(worker.thread_dir, "continue"), "");
  assert.equal((await t.delivery("continue")).error, undefined);
});

test("an unfinished worker going from working to idle wakes the Dispatcher once per stoppage", async (context) => {
  const run = fixture(context), slug = "silent-stop";
  const p = await project(run, slug);
  const worker = p.start("worker", [], run.adapter("codex", { TP_FIXTURE_LAUNCH_TURN: JSON.stringify({ release: "first" }) }));
  const t = thread(run, slug, worker);
  t.progress(60, "Checking the fixture");
  await t.state("working");
  p.tick();
  assert.equal(p.items(stopped).length, 0);
  writeFileSync(join(worker.thread_dir, "first"), "");
  await t.delivery("launch");
  const row = await t.state("idle");
  assert.equal(row.report_hash, undefined);
  p.tick();
  const first = p.items(stopped);
  assert.equal(first.length, 1, "the first idle tick must create a stopped-without-report item");
  assert.equal(first[0].kind, "thread-state");
  assert.equal(first[0].subject, worker.id);
  assert.match(first[0].body, /60%/);
  assert.match(first[0].body, /Checking the fixture/);
  await eventually(() => p.nudges().some(({ completed, text }) => completed && text.includes(`${worker.id} ${stopped}`)));
  p.tick();
  assert.deepEqual(p.items(stopped), first);
  assert.equal(p.nudges().length, 1);
  run.tp(["inbox", "done", slug, first[0].id]);
  p.tick();
  assert.equal(p.items(stopped).length, 0);

  t.prompt("second", { release: "second" });
  await t.state("working");
  p.tick();
  writeFileSync(join(worker.thread_dir, "second"), "");
  await t.delivery("second");
  await t.state("idle");
  p.tick();
  const [second] = p.items(stopped);
  assert.equal(second.subject, worker.id);
  assert.notEqual(second.id, first[0].id);
  await eventually(() => p.nudges().length === 2 && p.nudges().every(({ completed }) => completed));

  t.prompt("exit", { exit: true });
  await t.state("exited");
  p.tick();
  assert.deepEqual(p.items(stopped).map(({ id }) => id), [second.id], "idle and then exited belong to the same stoppage");
  assert.equal(p.items("waiting on you").length, 0);
  assert.equal(p.nudges().length, 2);
});

test("ACP JSON-RPC prompt errors survive until a fresh profile restart", async (context) => {
  const run = fixture(context), slug = "rpc-turn";
  const p = await project(run, slug);
  const worker = p.start("worker");
  const t = thread(run, slug, worker);
  await t.delivery("launch");
  const error = "Fixture provider refused this prompt";
  t.prompt("rpc-error", { error });
  assert.equal((await t.delivery("rpc-error")).error, error);
  await eventually(() => t.show().live.error === error);
  assert.equal(t.show().group, "waiting-on-you");
  const prior = readJson<RuntimeRecord>(join(p.location(worker.launch!.id), "runtime.json"));
  assert.equal(prior?.state, "error");
  assert.equal(prior?.ended, false);
  const restarted = run.json<ThreadRecord>(["thread", "restart", slug, worker.id, "--profile", "claude", "--fresh"]);
  assert.equal(restarted.id, worker.id);
  assert.equal(restarted.cwd, worker.cwd);
  assert.equal(restarted.profile, "claude");
  assert.notEqual(restarted.launch?.id, worker.launch?.id);
  assert.equal(restarted.launch?.fresh_from?.session, prior?.session);
  await t.delivery("launch");
  t.prompt("continue", { release: "continue" });
  const current = await eventually(() => {
    const state = readJson<RuntimeRecord>(join(p.location(restarted.launch!.id), "runtime.json"));
    return state?.state === "working" && state.turn && state;
  });
  assert.equal(current.error, "");
  writeFileSync(join(worker.thread_dir, "continue"), "");
  assert.equal((await t.delivery("continue")).error, undefined);
});

test("quota detection requires a standalone short failure and accepts common provider wording", () => {
  for (const notice of [warning, "quota exceeded", "You've hit your usage limit. Try again in 2 hours.",
    "Error: API rate limit reached. Please retry in a minute.", "HTTP 429 Too Many Requests", "Model is at capacity. Please try again shortly."]) {
    assert.equal(quotaTurnError(notice), notice);
  }
  for (const text of [reportText, "Quota reached in the fixture.", "We handled `quota exceeded` gracefully.",
    "Quota exceeded. The report explains how we reproduced it.", `\`\`\`\n${warning}\n\`\`\``, "429"]) {
    assert.equal(quotaTurnError(text), undefined, text);
  }
});

test("a warning followed by tool activity or a cancelled result leaves a live session idle", async (context) => {
  const run = fixture(context), slug = "nonterminal-notice";
  const p = await project(run, slug);
  const worker = p.start("worker");
  const t = thread(run, slug, worker);
  await t.delivery("launch");
  for (const [key, turn] of [["tool-after", { chunks: [warning], toolAfterText: true }],
    ["cancelled", { chunks: [warning], stopReason: "cancelled" }]] as const) {
    t.prompt(key, turn);
    assert.equal((await t.delivery(key)).error, undefined);
    const { live } = await t.state("idle");
    assert.equal(live.error, "");
  }
  p.tick();
  assert.equal(p.items("waiting on you").length, 0);
});

test("the first tick catches a launch already idle or exited without a report", async (context) => {
  const run = fixture(context), slug = "early-stop";
  const p = await project(run, slug);
  const idle = p.start("idle", [], run.adapter("codex", { TP_FIXTURE_LAUNCH_TURN: "{}" }));
  await thread(run, slug, idle).delivery("launch");
  const exited = p.start("exit", [], run.adapter("codex", { TP_FIXTURE_LAUNCH_TURN: JSON.stringify({ release: "exit", exit: true }) }));
  writeFileSync(join(exited.thread_dir, "exit"), "");
  await thread(run, slug, exited).state("exited");
  p.tick();
  assert.deepEqual(p.items(stopped).map(({ subject }) => subject), [idle.id, exited.id]);
  assert.equal(p.items("waiting on you").length, 0);
  await eventually(() => p.nudges().some(({ completed, text }) => completed
    && [idle, exited].every(({ id }) => text.includes(`${id} ${stopped}`))));

  run.tp(["thread", "restart", slug, idle.id, "--fresh"]);
  await thread(run, slug, idle).delivery("launch");
  p.tick();
  assert.deepEqual(p.items(stopped).map(({ subject }) => subject), [idle.id, exited.id, idle.id]);
});

test("completed, ready-for-review (<100%), quiet, Triager and blocked threads keep their respective notifications", async (context) => {
  const run = fixture(context), slug = "uninterrupted";
  const p = await project(run, slug);
  const replay = run.adapter("codex", { TP_FIXTURE_LAUNCH_TURN: JSON.stringify({ release: "finish", chunks: [reportText] }) });
  const completed = p.start("completed", [], replay);
  const ready = p.start("ready", [], replay);
  const quiet = p.start("quiet", ["--quiet"], replay);
  const triager = p.start("triager", ["--role", "triager", "--no-quiet"], replay);
  const blocked = p.start("blocked", [], { TP_CODEX_ACP: join(run.tools, "acp-wait") });
  await thread(run, slug, blocked).state("blocked");
  for (const worker of [completed, ready, quiet, triager]) await thread(run, slug, worker).state("working");
  p.tick();
  for (const [worker, percent] of [[completed, 100], [ready, 60]] as const) {
    writeFileSync(join(worker.thread_dir, "report.md"), reportText);
    thread(run, slug, worker).progress(percent, "Fixture report written");
  }
  for (const worker of [completed, ready, quiet, triager]) {
    writeFileSync(join(worker.thread_dir, "finish"), "");
    const t = thread(run, slug, worker);
    assert.equal((await t.delivery("launch")).error, undefined);
    assert.equal((await t.state("idle")).live.error, "");
  }
  p.tick();
  assert.equal(p.items(stopped).length, 0);
  assert.deepEqual(
    p.items("completed").map(({ kind, subject }) => [kind, subject]),
    [["thread-completion", completed.id], ["thread-completion", ready.id]],
  );
  assert.deepEqual(p.items("waiting on you").map(({ subject }) => subject), [blocked.id]);
  assert.equal(thread(run, slug, ready).show().group, "ready-for-review");
  await eventually(() => p.nudges().some(({ completed: done, text }) => done && text.includes(`${ready.id} completed`)));

  // A resumed ready-for-review thread that goes idle without writing a new report also wakes the Dispatcher.
  run.tp(["thread", "ack", slug, ready.id]);
  const rt = thread(run, slug, ready);
  rt.prompt("rework", { release: "rework" });
  await rt.state("working");
  p.tick();
  rt.progress(85, "Rework stopped before updating report");
  writeFileSync(join(ready.thread_dir, "rework"), "");
  await rt.delivery("rework");
  await rt.state("idle");
  p.tick();
  assert.deepEqual(p.items(stopped).map(({ subject }) => subject), [ready.id]);
  await eventually(() => p.nudges().some(({ completed: done, text }) => done && text.includes(`${ready.id} ${stopped}`)));

  // Subsequent idle -> exited stays deduped as the same stoppage.
  const countBeforeExit = p.items(stopped).length;
  rt.prompt("exit", { exit: true });
  await rt.state("exited");
  p.tick();
  assert.equal(p.items(stopped).length, countBeforeExit);

  // Even WITHOUT `thread ack`, a thread whose previous report already notified `completed`
  // must still wake the Dispatcher with `stopped without report` if resumed and stopped without a new report.
  const [completedItem] = p.items("completed").filter(({ subject }) => subject === completed.id);
  run.tp(["inbox", "done", slug, completedItem.id]);
  const ct = thread(run, slug, completed);
  ct.prompt("rework-unacked", { release: "rework-unacked" });
  await ct.state("working");
  p.tick();
  ct.progress(80, "Waiting on CI retry without updating report");
  writeFileSync(join(completed.thread_dir, "rework-unacked"), "");
  await ct.delivery("rework-unacked");
  await ct.state("idle");
  p.tick();
  assert.ok(p.items(stopped).some(({ subject }) => subject === completed.id));
  await eventually(() => p.nudges().some(({ completed: done, text }) => done && text.includes(`${completed.id} ${stopped}`)));
});

// A worker whose launch turn stays open until release(), ticked in-process at chosen times.
async function gated(context: Parameters<typeof fixture>[0], slug: string, turn: object = {}) {
  const run = fixture(context), source = run.repo("worker");
  run.tp(["init", slug, "--repo", source]);
  const project = Project.open(run.root, slug);
  const items = (id: string) => run.json<InboxItem[]>(["inbox", "list", slug]).filter((item) => item.event === stopped && item.subject === id);
  const at = (time: number) => tick(project, { at: time });
  const start = async (key: string) => {
    const env = run.adapter("codex", { TP_FIXTURE_LAUNCH_TURN: JSON.stringify({ release: "first", ...turn }) });
    const worker = run.json<ThreadRecord>(startArgs(slug, source, key), { input: "Fixture work.", env });
    const t = thread(run, slug, worker);
    await t.state("working");
    // An agent can only report after receiving its prompt; the test process has to wait for that.
    await eventually(() => run.json<Delivery | null>(["thread", "delivery", slug, worker.id, "--request-id", "launch"])?.state === "accepted");
    const release = (name = "first") => writeFileSync(join(worker.thread_dir, name), "");
    const idle = async (key = "launch", name = "first") => { release(name); const done = await t.delivery(key); await t.state("idle"); return Date.parse(done.at); };
    const exit = async () => {
      process.kill(readJson<RuntimeRecord>(join(run.root, slug, ".state", "runs", worker.launch!.id, "runtime.json"))!.pid!, "SIGTERM");
      await t.state("exited");
    };
    return { ...worker, ...t, release, idle, exit, items: () => items(worker.id) };
  };
  return { run, at, start };
}

test("an idle worker without a report is reported once, only after the grace period", async (context) => {
  const { run, at, start } = await gated(context, "grace");
  const worker = await start("worker");
  at(Date.now());
  await worker.idle();
  const first = Date.now();
  at(first);
  at(first + 10_000);
  assert.equal(worker.items().length, 0);

  // Back to work within the grace period: the pending alert is dropped.
  worker.prompt("again", { release: "again" });
  await worker.state("working");
  at(first + 20_000);
  await worker.idle("again", "again");
  at(first + 46_000);
  at(first + 90_000);
  assert.equal(worker.items().length, 0, "the next idle period has its own grace");
  // Liveness that cannot be checked for one tick keeps the pending alert.
  const launch = join(run.root, "grace", ".state", "runs", worker.launch!.id, "launch.json");
  renameSync(launch, `${launch}.away`);
  at(first + 91_000);
  renameSync(`${launch}.away`, launch);
  at(first + 92_000);
  const [item] = worker.items();
  assert.equal(worker.items().length, 1);
  at(first + 500_000);
  assert.deepEqual(worker.items(), [item]);
});

test("a report delivered or a resolve within the grace period leaves no alert", async (context) => {
  const { run, at, start } = await gated(context, "grace-cleared");
  const reported = await start("reported"), resolved = await start("resolved");
  at(Date.now());
  await reported.idle();
  await resolved.idle();
  const idle = Date.now();
  at(idle);
  writeFileSync(join(reported.thread_dir, "report.md"), reportText);
  run.tp(["thread", "resolve", "grace-cleared", resolved.id]);
  at(idle + 20_000);
  run.tp(["thread", "ack", "grace-cleared", reported.id]);
  at(idle + 100_000);
  assert.deepEqual([reported.items(), resolved.items()], [[], []]);
});

test("without a grace period the alert is immediate, even for a turn that ended after the tick began", async (context) => {
  const { run, at, start } = await gated(context, "grace-off");
  run.tp(["set", "grace-off", "idle_grace_seconds", "0"]);
  const worker = await start("worker");
  at(Date.now());
  const ended = await worker.idle();
  at(ended - 1_000);
  assert.equal(worker.items().length, 1);
});

test("an exited process is reported at once, whether or not it declared a wait", async (context) => {
  const { at, start } = await gated(context, "grace-exit", { exit: true });
  const busy = await start("busy");
  busy.progress(50, "Waiting for CI", "--waiting");
  at(Date.now());
  busy.release();
  await busy.state("exited");
  at(Date.now());
  assert.equal(busy.items().length, 1, "working to exited has no grace period and ignores the declared wait");
});

test("a process that exits while its alert is held is reported at once", async (context) => {
  const { at, start } = await gated(context, "grace-held-exit");
  const plain = await start("plain"), declared = await start("declared");
  declared.progress(50, "Waiting for CI", "--waiting");
  at(Date.now());
  await plain.idle();
  await declared.idle();
  at(Date.now());
  assert.deepEqual([plain.items(), declared.items()], [[], []]);
  await plain.exit();
  await declared.exit();
  at(Date.now());
  assert.equal(plain.items().length, 1);
  assert.equal(declared.items().length, 1);
});

test("a declared wait holds the alert until it expires, then says so", async (context) => {
  const { run, at, start } = await gated(context, "waiting");
  run.tp(["set", "waiting", "idle_grace_seconds", "0"]);
  const worker = await start("worker");
  worker.progress(50, "Waiting for CI", "--waiting-seconds", "600");
  at(Date.now());
  await worker.idle();
  const idle = Date.now();
  at(idle);
  at(idle + 300_000);
  assert.equal(worker.items().length, 0);
  at(idle + 601_000);
  const [item] = worker.items();
  assert.equal(worker.items().length, 1);
  assert.match(item.body, /Waiting: declared until .*timed out/);
  at(idle + 900_000);
  assert.deepEqual(worker.items(), [item]);
});

test("a new turn drops the declared wait, also when no tick saw that turn", async (context) => {
  const { at, start } = await gated(context, "waiting-resumed");
  const seen = await start("seen"), missed = await start("missed");
  for (const worker of [seen, missed]) worker.progress(50, "Waiting for CI", "--waiting");
  await seen.idle();
  await missed.idle();
  const idle = Date.now();
  at(idle - 40_000);

  seen.prompt("callback", { release: "callback" });
  await seen.state("working");
  missed.prompt("callback", {});
  const ended = Date.parse((await missed.delivery("callback")).at);
  at(idle + 6_000);
  assert.equal(missed.items().length, 0, "the unseen turn restarts the grace period");
  await seen.idle("callback", "callback");
  at(idle + 20_000);
  at(ended + 46_000);
  assert.equal(missed.items().length, 1);
  at(idle + 66_000);
  assert.equal(seen.items().length, 1);
  assert.doesNotMatch(seen.items()[0].body, /Waiting:/);
});

test("tp report records a wait for this launch and refuses a bad duration", async (context) => {
  const { run, start } = await gated(context, "waiting-options");
  const worker = await start("worker");
  const recorded = () => readJson<Record<string, string>>(join(worker.thread_dir, "progress.json"))!;
  const seconds = () => Math.round((Date.parse(recorded().waiting_until) - Date.parse(recorded().at)) / 1000);
  for (const [flags, expected] of [[["--waiting"], 900], [["--waiting-seconds", "1"], 1], [["--waiting", "--waiting-seconds", "3600"], 3600]] as const) {
    worker.progress(50, "Waiting for CI", ...flags);
    assert.equal(seconds(), expected);
    assert.equal(recorded().waiting_launch, worker.launch!.id);
  }
  const report = ["report", "--thread", `waiting-options/${worker.id}`, "--percent", "50", "--activity", "Waiting for CI"];
  for (const bad of ["0", "3601", "1.5", "soon", ""]) {
    assert.match(run.fail([...report, `--waiting-seconds=${bad}`]).stderr, /--waiting-seconds takes 1\.\.3600/, bad);
  }
  assert.match(run.fail([...report, "--waiting-seconds", "-5"]).stderr, /--waiting-seconds/);
  assert.match(run.fail([...report, "--waiting", "600"]).stderr, /--waiting-seconds 600/);
  worker.progress(60, "Checking the result");
  assert.equal(recorded().waiting_until, undefined, "a later report without --waiting withdraws the wait");
});
