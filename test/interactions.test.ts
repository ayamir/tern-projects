// #6: approvals and structured questions that need a person stay pending with no frontend attached,
// any later connection finds and answers them exactly once, and thread stop interrupts only the
// matching turn while the launch keeps its session for the next one.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { base, eventually, fixture, startArgs } from "./fixtures/runs.ts";
import type { Interaction } from "../orchestrator/interactions.ts";
import type { Delivery } from "../orchestrator/prompt-queue.ts";
import type { EventPage } from "../orchestrator/snapshot.ts";
import type { ThreadRow } from "../orchestrator/thread-records.ts";
import type { LaunchRecord, LiveState, ThreadRecord } from "../orchestrator/types.ts";
import type { SessionUpdate, TranscriptEvent } from "../orchestrator/acp-client.ts";
import type { ReplyResult } from "../orchestrator/interactions.ts";

// A thread row as tp prints it with --json, with the pending requests its launch lists. The
// tests read the launch, its pid and turn only once a launch runs.
type Shown = ThreadRecord & Pick<ThreadRow, "group" | "next"> & {
  launch: LaunchRecord;
  live: Omit<LiveState, "interactions" | "pid" | "turn"> & { interactions?: Interaction[]; pid: number; turn: string };
  report: string;
};
type Answered = Interaction & { thread: string | null };

function threadTools({ tp, json, fail }: ReturnType<typeof fixture>, slug: string) {
  const show = () => json<Shown>(["thread", "show", slug, "t-0001"]);
  const attach = () => json<{ thread: Shown }>(["thread", "attach", slug, "t-0001"]);
  const pending = () => attach().thread.live.interactions ?? [];
  const answer = (id: string, ...flags: string[]) => json<Answered>(["interaction", "answer", slug, id, ...flags]);
  const refuse = (id: string, ...flags: string[]) => fail(["interaction", "answer", slug, id, ...flags]).stderr;
  const state = (wanted: string) => eventually(() => show().live.state === wanted);
  const events = () => json<EventPage>(["thread", "events", slug, "t-0001"]).events;
  const prompt = (key: string, text: string) => json<Delivery>(["thread", "prompt", slug, "t-0001", "--request-id", key, "--text", text]);
  return { show, attach, pending, answer, refuse, state, events, prompt, stop: (...args: string[]) => tp(["thread", "stop", slug, "t-0001", ...args]) };
}

test("#6: an approval waits with nobody attached, a new connection answers it once, and the answer cannot widen the grant", async (context) => {
  const run = fixture(context);
  const { tp, repo, tools, sandboxLog, root } = run;
  const source = repo("alpha-repo");
  tp(["new", "alpha", "--repo", source]);
  tp(["new", "beta", "--repo", source]);
  // The dispatching CLI exits right away: no frontend is attached while the Worker asks.
  const thread = run.json<ThreadRecord>(startArgs("alpha", source, "first"), { input: "Fixture task.", env: { TP_CODEX_ACP: join(tools, "acp-wait") } });
  const { show, attach, pending, answer, refuse, state, events } = threadTools(run, "alpha");
  await state("blocked");
  const [asked] = await eventually(() => pending().length && pending()) as Interaction[];
  assert.match(asked.id, /^[0-9a-f-]{36}$/);
  assert.equal(asked.state, "pending");
  assert.equal(asked.kind, "permission");
  assert.equal(asked.launchId, thread.launch!.id);
  assert.equal(asked.title, "Write fixture output");
  assert.deepEqual(asked.options!.map(({ optionId }) => optionId), ["allow", "reject"]);
  assert.equal(asked.turn, show().live.turn);

  // Nothing decides it while nobody is attached; a second connection sees the same request.
  const runner = show().live.pid;
  await sleep(1500);
  const again = attach();
  assert.deepEqual(again.thread.live.interactions, [asked]);
  assert.equal(again.thread.live.state, "blocked");
  assert.equal(again.thread.live.pid, runner);
  assert.match(tp(["thread", "attach", "alpha", "t-0001"]), new RegExp(`interaction ${asked.id} · permission · Write fixture output · allow \\(Allow once\\), reject \\(Deny\\)`));

  // Answers are checked against what the request offered; nothing else reaches the agent.
  assert.match(refuse(asked.id, "--option", "allow_always"), /one of the offered options: allow, reject/);
  assert.match(refuse(asked.id, "--text", "yes"), /takes --option/);
  assert.match(refuse(asked.id), /exactly one of --option or --text/);
  assert.match(refuse("../../coordinator", "--option", "allow"), /expected an interaction ID/);
  // An interaction of another project is not found there.
  assert.match(run.fail(["interaction", "answer", "beta", asked.id, "--option", "allow"]).stderr, new RegExp(`no interaction ${asked.id} in project beta`));
  assert.equal(pending()[0].state, "pending");

  // Two connections submit opposite decisions at once: exactly one takes effect.
  const [allow, reject] = await Promise.all(["allow", "reject"].map((option) =>
    run.background(["interaction", "answer", "alpha", asked.id, "--option", option, "--json"])));
  assert.equal([allow, reject].filter(({ status }) => status === 0).length, 1, `${allow.stderr}${reject.stderr}`);
  const [winner, loser] = allow.status === 0 ? [allow, reject] : [reject, allow];
  const decided: Answered = JSON.parse(winner.stdout);
  assert.match(loser.stderr, /already answered with --option/);
  const chosen = decided.decision!.option;
  assert.equal(chosen, allow.status === 0 ? "allow" : "reject");
  await state("idle");
  assert.match(show().report, chosen === "allow" ? /Approved in fixture/ : /Denied in fixture/);
  // Repeating the same decision returns the original result; the opposite one is refused.
  const repeated = answer(asked.id, "--option", chosen);
  assert.equal(repeated.state, "answered");
  assert.deepEqual(repeated.decision, decided.decision);
  assert.match(refuse(asked.id, "--option", chosen === "allow" ? "reject" : "allow"), /already answered/);
  assert.deepEqual(pending(), []);

  // The agent received exactly one response, carrying only the chosen option.
  const responses = events().filter(({ direction, message }) => direction === "out" && !message.method && (message.result as ReplyResult | undefined)?.outcome);
  assert.deepEqual(responses.map(({ message }) => message.result), [{ outcome: { outcome: "selected", optionId: chosen } }]);
  // The client declares no host file or terminal access, and the Worker cannot write the decisions.
  const initialize = (events().find(({ message }) => message.method === "initialize")!.message.params as { clientCapabilities: Record<string, unknown> }).clientCapabilities;
  assert.equal(initialize.terminal, false);
  assert.deepEqual(initialize.fs, { readTextFile: false, writeTextFile: false });
  const store = join(root, "alpha", ".state", "runs", thread.launch!.id);
  const grants = readFileSync(sandboxLog, "utf8").match(/--(?:workdir|add-dirs)=\S+/g)!;
  assert.ok(grants.length);
  for (const grant of grants) {
    for (const path of grant.replace(/^--[a-z-]+=/, "").split(":")) assert.ok(!store.startsWith(path), `${path} lets the Worker write ${store}`);
  }
});

test("#6: a structured question is answered from another connection with input checked against its schema", async (context) => {
  const run = fixture(context);
  const { tp, repo } = run;
  const source = repo("gamma-repo");
  tp(["new", "gamma", "--repo", source]);
  run.json(startArgs("gamma", source, "first"), { input: "Fixture task." });
  const { pending, answer, refuse, state, prompt, events } = threadTools(run, "gamma");
  await state("idle");
  prompt("question", "ask structured");
  await state("blocked");
  const [asked] = pending();
  assert.equal(asked.kind, "input");
  assert.equal(asked.message, "Which format?");
  assert.deepEqual(asked.schema!.required, ["format"]);
  assert.match(tp(["thread", "attach", "gamma", "t-0001"]), /· input · Which format\? · --text format \(string of json\|yaml, required\) or --option accept\|decline\|cancel/);
  assert.match(refuse(asked.id, "--text", "xml"), /format must be one of: json, yaml/);
  assert.equal(pending()[0].state, "pending", "a refused answer leaves the question pending");
  assert.match(refuse(asked.id, "--option", "allow"), /accept, decline or cancel/);
  const answered = answer(asked.id, "--text", "yaml");
  const { at, ...decision } = answered.decision!;
  assert.ok(at);
  assert.deepEqual(decision, { action: "accept", content: { format: "yaml" } });
  await state("idle");
  assert.ok(events().some(({ message }) => (message.params as SessionUpdate | undefined)?.update?.content?.text === "Format yaml"));
});

test("#6: thread stop interrupts only the matching turn, cancels its pending request, and the session takes the next turn", async (context) => {
  const run = fixture(context);
  const { tp, repo, tools } = run;
  const source = repo("delta-repo");
  tp(["new", "delta", "--repo", source]);
  run.json(startArgs("delta", source, "first"), { input: "Fixture task.", env: { TP_CODEX_ACP: join(tools, "acp-wait") } });
  const { show, pending, answer, refuse, state, prompt, stop } = threadTools(run, "delta");
  await state("blocked");
  const before = show();
  const [first] = pending();

  // A stale or foreign turn ID has no effect.
  assert.match(run.fail(["thread", "stop", "delta", "t-0001", "--turn", "00000000-0000-4000-8000-000000000000"]).stderr, /not the active turn/);
  await sleep(500);
  assert.equal(show().live.state, "blocked");
  assert.equal(pending()[0].state, "pending");

  stop("--turn", before.live.turn);
  await state("idle");
  assert.deepEqual(pending(), []);
  assert.match(refuse(first.id, "--option", "allow"), /was cancelled/);

  // The next turn runs in the original session of the same launch; the old answer cannot reach it.
  prompt("again", "wait for permission");
  await state("blocked");
  const after = show();
  assert.equal(after.launch.id, before.launch.id);
  assert.equal(after.live.session, before.live.session);
  assert.notEqual(after.live.turn, before.live.turn);
  const [second] = pending();
  assert.notEqual(second.id, first.id);
  assert.match(refuse(first.id, "--option", "allow"), /was cancelled/);
  assert.equal(pending()[0].state, "pending");
  answer(second.id, "--option", "allow");
  await state("idle");
  assert.match(show().report, /Approved in fixture/);

  // A request from an earlier launch of the thread is refused, not carried into the new one.
  prompt("third", "wait for permission");
  await state("blocked");
  const [third] = pending();
  // Its runner stops: the request expires instead of waiting for an answer nobody can deliver.
  process.kill(show().live.pid, "SIGTERM");
  await state("exited");
  assert.match(refuse(third.id, "--option", "allow"), /was expired \(the runner stopped\)/);
  tp(["thread", "restart", "delta", "t-0001"]);
  await state("idle");
  assert.notEqual(show().launch.id, before.launch.id);
  assert.deepEqual(pending(), []);
  assert.match(refuse(third.id, "--option", "allow"), /earlier launch/);
});

const outFrames = (events: TranscriptEvent[]) => events.filter(({ direction, message }) => direction === "out"
  && (message.method === "session/cancel" || (!message.method && (message.result as ReplyResult | undefined)?.outcome))).map(({ message }) => message.method ?? (message.result as ReplyResult).outcome!.outcome);

test("#6 M2/S1: an accepted stop wins over an answer submitted after it, and an answer not yet sent never reaches the interrupted turn", async (context) => {
  const run = fixture(context);
  const { tp, repo, tools } = run;
  const source = repo("eta-repo");
  tp(["new", "eta", "--repo", source]);
  run.json(startArgs("eta", source, "first"), { input: "Fixture task.", env: { TP_CODEX_ACP: join(tools, "acp-wait") } });
  const { show, pending, answer, refuse, state, prompt, stop, events } = threadTools(run, "eta");
  await state("blocked");
  const [asked] = pending();
  // S1: the board, the default thread show and attach list the same pending request.
  assert.deepEqual(run.json<{ threads: Shown[] }>(["board", "eta"]).threads[0].live.interactions!.map(({ id }) => id), [asked.id]);
  assert.match(tp(["board", "eta"]), new RegExp(`- t-0001 .* · blocked[^\\n]*\\n  interaction ${asked.id} · permission`));
  assert.match(tp(["thread", "show", "eta", "t-0001"]), new RegExp(`Waiting on you · blocked\\ninteraction ${asked.id} · permission`));

  // The runner is paused, so both commands land before its next poll: stop, then answer.
  let live = show().live;
  process.kill(live.pid, "SIGSTOP");
  try {
    stop("--turn", live.turn);
    assert.match(refuse(asked.id, "--option", "allow"), /was cancelled \(its turn was interrupted\)/);
  } finally { process.kill(live.pid, "SIGCONT"); }
  await state("idle");
  assert.deepEqual(outFrames(events()), ["session/cancel", "cancelled"]);

  // Answer first, then stop, both before the runner's next poll: the stop still goes first and the
  // recorded approval is never sent; it is kept as withdrawn.
  prompt("again", "wait for permission");
  await state("blocked");
  const [second] = pending();
  live = show().live;
  process.kill(live.pid, "SIGSTOP");
  try {
    assert.equal(answer(second.id, "--option", "allow").state, "decided");
    stop("--turn", live.turn);
  } finally { process.kill(live.pid, "SIGCONT"); }
  await state("idle");
  assert.deepEqual(outFrames(events()), ["session/cancel", "cancelled", "session/cancel", "cancelled"]);
  const kept = run.json(["interaction", "show", "eta", second.id]);
  assert.equal(kept.state, "withdrawn");
  assert.equal(kept.decision.option, "allow");
  assert.match(kept.delivery.reason, /its turn was interrupted before the answer was sent/);
  assert.match(refuse(second.id, "--option", "allow"), /withdrawn before it was sent/);
});

test("#6 M3: an answer commits under the project lock and waits for a legacy writer holding the root lock", async (context) => {
  const run = fixture(context);
  const { tp, repo, tools, root, temp } = run;
  const source = repo("theta-repo");
  tp(["new", "theta", "--repo", source]);
  run.json(startArgs("theta", source, "first"), { input: "Fixture task.", env: { TP_CODEX_ACP: join(tools, "acp-wait") } });
  const { pending, state, show } = threadTools(run, "theta");
  await state("blocked");
  const [asked] = pending();
  tp(["legacy-writers", "on"]);
  const ready = join(temp, "held");
  const holder = spawn(process.execPath, [join(base, "test", "fixtures", "hold-lock.ts"), "root", root, "theta", ready, "2000"]);
  const held = once(holder, "close");
  await eventually(() => existsSync(ready));
  const answers = await Promise.all(["allow", "reject", "allow", "reject"].map((option) =>
    run.background(["interaction", "answer", "theta", asked.id, "--option", option, "--json"]).then((result) => ({ ...result, finished: Date.now() }))));
  await held;
  const released = Number(readFileSync(`${ready}.released`, "utf8"));
  for (const { finished } of answers) assert.ok(finished >= released, "an answer committed while a legacy writer held the root lock");
  const won = answers.filter(({ status }) => status === 0).map(({ stdout }) => JSON.parse(stdout).decision.option);
  assert.equal(won.length, 2, answers.map(({ stderr }) => stderr).join(""));
  assert.equal(new Set(won).size, 1, "both successful answers carry the same, first decision");
  await state("idle");
  assert.match(show().report, won[0] === "allow" ? /Approved/ : /Denied/);
});

test("#6 M5/S1: when the runner dies after an answer was recorded but before it was sent, retries and queries report it as uncertain", async (context) => {
  const run = fixture(context);
  const { tp, repo, tools, root } = run;
  const source = repo("iota-repo");
  tp(["new", "iota", "--repo", source]);
  const thread = run.json(startArgs("iota", source, "first"), { input: "Fixture task.", env: { TP_CODEX_ACP: join(tools, "acp-wait") } });
  const { show, pending, answer, refuse, state, events } = threadTools(run, "iota");
  await state("blocked");
  const [asked] = pending();
  const { pid } = show().live;
  process.kill(pid, "SIGSTOP");
  try { assert.equal(answer(asked.id, "--option", "allow").state, "decided"); }
  finally { process.kill(-pid, "SIGKILL"); }
  await state("gone");
  assert.match(refuse(asked.id, "--option", "allow"), /answered with --option allow; delivery is uncertain: its launch is gone/);
  const shown = run.json(["interaction", "show", "iota", asked.id]);
  assert.equal(shown.state, "uncertain");
  assert.equal(shown.decision.option, "allow");
  assert.match(tp(["interaction", "show", "iota", asked.id]), /· uncertain · --option allow · its launch is gone and delivery was not confirmed/);
  // On disk: the decision is kept, no delivery was recorded, and the agent received no reply.
  const store = join(root, "iota", ".state", "runs", thread.launch.id, "interactions");
  assert.equal(existsSync(join(store, `${asked.id}.decision.json`)), true);
  assert.equal(existsSync(join(store, `${asked.id}.delivery.json`)), false);
  assert.deepEqual(outFrames(events()), []);
  // A gone launch lists nothing as pending.
  assert.equal(show().live.interactions, undefined);
  assert.doesNotMatch(tp(["thread", "show", "iota", "t-0001"]), /interaction /);
});
