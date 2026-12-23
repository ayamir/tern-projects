import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { quotaTurnError } from "../orchestrator/acp-client.ts";
import type { DashboardProject } from "../orchestrator/dashboard.ts";
import type { Status } from "../orchestrator/dispatcher.ts";
import type { InboxItem } from "../orchestrator/inbox.ts";
import { readJson } from "../orchestrator/lib.ts";
import { deliveries, type Delivery } from "../orchestrator/prompt-queue.ts";
import type { ThreadRow } from "../orchestrator/thread-records.ts";
import type { RuntimeRecord, ThreadRecord } from "../orchestrator/types.ts";
import { eventually, fixture, startArgs } from "./fixtures/runs.ts";

const warning = "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription. Resets in 152h.";
const reportText = `## Report\n\nQuota reached in the earlier run.\n${"The test results and follow-up actions are documented here. ".repeat(15)}\n\n> ${warning}\n`;
const stopped = "stopped without report";
type Fixture = ReturnType<typeof fixture>;

async function project(run: Fixture, slug: string) {
  const { json, tp, root } = run;
  const source = run.repo("worker");
  tp(["new", slug, "--repo", source]);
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
  const progress = (percent: number, activity: string) => tp(["report", "--thread", `${slug}/${id}`, "--percent", String(percent), "--activity", activity]);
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
