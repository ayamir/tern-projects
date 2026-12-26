// ledger.jsonl: the envelope, usage and best-effort writes, and the events a thread and a gate leave.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { elapsed, ledgerEntry, record, turnUsage, type LedgerEntry } from "../src/core/ledger.ts";
import { createTurns } from "../src/runtime/runner/turns.ts";
import { readJson } from "../src/core/lib.ts";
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
  record(project, "gate.resolved", { ...gate, decision: "两行\n选项" });
  record(project, "gate.resolved", gate, { policyId: "p1" });
  assert.deepEqual(read(dir).map(({ data, policyId }) => [(data as typeof gate).decision, policyId]), [["两行\n选项", undefined], ["批准", "p1"]]);
  assert.equal(statSync(join(dir, "ledger.jsonl")).mode & 0o777, 0o600);

  record({ dir: join(dir, "missing"), slug: "demo" }, "gate.resolved", gate);
  const blocked = join(dir, "blocked"), linked = join(dir, "linked"), piped = join(dir, "piped");
  for (const path of [blocked, linked, piped]) mkdirSync(path);
  mkdirSync(join(blocked, "ledger.jsonl"));
  record({ dir: blocked, slug: "demo" }, "gate.resolved", gate);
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
