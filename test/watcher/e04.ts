// E04: read-only PR observation, committed report snapshots and review verdict merging.
// Every case uses a disposable --root. The three review cases are redacted copies of real
// archived reports: repositories, SHAs and prose are synthetic, while the layout that drives
// parsing (verdict lines, score labels, frozen tables, graded sections, retold rounds) is kept.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as tick0 } from "node:timers/promises";
import { sha256, writeJson } from "../../orchestrator/lib.ts";
import { create, type Project } from "../../orchestrator/project.ts";
import { parseEventLine, serializeEventLine, type TelemetryEvent } from "../../orchestrator/telemetry/codec.ts";
import { setTickerHintSender, tick, type TickerHint } from "../../orchestrator/ticker.ts";
import type { ThreadRecord } from "../../orchestrator/types.ts";
import { authorView, changeOf, familyOf, prEvents, reviewerView, type PrView } from "../../orchestrator/watcher/pr.ts";
import {
  clearance, collapse, launchBinder, launchModels, parseReport, reportVersions, reviewEvents, reviewRounds, scanReviews,
} from "../../orchestrator/watcher/review.ts";

const observedAt = "2026-12-16T00:00:00.000Z";
const sha = (label: string) => sha256(label).slice(0, 40);
const [HA1, HA2, HA3, TA1, TA2, BA] = ["ha1", "ha2", "ha3", "ta1", "ta2", "ba"].map(sha);
const [HB1, HB2, TB1, TB2, BB] = ["hb1", "hb2", "tb1", "tb2", "bb"].map(sha);
const [HC, HC2, TC, BC, DC, PIN] = ["hc", "hc2", "tc", "bc", "dc", "pin"].map(sha);
const GATEWAY = "https://github.com/example/gateway/pull/347";
const TUI = "https://github.com/example/tui/pull/137";
const IDE = "https://github.com/example/ide/pull/169";

// Case A: R1 rejected twice with only an evidence row changed, then R2 passes and retells R1.
const caseA1 = (evidence: string) => `Reviewed-PR: ${GATEWAY}

## Report

### 独立复审 R1：暂不放行（1 项必须改）

**可靠合并程度：45%。** 首次热更新、显式关闭和登录页切换均通过。问题出在升级之后的再次热更新。

| 锚点 | SHA |
| --- | --- |
| B / D | \`${BA}\` |
| H | \`${HA1}\` |
| T | \`${TA1}\` |

规则取自 B：\`REVIEW.md\` 的 SHA-256 为 \`3e315055…5078\`。

### 必须改

**P1 · 再次热更新时受管配置返回 503**

- 触发：旧代次仍有未结束的请求。

| 对照 | 结果 |
| --- | --- |
| **H → H** | **503** |

修复方向：新代次拿不到写锁时仍能读出配置。

### 建议改

**P2 · 管理员会话有效期变短**

请由产品侧确认。

**P3 · 装配注释可写得更准确**

### 既有问题（不计作者责任）

**P2 · 状态库打不开时下载门禁失效**

### 核查结果

| 项目 | 结果 |
| --- | --- |
| 匿名与免登录 | ${evidence} |

#### 证据

- [P1 复现](library/evidence/drain.log)

## Next

- 派回作者修复 P1。
`;

const caseA3 = `Reviewed-PR: ${GATEWAY}

## Report

### 独立复审 R2：放行

**可靠合并程度：93%。** R1 的必须改项均已修复，独立复测通过。没有 P0 或 P1。下面 2 条 P2、1 条 P3 不阻塞合并。

| 锚点 | SHA |
| --- | --- |
| B / D | \`${BA}\` |
| H | \`${HA2}\` |
| T | \`${TA2}\` |

#### R1 问题的处理结果

| R1 问题 | 结论 |
| --- | --- |
| P1 · 排空期返回 503 | 已修复 |

#### 建议改（不阻塞）

**P2 · 排空期间无法重新登录**

**P2 · 团队库损坏时无法启动**

**P3 · 拒绝记录会丢失**

### R1 复审记录（已由 R2 取代）：当时暂不放行

**可靠合并程度：45%。** 问题出在升级之后的再次热更新。

| 锚点 | SHA |
| --- | --- |
| H | \`${HA1}\` |

### 必须改

**P1 · 再次热更新时受管配置返回 503**

## Next

- 可以合并。
`;

// Case B: Request Changes with a numbered graded list, then Approve with retold resolved items.
const caseB1 = `Reviewed-PR: ${TUI}

## Report

R1 跨家族独立复审结论为**打回修改（Request Changes，当前放行置信度 35%）**：色盘推导与首帧时序全部达标，但输入守卫存在 1 项 P0、2 项 P1、1 项 P2。

### 冻结目标与基线校验

| 核验项 | 实测值 | 结果 |
| --- | --- | --- |
| Base \`origin/dev\` | \`${BB}\` | 通过 |
| Frozen Head | \`${HB1}\` | 通过 |
| Frozen Tree (\`HEAD^{tree}\`) | \`${TB1}\` | 通过 |

### 分级问题清单（输入守卫安全红线）

对抗脚本归档于 [guard.mjs](library/guard.mjs)。

1. **【P0-1】截断协议头与真实按键交错时误发裸 Esc**
   - **责任层与根因**：\`guard.ts:240\`。
2. **【P1-1】截断色值体吞噬用户按键**
3. **【P1-2】孤儿超时后续帧漏入输入框**
4. **【P2-1】跨包 ST 窗口偏长**

### 其余红线独立验证结果

- 全部通过。

## Next

- 派回作者修复。
`;

const caseB2 = `Reviewed-PR: ${TUI}

## Report

R2 跨家族增量复审结论为**放行合并（Approve，放行置信度 97%）**：R1 提出的全部 4 项问题（P0-1、P1-1、P1-2、P2-1）均已在 \`${HB2}\` 彻底核销，当前残余 P0 / P1 / P2 为 0 项。

### R2 冻结核验与基线校验

| 核验项 | 实测值 | 结果 |
| --- | --- | --- |
| Base \`origin/dev\` | \`${BB}\` | 通过 |
| R1 受审提交 | \`${HB1}\` | 已基线核对 |
| R2 新冻结 Head | \`${HB2}\` | 通过 |
| R2 新冻结 Tree (\`HEAD^{tree}\`) | \`${TB2}\` | 通过 |

### R1 四项问题核销与对抗实测

1. **【P0-1 已核销】截断协议头不再误发裸 Esc**
2. **【P1-1 已核销】未闭合色值体主动回收**

### R2 独立构建与自动化门禁实测

- 定向单测全部通过。

## Next

- 可以合并。
`;

// Case C: the verdict precedes Reviewed-PR, the round is only named in the lead paragraph,
// and two finding sections hold ungraded prose, so P0, P2 and P3 stay unknown.
const caseC = (wording: string, head = HC, verdict = "退回", score = 78) => `${verdict}
Reviewed-PR: ${IDE}

## Report

**可靠合并程度 ${score}%**。切换来源可以覆盖另一窗口确认保存的模型，扣 20 分。只有跨进程丢失更新阻塞合并。

[已提交第一轮分级复审](${IDE}#pullrequestreview-1)，评论型评审已回读确认。

### 必须改

**P1 · 两个工作区共用数据目录时，切换来源会还原另一窗口刚保存的模型。**

- 请共用跨进程互斥。

### 建议改

提交与 PR 未完全满足纯中文要求，建议返修时中文化。

### 既有问题

A3 定位准确，${wording}。

### 冻结对象与边界

| 项目 | 核验结果 |
| --- | --- |
| 目标 dev 实际 B | \`${BC}\` |
| 作者基线 B0 与共同祖先 D | \`${DC}\` |
| 受审 H | \`${head}\` |
| 树 T | \`${TC}\` |
| 实测 Harness pin | \`${PIN}\` |

### 验证命令与范围

\`\`\`sh
H=${HB1}
git merge-base $B $H
\`\`\`

## Next

- 派回作者修复。
`;

const snapshots: Record<string, { text: string; at: string }[]> = {
  "t-0529": [
    { text: caseA1("写操作未实测"), at: "2026-12-15T03:31:30.802Z" },
    { text: caseA1("写操作已实测"), at: "2026-12-15T03:40:56.469Z" },
    { text: caseA3, at: "2026-12-15T04:26:58.604Z" },
  ],
  "t-0532": [{ text: caseB1, at: "2026-12-15T05:52:44.131Z" }, { text: caseB2, at: "2026-12-15T06:40:05.717Z" }],
  "t-0585": [
    { text: caseC("未重测身份切换"), at: "2026-12-15T14:58:02.205Z" },
    { text: caseC("本轮未重测身份切换"), at: "2026-12-15T14:58:26.530Z" },
  ],
};

function record(id: string, fields: Partial<ThreadRecord>): ThreadRecord {
  return {
    id, title: id, repo: "", origin: "", branch: "", base: "", status: "open", kind: "worktree", cwd: "", thread_dir: "",
    directory: "", working_copy: null, launch: null, created: "2026-12-15T00:00:00.000Z", ...fields,
  } as ThreadRecord;
}

const agent = (agentName: string, model: string) => ({ agent: agentName, model }) as ThreadRecord["agent_settings"];
const threadsOf = (): ThreadRecord[] => [
  record("t-0527", { role: "worker", profile: "worker-l0-gpt", agent_settings: agent("codex", "gpt-6.1-terra"), pr: GATEWAY }),
  record("t-0529", { role: "reviewer", profile: "reviewer-claude", agent_settings: agent("claude", "claude-fable-5-2[1m]"), reviewed_pr: { url: GATEWAY, state: "OPEN", merged_at: "" } }),
  record("t-0530", { role: "worker", profile: "worker-opus", agent_settings: agent("claude", "claude-opus-5-5[1m]"), pr: TUI }),
  record("t-0532", { role: "reviewer", profile: "reviewer-antigravity", agent_settings: agent("antigravity", "gemini-4-carbon"), reviews: TUI }),
  record("t-0578", { role: "worker", profile: "worker-l2-antigravity-opus", agent_settings: agent("antigravity", "claude-opus-5-5"), pr: IDE }),
  record("t-0585", { role: "reviewer", profile: "reviewer-claude", agent_settings: agent("claude", "claude-fable-5-2[1m]"), reviews: IDE }),
];

function fixture(context: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-e04-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, project: create(root, "example") };
}

function saveThreads(project: Project, threads: ThreadRecord[]): void {
  for (const thread of threads) writeJson(project.path("threads", `${thread.id}.json`), thread);
}

function archive(project: Project, thread: string, reports: { text: string; at: string }[], extra: object[] = []): string[] {
  mkdirSync(project.path("activity", thread), { recursive: true });
  const entries = reports.map(({ text, at }) => {
    const id = sha256(text);
    writeFileSync(project.path("activity", thread, `${id}.md`), text);
    return { id, kind: "report", text: "摘要", at };
  });
  writeJson(project.path("activity", `${thread}.json`), {
    entries: [...entries, ...extra].sort((first, second) => String((second as { at: string }).at).localeCompare(String((first as { at: string }).at))),
    pinned: true, focus: "R2 97% 放行",
  });
  return entries.map(({ id }) => id);
}

// A launch record as the runner leaves it: the configured model, the model the session reported
// (unless `verified` is false) and a transcript that still starts at sequence 1.
function launch(project: Project, thread: string, client: string, model: string, start = "2026-12-15T00:00:00.000Z", verified = true): void {
  const dir = project.path(".state", "runs", randomUUID());
  mkdirSync(dir, { recursive: true });
  writeJson(join(dir, "launch.json"), { binding: { thread }, profile: client, model });
  if (verified) writeJson(join(dir, "runtime.json"), { session_config: { model } });
  writeFileSync(join(dir, "events.jsonl"), JSON.stringify({ seq: 1, at: start, direction: "out" }) + "\n");
}

function cases(context: TestContext) {
  const { root, project } = fixture(context);
  saveThreads(project, threadsOf());
  for (const { id, agent_settings: settings } of threadsOf()) launch(project, id, settings!.agent, settings!.model!);
  const hashes: Record<string, string[]> = {};
  for (const [thread, reports] of Object.entries(snapshots)) hashes[thread] = archive(project, thread, reports);
  return { root, project, hashes };
}

const files = (root: string) => readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  .map((entry) => [join(entry.parentPath, entry.name), sha256(readFileSync(join(entry.parentPath, entry.name)))].join(" ")).sort();
const reviews = (events: TelemetryEvent[]) => events.filter((event) => event.event === "review.submitted") as TelemetryEvent<"review.submitted">[];

test("three redacted cases: 7 committed snapshots merge into 5 verdict groups, read-only and order-independent", (context) => {
  const { root, project, hashes } = cases(context);
  // A conclusion, a note and the pinned focus all claim a pass; none of them is a report version.
  const notes = [
    { id: "1ddb4fa8-f519-4410-b760-1950fb7bce9e", kind: "conclusion", text: "R2 97% 放行，可以合并", at: "2026-12-15T06:42:42.482Z" },
    { id: "note-1", kind: "note", text: "已放行", at: "2026-12-15T06:43:00.000Z" },
  ];
  archive(project, "t-0532", snapshots["t-0532"], notes);
  const before = files(root);
  const { events, gaps } = scanReviews(project, observedAt);
  assert.deepEqual(files(root), before, "scanning must not write");
  assert.equal(gaps, 0);
  for (const event of events) assert.deepEqual(parseEventLine(serializeEventLine(event)), event);

  const captured = events.filter((event) => event.event === "report.captured");
  assert.equal(captured.length, 7);
  assert.ok(captured.every((event) => (event.payload as { parse?: string }).parse === "parsed" && event.source === "activity" && event.time_quality === "source"));
  const submitted = reviews(events);
  assert.equal(submitted.length, 7);

  const byHash = new Map(submitted.map((event) => [event.payload.report_hash, event]));
  const facts = (hash: string) => {
    const { head_oid, round, quality, payload: { verdict, score_pct, p0, p1, p2, p3, attributed_p1, blocking_p01, author_thread, cross_family } } = byHash.get(hash)!;
    return { head_oid, round, quality, verdict, score_pct, p: [p0, p1, p2, p3], attributed_p1, blocking_p01, author_thread, cross_family };
  };
  const rejectA = { head_oid: HA1, round: 1, quality: "exact", verdict: "reject", score_pct: 45, p: [0, 1, 2, 1], attributed_p1: 1, blocking_p01: 1, author_thread: "t-0527", cross_family: true };
  assert.deepEqual(facts(hashes["t-0529"][0]), rejectA);
  assert.deepEqual(facts(hashes["t-0529"][1]), rejectA);
  // The retold R1 block (45%, old H, its P1) is not part of the R2 verdict.
  assert.deepEqual(facts(hashes["t-0529"][2]), { ...rejectA, head_oid: HA2, round: 2, verdict: "pass", score_pct: 93, p: [0, 0, 2, 1], attributed_p1: 0, blocking_p01: 0 });
  assert.deepEqual(facts(hashes["t-0532"][0]), { head_oid: HB1, round: 1, quality: "exact", verdict: "reject", score_pct: 35, p: [1, 2, 1, 0], attributed_p1: 2, blocking_p01: 3, author_thread: "t-0530", cross_family: true });
  // "P0 / P1 / P2 为 0 项" says nothing about P3; resolved items and the R1 row are ignored.
  assert.deepEqual(facts(hashes["t-0532"][1]), { head_oid: HB2, round: 2, quality: "partial", verdict: "pass", score_pct: 97, p: [0, 0, 0, null], attributed_p1: 0, blocking_p01: 0, author_thread: "t-0530", cross_family: true });
  // The round comes from "第一轮" in the lead; the fenced H= line is not a frozen field.
  const rejectC = { head_oid: HC, round: 1, quality: "partial", verdict: "reject", score_pct: 78, p: [null, 1, null, null], attributed_p1: 1, blocking_p01: 1, author_thread: "t-0578", cross_family: false };
  assert.deepEqual(facts(hashes["t-0585"][0]), rejectC);
  assert.deepEqual(facts(hashes["t-0585"][1]), rejectC);

  const groups = reviewRounds(events);
  assert.deepEqual(groups.map(({ repo, pr, head_oid, reviewer, round, verdict, score_pct, reports }) => [repo, pr, head_oid, reviewer, round, verdict, score_pct, reports]), [
    ["example/gateway", 347, HA1, "t-0529", 1, "reject", 45, hashes["t-0529"].slice(0, 2)],
    ["example/gateway", 347, HA2, "t-0529", 2, "pass", 93, [hashes["t-0529"][2]]],
    ["example/ide", 169, HC, "t-0585", 1, "reject", 78, hashes["t-0585"]],
    ["example/tui", 137, HB1, "t-0532", 1, "reject", 35, [hashes["t-0532"][0]]],
    ["example/tui", 137, HB2, "t-0532", 2, "pass", 97, [hashes["t-0532"][1]]],
  ]);

  // Reversed input, a second pass and a duplicated feed all give the same events and groups.
  const threads = threadsOf(), models = launchBinder(launchModels(project));
  const reversed = threads.toReversed().flatMap((thread) => reportVersions(project, thread.id).versions.toReversed()
    .flatMap((version) => reviewEvents(thread, version, { project: "example", threads, observedAt, models })));
  assert.deepEqual(reviewRounds([...reversed, ...reversed]), groups);
  assert.deepEqual(scanReviews(project, observedAt).events, events);
  assert.deepEqual(new Set(reversed.map((event) => event.event_id)), new Set(events.map((event) => event.event_id)));
  assert.deepEqual(collapse([...reversed, ...events]).map((event) => event.event_id).sort(), events.map((event) => event.event_id).sort());
});

test("an old head's pass never covers a new head; wrong H, unbound and unsigned reviews do not clear", (context) => {
  const { project } = cases(context);
  const { events } = scanReviews(project, observedAt);
  const gateway = { repo: "example/gateway", pr: 347 };
  assert.deepEqual([clearance(events, { ...gateway, head_oid: HA2 }).status, clearance(events, { ...gateway, head_oid: HA2 }).cross_family_pass], ["pass", true]);
  assert.equal(clearance(events, { ...gateway, head_oid: HA1 }).status, "reject");
  // The author pushed HA3 after the R2 pass: nothing reviewed HA3 yet.
  assert.deepEqual(clearance(events, { ...gateway, head_oid: HA3 }), { status: "pending", cross_family_pass: false, rounds: [] });
  assert.equal(clearance(events, { ...gateway, head_oid: null }).status, "pending");
  assert.equal(clearance(events, { repo: "example/tui", pr: 347, head_oid: HA2 }).status, "pending", "same number in another repository");

  // A later R3 that rejects HA3 decides HA3 only; the earlier pass still belongs to HA2.
  const r3 = caseA3.replace("R2：放行", "R3：暂不放行").replace("93%", "60%").replace(`| H | \`${HA2}\` |`, `| H | \`${HA3}\` |`);
  archive(project, "t-0529", [...snapshots["t-0529"], { text: r3, at: "2026-12-15T05:00:00.000Z" }]);
  const later = scanReviews(project, observedAt).events;
  assert.equal(clearance(later, { ...gateway, head_oid: HA3 }).status, "reject");
  assert.equal(clearance(later, { ...gateway, head_oid: HA2 }).status, "pass");

  // An unsigned self-reported receipt is only a lead.
  const unsigned = reviews(events).map((event) => ({ ...event, payload: { ...event.payload, evidence: "structured" as const } }));
  assert.equal(clearance(unsigned, { ...gateway, head_oid: HA2 }).status, "pending");

  // Two threads claim the same PR: the review cannot be bound to one author.
  saveThreads(project, [record("t-0528", { role: "worker", agent_settings: agent("claude", "claude-opus-5-5[1m]"), pr: GATEWAY })]);
  const unbound = scanReviews(project, observedAt).events;
  assert.ok(reviews(unbound).filter((event) => event.repo === "example/gateway").every((event) => event.payload.author_thread === null && event.payload.cross_family === null));
  assert.equal(clearance(unbound, { ...gateway, head_oid: HA2 }).status, "pending");

  // A verdict that changes inside one round is a conflict, never "the latest pass".
  const flipped = caseA1("写操作未实测").replace("暂不放行（1 项必须改）", "放行");
  archive(project, "t-0529", [...snapshots["t-0529"].slice(0, 1), { text: flipped, at: "2026-12-15T03:50:00.000Z" }]);
  rmSync(project.path("threads", "t-0528.json"));
  const conflicting = scanReviews(project, observedAt).events;
  assert.equal(reviewRounds(conflicting).find((round) => round.head_oid === HA1)!.verdict, "conflict");
  assert.equal(clearance(conflicting, { ...gateway, head_oid: HA1 }).status, "conflict");
});

test("a same-family or unknown-family pass is not a cross-family pass", (context) => {
  const { project } = cases(context);
  // The blocking P1 is downgraded, otherwise the open blocker alone would reject the head.
  const pass = caseC("复核通过", HC2, "通过", 92).replace("### 必须改", "### 建议改（不阻塞）").replace("**P1 · ", "**P2 · ");
  archive(project, "t-0585", [...snapshots["t-0585"], { text: pass, at: "2026-12-15T16:00:00.000Z" }]);
  const { events } = scanReviews(project, observedAt);
  const target = { repo: "example/ide", pr: 169, head_oid: HC2 };
  const result = clearance(events, target);
  assert.equal(result.status, "pass");
  assert.equal(result.cross_family_pass, false);
  assert.ok(result.rounds.every((round) => round.cross_family === false));

  // An alias without a verified route has no family, so the comparison stays unknown.
  launch(project, "t-0578", "antigravity", "group/opus", "2026-12-15T01:00:00.000Z");
  const unknown = scanReviews(project, observedAt).events;
  assert.ok(reviews(unknown).filter((event) => event.repo === "example/ide").every((event) => event.payload.author_family === null && event.payload.cross_family === null));
  assert.equal(clearance(unknown, target).cross_family_pass, false);
});

const author = (fields: Partial<ThreadRecord> = {}) => record("t-0527", {
  role: "worker", profile: "worker-l0-gpt", agent_settings: agent("codex", "gpt-6.1-terra"), pr: GATEWAY, pr_sequence: 1, pr_state: "OPEN",
  pr_summary: { state: "OPEN", review_decision: "", failing_checks: [], comment_count: 0, commenters: [], activity: {}, head_oid: HA1 },
  ...fields,
});
const names = (events: TelemetryEvent[]) => events.map((event) => event.event);

test("PR observation: metadata is not a revision, a first MERGED invents no opening, reviewers never supply H", () => {
  const opened = authorView(author())!;
  const first = prEvents("example", null, opened, observedAt);
  assert.deepEqual(names(first), ["pr.observed", "pr.opened"]);
  assert.ok(first.every((event) => event.head_oid === HA1 && event.time_quality === "observed" && event.ts === observedAt));
  assert.deepEqual(prEvents("example", opened, opened, observedAt), [], "an unchanged record yields nothing");

  const commented = authorView(author({ pr_sequence: 2, pr_summary: { ...author().pr_summary!, comment_count: 3, commenters: ["someone"], activity: { someone: 3 } } }))!;
  assert.deepEqual(changeOf(opened, commented), { change: "metadata", head: false });
  const metadata = prEvents("example", opened, commented, observedAt);
  assert.deepEqual(names(metadata), ["pr.observed", "pr.updated"]);
  assert.ok(metadata.every((event) => event.payload.change === "metadata" && event.round === null));

  const pushed = authorView(author({ pr_sequence: 3, pr_summary: { ...author().pr_summary!, head_oid: HA2 } }))!;
  assert.deepEqual(changeOf(commented, pushed), { change: "multiple", head: true });
  assert.deepEqual(changeOf(opened, pushed), { change: "head", head: true });

  const merged = authorView(author({ pr_sequence: 4, pr_state: "MERGED", merged_at: observedAt, pr_summary: { ...author().pr_summary!, state: "MERGED", head_oid: HA2 } }))!;
  const landing = prEvents("example", pushed, merged, observedAt);
  assert.deepEqual(names(landing), ["pr.observed", "pr.updated", "pr.merged"]);
  assert.equal(landing[1].payload.change, "state");
  assert.deepEqual(prEvents("example", merged, { ...merged, sequence: 5, metadata: "other" }, observedAt).map((event) => event.event), ["pr.observed", "pr.updated"], "merged once");

  // Seen for the first time already merged: one merge, no invented opening, local time only.
  const late = prEvents("example", null, merged, observedAt);
  assert.deepEqual(names(late), ["pr.observed", "pr.merged"]);
  const lateMerge = late[1] as TelemetryEvent<"pr.merged">;
  assert.deepEqual([lateMerge.time_quality, lateMerge.ts, lateMerge.payload.change, lateMerge.head_oid], ["observed", observedAt, "first", HA2]);

  // The reviewer confirms the same merge (same event ID) but never fills H, opened or updated.
  const reviewer = reviewerView(record("t-0529", { role: "reviewer", reviewed_pr: { url: GATEWAY, state: "MERGED", merged_at: observedAt } }))!;
  const confirmed = prEvents("example", null, reviewer, observedAt);
  assert.deepEqual(names(confirmed), ["pr.observed", "pr.merged"]);
  assert.ok(confirmed.every((event) => event.head_oid === null && event.payload.evidence === "reviewer" && !event.missing.includes("head_oid")));
  assert.equal(confirmed[1].event_id, lateMerge.event_id);
  const reviewerOpen = { ...reviewer, state: "OPEN" } as PrView;
  assert.deepEqual(names(prEvents("example", null, reviewerOpen, observedAt)), ["pr.observed"]);
  assert.deepEqual(names(prEvents("example", reviewerOpen, reviewer, observedAt)), ["pr.observed", "pr.merged"]);

  // A missing or malformed H is reported as missing, never guessed.
  const noHead = authorView(author({ pr_summary: { ...author().pr_summary!, head_oid: "abc" } }))!;
  // An H that disappears and comes back is a change of evidence, never a head move.
  assert.deepEqual([changeOf(opened, noHead), changeOf(noHead, opened)], [{ change: "metadata", head: false }, { change: "metadata", head: false }]);
  const partial = prEvents("example", null, noHead, observedAt);
  assert.ok(partial.every((event) => event.head_oid === null && event.quality === "partial" && event.missing.includes("head_oid")));
});

test("wrong repositories, failed queries and incomplete archives never imply a merge or a verdict", (context) => {
  // A failed query, an invalid URL, or a state that belongs to another URL yields no view.
  assert.equal(authorView(author({ pr_unknown: true })), null);
  assert.equal(authorView(author({ pr: "https://github.com/example/gateway/pull/abc" })), null);
  assert.equal(authorView(author({ pr: "https://github.com/.x/gateway/pull/3" })), null);
  assert.equal(reviewerView(record("t-0529", { reviews: TUI, reviewed_pr: { url: GATEWAY, state: "MERGED", merged_at: observedAt } })), null);
  assert.equal(reviewerView(record("t-0529", { reviewed_pr: { url: GATEWAY, state: "MERGED", merged_at: "" }, pr_unknown: true })), null);
  assert.deepEqual(prEvents("example", null, null, observedAt), []);

  // Resolved as merged in the ledger while the mirrored PR is still OPEN: no merge is derived.
  const ledger = authorView(author({ status: "resolved", resolved_reason: "merged", archived_at: observedAt, merged_at: "" }))!;
  assert.deepEqual(names(prEvents("example", null, ledger, observedAt)), ["pr.observed", "pr.opened"]);

  // The same PR number merged in another repository is another PR.
  const other = reviewerView(record("t-0600", { role: "reviewer", reviews: "https://github.com/example/other/pull/347", reviewed_pr: { url: "https://github.com/example/other/pull/347", state: "MERGED", merged_at: "" } }))!;
  const merged = prEvents("example", null, other, observedAt);
  assert.ok(merged.every((event) => event.repo === "example/other"));
  assert.notEqual(merged[1].event_id, prEvents("example", null, authorView(author({ pr_summary: { ...author().pr_summary!, state: "MERGED" } })), observedAt)[1].event_id);

  const { root, project } = cases(context);
  // A review of the same number in another repository is not bound to the gateway author.
  const otherRepo = caseA3.replace(GATEWAY, "https://github.com/example/other/pull/347");
  saveThreads(project, [record("t-0600", { role: "reviewer", agent_settings: agent("claude", "claude-fable-5-2[1m]"), reviews: "https://github.com/example/other/pull/347" })]);
  archive(project, "t-0600", [{ text: otherRepo, at: "2026-12-15T07:00:00.000Z" }]);
  // The report names a different PR than the thread is bound to: conflict, no verdict.
  saveThreads(project, [record("t-0601", { role: "reviewer", agent_settings: agent("codex", "gpt-6.3-astra"), reviews: TUI })]);
  archive(project, "t-0601", [{ text: caseA3, at: "2026-12-15T07:00:00.000Z" }]);
  // Incomplete archive: a missing snapshot, a tampered snapshot, a symlink and a hash-less entry.
  const missing = "e".repeat(64), tampered = sha256("original");
  mkdirSync(project.path("activity", "t-0602"), { recursive: true });
  writeFileSync(project.path("activity", "t-0602", `${tampered}.md`), caseB2);
  const linked = sha256(caseB1);
  writeFileSync(join(root, "outside.md"), caseB1);
  symlinkSync(join(root, "outside.md"), project.path("activity", "t-0602", `${linked}.md`));
  writeJson(project.path("activity", "t-0602.json"), { entries: [
    { id: missing, kind: "report", text: "97% 放行", at: "2026-12-15T07:00:00.000Z" },
    { id: tampered, kind: "report", text: "97% 放行", at: "2026-12-15T07:00:00.000Z" },
    { id: linked, kind: "report", text: "放行", at: "2026-12-15T07:00:00.000Z" },
    { id: "../escape", kind: "report", text: "放行", at: "2026-12-15T07:00:00.000Z" },
  ], pinned: true, focus: "放行" });
  // A snapshot file without an index entry is not committed either.
  writeFileSync(project.path("activity", "t-0532", `${sha256(caseB2 + "x")}.md`), caseB2 + "x");
  saveThreads(project, [record("t-0602", { role: "reviewer", agent_settings: agent("codex", "gpt-6.3-astra"), reviews: TUI })]);

  const { events, gaps } = scanReviews(project, observedAt);
  assert.equal(gaps, 4);
  const of = (thread: string) => events.filter((event) => event.thread_id === thread);
  assert.deepEqual(of("t-0602"), []);
  const wrong = reviews(of("t-0600"));
  assert.equal(wrong.length, 1);
  assert.deepEqual([wrong[0].repo, wrong[0].payload.author_thread], ["example/other", null]);
  assert.deepEqual(of("t-0601").map((event) => [event.event, (event.payload as { parse?: string }).parse]), [["report.captured", "conflict"]]);
  assert.equal(reviews(events).length, 8);
  assert.equal(clearance(events, { repo: "example/gateway", pr: 347, head_oid: HA2 }).rounds.length, 1, "the other repository's pass is not counted");
});

test("report classification: worker reports, unclear verdicts and contradictions", (context) => {
  const { project } = fixture(context);
  const worker = record("t-0700", { role: "worker", agent_settings: agent("codex", "gpt-6.1-terra") });
  const reviewer = record("t-0701", { role: "reviewer", agent_settings: agent("claude", "claude-opus-5-5"), reviews: GATEWAY });
  saveThreads(project, [worker, reviewer]);
  const parse = (thread: ThreadRecord, text: string) => reviewEvents(thread, { thread: thread.id, hash: sha256(text), at: observedAt, text },
    { project: "example", threads: [worker, reviewer], observedAt }).map((event) => event.event === "report.captured" ? event.payload.parse : event.event);
  assert.deepEqual(parse(worker, "PR: https://github.com/example/gateway/pull/347\n\n## Report\n\n已完成。\n"), ["not_review"]);
  assert.deepEqual(parse(worker, `Reviewed-PR: ${GATEWAY}\n\n## Report\n\n放行。\n`), ["insufficient"], "a worker cannot submit a verdict");
  assert.deepEqual(parse(reviewer, `Reviewed-PR: ${GATEWAY}\n\n## Report\n\n**可靠合并程度：80%。** 各项测试均通过。\n`), ["insufficient"], "a score alone is no verdict");
  assert.deepEqual(parse(reviewer, `Reviewed-PR: ${GATEWAY}\n\n## Report\n\n### R1：放行\n\n本轮退回。\n`), ["conflict"]);
  assert.deepEqual(parse(reviewer, "Reviewed-PR: http://example.com/x\n\n## Report\n\n放行\n"), ["invalid"]);
  assert.deepEqual(parse(reviewer, `Reviewed-PR: ${GATEWAY}\n\n## Report\n\n### R1：放行\n\n**可靠合并程度：90%。** 摘要。\n\n| H | \`${HA1}\` |\n| 受审 H | \`${HA2}\` |\n`), ["conflict", "review.submitted"], "two current heads keep the verdict but drop H");

  const parsed = parseReport(`Reviewed-PR: ${GATEWAY}\n\n## Report\n\n**可靠合并程度：90%。** 结论为放行合并，规则 CONC-01、SEC-2 已核对。\n\n> 引用：可靠合并程度：10%，退回\n\n| H | \`${HA1}\` |\n`);
  assert.deepEqual([parsed.verdict, parsed.score_pct, parsed.head_oid, parsed.round, parsed.p1], ["pass", 90, HA1, null, null]);
  assert.deepEqual(parsed.rule_ids, ["CONC-01", "SEC-2"]);
  assert.deepEqual(parseReport(`## Report\n\n### R2：放行\n\n规则取自 B：\`REVIEW.md\` 的 SHA-256 为 \`3e31\`。\n`).rule_ids, [], "hash names are not rule IDs");
});

test("ticker hints stay off without TP_WATCHER_SOCKET and carry only committed scalars when enabled", async (context) => {
  const { root, project } = fixture(context);
  const tools = join(root, "tools");
  mkdirSync(tools);
  writeFileSync(join(tools, "gh"), `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "api") { console.log("someone"); process.exit(0); }
console.log(JSON.stringify({ state: "OPEN", reviewDecision: "", statusCheckRollup: [], comments: [], reviews: [],
  headRefName: "tp-e04", headRefOid: ${JSON.stringify(HA1)}, headRepository: { name: "gateway" }, headRepositoryOwner: { login: "example" } }));
`);
  chmodSync(join(tools, "gh"), 0o755);
  const saved = { path: process.env.PATH, socket: process.env.TP_WATCHER_SOCKET };
  context.after(() => {
    process.env.PATH = saved.path;
    if (saved.socket === undefined) delete process.env.TP_WATCHER_SOCKET; else process.env.TP_WATCHER_SOCKET = saved.socket;
    setTickerHintSender();
  });
  process.env.PATH = `${tools}:${saved.path}`;
  const hints: TickerHint[] = [];
  setTickerHintSender((hint) => { hints.push(hint); throw new Error("a failing sender is ignored"); });

  delete process.env.TP_WATCHER_SOCKET;
  saveThreads(project, [record("t-0800", { role: "worker", origin: "https://github.com/example/gateway.git", branch: "tp-e04", pr: GATEWAY })]);
  tick(project, { forcePr: true, at: Date.parse(observedAt) });
  await tick0();
  assert.deepEqual(hints, [], "no socket configured: no hint is copied or queued");
  const first = JSON.parse(readFileSync(project.path("threads", "t-0800.json"), "utf8")) as ThreadRecord;
  assert.equal(first.pr_sequence, 1);
  const state = JSON.parse(readFileSync(project.path(".state", "ticker.json"), "utf8"));
  assert.deepEqual(Object.keys(state).sort(), ["last_pr_poll", "routines"]);

  process.env.TP_WATCHER_SOCKET = join(root, "w.sock");
  saveThreads(project, [{ ...first, pr_summary: { ...first.pr_summary!, comment_count: 1 } }]);
  tick(project, { forcePr: true, at: Date.parse(observedAt) + 1000 });
  assert.deepEqual(hints, [], "hints are sent only after the lock stack has returned");
  await tick0();
  assert.deepEqual(hints, [
    { kind: "pr", project: "example", thread: "t-0800", sequence: 2, state: "OPEN", head_oid: HA1 },
    { kind: "tick", project: "example", at: "2026-12-16T00:00:01.000Z" },
  ]);
  const after = JSON.parse(readFileSync(project.path("threads", "t-0800.json"), "utf8")) as ThreadRecord;
  assert.equal(after.pr_sequence, 2);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(project.path(".state", "ticker.json"), "utf8"))).sort(), ["last_pr_poll", "routines"]);

  // An async sender that rejects is consumed in the same unref'd callback: no unhandled
  // rejection, no wait, no retry, and the next tick runs normally.
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  context.after(() => process.off("unhandledRejection", onUnhandled));
  let attempts = 0;
  setTickerHintSender(async () => { attempts++; throw new Error("async sender rejects"); });
  tick(project, { at: Date.parse(observedAt) + 2000 });
  await tick0();
  await tick0();
  assert.equal(attempts, 1, "sent once, never retried");
  const next: TickerHint[] = [];
  setTickerHintSender((hint) => { next.push(hint); });
  tick(project, { at: Date.parse(observedAt) + 3000 });
  await tick0();
  assert.deepEqual(next.at(-1), { kind: "tick", project: "example", at: "2026-12-16T00:00:03.000Z" });
  assert.deepEqual(unhandled, []);
});

// ---- Adversarial regressions from review R1 (t-0608 probes) ----

const URL42 = "https://github.com/example/repo/pull/42", H1 = sha("h1"), H2 = sha("h2"), AT = "2026-12-15T10:00:00.000Z";
const gptAuthor = record("t-1001", { role: "worker", pr: URL42, agent_settings: agent("codex", "gpt-6.1-terra") });
const claudeReviewer = record("t-1002", { role: "reviewer", reviews: URL42, reviewed_pr: { url: URL42, state: "OPEN", merged_at: "" }, agent_settings: agent("claude", "claude-opus-5-5") });
const probe = (verdict: string, head = H1) => `Reviewed-PR: ${URL42}\n\n## Report\n\n${verdict}\n\n| 项目 | SHA |\n|---|---|\n| H | ${head} |\n`;
const emit = (text: string, reviewer = claudeReviewer, at = AT) =>
  reviewEvents(reviewer, { thread: reviewer.id, hash: sha256(text), text, at }, { project: "example", observedAt, threads: [gptAuthor, reviewer] });
const verdictOf = (events: TelemetryEvent[], head = H1) => {
  const { status, cross_family_pass } = clearance(events, { repo: "example/repo", pr: 42, head_oid: head });
  return [status, cross_family_pass];
};
const PASS = probe("R1：通过。可靠合并程度 95%。");

test("the current verdict ignores history, test results, indented code, examples and other rounds' tables", () => {
  assert.deepEqual(verdictOf(emit(PASS)), ["pass", true]);
  assert.deepEqual(verdictOf(emit(probe("通过。可靠合并程度 95%。"))), ["pending", false], "no round: never an automatic pass");
  assert.deepEqual(verdictOf(emit(probe("通过。\n\n例如第一轮曾要求补测，实际轮次待确认。"))), ["pending", false], "an example is not a submitted round");
  for (const text of ["此前第一轮结论为通过，本次需修改。", "R2 单测：通过。本次需修改，仍有阻塞项。", "    R1：通过。\n\n本次需修改。", "此前第一轮通过，本次需修改。"]) {
    assert.deepEqual(verdictOf(emit(probe(text))), ["reject", false], text);
  }
  const lead = parseReport(probe("退回。\n\n[已提交第一轮分级复审](https://example.org)"));
  assert.deepEqual([lead.verdict, lead.round, lead.round_source], ["reject", 1, "derived"]);
  assert.deepEqual([parseReport(probe("此前第一轮退回，本次 R2：通过。")).verdict, parseReport(probe("此前第一轮退回，本次 R2：通过。")).round], ["pass", 2]);

  // H must belong to the current round and be the only SHA of its cell.
  assert.equal(parseReport(PASS.replace(H1, `${H1} → ${H2}`)).head_oid, null);
  assert.equal(parseReport(PASS.replace("| 项目", "### R2 对照\n\n| 项目")).head_oid, null, "a table under another round's heading");
  assert.equal(parseReport(probe("R2：通过。\n\n### R1 冻结对象")).head_oid, null);
  assert.equal(parseReport(probe("通过。").replace("| H |", "| R1 H |")).head_oid, null, "the current round is unknown");
  assert.equal(parseReport(probe("通过。").replace("| H |", "| R1 H |") + `| R2 H | ${H2} |\n`).round, null, "a table never decides the round");
  // A retold earlier round ends where a heading names another round.
  assert.deepEqual(verdictOf(emit(probe("### R1 复审记录\n\n退回。\n\n### R2：通过。"))), ["pass", true]);

  const scores = parseReport(probe("R1：通过。可靠合并程度 85%。\n\n当前放行置信度 42%。"));
  assert.deepEqual([scores.score_pct, scores.conflicts.includes("score")], [null, true]);
  const graded = parseReport(probe("R1：退回。") + "\n### 必须改\n\n- P1-1 保存后丢数据\n\n#### P1-2 页面无法打开\n");
  assert.deepEqual([graded.p0, graded.p1, graded.p2, graded.p3, graded.blocking_p01], [null, 2, null, null, 2], "graded headings count; an unproven list keeps null");
  assert.deepEqual(verdictOf(emit(probe("R1：通过。\n\n### 必须改\n\n#### P1-1 数据丢失\n"))), ["reject", false]);
});

test("withdrawals, contradictions, conflicting scores and open blockers never keep an earlier pass", () => {
  const original = emit(PASS);
  const later = "2026-12-15T11:00:00.000Z";
  assert.deepEqual(verdictOf(emit(PASS + "\n### 必须改\n\n- P1-1 保存后丢数据\n")), ["reject", false], "a pass with an open P1 is a block");
  assert.deepEqual(verdictOf([...original, ...emit(probe("R1：撤销放行，待补测。"), claudeReviewer, later)]), ["pending", false]);
  assert.deepEqual(verdictOf([...original, ...emit(probe("R1：撤销放行，待补测。"))]), ["conflict", false], "same capture time cannot be ordered");
  assert.deepEqual(verdictOf([...original, ...emit(probe("R1：通过。本轮退回。"), claudeReviewer, later)]), ["conflict", false]);
  assert.deepEqual(verdictOf(emit(probe("R1：通过。可靠合并程度 92%，放行置信度 45%。"))), ["conflict", false]);
  assert.deepEqual(verdictOf([...original, ...emit(probe("R1：退回。"))]), ["conflict", false]);
  // Layout-only re-capture keeps the pass.
  assert.deepEqual(verdictOf([...original, ...emit(PASS.replace("95%。", "95%。\n\n补充证据链接。"), claudeReviewer, later)]), ["pass", true]);
  // A valid block outranks another reviewer's conflict.
  const other = { ...claudeReviewer, id: "t-1003" };
  assert.deepEqual(verdictOf([...original, ...emit(probe("R1：退回。")), ...emit(probe("R1：退回。"), other)]), ["reject", false]);
  // Independence is judged within the latest round's set of reviewers.
  const sameFamily = { ...claudeReviewer, id: "t-1003", agent_settings: agent("codex", "gpt-6.3-astra") };
  assert.deepEqual(verdictOf([...original, ...emit(probe("R2：通过。"), sameFamily)]), ["pass", false]);
  // A mirrored binding that is present but invalid is kept as an anomaly.
  const broken = { ...claudeReviewer, reviewed_pr: { url: "https://github.com/.x/repo/pull/42", state: "OPEN", merged_at: "" } };
  const anomaly = emit(PASS.replace(`Reviewed-PR: ${URL42}`, "").trim(), broken);
  assert.deepEqual(anomaly.map((event) => event.event === "report.captured" ? event.payload.parse : event.event), ["conflict"]);
  assert.deepEqual(verdictOf(anomaly), ["pending", false]);
});

test("each side's family comes from its own launch; drifted copies fold the same way in any order", (context) => {
  const { project } = fixture(context);
  const reviewer = { ...claudeReviewer, agent_settings: agent("claude", "claude-opus-5-5") };
  saveThreads(project, [gptAuthor, reviewer]);
  launch(project, "t-1001", "codex", "gpt-6.1-terra");
  // The reviewer ran GPT until noon and was then switched to Claude.
  launch(project, "t-1002", "codex", "gpt-6.3-astra", "2026-12-15T01:00:00.000Z");
  launch(project, "t-1002", "claude", "claude-opus-5-5", "2026-12-15T12:00:00.000Z");
  archive(project, "t-1002", [{ text: PASS, at: AT }, { text: probe("R1：通过。", H2), at: "2026-12-15T13:00:00.000Z" }]);
  const { events } = scanReviews(project, observedAt);
  const [morning, afternoon] = reviews(events);
  assert.deepEqual([morning.family, morning.model, morning.payload.cross_family], ["gpt", "gpt-6.3-astra", false]);
  assert.deepEqual([afternoon.family, afternoon.payload.cross_family], ["claude", true]);
  assert.deepEqual(verdictOf(events), ["pass", false], "the switch never rewrites a same-family pass");

  const binder = launchBinder(new Map([
    ["t-1001", [{ start: null, provider: "codex", model: "gpt-6.1-terra", family: "gpt", verified: true },
      { start: null, provider: "claude", model: "claude-opus-5-5", family: "claude", verified: true }]],
    ["t-1002", [{ start: "2026-12-15T01:00:00.000Z", provider: "claude", model: "claude-opus-5-5", family: "claude", verified: false }]],
  ]));
  assert.equal(binder(gptAuthor, AT, "author").family, null, "H cannot be bound to one of two families");
  assert.deepEqual(binder(reviewer, AT, "reviewer").source, "config", "a configured model is only derived");
  assert.equal(binder({ ...reviewer, id: "t-1009", agent_settings: agent("antigravity", "claude-unmapped-route") }, AT, "reviewer").family, null, "a name prefix is not a verified route");

  // Without launch records the configuration is the fallback. A configuration switch between
  // two scans gives the same event ID with different families; folding is order-independent.
  const bare = fixture(context).project;
  saveThreads(bare, [gptAuthor, { ...reviewer, agent_settings: agent("codex", "gpt-6.3-astra") }]);
  archive(bare, "t-1002", [{ text: PASS, at: AT }]);
  const before = reviews(scanReviews(bare, observedAt).events)[0];
  saveThreads(bare, [reviewer]);
  const after = reviews(scanReviews(bare, observedAt).events)[0];
  assert.equal(before.event_id, after.event_id);
  assert.deepEqual([before.quality, before.payload.cross_family, after.payload.cross_family], ["partial", false, true]);
  const forward = collapse([before, after]), backward = collapse([after, before]);
  assert.deepEqual(forward, backward);
  assert.deepEqual([forward[0].quality, forward[0].family, (forward[0] as typeof before).payload.cross_family], ["conflict", null, null]);
  assert.deepEqual(verdictOf([before, after]), verdictOf([after, before]));
  assert.equal(verdictOf([before, after])[1], false);
});

test("archive directories, indexes and snapshots that are links or the wrong type are isolated gaps", (context) => {
  const { root, project } = fixture(context);
  saveThreads(project, [gptAuthor, claudeReviewer]);
  const [hash] = archive(project, "t-1002", [{ text: PASS, at: AT }]);
  const index = readFileSync(project.path("activity", "t-1002.json"), "utf8");
  const layer = (thread: string, build: (folder: string, file: string) => void) => {
    build(project.path("activity", thread), project.path("activity", `${thread}.json`));
    return reportVersions(project, thread);
  };
  const ok = { versions: 1, gaps: 0 };
  const shape = ({ versions, gaps }: { versions: unknown[]; gaps: number }) => ({ versions: versions.length, gaps });
  assert.deepEqual(shape(reportVersions(project, "t-1002")), ok);
  assert.deepEqual(shape(layer("t-1010", (folder, file) => { symlinkSync(project.path("activity", "t-1002"), folder); writeFileSync(file, index); })), { versions: 0, gaps: 1 }, "snapshot directory link");
  assert.deepEqual(shape(layer("t-1011", (folder, file) => { mkdirSync(folder); writeFileSync(join(folder, `${hash}.md`), PASS); symlinkSync(project.path("activity", "t-1002.json"), file); })), { versions: 0, gaps: 1 }, "index link");
  assert.deepEqual(shape(layer("t-1012", (folder, file) => { mkdirSync(folder); mkdirSync(file); })), { versions: 0, gaps: 1 }, "index is a directory");
  assert.deepEqual(shape(layer("t-1013", (folder, file) => { mkdirSync(folder); symlinkSync(project.path("activity", "t-1002", `${hash}.md`), join(folder, `${hash}.md`)); writeFileSync(file, index); })), { versions: 0, gaps: 1 }, "snapshot link");
  assert.deepEqual(shape(layer("t-1014", (folder, file) => { mkdirSync(folder); mkdirSync(join(folder, `${hash}.md`)); writeFileSync(file, index); })), { versions: 0, gaps: 1 }, "snapshot is a directory");

  // One unreadable thread record is one gap; the other threads are still scanned.
  writeFileSync(project.path("threads", "t-0999.json"), "{");
  const scanned = scanReviews(project, observedAt);
  assert.equal(scanned.gaps, 1);
  assert.equal(reviews(scanned.events).length, 1);

  // The archive root itself replaced by a link.
  renameSync(project.path("activity"), join(root, "elsewhere"));
  symlinkSync(join(root, "elsewhere"), project.path("activity"));
  assert.deepEqual(shape(reportVersions(project, "t-1002")), { versions: 0, gaps: 1 });
});

test("familyOf maps antigravity/gemini-helium and claude 5.6 routes to their families and returns null for unknown routes", () => {
  assert.equal(familyOf("antigravity", "gemini-helium"), "gemini");
  assert.equal(familyOf("claude", "claude-opus-5-6"), "claude");
  assert.equal(familyOf("claude", "claude-opus-5-6[1m]"), "claude");
  assert.equal(familyOf("claude", "claude-sonnet-5-6"), "claude");
  assert.equal(familyOf("claude", "claude-sonnet-5-6[1m]"), "claude");
  assert.equal(familyOf("antigravity", "gemini-unmapped"), null);
  assert.equal(familyOf("codex", "gemini-helium"), null);
});
