// #6: approvals and structured questions that need a person stay pending with no frontend attached,
// any later connection finds and answers them exactly once, and thread stop interrupts only the
// matching turn while the launch keeps its session for the next one.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { eventually, fixture, startArgs } from "./fixtures/runs.mjs";

function threadTools({ tp, json, fail }, slug) {
  const show = () => json(["thread", "show", slug, "t-0001"]);
  const attach = () => json(["thread", "attach", slug, "t-0001"]);
  const pending = () => attach().thread.interactions;
  const answer = (id, ...flags) => json(["interaction", "answer", slug, id, ...flags]);
  const refuse = (id, ...flags) => fail(["interaction", "answer", slug, id, ...flags]).stderr;
  const state = (wanted) => eventually(() => show().live.state === wanted);
  const events = () => json(["thread", "events", slug, "t-0001"]).events;
  const prompt = (key, text) => json(["thread", "prompt", slug, "t-0001", "--request-id", key, "--text", text]);
  return { show, attach, pending, answer, refuse, state, events, prompt, stop: (...args) => tp(["thread", "stop", slug, "t-0001", ...args]) };
}

test("#6: an approval waits with nobody attached, a new connection answers it once, and the answer cannot widen the grant", async (context) => {
  const run = fixture(context);
  const { tp, repo, tools, sandboxLog, root } = run;
  const source = repo("alpha-repo");
  tp(["new", "alpha", "--repo", source]);
  tp(["new", "beta", "--repo", source]);
  // The dispatching CLI exits right away: no frontend is attached while the Worker asks.
  const thread = run.json(startArgs("alpha", source, "first"), { input: "Fixture task.", env: { TP_CODEX_ACP: join(tools, "acp-wait") } });
  const { show, attach, pending, answer, refuse, state, events } = threadTools(run, "alpha");
  await state("blocked");
  const [asked] = await eventually(() => pending().length && pending());
  assert.match(asked.id, /^[0-9a-f-]{36}$/);
  assert.equal(asked.state, "pending");
  assert.equal(asked.kind, "permission");
  assert.equal(asked.launchId, thread.launch.id);
  assert.equal(asked.title, "Write fixture output");
  assert.deepEqual(asked.options.map(({ optionId }) => optionId), ["allow", "reject"]);
  assert.equal(asked.turn, show().live.turn);

  // Nothing decides it while nobody is attached; a second connection sees the same request.
  const runner = show().live.pid;
  await sleep(1500);
  const again = attach();
  assert.deepEqual(again.thread.interactions, [asked]);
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
  const decided = JSON.parse(winner.stdout);
  assert.match(loser.stderr, /already answered with --option/);
  const chosen = decided.decision.option;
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
  const responses = events().filter(({ direction, message }) => direction === "out" && !message.method && message.result?.outcome);
  assert.deepEqual(responses.map(({ message }) => message.result), [{ outcome: { outcome: "selected", optionId: chosen } }]);
  // The client declares no host file or terminal access, and the Worker cannot write the decisions.
  const initialize = events().find(({ message }) => message.method === "initialize").message.params.clientCapabilities;
  assert.equal(initialize.terminal, false);
  assert.deepEqual(initialize.fs, { readTextFile: false, writeTextFile: false });
  const store = join(root, "alpha", ".state", "runs", thread.launch.id);
  const grants = readFileSync(sandboxLog, "utf8").match(/--(?:workdir|add-dirs)=\S+/g);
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
  assert.deepEqual(asked.schema.required, ["format"]);
  assert.match(refuse(asked.id, "--text", "xml"), /format must be one of: json, yaml/);
  assert.match(refuse(asked.id, "--option", "allow"), /accept, decline or cancel/);
  const answered = answer(asked.id, "--text", "yaml");
  const { at, ...decision } = answered.decision;
  assert.ok(at);
  assert.deepEqual(decision, { action: "accept", content: { format: "yaml" } });
  await state("idle");
  assert.ok(events().some(({ message }) => message.params?.update?.content?.text === "Format yaml"));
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
