// #5: delivery records keyed by request ID, crash reconciliation without resending, and cursor
// replay of a launch's event stream across connections and launches.
import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readJson, writeJson } from "../orchestrator/lib.ts";
import { eventually, fixture, startArgs } from "./fixtures/runs.ts";
import type { PromptParams, SessionUpdate, TranscriptEvent } from "../orchestrator/acp-client.ts";
import type { Delivery } from "../orchestrator/prompt-queue.ts";
import type { EventPage } from "../orchestrator/snapshot.ts";
import type { LaunchRecord, LiveState, RuntimeRecord, ThreadRecord } from "../orchestrator/types.ts";

// What these tests read once a launch runs: tp thread show --json, delivery records whose turn
// completion they assert, and event pages with the snapshot of a reset cursor.
type Shown = ThreadRecord & { launch: LaunchRecord; live: LiveState & { pid: number }; report: string };
type Tracked = Delivery & { completed: NonNullable<Delivery["completed"]> };
type Page = Omit<EventPage, "snapshot"> & { snapshot: { thread: Shown; report: string } };

const outbound = (events: TranscriptEvent[], text: string) => events.filter(({ direction, message }) => direction === "out"
  && (message.params as Partial<PromptParams> | undefined)?.prompt?.some((part: { text?: string }) => part.text === text)).map(({ message }) => message.method);
const chunks = (events: TranscriptEvent[]) => events.map(({ message }) => message.method === "session/update" && (message.params as SessionUpdate).update!.content?.text).filter(Boolean);

function threadTools({ tp, json }: ReturnType<typeof fixture>, slug: string) {
  const show = () => json<Shown>(["thread", "show", slug, "t-0001"]);
  const delivery = (key: string) => json<Tracked>(["thread", "delivery", slug, "t-0001", "--request-id", key]);
  const prompt = (key: string, text: string) => json<Tracked>(["thread", "prompt", slug, "t-0001", "--request-id", key, "--text", text]);
  const events = (...cursor: string[]) => json<Page>(["thread", "events", slug, "t-0001", ...cursor.flatMap((value) => ["--cursor", value])]);
  const until = (key: string, check: (record: Tracked) => unknown) => eventually(() => { const record = delivery(key); return check(record) && record; }) as Promise<Tracked>;
  const state = (wanted: string) => eventually(() => show().live.state === wanted);
  return { show, delivery, prompt, events, until, state, stop: () => tp(["thread", "stop", slug, "t-0001"]) };
}

test("#5: one queryable delivery per request ID; acceptance and turn completion are recorded apart", async (context) => {
  const run = fixture(context);
  const { tp, fail, repo } = run;
  const source = repo("alpha-repo");
  tp(["new", "alpha", "--repo", source]);
  run.json(startArgs("alpha", source, "first"), { input: "Fixture task." });
  const { delivery, prompt, events, until, state, stop } = threadTools(run, "alpha");
  await state("idle");
  const launchPrompt = delivery("launch");
  assert.equal(launchPrompt.state, "accepted");
  assert.equal(launchPrompt.completed.stopReason, "end_turn");

  const first = prompt("held", "wait for interrupt");
  assert.equal(first.key, "held");
  assert.ok(["queued", "delivering", "accepted"].includes(first.state), first.state);
  const accepted = await until("held", ({ state: current }) => current === "accepted");
  assert.equal(accepted.completed, undefined, "the client accepted it; its turn is still running");
  await state("working");
  // Retrying the same content returns the same record; nothing is sent again.
  assert.deepEqual(prompt("held", "wait for interrupt"), accepted);
  assert.match(fail(["thread", "prompt", "alpha", "t-0001", "--request-id", "held", "--text", "other text"]).stderr, /different text/);
  stop();
  const done = await until("held", ({ completed }) => completed);
  assert.equal(done.completed.stopReason, "cancelled");
  assert.equal(done.accepted_at, accepted.accepted_at);
  assert.equal(tp(["thread", "delivery", "alpha", "t-0001", "--request-id", "held"]), "held · accepted · turn cancelled");
  assert.deepEqual(outbound(events().events, "wait for interrupt"), ["session/prompt"]);
  assert.deepEqual(run.json<Delivery[]>(["thread", "delivery", "alpha", "t-0001"]).map(({ key, state: current }) => [key, current]),
    [["launch", "accepted"], ["held", "accepted"]]);

  // Connection A reads, then disconnects while the agent produces more output.
  const seen = events();
  prompt("summary", "Summary");
  await until("summary", ({ completed }) => completed);
  // Connection B resumes from A's cursor and gets exactly the missing events, in order.
  const attached = run.json<{ events: Page }>(["thread", "attach", "alpha", "t-0001", "--cursor", seen.cursor]);
  const missed = attached.events;
  assert.equal(missed.reset, undefined);
  assert.equal(missed.launchId, seen.launchId);
  const last = Number(seen.cursor.split(":").at(-1));
  assert.deepEqual(missed.events.map(({ seq }) => seq), missed.events.map((_, index) => last + 1 + index));
  const all = events();
  assert.deepEqual([...seen.events, ...missed.events], all.events);
  assert.equal(missed.cursor, all.cursor);
  assert.deepEqual(chunks(missed.events), ["Question answered", "Fixture done"]);
  assert.deepEqual(events(missed.cursor).events, []);
  assert.match(tp(["thread", "events", "alpha", "t-0001", "--cursor", seen.cursor]), new RegExp(`^Question answeredFixture done\\ncursor ${all.cursor}$`));
  assert.match(fail(["thread", "events", "alpha", "t-0001", "--cursor", "nonsense"]).stderr, /cursor must be/);
});

test("#5: supported steering is accepted inside the running turn; an ordinary prompt when sent; unsupported steering is refused visibly", async (context) => {
  const run = fixture(context);
  const { tp, fail, repo, tools } = run;
  const source = repo("beta-repo");
  tp(["new", "beta", "--repo", source]);
  run.json(startArgs("beta", source, "first"), { input: "Fixture task.", env: { TP_CODEX_ACP: join(tools, "acp-wait") } });
  const { show, delivery, prompt, events, until, state, stop } = threadTools(run, "beta");
  await state("blocked");
  const turn = show().live.turn;

  prompt("steer", "Use the updated instructions");
  const steered = await until("steer", ({ state: current }) => current === "accepted");
  assert.equal(steered.completed, undefined);
  assert.equal(show().live.turn, turn, "the steer joined the running turn");
  assert.deepEqual(outbound(events().events, "Use the updated instructions"), ["_session/steering"]);
  stop();
  await until("steer", ({ completed }) => completed?.stopReason === "cancelled");
  assert.equal(delivery("launch").completed.stopReason, "cancelled");

  // Idle: the same command goes out as an ordinary prompt, accepted when sent.
  prompt("ordinary", "wait for interrupt");
  await until("ordinary", ({ state: current }) => current === "accepted");
  assert.deepEqual(outbound(events().events, "wait for interrupt"), ["session/prompt"]);
  // A steer that finds the turn ending is sent as an ordinary prompt once the turn is over.
  prompt("late", "steer as turn ends");
  const late = await until("late", ({ completed }) => completed);
  assert.equal(late.completed.stopReason, "end_turn");
  assert.equal(delivery("ordinary").completed.stopReason, "end_turn");
  assert.deepEqual(outbound(events().events, "steer as turn ends"), ["_session/steering", "session/prompt"]);

  // A client that does not declare steering: a follow-up during a turn is refused, not queued silently.
  tp(["new", "gamma", "--repo", source]);
  run.json(startArgs("gamma", source, "first"), { input: "Fixture task.", env: { TP_CODEX_ACP: join(tools, "acp-nosteer") } });
  const gamma = threadTools(run, "gamma");
  await gamma.state("blocked");
  assert.equal(gamma.show().live.steering, false);
  assert.match(fail(["thread", "prompt", "gamma", "t-0001", "--request-id", "steer", "--text", "Use the updated instructions"]).stderr,
    /does not support steering/);
  assert.equal(gamma.delivery("steer"), null);
});

test("#5: a runner that dies between handing a prompt to ACP and recording it is reconciled, never resent", async (context) => {
  const run = fixture(context);
  const { tp, repo } = run;
  const source = repo("delta-repo");
  tp(["new", "delta", "--repo", source]);
  const slug = "delta";

  // No reply was recorded before the runner died: the delivery stays uncertain.
  run.json(startArgs(slug, source, "first"), { input: "Fixture task.", env: { TP_RUNNER_FAULT: "after-send:lost" } });
  const { show, delivery, prompt, events, state } = threadTools(run, slug);
  await state("idle");
  const crashed = show().launch.id;
  prompt("lost", "Summary");
  await state("gone");
  const lost = delivery("lost");
  assert.equal(lost.state, "uncertain");
  assert.match(lost.error!, /no reply was recorded/);
  assert.deepEqual(prompt("lost", "Summary"), lost);
  tp(["thread", "restart", slug, "t-0001"]);
  await state("idle");
  assert.notEqual(show().launch.id, crashed);
  assert.deepEqual(prompt("lost", "Summary"), lost, "retrying after recovery returns the original record");
  assert.equal(delivery("launch").completed.stopReason, "end_turn");
  assert.deepEqual(outbound(events().events, "Summary"), [], "the new launch never resent it");

  // The agent's reply reached the transcript before the runner died: the original result is restored.
  const restarted = show().launch.id;
  const runner = show().live.pid;
  process.kill(runner, "SIGTERM");
  await state("exited");
  tp(["thread", "restart", slug, "t-0001"], { env: { TP_RUNNER_FAULT: "after-send:kept", TP_RUNNER_FAULT_DELAY: "4000" } });
  await state("idle");
  assert.notEqual(show().launch.id, restarted);
  prompt("kept", "Summary");
  // While its runner lives, the claimed prompt is in delivery.
  await eventually(() => delivery("kept").state === "delivering", 4000);
  await state("gone");
  const kept = delivery("kept");
  assert.equal(kept.state, "accepted");
  assert.equal(kept.completed.stopReason, "end_turn");
  tp(["thread", "restart", slug, "t-0001"]);
  await state("idle");
  assert.equal(delivery("kept").state, "accepted");
  assert.deepEqual(prompt("kept", "Summary").accepted_at, kept.accepted_at);
  assert.deepEqual(outbound(events().events, "Summary"), []);
});

test("#5: a stale cursor or one from an earlier launch gets a snapshot and a new cursor; old launches cannot overwrite the new one", async (context) => {
  const run = fixture(context);
  const { tp, repo, root } = run;
  const source = repo("epsilon-repo");
  tp(["new", "epsilon", "--repo", source]);
  run.json(startArgs("epsilon", source, "first"), { input: "Fixture task.", env: { TP_EVENTS_LIMIT: "4096" } });
  const { show, delivery, prompt, events, until, state } = threadTools(run, "epsilon");
  await state("idle");
  const first = show().launch.id;
  for (let index = 0; index === 0 || events().events[0].seq === 1; index++) {
    assert.ok(index < 20, "the transcript was never trimmed");
    prompt(`summary-${index}`, "Summary");
    await until(`summary-${index}`, ({ completed }) => completed);
  }
  const stale = events(`${first}:0`);
  assert.deepEqual(stale.reset, { reason: "stale", launchId: first, retainedFrom: stale.events[0].seq });
  assert.equal(stale.snapshot.thread.launch.id, first);
  assert.match(stale.snapshot.report, /Approved in fixture/);
  assert.deepEqual(stale.events, events().events);
  assert.deepEqual(events(stale.cursor).events, []);

  // A new launch of the same thread: an old cursor is told about it before any event.
  const old = events();
  process.kill(show().live.pid, "SIGTERM");
  await state("exited");
  tp(["thread", "restart", "epsilon", "t-0001"]);
  await state("idle");
  const second = show().launch.id;
  assert.notEqual(second, first);
  assert.equal(delivery("summary-0").state, "accepted", "request IDs carry across a normal restart");
  // Late writes from the old launch.
  const oldRun = join(root, "epsilon", ".state", "runs", first);
  appendFileSync(join(oldRun, "events.jsonl"), `${JSON.stringify({ seq: 9999, at: new Date().toISOString(), direction: "in",
    message: { method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late from the old launch" } } } } })}\n`);
  writeJson(join(oldRun, "runtime.json"), { ...readJson<RuntimeRecord>(join(oldRun, "runtime.json")), state: "error", ended: true, error: "late from the old launch" });
  const shown = show();
  assert.equal(shown.launch.id, second);
  assert.equal(shown.live.state, "idle");
  assert.doesNotMatch(JSON.stringify(shown.live), /late from the old launch/);
  const replay = events(old.cursor);
  assert.deepEqual(replay.reset, { reason: "launch", previousLaunchId: first, launchId: second });
  assert.equal(replay.snapshot.thread.launch.id, second);
  assert.equal(replay.snapshot.thread.live.state, "idle");
  assert.match(replay.snapshot.report, /Approved in fixture/);
  assert.ok(replay.cursor.startsWith(`${second}:`));
  assert.deepEqual(replay.events, events().events);
  assert.doesNotMatch(JSON.stringify(replay.events), /late from the old launch/);
  assert.match(readFileSync(join(oldRun, "events.jsonl"), "utf8"), /late from the old launch/);
  assert.match(tp(["thread", "attach", "epsilon", "t-0001", "--cursor", old.cursor]), new RegExp(`New launch ${second}; the earlier report and thread state are kept\\.`));
});
