// Reviewer rounds: the verdict read from a report, its ledger entry, the kept reports, and tp review record.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { sha256 } from "../src/core/lib.ts";
import type { LedgerEntry } from "../src/core/ledger.ts";
import { reviewConclusion } from "../src/core/review.ts";
import { eventually, fixture } from "./fixtures/runs.ts";

const pr = "https://github.com/demo/app/pull/7", head = "0b8f0100".padEnd(40, "a");
const report = (...lines: string[]) => `Reviewed-PR: ${pr}\n\n## Report\n\n${lines.join("\n")}\n`;

test("a conclusion is read from the formats reviewers write", () => {
  const read = (text: string) => {
    const found = reviewConclusion(text);
    return found && [found.verdict, found.round, found.score, found.counts && Object.values(found.counts).map((count) => count ?? "-").join("/")];
  };
  for (const [text, expected] of [
    [`PASS\nReviewed-PR: ${pr}\n\n## Report\n\nR1 跨家族独立复审通过（APPROVE）。评分 **100%**，P0、P1、P2、P3 各 0 项，各扣 0 分。`, ["PASS", 1, 100, "0/0/0/0"]],
    [`BLOCK\n\nReviewed-PR: ${pr}\n\n**R1 独立复审 · 84%**　P0 0 项，P1 1 项（扣 16 分），P2 0 项，P3 0 项。`, ["BLOCK", 1, 84, "0/1/0/0"]],
    ["APPROVE", ["PASS", null, null, null]],
    [report("**结论：BLOCK（R1，评分 84%｜P0:0, P1:1(-12), P2:2(-4)）**"), ["BLOCK", 1, 84, "0/1/2/-"]],
    [report("**BLOCK（R1，56%｜P0 两项各扣 14 分，P1 两项各扣 7 分，P2 一项扣 2 分，P3 零项）**。"), ["BLOCK", 1, 56, "2/2/1/0"]],
    [report("**PASS（APPROVE，R2，99%）**。P0 0 项，P1 0 项，P2 0 项，P3 1 项（−1）。[R1](report-r1.md) 的 P1 已关闭。"), ["PASS", 2, 99, "0/0/0/1"]],
    [report("结论：**PASS（APPROVE）**（R2，评分 **98%**｜`P0:0, P1:0, P2:0, P3:1(-2)`）"), ["PASS", 2, 98, "0/0/0/1"]],
    [report("**R4 · BLOCK · 92/100（92%）**。R3 点名的五项已闭环。"), ["BLOCK", 4, 92, null]],
    [report("**R2 结论：`APPROVE`。** R1 的阻塞项已修复。"), ["PASS", 2, null, null]],
    ["# t-0001 复审报告\n\n## 结论：PASS\n\nP0：0｜P1：0｜P2：2（均不阻塞合并）。\n", ["PASS", null, null, "0/0/2/-"]],
    // An earlier round named after the conclusion is not this one's.
    [report("**结论：PASS（98%）**。R1 的两项阻塞已关闭，覆盖率 80%。"), ["PASS", null, 98, null]],
    [report("**R1 结论：通过（PASS，准予合入）** · **可靠合并程度：99%**"), ["PASS", 1, 99, null]],
    // Progress, quotations and earlier rounds do not stand for this round's conclusion.
    [report("R1 复审进度：CI PASS。", "结论：BLOCK（R1，评分 80%）"), ["BLOCK", 1, 80, null]],
    [report("> 结论：BLOCK（R1，评分 80%）", "", "结论：PASS（R2，评分 99%）"), ["PASS", 2, 99, null]],
    [report("R1 结论：BLOCK（评分 80%）", "R2 结论：PASS（评分 99%）"), ["PASS", 2, 99, null]],
    [report("结论：PASS（R2，评分 99%）", "- R1：BLOCK（评分 80%）"), ["PASS", 2, 99, null]],
    [report("上一轮结论：BLOCK（评分 80%）", "本轮结论：PASS（R2，评分 99%）"), ["PASS", 2, 99, null]],
    [report("R1 BLOCK 的三项均已复验。", "", "结论：PASS（R2，评分 95%）"), ["PASS", 2, 95, null]],
    // A line that sums up several rounds gives way to the conclusion of a later one, and a comparison is no such line.
    [report("R1：BLOCK（80%）；R2：PASS（99%）", "结论：PASS（R3，评分 97%）"), ["PASS", 3, 97, null]],
    [report("PASS（R2，94%）（较 R1 48% BLOCK 提升 +46%）"), ["PASS", 2, 94, null]],
    [report("结论：BLOCK（R1，72%）。R2 需全部 PASS 才可合并。"), ["BLOCK", 1, 72, null]],
  ] as const) assert.deepEqual(read(text), expected, text);

  assert.equal(reviewConclusion(report("结论：PASS（R1）", "", `| 冻结 HEAD | \`${head}\` |`))!.head, head);
  assert.equal(reviewConclusion(report("结论：PASS（R1）", "", `| 旧基线 → 旧 HEAD | \`${head}\` |`))!.head, null);
  // An earlier round's commit is not this one's, quoted or not.
  const earlier = "e927f326".padEnd(40, "0"), current = `| 冻结 HEAD | \`${head}\` |`;
  for (const [before, after, expected] of [
    [["> 结论：BLOCK（R1）", `> 冻结 HEAD：\`${earlier}\``], [current], head], [["```", `冻结 HEAD：\`${earlier}\``, "```"], [current], head],
    [[], [`R1 受审头为 \`${earlier}\`。`, current], head], [[], [`> 冻结 HEAD：\`${earlier}\``], null], [[], [`R1 受审头为 \`${earlier}\`。`], null],
  ] as const) assert.equal(reviewConclusion(report(...before, "", "结论：PASS（R2）", "", ...after))!.head, expected, after.join());
});

test("a report without a clear verdict concludes nothing", () => {
  for (const text of ["", "\n\n", report("复审刚开始，尚未得出结论。"), report("复审未完成，不能给出 PASS。"), report("R1 复审进度：CI PASS，尚未给出结论。"),
    report("R1 复审进度：PASS 3 项，剩 2 项。"), report("R1 复审 PASS，尚未得出最终结论。"), report("R1 复审：CI PASS"), report("> 结论：BLOCK（R1，评分 80%）"),
    report("PASS 的条件是没有阻塞问题。"), report("结论：PASS（待 CI 通过）"), report("R1 BLOCK（已关闭）"), report("结论：PASS（评分 98%）", "结论：BLOCK（评分 70%）"), report("结论：待定，将给出 PASS 或 BLOCK。"),
    report("结论：PASS / BLOCK"), report("R1：PASS，R2：BLOCK"), report("R1 PASS / R2 BLOCK"), report("BLOCK（R1）、PASS（R2）"), report("R1：PASS（80%），R2：PASS（99%）"),
    report("第 1 轮：PASS，第 2 轮：BLOCK"), report("BLOCK（R1，72%），本轮 PASS"), report("结论：PASS（R1）", "R1：PASS，R2：BLOCK"), report("PR 状态为 BLOCKED，等待 CI。"), report("作者自测 PASS，仍需核对。"), report("R1 BLOCK 已关闭，本轮仍在进行。"),
    report("| 审查轴 | 结论 |", "| 正确性 | PASS |"), report("```", "PASS", "```"), report("CI 正在运行。", ...Array.from({ length: 9 }, (_, index) => `第 ${index} 项检查。`), "结论：PASS")]) {
    assert.equal(reviewConclusion(text), null, text);
  }
});

function reviewer(context: TestContext) {
  const run = fixture(context), slug = "alpha", dir = join(run.root, slug);
  // GitHub is unreachable.
  writeFileSync(join(run.tools, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  run.tp(["init", slug]);
  const events = (event: string) => !existsSync(join(dir, "ledger.jsonl")) ? [] : readFileSync(join(dir, "ledger.jsonl"), "utf8").trimEnd().split("\n")
    .map((line) => JSON.parse(line) as LedgerEntry).filter((entry) => entry.event === event);
  const verdicts = () => events("review.verdict").map(({ data }) => data as Record<string, any>);
  const start = async (role = "reviewer") => {
    const { id } = run.json<{ id: string }>(["thread", "start", slug, "--title", role, "--role", role, "--task-file", "-", "--request-id", role,
      ...(role === "reviewer" ? ["--reviews", pr] : [])], { input: "Fixture task." });
    await idle(id, 1);
    return id;
  };
  const idle = (id: string, turns: number) => eventually(() => events("turn.completed").filter(({ threadId }) => threadId === id).length === turns
    && run.json(["thread", "show", slug, id]).live.state === "idle");
  const write = (id: string, text: string, name = "report.md") => writeFileSync(join(dir, "threads", id, name), text);
  const kept = (id: string) => Object.fromEntries(readdirSync(join(dir, "threads", id)).filter((name) => name.startsWith("report-")).sort()
    .map((name) => [name, readFileSync(join(dir, "threads", id, name), "utf8")]));
  const prompt = (id: string, key: string, ...extra: string[]) => run.tp(["thread", "prompt", slug, id, "--text", key, "--request-id", key, ...extra]);
  const tick = () => run.tp(["ticker", "tick", slug]);
  return { run, slug, dir, events, verdicts, start, idle, write, kept, prompt, tick };
}

test("each round enters its verdict once and keeps its report before the next one", async (context) => {
  const { run, slug, events, verdicts, start, idle, write, kept, prompt, tick } = reviewer(context), id = await start();
  const rounds = [
    report("**BLOCK（R1，76%）**。P0 0 项，P1 2 项，P2 0 项，P3 0 项。", "", `冻结 HEAD：\`${head}\`  `, "\t尾部空白保留 \r"),
    // The round is not named, so the kept reports tell it.
    report("**结论：BLOCK**"),
    report("结论：APPROVE（R3，评分 98%｜P0:0, P1:0, P2:1(-2), P3:0）"),
  ];
  // Nothing is entered or kept while there is no report.
  tick();
  assert.deepEqual([verdicts(), kept(id)], [[], {}]);
  write(id, rounds[0]);
  tick();
  tick();
  assert.deepEqual(verdicts(), [{ verdict: "BLOCK", round: 1, score: 76, counts: { p0: 0, p1: 2, p2: 0, p3: 0 }, head, thread: id, pr, reportHash: sha256(rounds[0]) }]);
  prompt(id, "second");
  prompt(id, "second");
  await idle(id, 2);
  // The report is still the first one: another prompt adds neither a copy nor a verdict.
  prompt(id, "question");
  await idle(id, 3);
  assert.deepEqual(kept(id), { "report-r1.md": rounds[0] });
  // No tick sees the second round.
  write(id, rounds[1]);
  prompt(id, "third");
  await idle(id, 4);
  assert.deepEqual(kept(id), { "report-r1.md": rounds[0], "report-r2.md": rounds[1] });
  write(id, rounds[2]);
  run.tp(["thread", "resolve", slug, id]);
  assert.deepEqual(verdicts().map(({ round, verdict, score }) => [round, verdict, score]), [[1, "BLOCK", 76], [2, "BLOCK", null], [3, "PASS", 98]]);
  assert.ok(events("review.verdict").every(({ threadId, launchId }) => threadId === id && launchId));
});

test("only an idle reviewer's report is kept, and a copy it made itself is not repeated or replaced", async (context) => {
  const { verdicts, start, idle, write, kept, prompt, tick } = reviewer(context), id = await start(), worker = await start("worker");
  const own = report("**BLOCK（R1，70%）**"), revised = report("**BLOCK（R1，72%）**");
  write(worker, own);
  prompt(worker, "again");
  assert.deepEqual(kept(worker), {});
  write(id, own);
  write(id, own, "report-r1.md");
  prompt(id, "second");
  await idle(id, 2);
  assert.deepEqual(kept(id), { "report-r1.md": own });
  // The same round's report corrected: its verdict is entered again and both texts stay.
  write(id, revised);
  prompt(id, "third");
  await idle(id, 3);
  assert.deepEqual(kept(id), { "report-r1.md": own, "report-r2.md": revised });
  assert.deepEqual(verdicts().map(({ round, score }) => [round, score]), [[1, 70], [1, 72]]);
  // A blank report is no round.
  write(id, " \n");
  prompt(id, "fourth");
  await idle(id, 4);
  tick();
  assert.deepEqual([Object.keys(kept(id)).length, verdicts().length], [2, 2]);
});

test("a running reviewer that is prompted keeps working on the same round", async (context) => {
  const { run, slug, dir, verdicts, write, kept, prompt } = reviewer(context);
  const { id } = run.json<{ id: string }>(["thread", "start", slug, "--title", "running", "--role", "reviewer", "--task-file", "-"],
    { input: "Fixture task.", env: { TP_CODEX_ACP: join(run.tools, "acp-wait") } });
  await eventually(() => run.json(["thread", "show", slug, id]).live.turn);
  mkdirSync(join(dir, "threads", id), { recursive: true });
  write(id, report("**BLOCK（R1，草稿）**"));
  prompt(id, "steer");
  assert.deepEqual([kept(id), verdicts()], [{}, []]);
});

test("tp review record enters what was missed, once per report and round", async (context) => {
  const { run, slug, verdicts, start, write, tick } = reviewer(context), id = await start(), worker = await start("worker");
  const record = (...args: string[]) => run.json(["review", "record", slug, id, ...args]);
  const refuse = (pattern: RegExp, ...args: string[]) => assert.match(run.fail(["review", "record", slug, ...args]).stderr, pattern);
  write(id, report("本轮已结束，见下表。"));
  tick();
  refuse(/no report gives a clear verdict for round 1/, id);
  refuse(/not a reviewer/, worker, "--verdict", "PASS");
  for (const [flag, value] of [["--verdict", "maybe"], ["--round", "0"], ["--score", "101"], ["--counts", "1,2"], ["--head", "main"]]) refuse(new RegExp(`${flag} takes`), id, "--verdict", "PASS", flag, value);
  assert.deepEqual(verdicts(), []);
  assert.equal(record("--verdict", "APPROVE", "--score", "96", "--counts", "0,0,2,0", "--head", head).recorded, true);
  assert.equal(record("--verdict", "PASS").recorded, false);
  refuse(/already recorded as PASS/, id, "--verdict", "BLOCK");
  tick();
  assert.deepEqual(verdicts().map(({ round, verdict, score, counts, head }) => [round, verdict, score, counts, head]), [[1, "PASS", 96, { p0: 0, p1: 0, p2: 2, p3: 0 }, head]]);

  // Two rounds passed unrecorded: each is read from its own report, never from the other's.
  const second = report("结论：PASS（R2，评分 95%）");
  write(id, second);
  refuse(/no report gives a clear verdict for round 1/, id, "--round", "1");
  write(id, report("结论：BLOCK（R1，评分 60%）"), "report-r1.md");
  assert.deepEqual([record("--round", "1").verdict, record().verdict, record("--round", "2").recorded], ["BLOCK", "PASS", false]);
  assert.deepEqual(verdicts().slice(1).map(({ round, score }) => [round, score]), [[1, 60], [2, 95]]);
});

test("a verdict the ledger could not take is reported by the command and entered once it can be", async (context) => {
  const { run, slug, dir, verdicts, start, idle, write, kept, prompt, tick } = reviewer(context), id = await start();
  const ledger = join(dir, "ledger.jsonl"), record = ["review", "record", slug, id];
  const unwritable = (work: () => void) => {
    renameSync(ledger, `${ledger}.kept`);
    mkdirSync(ledger);
    try { work(); } finally { rmdirSync(ledger); renameSync(`${ledger}.kept`, ledger); }
  };
  write(id, report("结论：BLOCK（R1，评分 80%）"));
  unwritable(() => {
    assert.match(run.fail(record).stderr, /could not write ledger\.jsonl; nothing was recorded/);
    tick();
  });
  assert.deepEqual(verdicts(), []);
  tick();
  assert.equal(run.json(record).recorded, false);
  assert.deepEqual(verdicts().map(({ round, verdict }) => [round, verdict]), [[1, "BLOCK"]]);
  // The follow-up goes out all the same, and the report it kept still tells the missed verdict.
  write(id, report("结论：BLOCK（R2，评分 90%）"));
  unwritable(() => prompt(id, "third"));
  await idle(id, 2);
  assert.equal(Object.keys(kept(id)).length, 1);
  write(id, report("结论：PASS（R3，评分 99%）"));
  tick();
  assert.equal(run.json([...record, "--round", "2"]).recorded, true);
  assert.deepEqual(verdicts().map(({ round, verdict }) => [round, verdict]), [[1, "BLOCK"], [3, "PASS"], [2, "BLOCK"]]);
});

test("entering a round whose report is gone leaves the current one to be entered as its own", async (context) => {
  const { run, slug, verdicts, start, idle, write, prompt, tick } = reviewer(context), id = await start();
  const current = report("结论：PASS（R2，评分 99%）", "", `冻结 HEAD：\`${head}\``);
  write(id, current);
  const first = ["review", "record", slug, id, "--round", "1", "--verdict", "BLOCK"];
  assert.deepEqual([run.json(first).recorded, run.json(first).recorded], [true, false]);
  // Nothing of the second round's report is taken for the first.
  const { reportHash, score, counts, head: seen } = verdicts()[0];
  assert.deepEqual([reportHash, score, counts, seen], [sha256(""), null, null, null]);
  tick();
  tick();
  prompt(id, "question");
  await idle(id, 2);
  run.tp(["thread", "resolve", slug, id]);
  assert.deepEqual(verdicts().map(({ round, verdict, reportHash }) => [round, verdict, reportHash]), [[1, "BLOCK", sha256("")], [2, "PASS", sha256(current)]]);
});

test("a report that names no round follows one entered without its report", async (context) => {
  const { run, slug, verdicts, start, write, tick } = reviewer(context), id = await start();
  write(id, "");
  run.json(["review", "record", slug, id, "--round", "1", "--verdict", "BLOCK"]);
  write(id, report("结论：PASS"));
  tick();
  assert.deepEqual(verdicts().map(({ round, verdict }) => [round, verdict]), [[1, "BLOCK"], [2, "PASS"]]);
});

test("a report that names no round keeps the one it was entered as", async (context) => {
  const { verdicts, start, write, tick } = reviewer(context), id = await start();
  write(id, report("结论：BLOCK"));
  tick();
  // A copy with other text appears beside it.
  write(id, report("结论：BLOCK", "草稿"), "report-r1.md");
  tick();
  assert.deepEqual(verdicts().map(({ round }) => round), [1]);
});

test("a report that names no round is entered as the later round it is said to close, and only as that", async (context) => {
  const { run, slug, verdicts, start, write, tick } = reviewer(context), id = await start();
  write(id, "");
  assert.match(run.fail(["review", "record", slug, id, "--verdict", "PASS"]).stderr, /there is no report; name the round/);
  write(id, report("结论：PASS（评分 97%）"));
  assert.equal(run.json(["review", "record", slug, id, "--round", "2"]).recorded, true);
  tick();
  assert.deepEqual(verdicts().map(({ round, score }) => [round, score]), [[2, 97]]);
  // Corrected before it is kept, it still closes that round.
  write(id, report("结论：PASS（评分 96%）"));
  tick();
  assert.deepEqual(verdicts().map(({ round, score }) => [round, score]), [[2, 97], [2, 96]]);
});

test("a round told by hand holds when its report is kept, read back and corrected", async (context) => {
  const { run, slug, verdicts, start, idle, write, kept, prompt, tick } = reviewer(context), id = await start();
  const record = ["review", "record", slug, id], entered = () => verdicts().map(({ round, verdict, score }) => [round, verdict, score]);
  const second = report("结论：BLOCK（评分 80%）"), corrected = report("结论：BLOCK（评分 78%）"), third = report("结论：PASS（评分 99%）");
  write(id, second);
  assert.equal(run.json([...record, "--round", "2"]).recorded, true);
  tick();
  prompt(id, "question");
  await idle(id, 2);
  assert.deepEqual(kept(id), { "report-r2.md": second });
  write(id, third);
  tick();
  assert.match(run.fail([...record, "--round", "1"]).stderr, /no report gives a clear verdict for round 1/);
  assert.equal(run.json([...record, "--round", "2"]).recorded, false);
  assert.deepEqual(entered(), [[2, "BLOCK", 80], [3, "PASS", 99]]);
  // Corrected before the next prompt, it is still the third round.
  write(id, corrected);
  tick();
  assert.deepEqual(entered().slice(2), [[3, "BLOCK", 78]]);
});

test("a kept report's verdict is entered with the PR that report names", async (context) => {
  const { run, slug, verdicts, write, idle } = reviewer(context), other = pr.replace(/7$/, "8");
  const { id } = run.json<{ id: string }>(["thread", "start", slug, "--title", "unassigned", "--role", "reviewer", "--task-file", "-"], { input: "Fixture task." });
  await idle(id, 1);
  write(id, report("结论：BLOCK（R1，评分 80%）"), "report-r1.md");
  write(id, "## Report\nR2 复审进行中，等待 CI。\n");
  run.json(["review", "record", slug, id, "--round", "1"]);
  // With no report of the round at hand, no other report's PR is taken for it.
  write(id, report("结论：PASS（R3）").replace(pr, other));
  run.json(["review", "record", slug, id, "--round", "2", "--verdict", "BLOCK"]);
  assert.deepEqual(verdicts().map(({ round, verdict, score, pr }) => [round, verdict, score, pr]), [[1, "BLOCK", 80, pr], [2, "BLOCK", null, null]]);
});

test("a follow-up enters why it was sent, and an unknown reason is refused before anything is queued", async (context) => {
  const { run, slug, events, start, idle, prompt } = reviewer(context), id = await start("worker");
  const reasons = ["review-block", "rebase", "stall", "user", "sync", "quota"];
  for (const wrong of ["conflict", "restart", ""]) {
    const { stderr } = run.fail(["thread", "prompt", slug, id, "--text", "x", "--reason", wrong]);
    assert.ok(reasons.every((reason) => stderr.includes(reason)), stderr);
  }
  assert.deepEqual(events("thread.reworked"), []);
  for (const [index, reason] of reasons.entries()) {
    prompt(id, reason, "--reason", reason);
    await idle(id, index + 2);
  }
  prompt(id, "plain");
  assert.deepEqual(events("thread.reworked").map(({ data }) => (data as { reason: string }).reason), [...reasons, "prompt"]);
  assert.ok(run.tp(["help"]).includes(`--reason ${reasons.join("|")}`));
});
