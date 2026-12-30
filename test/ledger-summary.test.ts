// scripts/ledger-summary.ts: what it computes from a ledger, and that a mixed, damaged or empty one still reports.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { REWORK_REASONS } from "../src/core/ledger.ts";

const script = fileURLToPath(new URL("../scripts/ledger-summary.ts", import.meta.url));
const pr = (number: number) => `https://github.com/demo/app/pull/${number}`;
const launch = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

function project(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "tp-summary-")), dir = join(root, "demo"), lines: string[] = [];
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(dir);
  const write = (path: string, value: unknown) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), typeof value === "string" ? value : JSON.stringify(value));
  };
  const add = (minute: number, event: string, context: object, data: object) =>
    lines.push(JSON.stringify({ v: 1, ts: at(minute), project: "demo", event, ...context, data }));
  const run = (...args: string[]) => {
    write("ledger.jsonl", lines.map((line) => `${line}\n`).join(""));
    return spawnSync(process.execPath, [script, "demo", "--root", root, ...args], { encoding: "utf8" });
  };
  const json = (...args: string[]) => {
    const result = run(...args, "--json");
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const usage = (inputTokens: number | null, outputTokens: number | null, cachedTokens: number | null, costUsd: number | null) => ({ inputTokens, outputTokens, cachedTokens, costUsd });
  const started = (minute: number, context: object, data: object = {}) =>
    add(minute, "thread.started", context, { role: "worker", profile: "fast", agent: "codex", model: "m1", repo: "/repos/app", title: "Work", ...data });
  const turn = (minute: number, context: object, data: object = {}) =>
    add(minute, "turn.completed", context, { profile: "fast", agent: "codex", model: "m1", durationMs: 1000, stopReason: "end_turn", error: false, usage: usage(10, 20, 30, null), ...data });
  const reworked = (minute: number, context: object, round: number, reason = "prompt") =>
    add(minute, "thread.reworked", context, { round, profile: "fast", model: "m1", reason });
  const concluded = (minute: number, threadId: string, round: number, verdict: string) =>
    add(minute, "review.verdict", { threadId }, { thread: threadId, pr: null, round, verdict, score: null, counts: null, head: null, reportHash: String(minute) });
  const resolved = (minute: number, context: object, data: object = {}) =>
    add(minute, "thread.resolved", context, { role: "worker", profile: "fast", model: "m1", totalDurationMs: 60_000, reworkCount: 0, prMerged: null, ...data });
  return { root, dir, lines, write, add, run, json, usage, started, turn, reworked, concluded, resolved };
}

test("old and new lines, a damaged line, and unknown and zero costs add up", (context) => {
  const demo = project(context), review = { role: "reviewer", profile: "strict", model: "m2" };
  // Before the link fields existed: the thread records name the pull request.
  demo.started(0, { threadId: "t-0001" });
  demo.turn(1, { threadId: "t-0001" }, { usage: demo.usage(10, 20, 30, 0) });
  demo.started(2, { threadId: "t-0002" }, review);
  demo.resolved(3, { threadId: "t-0001" }, { prMerged: true });
  demo.write("threads/t-0001.json", { id: "t-0001", pr: pr(1), launch: { id: launch(1) } });
  demo.write("threads/t-0002.json", { id: "t-0002", reviewed_pr: { url: pr(1) } });
  demo.lines.push('{"v":1,"ts":"2026-');
  demo.started(4, { threadId: "t-0003", launchId: launch(3) }, { reviews: null, base: null });
  demo.turn(5, { threadId: "t-0003", launchId: launch(3) }, { usage: demo.usage(100, 0, 100, null) });
  demo.started(6, { threadId: "t-0004", launchId: launch(4) }, { ...review, reviews: pr(2) });
  demo.resolved(7, { threadId: "t-0003", launchId: launch(3) }, { prMerged: true, pr: pr(2), reviews: null, totalDurationMs: 120_000 });
  // The coordinator's own turns belong to no thread.
  demo.turn(8, { launchId: launch(5) }, { profile: "lead", model: "m3", usage: demo.usage(null, null, null, null) });

  const { warnings, workers, pairs, usage } = demo.json();
  assert.equal(warnings.badLines, 1);
  const { total } = workers;
  assert.deepEqual([total.resolved, total.withPr, total.merged, total.reviewed, total.firstReviewPassed], [2, 2, 2, 2, 2]);
  assert.deepEqual(pairs.map(({ workers, reviewers }: any) => [workers, reviewers]), [[["t-0001"], ["t-0002"]], [["t-0003"], ["t-0004"]]]);
  // Reported input excludes cache reads, so a thread's total is 60 and 200.
  assert.deepEqual([total.averageTokens, total.averageDurationMs, total.costUsd, total.costUnknownTurns], [130, 90_000, 0, 1]);
  assert.deepEqual(usage.map(({ role, profile, inputTokens, cacheHitRate, costUsd, costUnknownTurns }: any) => [role, profile, inputTokens, cacheHitRate, costUsd, costUnknownTurns]),
    [["worker", "fast", 110, 130 / 240, 0, 1], ["control", "lead", null, null, null, 1]]);
  const { stdout } = demo.run();
  assert.match(stdout, /跳过 1 行/);
  assert.match(stdout, /\$0\.00（1 轮未上报）/);
});

test("a pull request reviewed over several rounds counts once, and only a fix after the review fails it", (context) => {
  const demo = project(context), review = { role: "reviewer", profile: "strict", model: "m2" };
  // Two rounds of fixes and a reviewer that continued.
  demo.started(0, { threadId: "t-0001" });
  demo.started(5, { threadId: "t-0002" }, { ...review, reviews: pr(1) });
  demo.reworked(6, { threadId: "t-0001" }, 1);
  demo.reworked(7, { threadId: "t-0002" }, 1);
  demo.reworked(8, { threadId: "t-0001" }, 2);
  demo.resolved(9, { threadId: "t-0002" }, { ...review, reworkCount: 1, reviews: pr(1) });
  demo.resolved(9, { threadId: "t-0001" }, { reworkCount: 2, prMerged: true, pr: pr(1) });
  // Prompted before its review, reviewed by two threads, passed.
  demo.started(10, { threadId: "t-0003" });
  demo.reworked(11, { threadId: "t-0003" }, 1);
  demo.started(12, { threadId: "t-0004" }, { ...review, reviews: pr(2) });
  demo.started(12, { threadId: "t-0005" }, { ...review, reviews: pr(2) });
  demo.resolved(13, { threadId: "t-0003" }, { reworkCount: 1, prMerged: true, pr: pr(2) });
  // A second worker fixed what the review of the first one's pull request found.
  demo.started(20, { threadId: "t-0006" });
  demo.started(21, { threadId: "t-0007" }, { ...review, reviews: pr(3) });
  demo.started(22, { threadId: "t-0008" });
  for (const threadId of ["t-0006", "t-0008"]) demo.resolved(23, { threadId }, { prMerged: true, pr: pr(3) });
  // Abandoned after its review, never reviewed, and still open.
  demo.started(30, { threadId: "t-0009" });
  demo.started(31, { threadId: "t-0010" }, { ...review, reviews: pr(4) });
  demo.resolved(32, { threadId: "t-0009" }, { prMerged: false, pr: pr(4) });
  demo.started(33, { threadId: "t-0011" });
  demo.resolved(34, { threadId: "t-0011" }, { prMerged: true, pr: pr(5) });
  demo.started(35, { threadId: "t-0012" });
  // Its rework events are missing, so whether they followed the review is unknown.
  demo.started(36, { threadId: "t-0013" });
  demo.started(37, { threadId: "t-0014" }, { ...review, reviews: pr(6) });
  demo.resolved(38, { threadId: "t-0013" }, { reworkCount: 1, prMerged: true, pr: pr(6) });
  // Resolved before its pull request was followed, so whether it was merged is unknown.
  demo.started(40, { threadId: "t-0015" });
  demo.started(41, { threadId: "t-0016" }, { ...review, reviews: pr(7) });
  demo.resolved(42, { threadId: "t-0015" }, { prMerged: null, pr: pr(7) });

  const { workers: { total }, pairs } = demo.json();
  assert.deepEqual(pairs.map(({ pr, workers, reviewers, reviewRounds, firstReviewPassed }: any) => [Number(pr.split("/").at(-1)), workers.length, reviewers.length, reviewRounds, firstReviewPassed]),
    [[1, 1, 1, 2, false], [2, 1, 2, 2, true], [3, 2, 1, 1, false], [4, 1, 1, 1, false], [6, 1, 1, 1, null], [7, 1, 1, 1, null]]);
  assert.deepEqual([total.resolved, total.withPr, total.merged, total.reviewed, total.firstReviewPassed], [8, 7, 6, 4, 1]);
  assert.deepEqual([total.reworkFree, total.reworkRounds, total.reworkDistribution], [5, 4, { 0: 5, 1: 2, 2: 1 }]);
});

test("recorded verdicts give the true first-round result beside the inferred one, and reasons are counted", (context) => {
  const demo = project(context), review = { role: "reviewer", profile: "strict", model: "m2" };
  // One reviewed pull request: `between` happens after its first reviewer started.
  const pair = (number: number, between: (worker: string, reviewer: string, minute: number) => void, profile = "fast") => {
    const worker = `t-1${String(number).padStart(3, "0")}`, reviewer = `t-2${String(number).padStart(3, "0")}`, minute = number * 10;
    demo.started(minute, { threadId: worker }, { profile });
    demo.started(minute + 1, { threadId: reviewer }, { ...review, reviews: pr(number) });
    between(worker, reviewer, minute + 2);
    demo.resolved(minute + 9, { threadId: worker }, { profile, prMerged: true, pr: pr(number) });
  };
  // Passed, then sent back only to rebase: inferred as failed.
  pair(1, (worker, reviewer, minute) => {
    demo.concluded(minute, reviewer, 1, "PASS");
    demo.reworked(minute + 1, { threadId: worker }, 1, "rebase");
    demo.concluded(minute + 2, reviewer, 2, "PASS");
  });
  // Closed without a verdict: inferred as passed.
  pair(2, () => {});
  // Blocked, and its second round is no first one.
  pair(3, (worker, reviewer, minute) => {
    demo.concluded(minute, reviewer, 1, "BLOCK");
    demo.reworked(minute + 1, { threadId: worker }, 1, "review-block");
    demo.reworked(minute + 1, { threadId: reviewer }, 1, "review-block");
    demo.concluded(minute + 2, reviewer, 2, "PASS");
  });
  // Its report corrected within the round; a second reviewer's own first round does not count.
  pair(4, (_, reviewer, minute) => {
    demo.concluded(minute, reviewer, 1, "BLOCK");
    demo.concluded(minute + 1, reviewer, 1, "PASS");
    demo.started(minute + 2, { threadId: "t-3004" }, { ...review, reviews: pr(4) });
    demo.concluded(minute + 3, "t-3004", 1, "BLOCK");
  });
  // Written before verdicts and reasons were recorded, by another profile.
  pair(5, (worker, _, minute) => demo.reworked(minute, { threadId: worker }, 1), "old");
  // A replacement for a reviewer that concluded nothing, and a verdict no one can read.
  pair(6, (_, reviewer, minute) => {
    demo.concluded(minute, reviewer, 1, "MAYBE");
    demo.started(minute + 1, { threadId: "t-3006" }, { ...review, reviews: pr(6) });
    demo.concluded(minute + 2, "t-3006", 1, "PASS");
  });

  const { workers, pairs, reworks } = demo.json();
  assert.deepEqual(pairs.map(({ firstReviewPassed, firstVerdict }: any) => [firstReviewPassed, firstVerdict]),
    [[false, "PASS"], [true, null], [false, "BLOCK"], [true, "PASS"], [false, null], [true, "PASS"]]);
  const brief = ({ key, reviewed, firstReviewPassed, firstVerdicts, firstVerdictsPassed }: any) => [key, reviewed, firstReviewPassed, firstVerdicts, firstVerdictsPassed];
  assert.deepEqual([workers.total, ...workers.byProfile].map(brief), [["total", 6, 3, 4, 3], ["fast / m1", 5, 3, 4, 3], ["old / m1", 1, 0, 0, 0]]);
  assert.deepEqual(reworks.filter(({ count }: any) => count), [{ reason: "review-block", count: 2, workers: 1 }, { reason: "rebase", count: 1, workers: 1 }, { reason: "prompt", count: 1, workers: 1 }]);
  assert.deepEqual(reworks.map(({ reason }: any) => reason), [...REWORK_REASONS, "prompt"]);
  const { stdout } = demo.run();
  assert.match(stdout, /首次复审通过率 \| 真实 R1 \|/);
  assert.ok(stdout.includes("| 50%（3/6） | 75%（3/4） |"));
  assert.match(stdout, /\| old \/ m1 \| 1 \| 100%（1\/1） \| 0%（0\/1） \| — \|/);
  assert.ok(stdout.includes("| review-block | 1 | 33.3%（1/3） | 2 | 50%（2/4） |"));
});

test("an open reviewer is paired by the pull request its first verdict names, unless something else names one", (context) => {
  const demo = project(context), review = { role: "reviewer", profile: "strict", model: "m2" };
  const verdict = (minute: number, threadId: string, round: number, named: string | null) =>
    demo.add(minute, "review.verdict", { threadId }, { thread: threadId, pr: named, round, verdict: "BLOCK", score: null, counts: null, head: null, reportHash: "" });
  for (const [index, worker] of ["t-0001", "t-0002", "t-0003", "t-0004"].entries()) {
    demo.started(index, { threadId: worker });
    demo.resolved(90, { threadId: worker }, { prMerged: true, pr: pr(index + 1) });
  }
  for (const reviewer of ["t-0011", "t-0012", "t-0013"]) demo.started(10, { threadId: reviewer }, review);
  demo.started(10, { threadId: "t-0014" }, { ...review, reviews: pr(4) });
  verdict(11, "t-0011", 1, pr(1));
  // Not an address, a later round, and one that contradicts its dispatch.
  verdict(11, "t-0012", 1, "7");
  verdict(11, "t-0013", 2, pr(3));
  verdict(11, "t-0014", 1, pr(3));
  const { pairs, workers } = demo.json();
  assert.deepEqual(pairs.map(({ pr, reviewers, firstVerdict }: any) => [pr, reviewers, firstVerdict]), [[pr(1), ["t-0011"], "BLOCK"], [pr(4), ["t-0014"], "BLOCK"]]);
  assert.equal(workers.total.firstVerdicts, 2);
});

test("a thread is counted under the policy it was dispatched with, not one that appears later", (context) => {
  const demo = project(context), later = { policyId: "mh1" };
  // Dispatched before the project named a policy.
  demo.started(0, { threadId: "t-0001" });
  demo.turn(1, { threadId: "t-0001", ...later });
  demo.started(2, { threadId: "t-0002" }, { role: "reviewer", profile: "strict", reviews: pr(1) });
  demo.resolved(3, { threadId: "t-0001", ...later }, { prMerged: true, pr: pr(1) });
  // A log that lost the dispatch record falls back to the first label it has.
  demo.turn(4, { threadId: "t-0003", policyId: "mh2" });
  demo.resolved(5, { threadId: "t-0003", ...later }, { prMerged: false, pr: pr(2) });

  assert.deepEqual(demo.json().workers.byPolicy.map(({ key, merged, withPr, reviewed, firstReviewPassed }: any) => [key, merged, withPr, reviewed, firstReviewPassed]),
    [["未标记", 1, 1, 1, 1], ["mh2", 0, 1, 0, 0]]);
  assert.equal(demo.json("--policy", "mh1").threads, 0);
});

test("policies are compared side by side, and a filter keeps whole threads and their pairing", (context) => {
  const demo = project(context);
  for (const [index, policyId] of ["policy-a", "policy-b"].entries()) {
    const threadId = `t-000${index + 1}`, minute = index * 10;
    demo.started(minute, { threadId, policyId });
    demo.turn(minute + 1, { threadId, policyId });
    demo.started(minute + 2, { threadId: `t-001${index}` }, { role: "reviewer", profile: "strict", reviews: pr(index) });
    if (index) demo.reworked(minute + 3, { threadId, policyId }, 1);
    demo.resolved(minute + 4, { threadId, policyId }, { prMerged: true, pr: pr(index), reworkCount: index });
    demo.add(minute + 5, "gate.resolved", { policyId }, { gateId: `g-000${index + 1}`, kind: "merge", decision: "批准", waitMs: 1000 });
  }
  const brief = (rows: any[]) => rows.map(({ key, resolved, firstReviewPassed, reworkRounds }) => [key, resolved, firstReviewPassed, reworkRounds]);
  assert.deepEqual(brief(demo.json().workers.byPolicy), [["policy-a", 1, 1, 0], ["policy-b", 1, 0, 1]]);
  for (const filter of [["--policy", "policy-b"], ["--since", at(10)]]) {
    const { workers, gates } = demo.json(...filter);
    assert.deepEqual(brief(workers.byPolicy), [["policy-b", 1, 0, 1]]);
    assert.equal(gates.total.count, 1);
  }
  const { stdout } = demo.run();
  assert.ok(stdout.includes("| policy-a |") && stdout.includes("| policy-b |"));
});

test("gates count by decision and wait", (context) => {
  const demo = project(context);
  const gate = (gateId: string, decision: string, waitMs: number | null) => demo.add(1, "gate.resolved", {}, { gateId, kind: "merge", decision, waitMs });
  gate("g-0001", "批准", 1000);
  gate("g-0002", "rejected", 2000);
  gate("g-0003", "deferred", 9000);
  // An option the gate named itself: its record says what the choice meant.
  gate("g-0004", "方案 A", null);
  gate("g-0005", "方案 B", 4000);
  demo.write("gates/g-0001.json", { id: "g-0001", status: "closed" });
  demo.write("gates/g-0004.json", { id: "g-0004", status: "approved" });
  assert.deepEqual(demo.json().gates.total, { key: "total", count: 5, approved: 2, rejected: 1, deferred: 1, other: 1, medianWaitMs: 3000, averageWaitMs: 4000 });
});

test("the drill-down index names the threads worth reading and which transcripts are left", (context) => {
  const demo = project(context);
  demo.started(0, { threadId: "t-0001", launchId: launch(1) }, { title: "Broken | work" });
  demo.turn(1, { threadId: "t-0001", launchId: launch(1) }, { error: true });
  demo.reworked(2, { threadId: "t-0001", launchId: launch(2) }, 1);
  demo.started(3, { threadId: "t-0002", launchId: launch(3) });
  demo.turn(4, { threadId: "t-0002", launchId: launch(3) });
  demo.started(5, { threadId: "t-0003", launchId: "../../../escape" });
  demo.turn(6, { threadId: "t-0003" }, { usage: demo.usage(9000, 1, 1, null) });
  demo.write(`.state/runs/${launch(2)}/events.jsonl`, "");
  demo.write("threads/t-0001/brief.md", "");
  const { anomalies } = demo.json();
  assert.deepEqual(anomalies.map(({ thread, reasons }: any) => [thread, reasons]), [["t-0001", ["rework", "error"]], ["t-0003", ["tokens"]]]);
  assert.deepEqual(anomalies[0].files, [
    { path: "threads/t-0001/brief.md", exists: true }, { path: "threads/t-0001/report.md", exists: false },
    { path: `.state/runs/${launch(1)}/events.jsonl`, exists: false }, { path: `.state/runs/${launch(2)}/events.jsonl`, exists: true },
  ]);
  assert.equal(anomalies[1].files.length, 2);
  const { stdout } = demo.run();
  assert.ok(stdout.includes("Broken \\| work") && stdout.includes(`\`.state/runs/${launch(2)}/events.jsonl\``) && stdout.includes(`~~.state/runs/${launch(1)}/events.jsonl~~`));
});

test("a project without a ledger reports nothing, by slug or path, and the script writes no file", (context) => {
  const demo = project(context);
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  const empty = run(demo.dir);
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /没有可汇总的记录/);
  assert.deepEqual(readdirSync(demo.dir), []);
  assert.equal(demo.json().workers.total.resolved, 0);
  assert.equal(readFileSync(join(demo.dir, "ledger.jsonl"), "utf8"), "");
  assert.deepEqual(readdirSync(demo.dir), ["ledger.jsonl"]);
  for (const args of [["missing", "--root", demo.root], [demo.dir, "--since", "yesterday"], []]) {
    const failed = run(...args);
    assert.equal(failed.status, 1);
    assert.ok(failed.stderr && !failed.stderr.includes("    at "));
  }
});
