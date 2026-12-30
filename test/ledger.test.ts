// ledger.jsonl: the envelope, usage and best-effort writes, and the events a thread and a gate leave.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { elapsed, ledgerEntry, record, turnUsage, type LedgerEntry } from "../src/core/ledger.ts";
import { createTurns } from "../src/runtime/runner/turns.ts";
import { markResolved, resolveThread } from "../src/runtime/threads/cleanup.ts";
import { now, readJson, writeJson } from "../src/core/lib.ts";
import { Project } from "../src/core/project.ts";
import type { ThreadRecord } from "../src/core/types.ts";
import { eventually, fixture, startArgs } from "./fixtures/runs.ts";

const gate = { gateId: "g-0001", kind: "merge", decision: "批准", waitMs: 5 };
const read = (dir: string): LedgerEntry[] => readFileSync(join(dir, "ledger.jsonl"), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
const only = (dir: string, event: string) => read(dir).filter((entry) => entry.event === event).map(({ data }) => data as Record<string, any>);

function temporary(context: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tp-ledger-")));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a ledger entry carries the envelope and only the context it was given", () => {
  assert.deepEqual(ledgerEntry("demo", "gate.resolved", gate, {}, "2026-01-01T00:00:00.000Z"),
    { v: 1, ts: "2026-01-01T00:00:00.000Z", project: "demo", event: "gate.resolved", data: gate });
  assert.deepEqual(ledgerEntry("demo", "gate.resolved", gate, { threadId: "t-0001", launchId: "l1", policyId: "p1", meta: { arm: "b" } }, "t"),
    { v: 1, ts: "t", project: "demo", event: "gate.resolved", threadId: "t-0001", launchId: "l1", policyId: "p1", data: gate, meta: { arm: "b" } });
});

test("usage keeps what the agent reported and null for the rest", () => {
  assert.deepEqual(turnUsage(undefined), { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null });
  assert.deepEqual(turnUsage({ inputTokens: 10, outputTokens: 0, cachedReadTokens: "7" }, 0.5, 0.75), { inputTokens: 10, outputTokens: 0, cachedTokens: null, costUsd: 0.25 });
  // The session's cost before a resumed launch is unknown, and a total that went down says nothing.
  assert.equal(turnUsage({}, null, 2).costUsd, null);
  assert.equal(turnUsage({}, 2, 1).costUsd, null);
  assert.equal(elapsed("2026-01-01T00:00:00Z", "2026-01-01T00:00:02Z"), 2000);
  assert.equal(elapsed(undefined, "2026-01-01T00:00:02Z"), null);
});

test("a turn's cost is what the agent reported during it, and null when it reported none", () => {
  const costs = (fresh: boolean, ...turns: { reported?: object; error?: boolean }[]) => {
    const running = createTurns({ fresh });
    return turns.map(({ reported, error }, id) => {
      running.start(id, "s");
      if (reported) running.track({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "usage_update", used: 1, size: 2, ...reported } } });
      return running.finish(error ? { id, error: { code: -32603, message: "Failed" } } : { id, result: { stopReason: "end_turn" } }, false)!.usage.costUsd;
    });
  };
  const usd = (amount: number) => ({ reported: { cost: { amount, currency: "USD" } } });
  // Codex and Antigravity report context use without a cost, or nothing at all.
  assert.deepEqual(costs(true, { reported: {} }, {}), [null, null]);
  assert.deepEqual(costs(true, { reported: { cost: { amount: 3, currency: "EUR" } } }), [null]);
  assert.deepEqual(costs(true, usd(0), usd(0.25), usd(0.75)), [0, 0.25, 0.5]);
  // A turn that fails before its report is unknown; the next report's difference includes it.
  assert.deepEqual(costs(true, { error: true }, usd(0.25), { error: true }, usd(0.75)), [null, 0.25, null, 0.5]);
  // What a resumed session had cost before this launch is unknown until its first report.
  assert.deepEqual(costs(false, {}, usd(2), usd(2.5)), [null, null, 0.5]);
});

test("records append private JSON lines, and a ledger that cannot be written changes nothing for the caller", (context) => {
  const dir = temporary(context), project = { dir, slug: "demo" };
  assert.equal(record(project, "gate.resolved", { ...gate, decision: "两行\n选项" }), true);
  record(project, "gate.resolved", gate, { policyId: "p1" });
  assert.deepEqual(read(dir).map(({ data, policyId }) => [(data as typeof gate).decision, policyId]), [["两行\n选项", undefined], ["批准", "p1"]]);
  assert.equal(statSync(join(dir, "ledger.jsonl")).mode & 0o777, 0o600);

  assert.equal(record({ dir: join(dir, "missing"), slug: "demo" }, "gate.resolved", gate), false);
  const blocked = join(dir, "blocked"), linked = join(dir, "linked"), piped = join(dir, "piped");
  for (const path of [blocked, linked, piped]) mkdirSync(path);
  mkdirSync(join(blocked, "ledger.jsonl"));
  assert.equal(record({ dir: blocked, slug: "demo" }, "gate.resolved", gate), false);
  writeFileSync(join(dir, "elsewhere"), "");
  symlinkSync(join(dir, "elsewhere"), join(linked, "ledger.jsonl"));
  record({ dir: linked, slug: "demo" }, "gate.resolved", gate);
  assert.equal(readFileSync(join(dir, "elsewhere"), "utf8"), "");
  // A FIFO no one reads must not hold the caller.
  assert.equal(spawnSync("mkfifo", [join(piped, "ledger.jsonl")]).status, 0);
  record({ dir: piped, slug: "demo" }, "gate.resolved", gate);
});

test("a thread's life and a gate decision leave their five kinds of events", async (context) => {
  const run = fixture(context), slug = "alpha", source = run.repo("source"), dir = join(run.root, slug);
  run.tp(["init", slug, "--repo", source]);
  const env = { TP_POLICY_ID: "policy-7" };
  const { id } = run.json<{ id: string }>(startArgs(slug, source, "first", "Ledger work"), { input: "Fixture task.", env });
  const launch = () => readJson<ThreadRecord>(join(dir, "threads", `${id}.json`))!.launch!.id, first = launch();
  // A replayed request starts nothing, so it is not entered again.
  run.json(startArgs(slug, source, "first", "Ledger work"), { input: "Fixture task.", env });
  await eventually(() => only(dir, "turn.completed").length === 1);
  run.tp(["thread", "prompt", slug, id, "--text", "Again", "--request-id", "again"], { env });
  run.tp(["thread", "prompt", slug, id, "--text", "Again", "--request-id", "again"], { env });
  await eventually(() => only(dir, "turn.completed").length === 2 && run.json(["thread", "show", slug, id]).live.state === "idle");
  run.tp(["thread", "restart", slug, id, "--profile", "claude", "--fresh"], { env });
  await eventually(() => only(dir, "turn.completed").length === 3 && run.json(["thread", "show", slug, id]).live.state === "idle");
  run.tp(["gate", "add", slug, "--kind", "merge", "--title", "合并", "--summary", "S"]);
  run.tp(["gate", "resolve", slug, "g-0001", "--action", "approve", "--choice", "批准"], { env });
  run.tp(["gate", "resolve", slug, "g-0001", "--action", "close"], { env });
  const second = launch(), pr = "https://github.com/demo/app/pull/7";
  // The ticker has not followed the PR yet, so the report is what names it.
  writeFileSync(join(dir, "threads", id, "report.md"), `PR: ${pr}\n\n## Report\nDone.\n`);
  run.tp(["thread", "resolve", slug, id], { env });

  const { base, ...started } = only(dir, "thread.started")[0];
  assert.deepEqual(started, { role: "worker", profile: "codex", agent: "codex", model: null, repo: source, title: "Ledger work", reviews: null });
  assert.match(base, /^[0-9a-f]{40}$/);
  // Every event names the launch whose transcript it belongs to.
  assert.notEqual(first, second);
  const launches = (event: string) => read(dir).filter((entry) => entry.event === event).map(({ launchId }) => launchId);
  assert.deepEqual([launches("thread.started"), launches("thread.reworked"), launches("turn.completed"), launches("thread.resolved")],
    [[first], [first, second], [first, first, second], [second]]);
  assert.deepEqual(only(dir, "thread.reworked").map(({ round, reason }) => [round, reason]), [[1, "prompt"], [2, "restart"]]);
  const turn = only(dir, "turn.completed")[0];
  assert.deepEqual([turn.profile, turn.agent, turn.model, turn.stopReason, turn.error], ["codex", "codex", "fixture-model", "end_turn", false]);
  assert.ok(turn.durationMs >= 0);
  // The Codex fixture reports no cost, the Claude one does.
  assert.deepEqual(only(dir, "turn.completed").map(({ agent, usage }) => [agent, usage.costUsd]), [["codex", null], ["codex", null], ["claude", 0.25]]);
  assert.deepEqual(turn.usage, { inputTokens: 1200, outputTokens: 34, cachedTokens: 1000, costUsd: null });
  const [resolved, ...others] = only(dir, "gate.resolved");
  assert.deepEqual([resolved.gateId, resolved.kind, resolved.decision, others.length], ["g-0001", "merge", "批准", 0]);
  assert.ok(resolved.waitMs >= 0);
  const [done] = only(dir, "thread.resolved");
  assert.deepEqual([done.role, done.reworkCount, done.prMerged, done.pr, done.reviews], ["worker", 2, null, pr, null]);
  assert.ok(done.totalDurationMs > 0);
  assert.ok(read(dir).every(({ v, project, policyId }) => v === 1 && project === slug && policyId === "policy-7"));
  assert.ok(read(dir).filter(({ event }) => event !== "gate.resolved").every(({ threadId }) => threadId === id));
});

test("a reviewer's events name the pull request it reviews, given at dispatch or in its report", async (context) => {
  const run = fixture(context), slug = "alpha", dir = join(run.root, slug), pr = "https://github.com/demo/app/pull/7";
  run.tp(["init", slug]);
  const start = (title: string, ...extra: string[]) => run.json<{ id: string }>(
    ["thread", "start", slug, "--title", title, "--role", "reviewer", "--task-file", "-", "--request-id", title, ...extra], { input: "Fixture task." }).id;
  const given = start("given", "--reviews", pr), declared = start("declared");
  await eventually(() => only(dir, "turn.completed").length === 2);
  writeFileSync(join(dir, "threads", declared, "report.md"), `Reviewed-PR: ${pr}\n\n## Report\nDone.\n`);
  for (const id of [given, declared]) run.tp(["thread", "resolve", slug, id]);
  assert.deepEqual(only(dir, "thread.started").map(({ role, base, reviews }) => [role, base, reviews]), [["reviewer", null, pr], ["reviewer", null, null]]);
  assert.deepEqual(only(dir, "thread.resolved").map(({ pr, reviews }) => [pr, reviews]), [[null, pr], [null, pr]]);
});

const pull = "https://github.com/demo/app/pull/7", origin = "git@github.com:demo/app.git";

// Open Workers as the ticker last saw them. Branch and origin are what their pull request must match.
function workers(context: TestContext) {
  const run = fixture(context);
  run.tp(["init", "alpha"]);
  const project = Project.open(run.root, "alpha"), dir = project.dir, asked: string[] = [];
  const file = (id: string) => project.path("threads", `${id}.json`);
  const load = (id: string) => readJson<ThreadRecord>(file(id))!;
  const change = (id: string, changes: Partial<ThreadRecord>) => writeJson(file(id), { ...load(id), ...changes });
  const add = (id: string, changes: Partial<ThreadRecord> = {}, report?: string) => {
    mkdirSync(project.path("threads", id), { recursive: true });
    writeJson(file(id), { id, title: id, status: "open", kind: "tab", cwd: project.path(".state", "scratch", id), thread_dir: project.path("threads", id),
      directory: "fixture", working_copy: null, launch: null, created: now(), branch: `tp-alpha-${id}`, origin, ...changes });
    if (report) writeFileSync(project.path("threads", id, "report.md"), report);
    return id;
  };
  const answer = (id: string, state: string, branch = `tp-alpha-${id}`) =>
    JSON.stringify({ state, headRefName: branch, headRepository: { name: "app" }, headRepositoryOwner: { login: "demo" } });
  // A stand-in for `gh pr view`; without a state GitHub is unreachable.
  const github = (id: string, state?: string, branch?: string) => (url: string, from: unknown) => {
    asked.push(id);
    assert.deepEqual([url, from], [pull, origin]);
    if (state === undefined) throw new Error("gh pr view: offline");
    return answer(id, state, branch);
  };
  const facts = (id: string) => {
    const { pr, pr_state, merged_at, status } = load(id);
    const entry = read(dir).findLast(({ threadId }) => threadId === id)!.data as { prMerged: boolean | null };
    assert.equal(status, "resolved");
    return [entry.prMerged, pr, pr_state, Boolean(merged_at)];
  };
  const resolve = (id: string, view: (url: string, from: unknown) => string) => {
    resolveThread(project, id, "manual", undefined, view);
    return facts(id);
  };
  return { run, project, asked, add, answer, change, github, facts, resolve };
}

test("resolve asks GitHub about a pull request it does not know to be merged or closed", (context) => {
  const { run, project, asked, add, answer, github, facts, resolve } = workers(context), open = { pr: pull, pr_state: "OPEN" };
  assert.deepEqual(resolve(add("t-0001", open), github("t-0001", "MERGED")), [true, pull, "MERGED", true]);
  // The ticker has not read the report that names it.
  assert.deepEqual(resolve(add("t-0002", {}, `PR: ${pull}\n`), github("t-0002", "MERGED")), [true, pull, "MERGED", true]);
  assert.deepEqual(resolve(add("t-0003", open), github("t-0003", "OPEN")), [false, pull, "OPEN", false]);
  assert.deepEqual(resolve(add("t-0004", open), github("t-0004", "CLOSED")), [false, pull, "CLOSED", false]);
  // Offline, the resolution and its cleanup go ahead, and nothing claims the PR was not merged.
  const scratch = project.path(".state", "scratch", add("t-0005", open));
  mkdirSync(scratch, { recursive: true });
  assert.deepEqual(resolve("t-0005", github("t-0005")), [null, pull, "OPEN", false]);
  assert.equal(existsSync(scratch), false);
  // A final state, and a thread already resolved, need no question.
  assert.deepEqual(resolve(add("t-0006", { pr: pull, pr_state: "MERGED", merged_at: now() }), github("t-0006")), [true, pull, "MERGED", true]);
  assert.deepEqual(resolve(add("t-0007", { pr: pull, pr_state: "CLOSED" }), github("t-0007")), [false, pull, "CLOSED", false]);
  resolveThread(project, "t-0005", "manual", undefined, github("t-0005"));
  assert.deepEqual(asked, ["t-0001", "t-0002", "t-0003", "t-0004", "t-0005"]);
  // The report is the agent's text: a PR from another branch is not this thread's, and an unreadable state says nothing.
  assert.deepEqual(resolve(add("t-0008", {}, `PR: ${pull}\n`), github("t-0008", "MERGED", "someone-else")), [null, undefined, undefined, false]);
  assert.deepEqual(resolve(add("t-0009", open), github("t-0009", "")), [null, pull, "OPEN", false]);
  // The command itself asks `gh`.
  const branch = "tp-alice_7-alpha-t-0010";
  add("t-0010", { ...open, branch });
  writeFileSync(join(run.tools, "gh"), `#!/bin/sh\ncase "$*" in 'pr view '*) echo '${answer("t-0010", "MERGED", branch)}' ;; *) exit 1 ;; esac\n`, { mode: 0o755 });
  run.tp(["thread", "resolve", "alpha", "t-0010"]);
  assert.deepEqual(facts("t-0010"), [true, pull, "MERGED", true]);
});

test("resolve keeps the merge commit and time GitHub reports", (context) => {
  const { project, add, answer } = workers(context), oid = "75a36c4a".padEnd(40, "0");
  const resolved = (id: string, facts: object) => {
    const { pr_merge_commit, merged_at } = resolveThread(project, add(id, { pr: pull, pr_state: "OPEN" }), "manual", undefined, () => JSON.stringify({ ...JSON.parse(answer(id, "MERGED")), ...facts }));
    return [pr_merge_commit, merged_at];
  };
  assert.deepEqual(resolved("t-0001", { mergeCommit: { oid }, mergedAt: "2026-12-28T07:21:00Z" }), [oid, "2026-12-28T07:21:00.000Z"]);
  // Without a time from GitHub, the resolution's own is the closest one known.
  const [commit, at] = resolved("t-0002", { mergeCommit: null, mergedAt: null });
  assert.equal(commit, undefined);
  assert.ok(Date.now() - Date.parse(at!) < 60_000);
});

test("a resolution claims no more than a final cached state or a current answer about the same PR", (context) => {
  const { project, add, answer, change, facts, resolve } = workers(context), open = { pr: pull, pr_state: "OPEN" };
  // The ticker resolves from its cache alone.
  for (const [id, pr_state, merged] of [["t-0001", "MERGED", true], ["t-0002", "CLOSED", false], ["t-0003", "OPEN", null], ["t-0004", undefined, null]] as const) {
    markResolved(project, add(id, { pr: pull, pr_state }), "auto");
    assert.equal(facts(id)[0], merged, id);
  }
  // What the ticker learns while resolve waits for GitHub outranks the older answer.
  assert.deepEqual(resolve(add("t-0005", open), () => {
    change("t-0005", { pr_state: "MERGED" });
    return answer("t-0005", "OPEN");
  }).slice(0, 3), [true, pull, "MERGED"]);
  const other = "https://github.com/demo/app/pull/8";
  assert.deepEqual(resolve(add("t-0006", open), () => {
    change("t-0006", { pr: other });
    return answer("t-0006", "MERGED");
  }).slice(0, 3), [null, other, "OPEN"]);
});

test("records carry the project's policy_id unless the caller or TP_POLICY_ID names one", (context) => {
  const dir = temporary(context), project = { dir, slug: "demo" }, inherited = process.env.TP_POLICY_ID;
  context.after(() => { if (inherited === undefined) delete process.env.TP_POLICY_ID; else process.env.TP_POLICY_ID = inherited; });
  const settings = (text: string) => writeFileSync(join(dir, "project.toml"), text);
  const policy = (id: string) => settings(`schema_version = 2\n[workflow]\npolicy_id = "${id}"\n`);
  const label = (env?: string, policyId?: string) => {
    if (env === undefined) delete process.env.TP_POLICY_ID; else process.env.TP_POLICY_ID = env;
    record(project, "gate.resolved", gate, { policyId });
    const entry = read(dir).at(-1)!;
    return "policyId" in entry ? entry.policyId : "none";
  };
  // Without a project.toml, or with one TP cannot read, the record is still written.
  assert.equal(label(), "none");
  settings("not toml");
  assert.equal(label(), "none");
  policy("mh1");
  assert.deepEqual([label(), label("env"), label("env", "caller"), label("", "")], ["mh1", "env", "caller", "mh1"]);
  const local = join(dir, "project.local.toml");
  writeFileSync(local, '[workflow]\npolicy_id = "local"\n');
  assert.equal(label(), "local");
  writeFileSync(local, "# Share the project policy\n");
  policy("");
  assert.equal(label(""), "none");
  assert.equal(read(dir).length, 8);
});

test("tp set policy_id labels every kind of record from then on, and clearing it stops", async (context) => {
  const run = fixture(context), slug = "alpha", source = run.repo("source"), dir = join(run.root, slug);
  delete run.env.TP_POLICY_ID;
  run.tp(["init", slug, "--repo", source]);
  run.tp(["set", slug, "policy_id", "mh1"]);
  for (const value of ["a b", "a\nb"]) assert.match(run.fail(["set", slug, "policy_id", value]).stderr, /invalid project setting policy_id/);
  const { id } = run.json<{ id: string }>(startArgs(slug, source, "first", "Policy work"), { input: "Fixture task." });
  await eventually(() => only(dir, "turn.completed").length === 1);
  run.tp(["thread", "prompt", slug, id, "--text", "Again", "--request-id", "again"]);
  await eventually(() => only(dir, "turn.completed").length === 2 && run.json(["thread", "show", slug, id]).live.state === "idle");
  const decide = (gateId: string) => {
    run.tp(["gate", "add", slug, "--kind", "merge", "--title", gateId, "--summary", "S"]);
    run.tp(["gate", "resolve", slug, gateId, "--action", "approve"]);
  };
  decide("g-0001");
  run.tp(["thread", "resolve", slug, id]);
  assert.deepEqual([...new Set(read(dir).map(({ event }) => event))].sort(), ["gate.resolved", "thread.resolved", "thread.reworked", "thread.started", "turn.completed"]);
  assert.ok(read(dir).every(({ policyId }) => policyId === "mh1"));
  run.tp(["set", slug, "policy_id", ""]);
  decide("g-0002");
  assert.equal("policyId" in read(dir).at(-1)!, false);
});
