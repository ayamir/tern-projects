// E08: Governance rules W03 (merge & cross-family review), W04 (researcher resolution),
// W06 (thread restart oscillation) and the unified cross-restart incident state machine.
// Every test uses a disposable temporary --root, deterministic clocks, zero network/model calls,
// and zero external notifications.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import * as inbox from "../../orchestrator/inbox.ts";
import { sha256, writeJson } from "../../orchestrator/lib.ts";
import { create } from "../../orchestrator/project.ts";
import {
  canonicalJson,
  computeEventId,
  factKey,
  parseEventLine,
  serializeEventLine,
  type TelemetryEvent,
  type TelemetryFact,
} from "../../orchestrator/telemetry/codec.ts";
import { withTelemetryStore } from "../../orchestrator/telemetry/store.ts";
import { list as listThreadRecords } from "../../orchestrator/thread-records.ts";
import { markResolved } from "../../orchestrator/threads.ts";
import { tick } from "../../orchestrator/ticker.ts";
import type { ThreadRecord } from "../../orchestrator/types.ts";
import { dirIdentity } from "../../orchestrator/working-copy.ts";
import { scanInbox } from "../../orchestrator/watcher/inbox.ts";
import {
  advanceIncidents,
  computeAlertKey,
  computeSubjectId,
  deserializeIncidentState,
  phaseOf,
  serializeIncidentState,
  type IncidentSignal,
  type IncidentState,
} from "../../orchestrator/watcher/incidents.ts";
import { scanLaunches } from "../../orchestrator/watcher/launch.ts";
import { authorView, finish, prEvents } from "../../orchestrator/watcher/pr.ts";
import { launchBinder, launchModels, reviewEvents, scanReviews } from "../../orchestrator/watcher/review.ts";
import {
  STATE_BYTE_BUDGET,
  W03_COOLDOWN_MS,
  W04_COOLDOWN_MS,
  W06_COOLDOWN_MS,
  deserializeRulesState,
  evaluateRules,
  serializeRulesState,
  w03AlertKey,
  w03Scope,
  w04AlertKey,
  w06AlertKey,
  type RulesSnapshot,
  type RulesState,
} from "../../orchestrator/watcher/rules.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-12-16T00:00:00.000Z");
const SLUG = "example";
const SECRET = "private-e08-secret-marker";
const CLI = fileURLToPath(new URL("../../bin/tp.ts", import.meta.url));

const oid = (label: string) => sha256(`oid:${label}`).slice(0, 40);
const hash = (label: string) => sha256(`hash:${label}`);
const iso = (ms: number) => new Date(ms).toISOString();

const [H1, H2, H3] = ["h1", "h2", "h3"].map(oid);
const REPO = "example/gateway";
const PR_NUM = 347;
const PR_URL = `https://github.com/${REPO}/pull/${PR_NUM}`;

function makeEvent<N extends TelemetryEvent["event"]>(fact: TelemetryFact<N>): TelemetryEvent<N> {
  const event_id = computeEventId(fact.project, fact.event, factKey(fact as TelemetryFact));
  const event = { ...fact, event_id } as TelemetryEvent<N>;
  assert.deepEqual(parseEventLine(serializeEventLine(event)), event);
  return event;
}

function baseFields(atMs: number) {
  const at = iso(atMs);
  return {
    schema_version: 1 as const,
    project: SLUG,
    ts: at,
    observed_at: at,
    time_quality: "source" as const,
    policy_version: null,
    thread_id: null,
    launch_id: null,
    role: null,
    role_source: "unknown" as const,
    profile: null,
    provider: null,
    model: null,
    family: null,
    repo: null,
    issue: null,
    pr: null,
    head_oid: null,
    round: null,
    task_type: null,
    duration_ms: null,
    outcome: "ok" as const,
    source: "thread" as const,
    backfilled: false,
    quality: "exact" as const,
    missing: [] as TelemetryEvent["missing"],
  };
}

function prMergedEvent(
  atMs: number,
  head: string | null = H1,
  evidence: "author" | "reviewer" | "receipt" = "receipt",
  repo = REPO,
  pr = PR_NUM,
) {
  const at = iso(atMs);
  const sourceTimed = evidence === "receipt";
  return makeEvent<"pr.merged">({
    ...baseFields(atMs),
    event: "pr.merged",
    ts: at,
    observed_at: at,
    time_quality: sourceTimed ? "source" : "observed",
    thread_id: evidence === "reviewer" ? "t-0529" : "t-0527",
    role: evidence === "reviewer" ? "reviewer" : "worker",
    role_source: "explicit",
    repo,
    pr,
    head_oid: evidence === "reviewer" ? null : head,
    outcome: "merged",
    source: evidence === "receipt" ? "receipt" : "ticker",
    quality: evidence === "reviewer" ? "derived" : head ? "exact" : "partial",
    missing: evidence !== "reviewer" && !head ? ["head_oid"] : [],
    payload: {
      state: "MERGED",
      sequence: evidence === "author" ? 2 : null,
      change: "state",
      evidence,
    },
  });
}

function reviewSubmittedEvent(options: {
  atMs: number;
  observedMs?: number;
  reviewer?: string;
  author?: string | null;
  repo?: string;
  pr?: number;
  head?: string | null;
  round?: number | null;
  verdict?: "pass" | "reject";
  authorFamily?: "gpt" | "claude" | "gemini" | null;
  reviewerFamily?: "gpt" | "claude" | "gemini" | null;
  blocking?: number | null;
  evidence?: "verified" | "structured" | "parsed" | "adjudicated";
  sourceOverride?: TelemetryEvent["source"];
  qualityOverride?: TelemetryEvent["quality"];
  receiptId?: string | null;
  reportTag?: string;
  unknownTime?: boolean;
}) {
  const {
    atMs,
    observedMs = atMs,
    reviewer = "t-0529",
    author = "t-0527",
    repo = REPO,
    pr = PR_NUM,
    head = H1,
    round = 1,
    verdict = "pass",
    authorFamily = "gpt",
    reviewerFamily = "claude",
    blocking = 0,
    evidence = "verified",
    sourceOverride,
    qualityOverride,
    receiptId = evidence === "verified" || evidence === "adjudicated" ? hash(`rcpt:${reviewer}:${head}:${round}:${atMs}`) : null,
    reportTag = `${reviewer}:${head}:${round}:${verdict}:${atMs}`,
    unknownTime = false,
  } = options;

  const crossFamily = authorFamily && reviewerFamily ? authorFamily !== reviewerFamily : null;
  const missing: TelemetryEvent["missing"] = [];
  if (unknownTime) missing.push("ts");
  if (!reviewerFamily) missing.push("family");
  if (!head) missing.push("head_oid");
  if (!round) missing.push("round");

  const defaultQuality: TelemetryEvent["quality"] =
    missing.length || crossFamily === null || blocking === null ? "partial" : "exact";

  return makeEvent<"review.submitted">({
    ...baseFields(atMs),
    event: "review.submitted",
    ts: unknownTime ? null : iso(atMs),
    observed_at: iso(Math.max(atMs, observedMs)),
    time_quality: unknownTime ? "unknown" : "source",
    thread_id: reviewer,
    role: "reviewer",
    role_source: "explicit",
    profile: "reviewer-claude",
    provider: reviewerFamily === "gpt" ? "codex" : "claude",
    model: reviewerFamily === "gpt" ? "gpt-6.3-astra" : "claude-opus-5-5",
    family: reviewerFamily,
    repo,
    pr,
    head_oid: head,
    round,
    outcome: verdict,
    source: sourceOverride ?? (evidence === "verified" || evidence === "adjudicated" ? "receipt" : "activity"),
    quality: qualityOverride ?? defaultQuality,
    missing,
    payload: {
      report_hash: hash(`report:${reportTag}`),
      author_thread: author,
      author_family: authorFamily,
      cross_family: crossFamily,
      verdict,
      score_pct: verdict === "pass" ? 95.25 : 40,
      p0: 0,
      p1: blocking,
      p2: 0,
      p3: 0,
      attributed_p1: blocking,
      blocking_p01: blocking,
      rule_ids: [],
      evidence,
      receipt_id: receiptId,
    },
  });
}

function resolvedEvent(options: {
  atMs: number;
  threadId: string;
  role?: "worker" | "reviewer" | "researcher" | null;
  roleSource?: "explicit" | "inferred" | "unknown";
  profile?: string | null;
  reason?: "manual" | "auto" | "merged" | "reviewed PR merged" | "unknown";
  approvalId?: string | null;
  taskType?: TelemetryEvent["task_type"];
  backfilled?: boolean;
}) {
  const {
    atMs,
    threadId,
    role = "researcher",
    roleSource = "explicit",
    profile = "research-gpt",
    reason = "manual",
    approvalId = null,
    taskType = null,
    backfilled = false,
  } = options;
  const missing: TelemetryEvent["missing"] = [];
  if (!role) missing.push("role");
  if (!profile) missing.push("profile");
  return makeEvent<"thread.resolved">({
    ...baseFields(atMs),
    event: "thread.resolved",
    thread_id: threadId,
    role,
    role_source: roleSource,
    profile,
    task_type: taskType,
    outcome: "resolved",
    backfilled,
    quality: missing.length ? "partial" : roleSource === "inferred" ? "derived" : "exact",
    missing,
    payload: {
      reason,
      approval_id: approvalId,
    },
  });
}

function externalSignalEvent(options: {
  atMs: number;
  kind: TelemetryEvent<"external.signal">["payload"]["kind"];
  targetId: string;
  decision?: TelemetryEvent<"external.signal">["payload"]["decision"];
  receiptId?: string;
  threadId?: string | null;
  launchId?: string | null;
  repo?: string | null;
  pr?: number | null;
  head?: string | null;
  mergeOid?: string | null;
  source?: TelemetryEvent["source"];
}) {
  const {
    atMs,
    kind,
    targetId,
    decision = "confirmed",
    receiptId = hash(`sig:${kind}:${targetId}:${decision}:${atMs}`),
    threadId = null,
    launchId = null,
    repo = null,
    pr = null,
    head = null,
    mergeOid = null,
    source = "receipt",
  } = options;
  return makeEvent<"external.signal">({
    ...baseFields(atMs),
    event: "external.signal",
    source,
    thread_id: threadId,
    launch_id: launchId,
    repo,
    pr,
    head_oid: head,
    payload: {
      receipt_id: receiptId,
      kind,
      target_id: targetId,
      merge_oid: mergeOid,
      severity: null,
      decision,
    },
  });
}

function restartedEvent(options: {
  atMs: number;
  threadId?: string;
  launchId?: string;
  previousLaunch?: string | null;
  fromProfile?: string | null;
  toProfile?: string | null;
  fresh?: boolean | null;
  reason?: TelemetryEvent<"thread.restarted">["payload"]["reason"];
  model?: string | null;
  backfilled?: boolean;
}) {
  const {
    atMs,
    threadId = "t-0010",
    launchId = randomUUID(),
    previousLaunch = randomUUID(),
    fromProfile = "worker-l1-gpt",
    toProfile = "worker-l1-gpt",
    fresh = false,
    reason = "unknown",
    model = "gpt-6.1-terra",
    backfilled = false,
  } = options;
  const missing: TelemetryEvent["missing"] = [];
  if (!toProfile) missing.push("profile");
  if (!model) missing.push("model");
  return makeEvent<"thread.restarted">({
    ...baseFields(atMs),
    event: "thread.restarted",
    thread_id: threadId,
    launch_id: launchId,
    role: "worker",
    role_source: "explicit",
    profile: toProfile,
    provider: "codex",
    model,
    family: model ? "gpt" : null,
    outcome: "ok",
    source: "run",
    backfilled,
    quality: reason === "unknown" ? "partial" : "exact",
    missing: [...missing, ...(model ? [] : ["family" as const])],
    payload: {
      previous_launch: previousLaunch,
      from_profile: fromProfile,
      to_profile: toProfile,
      fresh,
      reason,
    },
  });
}

function launchObservedEvent(options: {
  atMs: number;
  launchId: string;
  threadId?: string | null;
  executor?: "run" | "pane";
  stage: TelemetryEvent<"launch.observed">["payload"]["stage"];
  planned?: boolean | null;
  outcome?: TelemetryEvent["outcome"];
}) {
  const {
    atMs,
    launchId,
    threadId = "t-0010",
    executor = "run",
    stage,
    planned = null,
    outcome = "ok",
  } = options;
  return makeEvent<"launch.observed">({
    ...baseFields(atMs),
    event: "launch.observed",
    thread_id: threadId,
    launch_id: launchId,
    source: executor,
    outcome,
    payload: { executor, stage, planned },
  });
}

function createRunner(initial?: RulesState) {
  let state = initial;
  let reloaded = initial ? deserializeRulesState(serializeRulesState(initial), SLUG) : undefined;
  return {
    get state() {
      return state!;
    },
    step(offsetMs: number, patch: Omit<RulesSnapshot, "project"> = {}) {
      const result = evaluateRules(state, { project: SLUG, ...patch }, T0 + offsetMs);
      const replay = evaluateRules(reloaded, { project: SLUG, ...patch }, T0 + offsetMs);
      assert.deepEqual(result, replay, "step evaluation must equal evaluation from deserialized checkpoint");
      state = result.state;
      const wire = serializeRulesState(state);
      assert.ok(!wire.includes(SECRET));
      reloaded = deserializeRulesState(wire, SLUG);
      assert.deepEqual(reloaded, state);
      for (const ev of [...result.alerts, ...result.derived_events]) {
        const line = serializeEventLine(ev);
        assert.deepEqual(parseEventLine(line), ev);
        assert.ok(!line.includes(SECRET));
      }
      return result;
    },
    restart() {
      const wire = serializeRulesState(state!);
      assert.ok(!wire.includes(SECRET));
      state = deserializeRulesState(wire, SLUG);
      reloaded = deserializeRulesState(wire, SLUG);
    },
  };
}

function tempFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-e08-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = create(root, SLUG);
  return { root, project };
}

function treeSnapshot(dir: string) {
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).sort().map((name) => {
    const file = join(dir, name);
    const st = statSync(file);
    return [name, st.ino, st.mode, st.isFile() ? sha256(readFileSync(file)) : null];
  });
}

// ---- 1. Incident state machine (incidents.ts), strict scopes, downgrade & cross-episode cooldown

test("incidents.ts: 严格规则作用域校验、未知字段拒绝、跨重启只开一单、缺样冻结、降级不发旧紧急卡与跨 episode 同级冷却", () => {
  const key = computeAlertKey(SLUG, "W03", "pr", w03Scope(REPO, PR_NUM, H1));
  assert.equal(key, sha256(canonicalJson([SLUG, "W03", "pr", `${REPO}/${PR_NUM}/${H1}`])));
  assert.equal(computeSubjectId(SLUG, "pr", w03Scope(REPO, PR_NUM, H1)), sha256(canonicalJson([SLUG, "pr", `${REPO}/${PR_NUM}/${H1}`])));

  // Strict per-rule scope checks (P2-10): reject bare numbers, key=value ages, punctuation prose, tuples on W04/W06, and bad W03 formats.
  for (const invalidScope of [3, "age=300", "free-text!", ["t-0001", 5], "contains space", ""] as const) {
    assert.throws(() => computeAlertKey(SLUG, "W06", "thread", invalidScope as never));
    assert.throws(() => computeAlertKey(SLUG, "W04", "thread", invalidScope as never));
  }
  assert.throws(() => computeAlertKey(SLUG, "W03", "pr", "org/repo/74/not-a-sha"));
  assert.throws(() => computeAlertKey(SLUG, "W03", "thread", "t-0001"));
  assert.throws(() => computeAlertKey(SLUG, "W99" as never, "pr", "t-0001"));
  assert.throws(() => computeAlertKey("Invalid Slug", "W03", "pr", w03Scope(REPO, PR_NUM, H1)));

  const sig = (severity: "info" | "warning" | "critical", grace = false): IncidentSignal => ({
    rule: "W03",
    subject: "pr",
    scope: w03Scope(REPO, PR_NUM, H1),
    severity,
    grace,
  });

  let state: IncidentState | undefined;
  assert.equal(phaseOf(state, key), "normal");

  // Grace period enters candidate without opening; clearing during grace cancels back to normal with 0 alerts.
  let res = advanceIncidents(state, { project: SLUG, now: T0, signals: [sig("warning", true)] });
  state = res.state;
  assert.equal(phaseOf(state, key), "candidate");
  assert.deepEqual(res.alerts, []);

  res = advanceIncidents(state, { project: SLUG, now: T0 + 30_000, signals: [] });
  state = res.state;
  assert.equal(phaseOf(state, key), "normal");
  assert.deepEqual(res.alerts, []);

  // 2 consecutive samples open episode 1 (warning -> local + inbox).
  res = advanceIncidents(state, { project: SLUG, now: T0 + 60_000, signals: [sig("warning")] });
  state = res.state;
  assert.equal(phaseOf(state, key), "candidate");

  res = advanceIncidents(state, { project: SLUG, now: T0 + 90_000, signals: [sig("warning")] });
  state = res.state;
  assert.equal(phaseOf(state, key), "open");
  assert.equal(res.alerts.length, 1);
  assert.deepEqual(
    [res.alerts[0].outcome, res.alerts[0].payload.transition, res.alerts[0].payload.episode, res.alerts[0].payload.severity, res.alerts[0].payload.channels],
    ["open", "open", 1, "warning", ["local", "inbox"]],
  );
  assert.equal(res.cards[0].due, true);

  // Persist across restart (>90s gap): same anomaly never opens a duplicate episode or re-notifies inside 24h cooldown.
  const serialized = serializeIncidentState(state);
  const restored = deserializeIncidentState(serialized, SLUG);
  assert.deepEqual(restored, state);

  for (const offset of [5 * MIN, 5 * MIN + 30_000, 6 * MIN]) {
    res = advanceIncidents(offset === 5 * MIN ? restored : state, { project: SLUG, now: T0 + offset, signals: [sig("warning")] });
    state = res.state;
    assert.deepEqual(res.alerts, []);
    if (offset === 6 * MIN) assert.equal(res.cards[0].due, false);
  }
  assert.equal(state.incidents[key].episode, 1);

  // Escalation to critical takes 2 consecutive critical samples and bypasses the warning cooldown ONCE (P1-9).
  res = advanceIncidents(state, { project: SLUG, now: T0 + 6 * MIN + 30_000, signals: [sig("critical")] });
  state = res.state;
  assert.deepEqual(res.alerts, []);
  res = advanceIncidents(state, { project: SLUG, now: T0 + 7 * MIN, signals: [sig("critical")] });
  state = res.state;
  assert.equal(phaseOf(state, key), "escalated");
  assert.equal(res.alerts.length, 1);
  assert.deepEqual(
    [res.alerts[0].outcome, res.alerts[0].payload.transition, res.alerts[0].payload.episode, res.alerts[0].payload.severity, res.alerts[0].payload.channels],
    ["escalated", "escalate", 1, "critical", ["local", "lark"]],
  );
  assert.equal(res.cards[0].due, true);
  res = advanceIncidents(state, { project: SLUG, now: T0 + 7 * MIN + 10_000, signals: [sig("critical")] });
  state = res.state;
  assert.equal(res.cards[0].due, false, "escalation bypasses cooldown only once");

  // Downgrade from critical -> warning when critical evidence disappears (P1-8):
  // phase remains historical peak 'escalated', current card severity drops to 'warning' without faking recover!
  res = advanceIncidents(state, { project: SLUG, now: T0 + 7 * MIN + 20_000, signals: [sig("warning")] });
  state = res.state;
  assert.deepEqual(res.alerts, [], "must not emit fake recover while warning still holds");
  assert.equal(phaseOf(state, key), "escalated");
  assert.deepEqual([res.cards[0].severity, res.cards[0].channels, res.cards[0].due], ["warning", ["local", "inbox"], false]);

  // 1 clear sample + missing data freezes state and resets consecutive clear votes.
  res = advanceIncidents(state, { project: SLUG, now: T0 + 7 * MIN + 30_000, signals: [] });
  state = res.state;
  assert.equal(state.incidents[key].clear, 1);

  res = advanceIncidents(state, { project: SLUG, now: T0 + 8 * MIN, signals: [], missing: true });
  state = res.state;
  assert.equal(phaseOf(state, key), "escalated");
  assert.equal(state.incidents[key].clear, 0);

  // 2 consecutive valid clear samples after missing data ends -> recover.
  res = advanceIncidents(state, { project: SLUG, now: T0 + 8 * MIN + 30_000, signals: [] });
  state = res.state;
  assert.deepEqual(res.alerts, []);

  res = advanceIncidents(state, { project: SLUG, now: T0 + 9 * MIN, signals: [] });
  state = res.state;
  assert.equal(phaseOf(state, key), "recovered");
  assert.equal(res.alerts.length, 1);
  assert.deepEqual([res.alerts[0].outcome, res.alerts[0].payload.transition, res.alerts[0].payload.episode], ["recovered", "recover", 1]);

  // Recurrence at critical 1 minute later opens episode 2 in ledger, BUT due stays false inside 24h critical cooldown (P1-9)!
  res = advanceIncidents(state, { project: SLUG, now: T0 + 9 * MIN + 30_000, signals: [sig("critical")] });
  state = res.state;
  res = advanceIncidents(state, { project: SLUG, now: T0 + 10 * MIN, signals: [sig("critical")] });
  state = res.state;
  assert.equal(res.alerts.length, 1);
  assert.deepEqual([res.alerts[0].payload.transition, res.alerts[0].payload.episode, res.alerts[0].payload.severity], ["open", 2, "critical"]);
  assert.equal(res.cards[0].due, false, "same-object same-severity cooldown must persist across episodes");

  // Tampered checkpoint digest, episode, foreign field injection, project mismatch, and duplicate JSON keys are rejected (P2-10).
  const validJson = serializeIncidentState(state);
  assert.throws(() => deserializeIncidentState(validJson.replace('"episode":2', '"episode":1'), SLUG), /摘要不匹配/);
  assert.throws(() => deserializeIncidentState(validJson.replace('"episode":2', '"episode":2,"foreign":1'), SLUG), /摘要不匹配|未知字段/);
  assert.throws(() => deserializeIncidentState(validJson, "other-project"), /不匹配/);
  assert.throws(() => deserializeIncidentState(`{"version":1,${validJson.slice(1)}`, SLUG), /重复字段/);
});

test("incidents.ts: 休眠、时钟回拨与 >90s 间隔重采，静音/暂停/维护期零外发", () => {
  const sig: IncidentSignal = { rule: "W06", subject: "thread", scope: "t-0099", severity: "warning" };
  const key = w06AlertKey(SLUG, "t-0099");

  let s = advanceIncidents(undefined, { project: SLUG, now: T0, signals: [sig] }).state;
  const at90s = advanceIncidents(s, { project: SLUG, now: T0 + 90_000, signals: [sig] });
  assert.equal(at90s.alerts.length, 1, "exact 90s boundary stays continuous");

  for (const [secondNow, suspended] of [[T0 + 90_001, false], [T0 - 1000, false], [T0 + 30_000, true]] as const) {
    let cur = advanceIncidents(undefined, { project: SLUG, now: T0, signals: [sig] }).state;
    const afterGap = advanceIncidents(cur, { project: SLUG, now: secondNow, signals: [sig], suspended });
    assert.deepEqual(afterGap.alerts, []);
    cur = afterGap.state;
    const confirmed = advanceIncidents(cur, { project: SLUG, now: secondNow + 30_000, signals: [sig] });
    assert.equal(confirmed.alerts.length, 1);
  }

  for (const flag of [{ mute: true }, { paused: true }] as const) {
    s = advanceIncidents(undefined, { project: SLUG, now: T0, signals: [sig], ...flag }).state;
    const opened = advanceIncidents(s, { project: SLUG, now: T0 + 30_000, signals: [sig], ...flag });
    assert.deepEqual(opened.alerts[0].payload.channels, ["local"]);
    assert.equal(opened.cards[0].due, false);
  }

  const maint1 = advanceIncidents(undefined, { project: SLUG, now: T0, signals: [sig], maintenance: true });
  const maint2 = advanceIncidents(maint1.state, { project: SLUG, now: T0 + 30_000, signals: [sig], maintenance: true });
  assert.deepEqual(maint2.alerts, []);
  assert.equal(phaseOf(maint2.state, key), "normal");
});

// ---- 2. W03 (Merge & Cross-Family Review Clearance — P1-1, P1-2, P1-3, P1-4, P1-5, P1-8, P2-11)

test("W03: 5 min + 2 次唯一目标级有效轮询、乱序核验回执消警、纯解析不误放行、已结案/失败/回填不虚增轮询与基线合并免疫", (t) => {
  const mergedReceipt = prMergedEvent(T0, H1, "receipt");
  const key = w03AlertKey(SLUG, REPO, PR_NUM, H1);

  // (A) 2 PR polls happen early (1m, 2m), < 5 min stays in grace; opens at >= 5 min after 2 samples; 24h cooldown enforced.
  const r1 = createRunner();
  r1.step(0, { events: [mergedReceipt], last_pr_poll_at: T0 });
  assert.equal(phaseOf(r1.state.incidents, key), "candidate");
  r1.step(1 * MIN, { last_pr_poll_at: T0 + 1 * MIN });
  r1.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
  assert.equal(r1.step(5 * MIN - 1000).alerts.length, 0);
  assert.equal(r1.step(5 * MIN).alerts.length, 0);
  const opened = r1.step(5 * MIN + 30_000);
  assert.equal(opened.alerts.length, 1);
  assert.deepEqual(
    [opened.alerts[0].payload.rule, opened.alerts[0].payload.severity, opened.alerts[0].payload.channels, opened.w03.findings[0].reason],
    ["W03", "warning", ["local", "inbox"], "missing_pass"],
  );
  assert.equal(r1.step(6 * MIN).cards[0].due, false);
  r1.step(5 * MIN + 30_000 + W03_COOLDOWN_MS - 2000);
  assert.equal(r1.step(5 * MIN + 30_000 + W03_COOLDOWN_MS - 1000).cards[0].due, false);
  const reminder = r1.step(5 * MIN + 30_000 + W03_COOLDOWN_MS);
  assert.deepEqual(reminder.alerts, []);
  assert.equal(reminder.cards[0].due, true);

  // (B) Per-target unique valid poll counting (P1-5):
  //     1 poll at 120s + local comment scan at 130s = 1 poll (stays in grace);
  //     failed tick pr.observed, backfilled pr.observed, and project ticks on resolved-only threads do NOT add polls!
  const openMergedThread = (seq = 1, comments = 0): ThreadRecord => ({
    id: "t-0527", title: "author", repo: "", origin: "", branch: "", base: "", status: "open", kind: "worktree",
    role: "worker", profile: "worker-l0-gpt", agent_settings: { agent: "codex", model: "gpt-6.1-terra" } as ThreadRecord["agent_settings"],
    pr: PR_URL, pr_sequence: seq, pr_state: "MERGED",
    pr_summary: { state: "MERGED", review_decision: "", failing_checks: [], comment_count: comments, commenters: [], activity: {}, head_oid: H1 },
    cwd: "", thread_dir: "", directory: "", working_copy: null, launch: null, created: iso(T0 - HOUR),
  });

  const singlePoll = createRunner();
  singlePoll.step(0, { threads: [openMergedThread(1, 0)], events: [mergedReceipt] });
  singlePoll.step(130_000, { last_pr_poll_at: T0 + 120_000, threads: [openMergedThread(2, 1)] });
  singlePoll.step(5 * MIN);
  const stillGrace = singlePoll.step(5 * MIN + 30_000);
  assert.deepEqual([stillGrace.w03.findings[0].polls, stillGrace.w03.findings[0].grace, stillGrace.alerts.length], [1, true, 0]);

  const failedAndBackfilled = createRunner();
  const obs120 = makeEvent<"pr.observed">({
    ...baseFields(T0 + 2 * MIN),
    event: "pr.observed",
    time_quality: "observed",
    thread_id: "t-0527",
    role: "worker",
    role_source: "explicit",
    repo: REPO,
    pr: PR_NUM,
    head_oid: H1,
    source: "ticker",
    payload: { state: "MERGED", sequence: 2, change: "metadata", evidence: "author" },
  });
  const backfilledObs = makeEvent<"pr.observed">({ ...obs120, ts: iso(T0 + 3 * MIN), observed_at: iso(T0 + 3 * MIN), backfilled: true });
  failedAndBackfilled.step(0, { events: [mergedReceipt] });
  failedAndBackfilled.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN, pr_poll_failed: true, events: [obs120] });
  const afterOneRealPoll = failedAndBackfilled.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN, events: [backfilledObs] });
  assert.equal(afterOneRealPoll.w03.findings[0].polls, 1, "failed tick observation and backfilled observation must not count");

  const resolvedOnly = createRunner();
  resolvedOnly.step(0, { threads: [{ ...openMergedThread(1, 0), status: "resolved" }], events: [mergedReceipt] });
  resolvedOnly.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
  const resPolls = resolvedOnly.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  assert.equal(resPolls.w03.findings[0].polls, 0, "ticker does not poll resolved threads");
  resolvedOnly.step(10 * MIN);
  const timeoutAlert = resolvedOnly.step(10 * MIN + 30_000);
  assert.equal(timeoutAlert.w03.findings[0].reason, "poll_timeout_evidence_missing");
  assert.equal(timeoutAlert.alerts[0].payload.severity, "warning");

  // Baseline MERGED seeded on first startup ignores subsequent comment/metadata changes (P1-5).
  const seeded = createRunner();
  seeded.step(0, { threads: [openMergedThread(1, 0)], seed_baseline: true });
  seeded.step(2 * MIN, { threads: [openMergedThread(2, 2)], last_pr_poll_at: T0 + 2 * MIN });
  seeded.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  seeded.step(6 * MIN);
  assert.deepEqual(seeded.step(6 * MIN + 30_000).alerts, []);

  // (C) Weak parsed archive report alone stays warning/missing_pass, whereas out-of-order verified receipt during grace clears (P1-1)!
  const { project } = tempFixture(t);
  writeJson(project.path("threads", "t-0527.json"), openMergedThread(1, 0));
  writeJson(project.path("threads", "t-0529.json"), {
    id: "t-0529", title: "reviewer", repo: "", origin: "", branch: "", base: "", status: "open", kind: "worktree",
    role: "reviewer", profile: "reviewer-claude", agent_settings: { agent: "claude", model: "claude-opus-5-5" },
    reviews: PR_URL, cwd: "", thread_dir: "", directory: "", working_copy: null, launch: null, created: iso(T0 - HOUR),
  });
  const reportText = `Reviewed-PR: ${PR_URL}\n\n## Report\n\n### 独立复审 R1：放行\n\n**可靠合并程度：96%。** 无 P0/P1/P2/P3。\n\n| 锚点 | SHA |\n|---|---|\n| H | \`${H1}\` |\n`;
  const reportId = sha256(reportText);
  mkdirSync(project.path("activity", "t-0529"), { recursive: true });
  writeFileSync(project.path("activity", "t-0529", `${reportId}.md`), reportText);
  writeJson(project.path("activity", "t-0529.json"), {
    entries: [{ id: reportId, kind: "report", text: "摘要", at: iso(T0 - 2 * MIN) }],
  });
  const scannedParsedOnly = scanReviews(project, iso(T0 + 3 * MIN)).events;

  const parsedRunner = createRunner();
  parsedRunner.step(0, { events: [mergedReceipt], last_pr_poll_at: T0 });
  parsedRunner.step(2 * MIN, { events: scannedParsedOnly, last_pr_poll_at: T0 + 2 * MIN });
  parsedRunner.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  parsedRunner.step(5 * MIN);
  const parsedResult = parsedRunner.step(5 * MIN + 30_000);
  assert.equal(parsedResult.w03.cleared.length, 0, "unverified Markdown parse alone must not clear W03");
  assert.equal(parsedResult.alerts[0]?.payload.severity, "warning");

  // Out-of-order trusted verified receipt during grace cancels candidate with 0 alerts!
  const verifiedRunner = createRunner();
  verifiedRunner.step(0, { events: [mergedReceipt], last_pr_poll_at: T0 });
  verifiedRunner.restart();
  verifiedRunner.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
  const trustedPass = reviewSubmittedEvent({ atMs: T0 - 2 * MIN, observedMs: T0 + 3 * MIN, head: H1, evidence: "verified" });
  const clearedStep = verifiedRunner.step(3 * MIN, { events: [trustedPass] });
  assert.deepEqual(clearedStep.w03.cleared, [{ repo: REPO, pr: PR_NUM, head_oid: H1 }]);
  assert.equal(phaseOf(verifiedRunner.state.incidents, key), "normal");
  verifiedRunner.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  assert.deepEqual(verifiedRunner.step(5 * MIN + 30_000).alerts, []);
});

test("W03: 可信回执与严格合并先后（<）、轮次撤销与冲突版本合流一致、例外精确绑定与同毫秒撤销优先、降级提醒", () => {
  const evalW03 = (...events: TelemetryEvent[]) => {
    const runner = createRunner();
    runner.step(0, { events: [prMergedEvent(T0, H2, "receipt")], last_pr_poll_at: T0 });
    runner.step(2 * MIN, { events, last_pr_poll_at: T0 + 2 * MIN });
    runner.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
    runner.step(5 * MIN);
    return runner.step(5 * MIN + 30_000);
  };
  const labelOf = (res: ReturnType<typeof evalW03>) =>
    res.w03.cleared.length ? "cleared" : res.w03.exceptions.length ? "exception" : `${res.w03.findings[0].severity}/${res.w03.findings[0].reason}`;

  // P1-1 & P1-2: weak evidence, self-reported activity verified, partial unknown blocking, same-ms tie, and discovery-only merge time.
  assert.equal(labelOf(evalW03(reviewSubmittedEvent({ atMs: T0 - MIN, head: H2, evidence: "parsed" }))), "warning/missing_pass");
  assert.equal(labelOf(evalW03(reviewSubmittedEvent({ atMs: T0 - MIN, head: H2, evidence: "adjudicated", receiptId: null }))), "warning/missing_pass");
  assert.equal(
    labelOf(evalW03(reviewSubmittedEvent({ atMs: T0 - MIN, head: H2, authorFamily: "gpt", reviewerFamily: "gpt", evidence: "verified", sourceOverride: "activity" }))),
    "warning/missing_pass",
  );
  assert.equal(
    labelOf(evalW03(reviewSubmittedEvent({ atMs: T0 - MIN, head: H2, authorFamily: "gpt", reviewerFamily: "gpt", evidence: "verified", blocking: null, qualityOverride: "partial" }))),
    "warning/missing_pass",
  );
  assert.equal(labelOf(evalW03(reviewSubmittedEvent({ atMs: T0, head: H2, evidence: "verified" }))), "warning/missing_pass", "same ms as merge must not clear");

  // Ticker discovery-only merge time (no source merge receipt) -> warning/unknown_time even with valid cross-family receipt!
  const discoveryOnly = createRunner();
  discoveryOnly.step(0, { events: [prMergedEvent(T0, H2, "author"), reviewSubmittedEvent({ atMs: T0 - 10_000, head: H2, evidence: "verified" })], last_pr_poll_at: T0 });
  discoveryOnly.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
  discoveryOnly.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  discoveryOnly.step(5 * MIN);
  assert.equal(labelOf(discoveryOnly.step(5 * MIN + 30_000)), "warning/unknown_time");

  // Complete verified receipts for wrong_head, same_family, post_merge.
  assert.equal(labelOf(evalW03(reviewSubmittedEvent({ atMs: T0 - MIN, head: H1, evidence: "verified" }))), "critical/wrong_head");
  assert.equal(
    labelOf(evalW03(reviewSubmittedEvent({ atMs: T0 - MIN, head: H2, authorFamily: "claude", reviewerFamily: "claude", evidence: "verified" }))),
    "critical/same_family",
  );
  assert.equal(labelOf(evalW03(reviewSubmittedEvent({ atMs: T0 + MIN, observedMs: T0 + MIN, head: H2, evidence: "verified" }))), "critical/post_merge");

  // P1-3 & P2-11: Round revocation, old H superseded by reject, sticky conflict across batches, parsed+verified folding, and kind=review revocation.
  const r1Pass = reviewSubmittedEvent({ atMs: T0 - 2 * MIN, head: H2, round: 1, evidence: "verified", reportTag: "r1" });
  const r2Pass = reviewSubmittedEvent({ atMs: T0 - MIN, head: H2, round: 2, evidence: "verified", reportTag: "r2" });
  const revokeR1 = externalSignalEvent({ atMs: T0 + 10_000, kind: "correction", decision: "revoked", targetId: r1Pass.payload.receipt_id! });
  const revokeR2 = externalSignalEvent({ atMs: T0 + 20_000, kind: "review", decision: "revoked", targetId: r2Pass.payload.receipt_id!, repo: REPO, pr: PR_NUM, head: H2 });

  assert.equal(labelOf(evalW03(revokeR1, r1Pass, r2Pass)), "cleared", "revoking R1 still allows independent valid R2");
  assert.equal(labelOf(evalW03(r1Pass, r2Pass, revokeR2)), "warning/missing_pass", "revoking R2 must not resurrect R1");
  assert.equal(labelOf(evalW03(revokeR2, r2Pass)), "warning/missing_pass", "kind=review decision=revoked revokes target receipt");

  const oldR1Pass = reviewSubmittedEvent({ atMs: T0 - 3 * MIN, head: H1, round: 1, verdict: "pass", evidence: "verified" });
  const oldR2Reject = reviewSubmittedEvent({ atMs: T0 - MIN, head: H1, round: 2, verdict: "reject", blocking: 1, evidence: "verified" });
  assert.equal(labelOf(evalW03(oldR1Pass, oldR2Reject)), "warning/missing_pass", "old H already rejected in R2 must not trigger wrong_head");

  // Same fact (same reportTag -> same event_id) conflict: batch, reverse, and split-step replay must all agree!
  const factPass = reviewSubmittedEvent({ atMs: T0 - MIN, head: H2, verdict: "pass", blocking: 0, evidence: "verified", reportTag: "same-fact" });
  const factReject = reviewSubmittedEvent({ atMs: T0 - MIN, head: H2, verdict: "reject", blocking: 1, evidence: "verified", reportTag: "same-fact" });
  assert.equal(factPass.event_id, factReject.event_id);
  const splitConflict = createRunner();
  splitConflict.step(0, { events: [prMergedEvent(T0, H2, "receipt"), factPass, factReject], last_pr_poll_at: T0 });
  splitConflict.step(2 * MIN, { events: [factPass], last_pr_poll_at: T0 + 2 * MIN }); // Replay exact pass!
  splitConflict.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  splitConflict.step(5 * MIN);
  const splitOut = labelOf(splitConflict.step(5 * MIN + 30_000));
  assert.deepEqual(
    [splitOut, labelOf(evalW03(factPass, factReject, factPass)), labelOf(evalW03(factReject, factPass))],
    ["warning/missing_pass", "warning/missing_pass", "warning/missing_pass"],
  );

  // Same report parsed (activity, exact) + verified (receipt, exact) folds to verified without conflict!
  const sameParsed = reviewSubmittedEvent({
    atMs: T0 - MIN, head: H2, authorFamily: "gpt", reviewerFamily: "gpt", evidence: "parsed", reportTag: "dual",
  });
  const sameVerified = reviewSubmittedEvent({
    atMs: T0 - MIN, head: H2, authorFamily: "gpt", reviewerFamily: "gpt", evidence: "verified", reportTag: "dual",
  });
  assert.equal(sameParsed.event_id, sameVerified.event_id);
  assert.deepEqual(
    [labelOf(evalW03(sameParsed, sameVerified)), labelOf(evalW03(sameVerified, sameParsed))],
    ["critical/same_family", "critical/same_family"],
  );

  // P1-4: Exception must bind [project, repo, pr, mergedHead] even when head_oid is omitted; same-ms revocation wins across all receipt IDs.
  const exOmittedHeadOldDigest = externalSignalEvent({
    atMs: T0 - 5000,
    kind: "exception",
    repo: REPO,
    pr: PR_NUM,
    head: null,
    targetId: sha256(canonicalJson([SLUG, REPO, PR_NUM, H1])),
  });
  assert.equal(labelOf(evalW03(exOmittedHeadOldDigest)), "warning/missing_pass");

  const exactTarget = sha256(canonicalJson([SLUG, REPO, PR_NUM, H2]));
  assert.equal(
    labelOf(evalW03(externalSignalEvent({ atMs: T0 - 5000, kind: "exception", repo: REPO, pr: PR_NUM, head: H2, targetId: exactTarget }))),
    "exception",
  );
  for (let i = 0; i < 6; i++) {
    const yes = externalSignalEvent({ atMs: T0 + 10_000, kind: "exception", receiptId: hash(`ex-yes-${i}`), decision: "confirmed", targetId: exactTarget, repo: REPO, pr: PR_NUM, head: H2 });
    const no = externalSignalEvent({ atMs: T0 + 10_000, kind: "exception", receiptId: hash(`ex-no-${i}`), decision: "revoked", targetId: exactTarget, repo: REPO, pr: PR_NUM, head: H2 });
    assert.equal(labelOf(evalW03(no, yes)), "warning/missing_pass");
    assert.equal(labelOf(evalW03(yes, no)), "warning/missing_pass");
  }

  // P1-8: Revoking critical same-family receipt downgrades active card to warning, and 24h reminder fires as warning (not critical)!
  const downgrade = createRunner();
  const sameCrit = reviewSubmittedEvent({ atMs: T0 - MIN, head: H2, authorFamily: "gpt", reviewerFamily: "gpt", evidence: "verified", reportTag: "crit-1" });
  downgrade.step(0, { events: [prMergedEvent(T0, H2, "receipt"), sameCrit], last_pr_poll_at: T0 });
  downgrade.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
  downgrade.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  downgrade.step(5 * MIN);
  assert.equal(downgrade.step(5 * MIN + 30_000).cards[0].severity, "critical");

  const revokeCrit = externalSignalEvent({ atMs: T0 + 6 * MIN, kind: "correction", decision: "revoked", targetId: sameCrit.payload.receipt_id! });
  downgrade.step(6 * MIN, { events: [revokeCrit] });
  assert.equal(downgrade.step(6 * MIN + 30_000).cards[0].severity, "warning");
  downgrade.step(25 * HOUR);
  const dueAfter24h = downgrade.step(25 * HOUR + 30_000);
  assert.deepEqual([dueAfter24h.cards[0].severity, dueAfter24h.cards[0].channels, dueAfter24h.cards[0].due], ["warning", ["local", "inbox"], true]);
});

// ---- 3. W04 (Researcher & PM Thread Resolution — P1-4, P1-6, P1-9) ----------------------------

test("W04: 显式 researcher 优先于档位和复审链接、角色×档位×原因矩阵、同毫秒授权撤销优先与跨 episode 冷却保留", () => {
  // (A) 2-min grace supplement cancels candidate cleanly.
  const graceRunner = createRunner();
  graceRunner.step(0, {
    events: [resolvedEvent({ atMs: T0, threadId: "t-0100", role: "researcher", roleSource: "explicit", profile: "research-gpt", reason: "auto" })],
  });
  assert.equal(phaseOf(graceRunner.state.incidents, w04AlertKey(SLUG, "t-0100")), "candidate");
  const approval = externalSignalEvent({
    atMs: T0 + 90_000,
    kind: "resolve_approval",
    threadId: "t-0100",
    targetId: sha256(canonicalJson([SLUG, "t-0100"])),
  });
  assert.deepEqual(graceRunner.step(2 * MIN - 500, { events: [approval] }).alerts, []);
  assert.equal(phaseOf(graceRunner.state.incidents, w04AlertKey(SLUG, "t-0100")), "normal");

  // (B) Role x Profile x Review-link x Reason matrix from ThreadRecords (including P1-6 explicit researcher with reviewer-gpt / reviews URL).
  const baseThread = (id: string, overrides: Partial<ThreadRecord>): ThreadRecord => ({
    id,
    title: id,
    repo: "",
    origin: "",
    branch: "",
    base: "",
    status: "resolved",
    archived_at: iso(T0),
    resolved_reason: "auto",
    kind: "tab",
    role: "researcher",
    profile: "pm-gpt",
    cwd: "",
    thread_dir: "",
    directory: "",
    working_copy: null,
    launch: null,
    created: iso(T0 - HOUR),
    ...overrides,
  });

  const matrix = createRunner();
  matrix.step(0, {
    threads: [
      baseThread("t-0101", { role: "researcher", profile: "research-gpt", resolved_reason: "auto" }),
      baseThread("t-0102", { role: "researcher", profile: "pm-antigravity", resolved_reason: "merged" }),
      baseThread("t-0103", { role: "researcher", profile: "reviewer-gpt", resolved_reason: "auto" }), // P1-6!
      baseThread("t-0104", { role: "researcher", reviews: PR_URL, resolved_reason: "reviewed PR merged" }), // P1-6!
      baseThread("t-0105", { role: "researcher", profile: "research-claude", resolved_reason: "manual" }),
      baseThread("t-0106", { role: undefined, profile: "fable", resolved_reason: "auto" }),
      baseThread("t-0107", { role: undefined, profile: "pm-claude", resolved_reason: "manual" }),
      baseThread("t-0108", { role: "worker", profile: "research-gpt", resolved_reason: "merged" }),
      baseThread("t-0109", { role: "worker", profile: "fable", resolved_reason: "auto" }),
      baseThread("t-0110", { role: "worker", profile: "pm-gpt", resolved_reason: "auto" }),
      baseThread("t-0111", { role: "reviewer", profile: "pm-gpt", resolved_reason: "reviewed PR merged" }),
    ],
  });
  matrix.step(2 * MIN);
  const fired = matrix.step(2 * MIN + 30_000);
  const byThread = new Map(fired.alerts.map((a) => [a.thread_id, a.payload]));

  assert.equal(fired.alerts.length, 7);
  for (const id of ["t-0101", "t-0102", "t-0103", "t-0104"]) {
    assert.deepEqual([byThread.get(id)?.severity, byThread.get(id)?.channels], ["critical", ["local", "lark"]], id);
  }
  assert.deepEqual([byThread.get("t-0105")?.severity, byThread.get("t-0105")?.channels], ["warning", ["local", "inbox"]]);
  for (const id of ["t-0106", "t-0107"]) {
    assert.deepEqual([byThread.get(id)?.severity, byThread.get(id)?.channels], ["info", ["local"]], id);
  }
  for (const excluded of ["t-0108", "t-0109", "t-0110", "t-0111"]) {
    assert.equal(byThread.has(excluded), false, excluded);
  }

  // (C) P1-4: Same-ms confirmed + revoked resolve_approval across 6 receipt ID pairs always prefers revocation.
  const target401 = sha256(canonicalJson([SLUG, "t-0401"]));
  for (let i = 0; i < 6; i++) {
    const tieRunner = createRunner();
    const yes = externalSignalEvent({ atMs: T0 + 60_000, kind: "resolve_approval", receiptId: hash(`app-yes-${i}`), decision: "confirmed", threadId: "t-0401", targetId: target401 });
    const no = externalSignalEvent({ atMs: T0 + 60_000, kind: "resolve_approval", receiptId: hash(`app-no-${i}`), decision: "revoked", threadId: "t-0401", targetId: target401 });
    tieRunner.step(0, { threads: [baseThread("t-0401", {})] });
    tieRunner.step(90_000, { events: [no, yes] });
    tieRunner.step(2 * MIN);
    assert.equal(tieRunner.step(2 * MIN + 30_000).w04.findings.length, 1, `tie ${i}`);
  }

  // (D) P1-9: Recurrence after 120s opens episode 2, while preserving 24h critical cooldown (due === false).
  const recur = createRunner();
  recur.step(0, { threads: [baseThread("t-0402", {})] });
  recur.step(2 * MIN);
  const firstOpen = recur.step(2 * MIN + 30_000);
  assert.deepEqual([firstOpen.alerts[0].payload.episode, firstOpen.cards[0].due], [1, true]);
  const app402 = externalSignalEvent({ atMs: T0 + 170_000, kind: "resolve_approval", decision: "confirmed", threadId: "t-0402", targetId: sha256(canonicalJson([SLUG, "t-0402"])) });
  recur.step(3 * MIN, { events: [app402] });
  assert.equal(recur.step(3 * MIN + 30_000).alerts[0].payload.transition, "recover");
  const rev402 = externalSignalEvent({ atMs: T0 + 235_000, kind: "resolve_approval", decision: "revoked", threadId: "t-0402", targetId: sha256(canonicalJson([SLUG, "t-0402"])) });
  recur.step(4 * MIN, { events: [rev402] });
  const secondOpen = recur.step(4 * MIN + 30_000);
  assert.deepEqual([secondOpen.alerts[0].payload.episode, secondOpen.cards[0].due], [2, false]);
  assert.equal(W04_COOLDOWN_MS, 24 * HOUR);
});

// ---- 4. W06 (Thread Restart Oscillation — P1-7, P1-8, P2-11) ----------------------------------

test("W06: 同线程前后镜像区分评论/状态+评论/真实新 H/新报告推进、按具体 launch 排除 replay、跨轮记忆 planned_handoffs 与新 H 降级卡片", () => {
  const tid = "t-0200";
  const lid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

  const threadView = (seq: number, state: "OPEN" | "CLOSED" | "MERGED", comments: number, head = H1): ThreadRecord => ({
    id: tid,
    title: tid,
    repo: "",
    origin: "",
    branch: "",
    base: "",
    status: "open",
    kind: "worktree",
    role: "worker",
    profile: "worker-l1-gpt",
    pr: PR_URL,
    pr_sequence: seq,
    pr_state: state,
    pr_summary: {
      state,
      review_decision: "",
      failing_checks: [],
      comment_count: comments,
      commenters: comments ? ["someone"] : [],
      activity: comments ? { someone: comments } : {},
      head_oid: head,
    },
    cwd: "",
    thread_dir: "",
    directory: "",
    working_copy: null,
    launch: null,
    created: iso(T0 - HOUR),
  });

  const fiveRestarts = [1, 2, 3, 4, 5].map((i) =>
    restartedEvent({
      atMs: T0 + i * MIN,
      threadId: tid,
      launchId: lid(i),
      previousLaunch: lid(i - 1),
      fromProfile: i === 2 ? "worker-l0-gpt" : i >= 3 ? "worker-l1-claude" : "worker-l0-gpt",
      toProfile: i >= 2 ? "worker-l1-claude" : "worker-l0-gpt",
      reason: i === 2 ? "profile" : "unknown",
    }),
  );

  // (A) Same thread & same PR across before/after mirrors (P1-7 & P3 note):
  //     1) Comment-only (metadata) -> progressed: false -> critical;
  //     2) State + comment change (OPEN -> CLOSED + comment => change: "multiple" with SAME H1) -> progressed: false -> critical;
  //     3) Real H move (H1 -> H2) -> progressed: true -> warning;
  //     4) New report.captured -> progressed: true -> warning.
  for (const [label, endThread, extraEvents, wantProgressed, wantSeverity] of [
    ["comment only", threadView(2, "OPEN", 2, H1), [], false, "critical"],
    ["state + comment (multiple, same H)", threadView(2, "CLOSED", 3, H1), [], false, "critical"],
    ["real new H move", threadView(2, "OPEN", 0, H2), [], true, "warning"],
    [
      "new report version",
      threadView(2, "OPEN", 1, H1),
      [
        makeEvent<"report.captured">({
          ...baseFields(T0 + 3 * MIN + 30_000),
          event: "report.captured",
          thread_id: tid,
          source: "activity",
          payload: { report_hash: hash("report-v2"), parse: "not_review" },
        }),
      ],
      true,
      "warning",
    ],
  ] as const) {
    const r = createRunner();
    r.step(0, { threads: [threadView(1, "OPEN", 0, H1)] });
    r.step(5 * MIN, { threads: [endThread], events: [...fiveRestarts, ...extraEvents] });
    const out = r.step(5 * MIN + 30_000);
    assert.deepEqual(
      [out.w06.findings[0].count_30m, out.w06.findings[0].progressed, out.w06.findings[0].severity, out.alerts[0].payload.severity],
      [5, wantProgressed, wantSeverity, wantSeverity],
      label,
    );
    assert.deepEqual(out.w06.findings[0].profile_chain, ["worker-l0-gpt", "worker-l1-claude"]);
    assert.equal(out.w06.findings[0].model_attributed, false);
    assert.equal(out.w06.findings[0].blamed_model, null);
  }

  // (B) Launch-scoped replay signal excludes ONLY that launch_id, not the entire thread (P1-7).
  const oneReplay = externalSignalEvent({
    atMs: T0 + MIN,
    kind: "replay",
    threadId: tid,
    launchId: lid(1),
    targetId: sha256(lid(1)),
  });
  const rReplay = createRunner();
  rReplay.step(5 * MIN, { events: [...fiveRestarts, oneReplay] });
  const replayOut = rReplay.step(5 * MIN + 30_000);
  assert.deepEqual(
    [replayOut.w06.findings[0].count_30m, replayOut.w06.findings[0].severity],
    [4, "warning"],
  );

  // (C) P2-11: planned_handoffs passed on tick 1 is persisted in sliding window even when omitted on ticks 2 & 3.
  const rPlanned = createRunner();
  rPlanned.step(5 * MIN, { events: fiveRestarts, planned_handoffs: [lid(1)] });
  rPlanned.step(5 * MIN + 30_000);
  const afterOmittedPlanned = rPlanned.step(6 * MIN);
  assert.deepEqual([afterOmittedPlanned.w06.findings[0].count_30m, afterOmittedPlanned.w06.findings[0].severity], [4, "warning"]);

  // (D) P1-8: Critical W06 card downgrades to warning immediately after thread pushes a new H, and recovers after 30m window expires.
  const rDowngrade = createRunner();
  rDowngrade.step(0, { threads: [threadView(1, "OPEN", 0, H1)] });
  rDowngrade.step(5 * MIN, { events: fiveRestarts });
  assert.equal(rDowngrade.step(5 * MIN + 30_000).cards[0].severity, "critical");
  rDowngrade.step(6 * MIN, { threads: [threadView(2, "OPEN", 0, H2)] });
  const downgraded = rDowngrade.step(6 * MIN + 30_000);
  assert.deepEqual([downgraded.w06.findings[0].progressed, downgraded.cards[0].severity, downgraded.alerts.length], [true, "warning", 0]);

  rDowngrade.step(36 * MIN);
  const rec = rDowngrade.step(36 * MIN + 30_000);
  assert.deepEqual([rec.alerts[0].payload.transition, rec.alerts[0].payload.episode], ["recover", 1]);
  assert.equal(W06_COOLDOWN_MS, 30 * MIN);
});

// ---- 5. Bounded State Capacity Protection (P2-12) & T3 End-to-End Integration ------------------

test("容量预算保护（§3.1 32 MiB）：注入 45,000 条合成报告版本并推进 91 天，序列化状态体积远低于预算上限", () => {
  const budget = 32 * 1024 * 1024;
  const events: TelemetryEvent[] = Array.from({ length: 45_000 }, (_, i) => {
    const ts = new Date(T0 - MIN * i).toISOString();
    return finish({
      schema_version: 1,
      project: SLUG,
      event: "report.captured",
      ts,
      observed_at: ts,
      time_quality: "source",
      policy_version: null,
      thread_id: `t-${10000 + Math.floor(i / 10)}`,
      launch_id: null,
      role: "worker",
      role_source: "explicit",
      profile: "worker-gpt",
      provider: "codex",
      model: "gpt-6.1-terra",
      family: "gpt",
      repo: null,
      issue: null,
      pr: null,
      head_oid: null,
      round: null,
      task_type: null,
      duration_ms: null,
      outcome: "ok",
      source: "activity",
      backfilled: false,
      quality: "exact",
      missing: [],
      payload: { report_hash: sha256(`synthetic-report-${i}`), parse: "not_review" },
    });
  });

  const initial = evaluateRules(undefined, { project: SLUG, events, seed_baseline: true }, T0);
  const initialWire = serializeRulesState(initial.state);
  assert.ok(Buffer.byteLength(initialWire) < 4 * 1024 * 1024, `initial state ${Buffer.byteLength(initialWire)} must stay far below 32 MiB`);
  assert.deepEqual(deserializeRulesState(initialWire, SLUG), initial.state);

  const later = evaluateRules(initial.state, { project: SLUG }, T0 + 91 * DAY);
  const laterWire = serializeRulesState(later.state);
  assert.equal(later.state.events.length, 0);
  assert.ok(Buffer.byteLength(laterWire) < 16 * 1024 && Buffer.byteLength(laterWire) < budget);
  assert.deepEqual(deserializeRulesState(laterWire, SLUG), later.state);
});

test("R2 回归（W03 & P2-1）：显式 round 归组优先、缺时间/时间倒挂/同刻无 H 去摘要序、失败轮询水位记忆与改绑解绑、同 H 双来源合并归并", () => {
  const evalW03 = (...events: TelemetryEvent[]) => {
    const runner = createRunner();
    runner.step(0, { events: [prMergedEvent(T0, H2, "receipt")] });
    runner.step(2 * MIN, { events, last_pr_poll_at: T0 + 2 * MIN });
    runner.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
    runner.step(5 * MIN);
    return runner.step(5 * MIN + 30_000);
  };
  const labelOf = (res: ReturnType<typeof evalW03>) =>
    res.w03.cleared.length
      ? "cleared"
      : res.w03.exceptions.length
        ? "exception"
        : `${res.w03.findings[0].severity}/${res.w03.findings[0].reason}`;

  const r1Good = reviewSubmittedEvent({ atMs: T0 - 10_000, head: H2, round: 1, evidence: "verified", reportTag: "r1-good" });

  // (1) P2-1: Same-PR same-H ticker author discovery + verified merge receipt adopt verified source time instead of conflicting.
  const authorMergedThread = (url = PR_URL, state: "OPEN" | "MERGED" = "MERGED", seq = 1, head = H2): ThreadRecord => ({
    id: "t-0527",
    title: "author",
    repo: "",
    origin: "",
    branch: "",
    base: "",
    status: "open",
    kind: "worktree",
    role: "worker",
    profile: "worker-l0-gpt",
    pr: url,
    pr_sequence: seq,
    pr_state: state,
    pr_summary: {
      state,
      review_decision: "",
      failing_checks: [],
      comment_count: 0,
      commenters: [],
      activity: {},
      head_oid: head,
    },
    cwd: "",
    thread_dir: "",
    directory: "",
    working_copy: null,
    launch: null,
    created: iso(T0 - HOUR),
  });

  const bothSameTick = createRunner();
  bothSameTick.step(0, { threads: [authorMergedThread()], events: [prMergedEvent(T0, H2, "receipt"), r1Good] });
  bothSameTick.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
  bothSameTick.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  bothSameTick.step(5 * MIN);
  assert.equal(labelOf(bothSameTick.step(5 * MIN + 30_000)), "cleared");

  const receiptAfterTicker = createRunner();
  receiptAfterTicker.step(0, { threads: [authorMergedThread()] });
  receiptAfterTicker.step(30_000, { events: [prMergedEvent(T0, H2, "receipt"), r1Good] });
  receiptAfterTicker.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
  receiptAfterTicker.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  receiptAfterTicker.step(5 * MIN);
  assert.equal(labelOf(receiptAfterTicker.step(5 * MIN + 30_000)), "cleared");

  // Genuine H divergence between ticker author (H1) and merge receipt (H2) still marks conflict -> unknown_head!
  const mismatchHead = createRunner();
  mismatchHead.step(0, { threads: [authorMergedThread(PR_URL, "MERGED", 1, H1)], events: [prMergedEvent(T0, H2, "receipt"), r1Good] });
  mismatchHead.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
  mismatchHead.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  mismatchHead.step(5 * MIN);
  assert.equal(labelOf(mismatchHead.step(5 * MIN + 30_000)), "warning/unknown_head");

  // (2) P1-1: Explicit round grouping first — untimed R2 block, inverted-timestamp R2, tied weak R2, same-round multi-version, and tied unbound report.captured.
  const r2UntimedReject = reviewSubmittedEvent({
    atMs: T0 - 1000,
    observedMs: T0 - 1000,
    head: H2,
    round: 2,
    verdict: "reject",
    blocking: 1,
    unknownTime: true,
    reportTag: "r2-untimed-block",
  });
  assert.equal(labelOf(evalW03(r2UntimedReject, r1Good)), "warning/missing_pass");
  assert.equal(labelOf(evalW03(r1Good, r2UntimedReject)), "warning/missing_pass");

  const r2EarlierReject = reviewSubmittedEvent({
    atMs: T0 - 20_000,
    head: H2,
    round: 2,
    verdict: "reject",
    blocking: 1,
    reportTag: "r2-earlier-ts-reject",
  });
  assert.equal(labelOf(evalW03(r1Good, r2EarlierReject)), "warning/missing_pass");

  const r1LaterReject = reviewSubmittedEvent({
    atMs: T0 - 10_000,
    head: H2,
    round: 1,
    verdict: "reject",
    blocking: 1,
    reportTag: "r1-later-reject",
  });
  const r2InvertedPass = reviewSubmittedEvent({
    atMs: T0 - 20_000,
    head: H2,
    round: 2,
    verdict: "pass",
    blocking: 0,
    reportTag: "r2-inverted-pass",
  });
  assert.equal(labelOf(evalW03(r1LaterReject, r2InvertedPass)), "warning/missing_pass");

  for (let i = 0; i < 16; i++) {
    const r2TiedParsed = reviewSubmittedEvent({
      atMs: T0 - 10_000,
      head: H2,
      round: 2,
      evidence: "parsed",
      reportTag: `r2-weak-${i}`,
    });
    assert.equal(labelOf(evalW03(r1Good, r2TiedParsed)), "warning/missing_pass", `tied R2 parsed ${i}`);

    const r1TiedParsedSameRound = reviewSubmittedEvent({
      atMs: T0 - 10_000,
      head: H2,
      round: 1,
      evidence: "parsed",
      reportTag: `r1-same-round-weak-${i}`,
    });
    assert.equal(labelOf(evalW03(r1Good, r1TiedParsedSameRound)), "warning/missing_pass", `same-round tied weak ${i}`);
  }

  for (let i = 0; i < 24; i++) {
    const unboundSameMs = makeEvent<"report.captured">({
      ...baseFields(T0 - 10_000),
      event: "report.captured",
      thread_id: "t-0529",
      role: "reviewer",
      role_source: "explicit",
      repo: REPO,
      pr: PR_NUM,
      head_oid: null,
      source: "activity",
      quality: "partial",
      payload: { report_hash: hash(`unbound-withdraw-${i}`), parse: "insufficient" },
    });
    assert.equal(labelOf(evalW03(r1Good, unboundSameMs)), "warning/missing_pass", `same-ms unbound ${i}`);
  }

  // (3) P1-2: Failed poll watermark re-read without failure flag must not retroactively count; open thread rebinding removes old target association.
  const sameFam = reviewSubmittedEvent({
    atMs: T0 - 5000,
    head: H2,
    authorFamily: "gpt",
    reviewerFamily: "gpt",
    evidence: "verified",
    reportTag: "same-poll",
  });
  const replayFailedStamp = createRunner();
  replayFailedStamp.step(0, { events: [prMergedEvent(T0, H2, "receipt"), sameFam] });
  replayFailedStamp.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN, pr_poll_failed: true });
  replayFailedStamp.step(2 * MIN + 30_000, { last_pr_poll_at: T0 + 2 * MIN }); // Same failed watermark seen again!
  replayFailedStamp.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  replayFailedStamp.step(5 * MIN);
  const afterReplayFailed = replayFailedStamp.step(5 * MIN + 30_000);
  assert.deepEqual(
    [afterReplayFailed.w03.findings[0].polls, afterReplayFailed.w03.findings[0].grace, afterReplayFailed.alerts.length],
    [1, true, 0],
  );

  const reboundRunner = createRunner();
  reboundRunner.step(0, { threads: [authorMergedThread(PR_URL, "MERGED", 1, H2)] });
  const movedToOtherPr = authorMergedThread(`${PR_URL}0`, "OPEN", 2, H2);
  reboundRunner.step(2 * MIN, { threads: [movedToOtherPr], last_pr_poll_at: T0 + 2 * MIN });
  reboundRunner.step(4 * MIN, { threads: [movedToOtherPr], last_pr_poll_at: T0 + 4 * MIN });
  reboundRunner.step(5 * MIN);
  const at330 = reboundRunner.step(5 * MIN + 30_000);
  assert.equal(at330.w03.findings[0].polls, 0, "rebound thread no longer polls old PR");
  reboundRunner.step(10 * MIN);
  const at630 = reboundRunner.step(10 * MIN + 30_000);
  assert.equal(at630.w03.findings[0].reason, "poll_timeout_evidence_missing");
});

test("R2 回归（保留裁剪 & W06）：保护有效授权不因无关报告蒸发、零额度与 32 MiB 字节裁剪、>14 天迟到撤销生效、同毫秒多报告跨重载全等", () => {
  const tid = "t-0701";
  const target = sha256(canonicalJson([SLUG, tid]));
  const approval = externalSignalEvent({
    atMs: T0 - MIN,
    kind: "resolve_approval",
    receiptId: hash("r2-approved"),
    decision: "confirmed",
    threadId: tid,
    targetId: target,
  });
  const resolved = resolvedEvent({
    atMs: T0,
    threadId: tid,
    role: "researcher",
    roleSource: "explicit",
    profile: "pm-gpt",
    reason: "auto",
  });

  // (1) P1-3a: 7,999 distinct unrelated PR report.captured events must never evict valid W04 approval or trigger false critical alerts.
  const unrelatedCaptures = Array.from({ length: 7999 }, (_, i) =>
    makeEvent<"report.captured">({
      ...baseFields(T0 + 1000 * (i + 1)),
      event: "report.captured",
      thread_id: `t-${20000 + i}`,
      role: "reviewer",
      role_source: "explicit",
      repo: REPO,
      pr: 2000 + i,
      source: "activity",
      quality: "partial",
      payload: { report_hash: hash(`unrelated-cap-${i}`), parse: "insufficient" },
    }),
  );

  const initialApproved = evaluateRules(undefined, { project: SLUG, events: [approval, resolved] }, T0);
  const flooded = evaluateRules(initialApproved.state, { project: SLUG, events: unrelatedCaptures }, T0 + 8_100_000);
  assert.equal(flooded.state.events.length, 8000);
  assert.equal(flooded.state.events.some((e) => e.event === "external.signal" && e.payload.receipt_id === approval.payload.receipt_id), true);
  const reloadedFlooded = deserializeRulesState(serializeRulesState(flooded.state), SLUG);
  const check1 = evaluateRules(reloadedFlooded, { project: SLUG }, T0 + 8_130_000);
  const check2 = evaluateRules(check1.state, { project: SLUG }, T0 + 8_160_000);
  assert.deepEqual(check2.alerts, []);

  // (2) P1-3b: Zero remaining budget (`budget === 0`) on an active incident PR never exceeds 8,000 events (`slice(-0)` regression).
  const samePrDistinctThreadCaptures = Array.from({ length: 8005 }, (_, i) =>
    makeEvent<"report.captured">({
      ...baseFields(T0 + 100 * (i + 1)),
      event: "report.captured",
      thread_id: `t-${30000 + i}`,
      role: "reviewer",
      role_source: "explicit",
      repo: REPO,
      pr: PR_NUM,
      source: "activity",
      quality: "partial",
      payload: { report_hash: hash(`incident-cap-${i}`), parse: "insufficient" },
    }),
  );
  const packed = evaluateRules(
    undefined,
    { project: SLUG, events: [prMergedEvent(T0, H2, "receipt"), ...samePrDistinctThreadCaptures] },
    T0 + 900_000,
  );
  assert.equal(packed.state.events.length, 8000);

  // (3) P1-3c: Actual 32 MiB byte-budget enforcement (< 8,000 events whose valid serialized bytes exceed 24 MiB soft ceiling).
  const fatRuleIds = Array.from({ length: 24 }, (_, k) => `R-${String(k).padStart(2, "0")}-${"x".repeat(90)}`);
  const fatRepo = `${"a".repeat(98)}/${"b".repeat(98)}`;
  const fatProfile = `reviewer-${"p".repeat(86)}`;
  const fatModel = `claude-${"m".repeat(120)}`;
  const fatReviews = Array.from({ length: 7200 }, (_, i) =>
    makeEvent<"review.submitted">({
      ...baseFields(T0 + 1000 * (i + 1)),
      event: "review.submitted",
      policy_version: hash(`pol-${i}`),
      thread_id: `t-${40000 + i}`,
      launch_id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      role: "reviewer",
      role_source: "explicit",
      profile: fatProfile,
      provider: "claude",
      model: fatModel,
      family: "claude",
      repo: fatRepo,
      pr: 40000 + i,
      head_oid: H1,
      round: 1,
      task_type: "feature",
      duration_ms: 123456,
      outcome: "pass",
      source: "activity",
      quality: "exact",
      payload: {
        report_hash: hash(`fat-rev-${i}`),
        author_thread: "t-0527",
        author_family: "gpt",
        cross_family: true,
        verdict: "pass",
        score_pct: 95,
        p0: 0,
        p1: 0,
        p2: 0,
        p3: 0,
        attributed_p1: 0,
        blocking_p01: 0,
        rule_ids: fatRuleIds,
        evidence: "parsed",
        receipt_id: null,
      },
    }),
  );
  const fatLoaded = evaluateRules(initialApproved.state, { project: SLUG, events: fatReviews }, T0 + 8_000_000);
  const fatWire = serializeRulesState(fatLoaded.state);
  assert.ok(fatLoaded.state.events.length < 7200, "byte-budget guard must trim oversized <8000 event batch");
  assert.ok(Buffer.byteLength(fatWire) < STATE_BYTE_BUDGET, `serialized state ${Buffer.byteLength(fatWire)} must stay under 32 MiB`);
  const fatAfterReload = evaluateRules(deserializeRulesState(fatWire, SLUG), { project: SLUG }, T0 + 8_030_000);
  const fatAfterGrace = evaluateRules(fatAfterReload.state, { project: SLUG }, T0 + 8_060_000);
  assert.deepEqual(fatAfterGrace.alerts, [], "protected approval must survive byte-budget trimming without false W04 alert");

  // (4) P1-3d: > 14-day inactive items must never be rewritten into permanent seed_baseline — day-15 revocations still fire!
  const lateW04 = createRunner();
  const resRecord: ThreadRecord = {
    id: "t-0702",
    title: "pm",
    repo: "",
    origin: "",
    branch: "",
    base: "",
    status: "resolved",
    archived_at: iso(T0),
    resolved_reason: "auto",
    kind: "tab",
    role: "researcher",
    profile: "pm-gpt",
    cwd: "",
    thread_dir: "",
    directory: "",
    working_copy: null,
    launch: null,
    created: iso(T0 - HOUR),
  };
  const app702 = externalSignalEvent({
    atMs: T0 + 170_000,
    kind: "resolve_approval",
    receiptId: hash("app-702"),
    decision: "confirmed",
    threadId: "t-0702",
    targetId: sha256(canonicalJson([SLUG, "t-0702"])),
  });
  const rev702 = externalSignalEvent({
    atMs: T0 + 15 * DAY + 15_000,
    kind: "correction",
    receiptId: hash("rev-702"),
    decision: "revoked",
    targetId: app702.payload.receipt_id,
  });
  lateW04.step(0, { threads: [resRecord] });
  lateW04.step(2 * MIN);
  assert.equal(lateW04.step(2 * MIN + 30_000).alerts[0].payload.episode, 1);
  lateW04.step(3 * MIN, { events: [app702] });
  assert.equal(lateW04.step(3 * MIN + 30_000).alerts[0].payload.transition, "recover");
  lateW04.step(15 * DAY, { threads: [resRecord] });
  lateW04.step(15 * DAY + 30_000, { threads: [resRecord], events: [rev702] });
  const day15Reopen = lateW04.step(15 * DAY + 60_000, { threads: [resRecord] });
  assert.deepEqual(
    [day15Reopen.w04.findings[0].severity, day15Reopen.alerts[0].payload.episode],
    ["critical", 2],
  );

  const lateW03 = createRunner();
  const earlyPass = reviewSubmittedEvent({ atMs: T0 - 30_000, head: H2, evidence: "verified", reportTag: "day0-pass" });
  const revokeEarlyPass = externalSignalEvent({
    atMs: T0 + 15 * DAY + 1000,
    kind: "correction",
    receiptId: hash("rev-day0-pass"),
    decision: "revoked",
    targetId: earlyPass.payload.receipt_id!,
  });
  lateW03.step(0, { events: [prMergedEvent(T0, H2, "receipt"), earlyPass] });
  lateW03.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
  lateW03.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  assert.equal(lateW03.step(5 * MIN + 30_000).w03.cleared.length, 1);
  lateW03.step(15 * DAY);
  lateW03.step(15 * DAY + 30_000, { events: [revokeEarlyPass] });
  const day15W03 = lateW03.step(15 * DAY + 60_000);
  assert.deepEqual(
    [day15W03.w03.findings[0].severity, day15W03.w03.findings[0].reason, day15W03.alerts[0].payload.episode],
    ["warning", "missing_pass", 1],
  );

  // (5) P1-4: Same-millisecond multiple report.captured versions retain identical sorted tie-set across 7,201s pruning & reload.
  const w06Tid = "t-0703";
  const sameMsReports = [0, 1, 2].map((i) =>
    makeEvent<"report.captured">({
      ...baseFields(T0),
      event: "report.captured",
      thread_id: w06Tid,
      source: "activity",
      payload: { report_hash: sha256(`v${i}`), parse: "not_review" },
    }),
  );
  const seededReports = evaluateRules(undefined, { project: SLUG, events: sameMsReports }, T0).state;
  const prunedLive = evaluateRules(seededReports, { project: SLUG }, T0 + 7_201_000).state;
  const prunedReloaded = evaluateRules(
    deserializeRulesState(serializeRulesState(seededReports), SLUG),
    { project: SLUG },
    T0 + 7_201_000,
  ).state;
  assert.deepEqual(prunedLive, prunedReloaded);
  assert.deepEqual(
    Object.keys(prunedLive.thread_progress[w06Tid].reports),
    Object.keys(prunedReloaded.thread_progress[w06Tid].reports),
  );
  assert.equal(Object.keys(prunedLive.thread_progress[w06Tid].reports).length, 3);

  const lid = (n: number) => `00000000-0000-4000-8000-${String(900 + n).padStart(12, "0")}`;
  const bursts = [1, 2, 3, 4, 5].map((i) =>
    restartedEvent({
      atMs: T0 + 7_201_000 + i * MIN,
      threadId: w06Tid,
      launchId: lid(i),
      previousLaunch: lid(i - 1),
    }),
  );
  for (const repeatHash of Object.keys(prunedLive.thread_progress[w06Tid].reports)) {
    const snap: RulesSnapshot = {
      project: SLUG,
      threads: [
        {
          id: w06Tid,
          title: w06Tid,
          repo: "",
          origin: "",
          branch: "",
          base: "",
          status: "open",
          kind: "worktree",
          role: "worker",
          profile: "worker-l0-gpt",
          report_hash: repeatHash,
          last_report_change: iso(T0 + 7_599_000),
          cwd: "",
          thread_dir: "",
          directory: "",
          working_copy: null,
          launch: null,
          created: iso(T0 - HOUR),
        },
      ],
      events: bursts,
    };
    const liveOut = evaluateRules(prunedLive, snap, T0 + 7_600_000);
    const reloadOut = evaluateRules(prunedReloaded, snap, T0 + 7_600_000);
    assert.deepEqual(
      [liveOut.w06.findings[0].severity, reloadOut.w06.findings[0].severity],
      ["critical", "critical"],
    );
  }
});

test("R3 回归（W03 同刻待核保留、跨路径轮询水位与 H/回执绑定失效）：空扫描/重载/反序不误放行、迟到 pr.observed 与异 PR 快照不补票、换 H 作废旧例外且撤销合并回执退回 unknown_time", () => {
  const labelOf = (res: ReturnType<typeof evaluateRules>) =>
    res.w03.cleared.length
      ? "cleared"
      : res.w03.exceptions.length
        ? "exception"
        : `${res.w03.findings[0].severity}/${res.w03.findings[0].reason}`;

  // (1) R3 P1-1: Same-reviewer, same-PR, same-H, same-round, same-ms verified pass + pending report.captured
  //     must stay warning/missing_pass across subsequent empty scan, checkpoint reload, and reverse input order (both E01 & E04 reviewEvents).
  const authorThread: ThreadRecord = {
    id: "t-0527",
    title: "author",
    repo: "",
    origin: "",
    branch: "",
    base: "",
    status: "open",
    kind: "worktree",
    role: "worker",
    profile: "worker-l0-gpt",
    agent_settings: { agent: "codex", model: "gpt-6.1-terra" } as ThreadRecord["agent_settings"],
    pr: PR_URL,
    pr_sequence: 1,
    pr_state: "MERGED",
    pr_summary: {
      state: "MERGED",
      review_decision: "",
      failing_checks: [],
      comment_count: 0,
      commenters: [],
      activity: {},
      head_oid: H2,
    },
    cwd: "",
    thread_dir: "",
    directory: "",
    working_copy: null,
    launch: null,
    created: iso(T0 - HOUR),
  };
  const reviewerThread: ThreadRecord = {
    id: "t-0529",
    title: "reviewer",
    repo: "",
    origin: "",
    branch: "",
    base: "",
    status: "open",
    kind: "worktree",
    role: "reviewer",
    profile: "reviewer-claude",
    agent_settings: { agent: "claude", model: "claude-opus-5-5" } as ThreadRecord["agent_settings"],
    reviews: PR_URL,
    cwd: "",
    thread_dir: "",
    directory: "",
    working_copy: null,
    launch: null,
    created: iso(T0 - HOUR),
  };

  const mdReport = (heading: string) =>
    `Reviewed-PR: ${PR_URL}\n\n## Report\n\n### 独立复审 R1：${heading}\n\n| 锚点 | SHA |\n|---|---|\n| H | \`${H2}\` |\n`;
  const parsedPair = reviewEvents(
    reviewerThread,
    { thread: "t-0529", hash: sha256(mdReport("放行")), at: iso(T0 - 10_000), text: mdReport("放行") },
    { project: SLUG, threads: [authorThread, reviewerThread], observedAt: iso(T0 + 4 * MIN) },
  );
  const parsedCap = parsedPair.find((e): e is TelemetryEvent<"report.captured"> => e.event === "report.captured")!;
  const verifiedForParsed = reviewSubmittedEvent({
    atMs: T0 - 10_000,
    head: H2,
    round: 1,
    evidence: "verified",
  });
  const matchedVerified = makeEvent<"review.submitted">({
    ...verifiedForParsed,
    payload: { ...verifiedForParsed.payload, report_hash: parsedCap.payload.report_hash },
  });

  for (let i = 0; i < 24; i++) {
    const pendingCap = reviewEvents(
      reviewerThread,
      { thread: "t-0529", hash: sha256(mdReport(`证据待核 ${i}`)), at: iso(T0 - 10_000), text: mdReport(`证据待核 ${i}`) },
      { project: SLUG, threads: [authorThread, reviewerThread], observedAt: iso(T0 + 4 * MIN) },
    ).find((e): e is TelemetryEvent<"report.captured"> => e.event === "report.captured")!;
    assert.equal(pendingCap.payload.parse, "insufficient");
    assert.equal(pendingCap.head_oid, H2);
    assert.equal(pendingCap.round, 1);

    for (const batch of [
      [...parsedPair, matchedVerified, pendingCap],
      [pendingCap, matchedVerified, ...[...parsedPair].reverse()],
    ]) {
      const r = createRunner();
      r.step(0, { events: [prMergedEvent(T0, H2, "receipt")] });
      r.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
      r.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
      const at300 = r.step(5 * MIN, { events: batch });
      assert.equal(labelOf(at300), "warning/missing_pass");
      // Empty scan on continuous state AND after checkpoint reload must both stay warning/missing_pass!
      const at330 = r.step(5 * MIN + 30_000);
      assert.equal(labelOf(at330), "warning/missing_pass");
      r.restart();
      const at360 = r.step(6 * MIN);
      assert.equal(labelOf(at360), "warning/missing_pass");
    }
  }

  // (2) R3 P1-2: Late pr.observed carrying a failed poll timestamp must not count; unrelated-PR thread snapshot counts 0 polls on PR_NUM.
  const sameFam = reviewSubmittedEvent({
    atMs: T0 - 5000,
    head: H2,
    authorFamily: "gpt",
    reviewerFamily: "gpt",
    evidence: "verified",
    reportTag: "r3-same",
  });
  const lateFailedObs = makeEvent<"pr.observed">({
    ...baseFields(T0 + 2 * MIN),
    event: "pr.observed",
    time_quality: "observed",
    thread_id: "t-0527",
    role: "worker",
    role_source: "explicit",
    repo: REPO,
    pr: PR_NUM,
    head_oid: H2,
    source: "ticker",
    payload: { state: "MERGED", sequence: 3, change: "metadata", evidence: "author" },
  });
  const mixedPoll = createRunner();
  mixedPoll.step(0, { events: [prMergedEvent(T0, H2, "receipt"), sameFam] });
  mixedPoll.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN, pr_poll_failed: true });
  mixedPoll.step(2 * MIN + 30_000, { events: [lateFailedObs] }); // Event input path without last_pr_poll_at!
  mixedPoll.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  mixedPoll.step(5 * MIN);
  const mixedOut = mixedPoll.step(5 * MIN + 30_000);
  assert.deepEqual([mixedOut.w03.findings[0].polls, mixedOut.w03.findings[0].grace, mixedOut.alerts.length], [1, true, 0]);

  const otherPrThread: ThreadRecord = { ...authorThread, pr: `${PR_URL}0`, pr_state: "OPEN", pr_summary: { ...authorThread.pr_summary!, state: "OPEN" } };
  const unrelatedOnly = createRunner();
  unrelatedOnly.step(0, { threads: [otherPrThread], events: [prMergedEvent(T0, H2, "receipt"), sameFam] });
  unrelatedOnly.step(2 * MIN, { threads: [otherPrThread], last_pr_poll_at: T0 + 2 * MIN });
  unrelatedOnly.step(4 * MIN, { threads: [otherPrThread], last_pr_poll_at: T0 + 4 * MIN });
  unrelatedOnly.step(5 * MIN);
  const unrelatedAt330 = unrelatedOnly.step(5 * MIN + 30_000);
  assert.deepEqual([unrelatedAt330.w03.findings[0].polls, unrelatedAt330.w03.findings[0].grace], [0, true]);
  unrelatedOnly.step(10 * MIN);
  assert.equal(unrelatedOnly.step(10 * MIN + 30_000).w03.findings[0].reason, "poll_timeout_evidence_missing");

  // (3) R3 P1-3: Cached exception & source_merge_ts strictly bind merged H and issuing receipt_id.
  const exOldH1 = externalSignalEvent({
    atMs: T0 - 5000,
    kind: "exception",
    receiptId: hash("ex-old-h1"),
    decision: "confirmed",
    repo: REPO,
    pr: PR_NUM,
    head: H1,
    targetId: sha256(canonicalJson([SLUG, REPO, PR_NUM, H1])),
  });
  const mergeProofH2 = makeEvent<"external.signal">({
    ...externalSignalEvent({
      atMs: T0,
      kind: "merge",
      receiptId: hash("merge-proof-h2"),
      decision: "confirmed",
      repo: REPO,
      pr: PR_NUM,
      head: H2,
      targetId: sha256(canonicalJson([SLUG, REPO, PR_NUM, H2])),
    }),
    observed_at: iso(T0 + 30_000),
    payload: {
      kind: "merge",
      receipt_id: hash("merge-proof-h2"),
      decision: "confirmed",
      target_id: sha256(canonicalJson([SLUG, REPO, PR_NUM, H2])),
      merge_oid: H3,
      severity: null,
    },
  });
  const authorOldMirror: ThreadRecord = { ...authorThread, pr_summary: { ...authorThread.pr_summary!, head_oid: H1 } };

  const splitHeadChange = createRunner();
  splitHeadChange.step(0, { threads: [authorOldMirror], events: [exOldH1] });
  assert.equal(labelOf(splitHeadChange.step(10_000)), "exception");
  splitHeadChange.step(30_000, { events: [mergeProofH2] });
  splitHeadChange.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
  splitHeadChange.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  splitHeadChange.step(5 * MIN);
  const afterHeadCorrected = splitHeadChange.step(5 * MIN + 30_000);
  assert.deepEqual([labelOf(afterHeadCorrected), afterHeadCorrected.alerts.length], ["warning/missing_pass", 1]);

  // Revoking mergeProofH2 via `kind: "correction", decision: "rejected"` invalidates cached source_merge_ts -> warning/unknown_time!
  const rejectMergeProof = externalSignalEvent({
    atMs: T0 + 50_000,
    kind: "correction",
    receiptId: hash("reject-merge-proof-h2"),
    decision: "rejected",
    targetId: mergeProofH2.payload.receipt_id,
  });
  const revokedMergeTime = createRunner();
  const validCrossReview = reviewSubmittedEvent({ atMs: T0 - 10_000, head: H2, round: 1, evidence: "verified", reportTag: "r3-cross" });
  revokedMergeTime.step(0, { threads: [authorThread], events: [validCrossReview] });
  revokedMergeTime.step(30_000, { events: [mergeProofH2] });
  assert.equal(labelOf(revokedMergeTime.step(40_000)), "cleared");
  revokedMergeTime.step(60_000, { events: [rejectMergeProof] });
  revokedMergeTime.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
  revokedMergeTime.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  revokedMergeTime.step(5 * MIN);
  const afterMergeRevoked = revokedMergeTime.step(5 * MIN + 30_000);
  assert.equal(afterMergeRevoked.state.revoked_receipts.includes(mergeProofH2.payload.receipt_id), true);
  assert.equal(labelOf(afterMergeRevoked), "warning/unknown_time");
});

test("R3 回归（W06 活跃窗口优先保护）：7,995 / 7,996 / 8,000 条历史结案成对边界下 5 次确认重启完整留存并跨重载触发 critical", () => {
  const workerHistory = Array.from({ length: 8000 }, (_, i) =>
    resolvedEvent({
      atMs: T0 - 1000 - i * HOUR,
      threadId: `t-${50000 + i}`,
      role: "worker",
      roleSource: "explicit",
      reason: "merged",
    }),
  );
  const lid = (n: number) => `00000000-0000-4000-8000-${String(800 + n).padStart(12, "0")}`;

  for (const n of [7995, 7996, 8000]) {
    let prev = evaluateRules(undefined, { project: SLUG, events: workerHistory.slice(0, n) }, T0).state;
    const stepSeverities: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const step = evaluateRules(
        prev,
        {
          project: SLUG,
          events: [
            restartedEvent({
              atMs: T0 + i * MIN,
              threadId: "t-0888",
              launchId: lid(i),
              previousLaunch: lid(i - 1),
            }),
          ],
        },
        T0 + i * MIN,
      );
      stepSeverities.push(step.w06.findings[0]?.severity ?? "-");
      prev = step.state;
    }
    assert.deepEqual(stepSeverities, ["-", "-", "warning", "warning", "critical"], `n=${n} step severities`);
    assert.equal(prev.events.filter((e) => e.event === "thread.restarted").length, 5, `n=${n} retained restarts`);

    const wire = serializeRulesState(prev);
    const fromReload = evaluateRules(deserializeRulesState(wire, SLUG), { project: SLUG }, T0 + 5 * MIN + 30_000);
    const fromMemory = evaluateRules(prev, { project: SLUG }, T0 + 5 * MIN + 30_000);
    assert.deepEqual(fromReload, fromMemory);
    assert.deepEqual(fromReload.cards.map((c) => c.severity), ["critical"], `n=${n} final card`);
  }

  // Even when 8,000 protected researcher resolutions fill Tier 3, active 30m W06 restarts & unconfirmed launch exclusions in Tier 1 survive intact!
  const researcherHistory = Array.from({ length: 8000 }, (_, i) =>
    resolvedEvent({
      atMs: T0 - 1000 - i * MIN,
      threadId: `t-${60000 + i}`,
      role: "researcher",
      roleSource: "explicit",
      profile: "pm-gpt",
      reason: "auto",
    }),
  );
  let resState = evaluateRules(undefined, { project: SLUG, events: researcherHistory, seed_baseline: true }, T0).state;
  const unconfirmed6 = makeEvent<"launch.observed">({
    ...baseFields(T0 + 5 * MIN),
    event: "launch.observed",
    thread_id: "t-0889",
    launch_id: lid(16),
    outcome: "uncertain",
    source: "run",
    payload: { executor: "run", stage: "unconfirmed", planned: null },
  });
  for (let i = 1; i <= 5; i++) {
    resState = evaluateRules(
      resState,
      {
        project: SLUG,
        events: [
          restartedEvent({
            atMs: T0 + i * MIN,
            threadId: "t-0889",
            launchId: lid(10 + i),
            previousLaunch: lid(9 + i),
          }),
          ...(i === 5
            ? [
                restartedEvent({
                  atMs: T0 + 5 * MIN,
                  threadId: "t-0889",
                  launchId: lid(16),
                  previousLaunch: lid(15),
                }),
                unconfirmed6,
              ]
            : []),
        ],
      },
      T0 + i * MIN,
    ).state;
  }
  const checkRes = evaluateRules(
    deserializeRulesState(serializeRulesState(resState), SLUG),
    { project: SLUG },
    T0 + 5 * MIN + 30_000,
  );
  const w06Card = checkRes.cards.find((c) => c.rule === "W06");
  assert.equal(w06Card?.severity, "critical");
  assert.equal(checkRes.w06.findings[0].count_30m, 5, "unconfirmed 6th launch exclusion also preserved under 8,000 researcher resolutions");
});

test("R4 回归（P1-1 待核报告与审核回执同寿命保留）：第 13/15 天延迟合并、第 13/15 天撤销例外、乱序先到待核后到旧通过及有效放行对照", () => {
  const labelOf = (res: ReturnType<typeof evaluateRules>) =>
    res.w03.cleared.length
      ? "cleared"
      : res.w03.exceptions.length
        ? "exception"
        : `${res.w03.findings[0].severity}/${res.w03.findings[0].reason}`;

  const prThread = (seq: number, state: "OPEN" | "MERGED"): ThreadRecord => ({
    id: "t-0527",
    title: "author",
    repo: "",
    origin: "",
    branch: "",
    base: "",
    status: "open",
    kind: "worktree",
    role: "worker",
    profile: "worker-l0-gpt",
    agent_settings: { agent: "codex", model: "gpt-6.1-terra" } as ThreadRecord["agent_settings"],
    pr: PR_URL,
    pr_sequence: seq,
    pr_state: state,
    pr_summary: {
      state,
      review_decision: "",
      failing_checks: [],
      comment_count: 0,
      commenters: [],
      activity: {},
      head_oid: H2,
    },
    cwd: "",
    thread_dir: "",
    directory: "",
    working_copy: null,
    launch: null,
    created: iso(T0 - HOUR),
  });
  const reviewerThread: ThreadRecord = {
    id: "t-0529",
    title: "reviewer",
    repo: "",
    origin: "",
    branch: "",
    base: "",
    status: "open",
    kind: "worktree",
    role: "reviewer",
    profile: "reviewer-claude",
    agent_settings: { agent: "claude", model: "claude-opus-5-5" } as ThreadRecord["agent_settings"],
    reviews: PR_URL,
    cwd: "",
    thread_dir: "",
    directory: "",
    working_copy: null,
    launch: null,
    created: iso(T0 - HOUR),
  };

  const mdReport = (round: "R1" | "R2", verdictLine: string) =>
    `Reviewed-PR: ${PR_URL}\n\n## Report\n\n### 独立复审 ${round}：${verdictLine}\n\n| 锚点 | SHA |\n|---|---|\n| H | \`${H2}\` |\n`;

  const parsedPassEvents = reviewEvents(
    reviewerThread,
    { thread: "t-0529", hash: sha256(mdReport("R1", "放行")), at: iso(T0 - 10_000), text: mdReport("R1", "放行") },
    { project: SLUG, threads: [prThread(1, "OPEN"), reviewerThread], observedAt: iso(T0 + 4 * MIN) },
  );
  const parsedCap = parsedPassEvents.find((e): e is TelemetryEvent<"report.captured"> => e.event === "report.captured")!;
  const baseVerified = reviewSubmittedEvent({ atMs: T0 - 10_000, head: H2, round: 1, evidence: "verified" });
  const verifiedPass = makeEvent<"review.submitted">({
    ...baseVerified,
    payload: { ...baseVerified.payload, report_hash: parsedCap.payload.report_hash },
  });

  const r1TiedPending = reviewEvents(
    reviewerThread,
    { thread: "t-0529", hash: sha256(mdReport("R1", "证据待核 0")), at: iso(T0 - 10_000), text: mdReport("R1", "证据待核 0") },
    { project: SLUG, threads: [prThread(1, "OPEN"), reviewerThread], observedAt: iso(T0 + 4 * MIN) },
  ).find((e): e is TelemetryEvent<"report.captured"> => e.event === "report.captured")!;

  const r2NewerPending = reviewEvents(
    reviewerThread,
    { thread: "t-0529", hash: sha256(mdReport("R2", "证据待核 1")), at: iso(T0 - 5000), text: mdReport("R2", "证据待核 1") },
    { project: SLUG, threads: [prThread(1, "OPEN"), reviewerThread], observedAt: iso(T0 + 4 * MIN) },
  ).find((e): e is TelemetryEvent<"report.captured"> => e.event === "report.captured")!;

  const exactTarget = sha256(canonicalJson([SLUG, REPO, PR_NUM, H2]));
  const allowEx = externalSignalEvent({
    atMs: T0 - 20_000,
    kind: "exception",
    receiptId: hash("r4-allow-ex"),
    decision: "confirmed",
    repo: REPO,
    pr: PR_NUM,
    head: H2,
    targetId: exactTarget,
  });
  const undoEx = externalSignalEvent({
    atMs: T0 + 50_000,
    kind: "correction",
    receiptId: hash("r4-undo-ex"),
    decision: "rejected",
    targetId: allowEx.payload.receipt_id,
  });

  for (const [label, evs, want] of [
    ["R1 same-ms tie", [...parsedPassEvents, verifiedPass, r1TiedPending], "warning/missing_pass"],
    ["R2 newer pending", [...parsedPassEvents, verifiedPass, r2NewerPending], "warning/missing_pass"],
    ["clean pass control", [...parsedPassEvents, verifiedPass], "cleared"],
  ] as const) {
    for (const days of [13, 15]) {
      const offset = days * DAY;
      const openSnap = { threads: [prThread(1, "OPEN")] };
      const mergeLater = prMergedEvent(T0 + offset + 30_000, H2, "receipt");

      // (A) PR stays OPEN past 13/15 days before merging: incremental vs same-day batch must both yield `want`.
      const delayed = createRunner();
      delayed.step(4 * MIN, { ...openSnap, events: evs });
      delayed.step(offset - MIN, openSnap);
      delayed.step(offset - 30_000, openSnap);
      delayed.step(offset, openSnap);
      delayed.step(offset + 30_000, { threads: [prThread(2, "MERGED")], events: [mergeLater] });
      delayed.step(offset + 150_000, { last_pr_poll_at: T0 + offset + 150_000 });
      delayed.step(offset + 270_000, { last_pr_poll_at: T0 + offset + 270_000 });
      delayed.step(offset + 330_000);
      const delayedOut = delayed.step(offset + 360_000);

      const batch = createRunner();
      batch.step(4 * MIN, openSnap);
      batch.step(offset, openSnap);
      batch.step(offset + 30_000, { threads: [prThread(2, "MERGED")], events: [...evs, mergeLater] });
      batch.step(offset + 150_000, { last_pr_poll_at: T0 + offset + 150_000 });
      batch.step(offset + 270_000, { last_pr_poll_at: T0 + offset + 270_000 });
      batch.step(offset + 330_000);
      const batchOut = batch.step(offset + 360_000);

      assert.deepEqual([labelOf(delayedOut), labelOf(batchOut)], [want, want], `${label} delayed merge ${days}d`);

      // (B) PR merges at T0 under valid exception, then correction revokes exception at 13/15 days.
      const exRunner = createRunner();
      exRunner.step(0, { events: [prMergedEvent(T0, H2, "receipt"), allowEx] });
      exRunner.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
      exRunner.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN, events: evs });
      exRunner.step(5 * MIN);
      exRunner.step(5 * MIN + 30_000);
      assert.equal(labelOf(exRunner.step(offset)), "exception");
      exRunner.step(offset + 30_000, { events: [undoEx] });
      const afterUndo = exRunner.step(offset + 60_000);
      assert.equal(afterUndo.state.revoked_receipts.includes(allowEx.payload.receipt_id), true);
      assert.equal(labelOf(afterUndo), want, `${label} late exception undo ${days}d`);
    }
  }

  // (C) Out-of-order across >14 days: pending R2 capture arrives at T0 on OPEN PR, and older R1 verified pass arrives on day 15 with merge!
  const outOfOrder15d = createRunner();
  const openSnap = { threads: [prThread(1, "OPEN")] };
  outOfOrder15d.step(4 * MIN, { ...openSnap, events: [r2NewerPending] });
  outOfOrder15d.step(15 * DAY, openSnap);
  outOfOrder15d.step(15 * DAY + 30_000, {
    threads: [prThread(2, "MERGED")],
    events: [...parsedPassEvents, verifiedPass, prMergedEvent(T0 + 15 * DAY + 30_000, H2, "receipt")],
  });
  outOfOrder15d.step(15 * DAY + 150_000, { last_pr_poll_at: T0 + 15 * DAY + 150_000 });
  outOfOrder15d.step(15 * DAY + 270_000, { last_pr_poll_at: T0 + 15 * DAY + 270_000 });
  outOfOrder15d.step(15 * DAY + 330_000);
  assert.equal(labelOf(outOfOrder15d.step(15 * DAY + 360_000)), "warning/missing_pass");
});

test("R4 回归（P1-2 真实 ticker.ts 轮询计票对齐与同目标多线程去重）：排除 sync_error 跳过、纳入 failed 线程、去重多线程绑定", () => {
  const labelOf = (res: ReturnType<typeof evaluateRules>) =>
    res.w03.cleared.length
      ? "cleared"
      : res.w03.exceptions.length
        ? "exception"
        : res.w03.findings.map((f) => (f.grace ? "grace" : `${f.severity}/${f.reason}`)).join(",");

  const sameFam = reviewSubmittedEvent({
    atMs: T0 - 5000,
    head: H2,
    authorFamily: "gpt",
    reviewerFamily: "gpt",
    evidence: "verified",
    reportTag: "r4-same-fam",
  });

  // (A) Real `tick()` integration with local mock `gh` in a disposable temp root across all 5 execution modes.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-e08-r4-ticker-")));
  const tools = join(root, "tools");
  mkdirSync(tools);
  const callsFile = join(root, "gh-calls.log");
  writeFileSync(callsFile, "");
  const ghJson = JSON.stringify({
    state: "MERGED",
    reviewDecision: "",
    statusCheckRollup: [],
    comments: [],
    reviews: [],
    headRefName: "tp-r4-branch",
    headRefOid: H2,
    headRepository: { name: "gateway" },
    headRepositoryOwner: { login: "example" },
  });
  writeFileSync(
    join(tools, "gh"),
    `#!${process.execPath}\nif (process.argv[2] === "api") { console.log("tester"); process.exit(0); }\nrequire("node:fs").appendFileSync(${JSON.stringify(callsFile)}, "x");\nconsole.log(${JSON.stringify(ghJson)});\n`,
    { mode: 0o755 },
  );
  const origPath = process.env.PATH;
  const origSocket = process.env.TP_WATCHER_SOCKET;
  process.env.PATH = `${tools}:${origPath ?? ""}`;
  delete process.env.TP_WATCHER_SOCKET;

  try {
    for (const [mode, expectedPolls] of [
      ["normal", 2],
      ["skip-two", 0],
      ["skip-one", 1],
      ["pr-unknown", 0],
      ["failed", 2],
    ] as const) {
      const modeDir = join(root, mode);
      mkdirSync(modeDir);
      const proj = create(modeDir, SLUG);
      const cwd = join(modeDir, "checkout");
      const meta = join(modeDir, "meta");
      const threadFile = proj.path("threads", "t-0529.json");
      mkdirSync(cwd);
      mkdirSync(meta);
      writeJson(threadFile, {
        id: "t-0529",
        title: "t-0529",
        repo: cwd,
        origin: `https://github.com/${REPO}.git`,
        branch: "",
        base: "",
        status: "open",
        kind: "checkout",
        cwd,
        thread_dir: meta,
        directory: dirIdentity(cwd),
        working_copy: null,
        launch: null,
        created: iso(T0 - HOUR),
        role: "reviewer",
        profile: "reviewer-gpt",
        reviews: PR_URL,
      });

      const sampleTick = (sec: number) => {
        const beforeCalls = readFileSync(callsFile, "utf8").length;
        tick(proj, { at: T0 + sec * 1000 });
        const thread = JSON.parse(readFileSync(threadFile, "utf8")) as ThreadRecord;
        const stamp = (JSON.parse(readFileSync(proj.path(".state", "ticker.json"), "utf8")) as { last_pr_poll: string }).last_pr_poll;
        assert.equal(stamp, iso(T0 + sec * 1000));
        return { input: { threads: [thread], last_pr_poll_at: stamp }, ghCalls: readFileSync(callsFile, "utf8").length - beforeCalls };
      };

      const start = sampleTick(0);
      assert.equal(start.ghCalls, 1);
      if (mode.startsWith("skip")) renameSync(cwd, `${cwd}-offline`);
      if (mode === "failed") writeJson(threadFile, { ...(JSON.parse(readFileSync(threadFile, "utf8")) as object), status: "failed" });
      if (mode === "pr-unknown") {
        renameSync(join(tools, "gh"), join(tools, "ok-gh"));
        writeFileSync(join(tools, "gh"), `#!/bin/sh\nprintf x >> "${callsFile}"\nexit 1\n`, { mode: 0o755 });
      }
      const one = sampleTick(120);
      if (mode === "skip-one") renameSync(`${cwd}-offline`, cwd);
      const two = sampleTick(240);
      if (mode === "pr-unknown") renameSync(join(tools, "ok-gh"), join(tools, "gh"));

      const r = createRunner();
      r.step(0, { ...start.input, events: [prMergedEvent(T0, H2, "receipt"), sameFam] });
      r.step(120_000, one.input);
      // Verify skipped 120s poll watermark cannot be retroactively counted if re-read at 150s after sync_error clears!
      if (mode === "skip-one") {
        const clearedRecord = { ...one.input.threads[0], sync_error: "" };
        r.step(150_000, { threads: [clearedRecord], last_pr_poll_at: one.input.last_pr_poll_at });
      }
      r.step(240_000, two.input);
      r.step(300_000);
      const at330 = r.step(330_000);
      assert.equal(at330.w03.findings[0].polls, expectedPolls, `${mode} poll count`);
      if (expectedPolls === 2) {
        assert.equal(labelOf(at330), "critical/same_family", mode);
        assert.equal(at330.alerts[0]?.payload.severity, "critical", mode);
      } else {
        assert.equal(labelOf(at330), "grace", mode);
        assert.deepEqual(at330.alerts, [], mode);
        r.step(840_000);
        const at870 = r.step(870_000);
        assert.equal(labelOf(at870), "warning/poll_timeout_evidence_missing", `${mode} timeout`);
      }
    }
  } finally {
    if (origPath === undefined) delete process.env.PATH;
    else process.env.PATH = origPath;
    if (origSocket !== undefined) process.env.TP_WATCHER_SOCKET = origSocket;
    rmSync(root, { recursive: true, force: true });
  }

  // (B) Multi-thread deduplication & deferred exclusion on the same target PR:
  //     2 active threads (`open` + `failed`) on one cycle count 1 poll (not 2);
  //     `sync_error` + `deferred` counts 0 polls; `sync_error` + healthy `open` counts 1 poll.
  const mkThread = (id: string, status: ThreadRecord["status"], syncError = ""): ThreadRecord => ({
    id,
    title: id,
    repo: "",
    origin: "",
    branch: "",
    base: "",
    status,
    sync_error: syncError,
    kind: "worktree",
    role: "reviewer",
    profile: "reviewer-gpt",
    reviews: PR_URL,
    cwd: "",
    thread_dir: "",
    directory: "",
    working_copy: null,
    launch: null,
    created: iso(T0 - HOUR),
  });

  const multiDedup = createRunner();
  multiDedup.step(0, {
    threads: [mkThread("t-0601", "open"), mkThread("t-0602", "failed")],
    events: [prMergedEvent(T0, H2, "receipt"), sameFam],
  });
  // Cycle 1 (120s): both t-0601 (open) and t-0602 (failed) poll PR_URL -> must deduplicate to 1 poll!
  multiDedup.step(120_000, {
    threads: [mkThread("t-0601", "open"), mkThread("t-0602", "failed")],
    last_pr_poll_at: T0 + 120_000,
  });
  assert.equal(multiDedup.state.merges[`${REPO}#${PR_NUM}`].poll_stamps.length, 1);

  // Cycle 2 (240s): t-0601 has sync_error and t-0602 is deferred -> 0 threads actually poll PR_URL -> stays at 1 poll!
  multiDedup.step(240_000, {
    threads: [mkThread("t-0601", "open", "sync blocked"), mkThread("t-0602", "deferred")],
    last_pr_poll_at: T0 + 240_000,
  });
  assert.equal(multiDedup.state.merges[`${REPO}#${PR_NUM}`].poll_stamps.length, 1);

  // Cycle 3 (360s): t-0601 still has sync_error, while t-0602 becomes failed (unskipped) -> 1 thread polls -> reaches 2 polls!
  multiDedup.step(360_000, {
    threads: [mkThread("t-0601", "open", "sync blocked"), mkThread("t-0602", "failed")],
    last_pr_poll_at: T0 + 360_000,
  });
  assert.equal(multiDedup.state.merges[`${REPO}#${PR_NUM}`].poll_stamps.length, 2);
});

test("R5 回归（P1-1 旧线程遗留 pr_unknown 隔离 & P2-1 >365 天开放审者伴随待核捕获同存）：旧结案/同步跳过线程不污染健康新线程计票（330s=2票/630s=5票），跨年开放审者不独自残留旧通过", () => {
  const labelOf = (res: ReturnType<typeof evaluateRules>) =>
    res.w03.cleared.length
      ? "cleared"
      : res.w03.exceptions.length
        ? "exception"
        : res.w03.findings.map((f) => (f.grace ? "grace" : `${f.severity}/${f.reason}`)).join(",");

  const sameFam = reviewSubmittedEvent({
    atMs: T0 - 5000,
    head: H2,
    authorFamily: "gpt",
    reviewerFamily: "gpt",
    evidence: "verified",
    reportTag: "r5-same-fam",
  });

  // (1) R5 P1-1: Real tick() + markResolved() + listThreadRecords() in disposable temp root:
  //     old thread fails query (`pr_unknown: true`) then either resolves (`unknown-resolved`) or goes offline (`unknown-skipped`),
  //     while healthy new thread polls same PR -> 330s = 2 polls & critical/same_family; 630s = 5 polls & critical/same_family!
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-e08-r5-multi-")));
  const tools = join(root, "tools");
  mkdirSync(tools);
  const ghJson = JSON.stringify({
    state: "MERGED",
    reviewDecision: "",
    statusCheckRollup: [],
    comments: [],
    reviews: [],
    headRefName: "tp-r5-branch",
    headRefOid: H2,
    headRepository: { name: "gateway" },
    headRepositoryOwner: { login: "example" },
  });
  writeFileSync(
    join(tools, "gh"),
    `#!${process.execPath}\nif (process.argv[2] === "api") { console.log("tester"); process.exit(0); }\nconsole.log(${JSON.stringify(ghJson)});\n`,
    { mode: 0o755 },
  );
  const origPath = process.env.PATH;
  const origSocket = process.env.TP_WATCHER_SOCKET;
  process.env.PATH = `${tools}:${origPath ?? ""}`;
  delete process.env.TP_WATCHER_SOCKET;

  try {
    for (const mode of ["unknown-resolved", "unknown-skipped"] as const) {
      const modeDir = join(root, mode);
      mkdirSync(modeDir);
      const proj = create(modeDir, SLUG);
      const prevId = "t-0901";
      const liveId = "t-0902";
      const mkRec = (id: string): Record<string, unknown> => ({
        id,
        title: id,
        repo: "",
        origin: "",
        branch: "",
        base: "",
        status: "open",
        kind: "tab",
        cwd: "",
        thread_dir: "",
        directory: "",
        working_copy: null,
        launch: null,
        created: iso(T0 - HOUR),
        role: "reviewer",
        profile: "reviewer-gpt",
        reviews: PR_URL,
      });
      const prevRec = mkRec(prevId);
      let prevCwd = "";
      if (mode === "unknown-skipped") {
        prevCwd = join(modeDir, "original");
        const meta = join(modeDir, "meta");
        mkdirSync(prevCwd);
        mkdirSync(meta);
        Object.assign(prevRec, { kind: "checkout", repo: prevCwd, cwd: prevCwd, thread_dir: meta, directory: dirIdentity(prevCwd) });
      }
      writeJson(proj.path("threads", `${prevId}.json`), prevRec);

      // Fail gh once at T0 - 120s so prevId retains `pr_unknown: true`.
      renameSync(join(tools, "gh"), join(tools, "ok-gh"));
      writeFileSync(join(tools, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      tick(proj, { at: T0 - 120_000 });
      renameSync(join(tools, "ok-gh"), join(tools, "gh"));
      assert.equal(Boolean((JSON.parse(readFileSync(proj.path("threads", `${prevId}.json`), "utf8")) as ThreadRecord).pr_unknown), true);

      if (mode === "unknown-resolved") markResolved(proj, prevId, "manual");
      else renameSync(prevCwd, `${prevCwd}-offline`);

      writeJson(proj.path("threads", `${liveId}.json`), mkRec(liveId));

      const sampleAt = (sec: number) => {
        tick(proj, { at: T0 + sec * 1000 });
        const threads = listThreadRecords(proj);
        const stamp = (JSON.parse(readFileSync(proj.path(".state", "ticker.json"), "utf8")) as { last_pr_poll: string }).last_pr_poll;
        const oldThread = threads.find((th) => th.id === prevId)!;
        assert.equal(Boolean(oldThread.pr_unknown), true, "stale pr_unknown remains on inactive/skipped old thread");
        return { threads, last_pr_poll_at: stamp };
      };

      const r = createRunner();
      r.step(0, { ...sampleAt(0), events: [prMergedEvent(T0, H2, "receipt"), sameFam] });
      r.step(120_000, sampleAt(120));
      r.step(240_000, sampleAt(240));
      r.step(300_000);
      const at330 = r.step(330_000);
      assert.deepEqual(
        [at330.w03.findings[0].polls, labelOf(at330), at330.cards.map((c) => c.severity)],
        [2, "critical/same_family", ["critical"]],
        `${mode} at 330s`,
      );

      r.step(360_000, sampleAt(360));
      r.step(480_000, sampleAt(480));
      r.step(600_000, sampleAt(600));
      const at630 = r.step(630_000);
      assert.deepEqual(
        [at630.w03.findings[0].polls, labelOf(at630), at630.cards.map((c) => c.severity)],
        [5, "critical/same_family", ["critical"]],
        `${mode} at 630s`,
      );
    }
  } finally {
    if (origPath === undefined) delete process.env.PATH;
    else process.env.PATH = origPath;
    if (origSocket !== undefined) process.env.TP_WATCHER_SOCKET = origSocket;
    rmSync(root, { recursive: true, force: true });
  }

  // (2) R5 P2-1: Reviewer thread remaining `open` past 365/366 days keeps blocking companion `report.captured` alongside `review.submitted`.
  const authorOpen = (seq = 1, state: "OPEN" | "MERGED" = "OPEN"): ThreadRecord => ({
    id: "t-0527",
    title: "author",
    repo: "",
    origin: "",
    branch: "",
    base: "",
    status: "open",
    kind: "worktree",
    role: "worker",
    profile: "worker-l0-gpt",
    agent_settings: { agent: "codex", model: "gpt-6.1-terra" } as ThreadRecord["agent_settings"],
    pr: PR_URL,
    pr_sequence: seq,
    pr_state: state,
    pr_summary: {
      state,
      review_decision: "",
      failing_checks: [],
      comment_count: 0,
      commenters: [],
      activity: {},
      head_oid: H2,
    },
    cwd: "",
    thread_dir: "",
    directory: "",
    working_copy: null,
    launch: null,
    created: iso(T0 - HOUR),
  });
  const reviewerRec = (status: "open" | "resolved", prState: "OPEN" | "MERGED"): ThreadRecord => ({
    id: "t-0529",
    title: "reviewer",
    repo: "",
    origin: "",
    branch: "",
    base: "",
    status,
    kind: "worktree",
    role: "reviewer",
    profile: "reviewer-claude",
    agent_settings: { agent: "claude", model: "claude-opus-5-5" } as ThreadRecord["agent_settings"],
    reviews: PR_URL,
    reviewed_pr: { url: PR_URL, state: prState, merged_at: "" },
    cwd: "",
    thread_dir: "",
    directory: "",
    working_copy: null,
    launch: null,
    created: iso(T0 - HOUR),
  });

  const md = (round: "R1" | "R2", text: string) =>
    `Reviewed-PR: ${PR_URL}\n\n## Report\n\n### 独立复审 ${round}：${text}\n\n| 锚点 | SHA |\n|---|---|\n| H | \`${H2}\` |\n`;
  const parsedR1 = reviewEvents(
    reviewerRec("open", "OPEN"),
    { thread: "t-0529", hash: sha256(md("R1", "放行")), at: iso(T0 - 10_000), text: md("R1", "放行") },
    { project: SLUG, threads: [authorOpen(), reviewerRec("open", "OPEN")], observedAt: iso(T0 + 4 * MIN) },
  );
  const parsedR1Cap = parsedR1.find((e): e is TelemetryEvent<"report.captured"> => e.event === "report.captured")!;
  const verifiedBase = reviewSubmittedEvent({ atMs: T0 - 10_000, head: H2, round: 1, evidence: "verified" });
  const verifiedR1 = makeEvent<"review.submitted">({
    ...verifiedBase,
    payload: { ...verifiedBase.payload, report_hash: parsedR1Cap.payload.report_hash },
  });
  const tiedPendingR1 = reviewEvents(
    reviewerRec("open", "OPEN"),
    { thread: "t-0529", hash: sha256(md("R1", "证据待核")), at: iso(T0 - 10_000), text: md("R1", "证据待核") },
    { project: SLUG, threads: [authorOpen(), reviewerRec("open", "OPEN")], observedAt: iso(T0 + 4 * MIN) },
  ).find((e): e is TelemetryEvent<"report.captured"> => e.event === "report.captured")!;
  const newerPendingR2 = reviewEvents(
    reviewerRec("open", "OPEN"),
    { thread: "t-0529", hash: sha256(md("R2", "证据待核")), at: iso(T0 - 5000), text: md("R2", "证据待核") },
    { project: SLUG, threads: [authorOpen(), reviewerRec("open", "OPEN")], observedAt: iso(T0 + 4 * MIN) },
  ).find((e): e is TelemetryEvent<"report.captured"> => e.event === "report.captured")!;

  for (const status of ["open", "resolved"] as const) {
    for (const evs of [
      [...parsedR1, verifiedR1, tiedPendingR1],
      [...parsedR1, verifiedR1, newerPendingR2],
    ]) {
      for (const horizon of [365 * DAY, 366 * DAY]) {
        const snapOpen = { threads: [authorOpen(1, "OPEN"), reviewerRec(status, "OPEN")] };
        const yr = createRunner();
        yr.step(4 * MIN, { ...snapOpen, events: evs });
        yr.step(horizon, snapOpen);
        const retainedEvents = yr.state.events;
        const hasIsolatedPass =
          retainedEvents.some((e) => e.event === "review.submitted")
          && !retainedEvents.some((e) => e.event === "report.captured" && e.payload.parse === "insufficient");
        assert.equal(hasIsolatedPass, false, `${status} at ${horizon}ms must never leave isolated old pass`);

        yr.step(horizon + 30_000, {
          threads: [authorOpen(2, "MERGED"), reviewerRec(status, "MERGED")],
          events: [prMergedEvent(T0 + horizon + 30_000, H2, "receipt")],
        });
        yr.step(horizon + 150_000, { last_pr_poll_at: T0 + horizon + 150_000 });
        yr.step(horizon + 270_000, { last_pr_poll_at: T0 + horizon + 270_000 });
        yr.step(horizon + 330_000);
        assert.equal(labelOf(yr.step(horizon + 360_000)), "warning/missing_pass");
      }
    }
  }
});

test("T3 / E08 端到端：一次性 --root 下串联 E03/E04/E06 扫描与 E02 账本落盘，TP 原目录与收件箱零改动且零泄密", async (t) => {
  const { root, project } = tempFixture(t);

  const researcher: ThreadRecord = {
    id: "t-0301",
    title: SECRET,
    repo: "",
    origin: "",
    branch: "",
    base: "",
    status: "open",
    kind: "tab",
    role: "researcher",
    profile: "research-gpt",
    agent_settings: { agent: "codex", model: "gpt-6.1-terra" } as ThreadRecord["agent_settings"],
    cwd: "",
    thread_dir: "",
    directory: "",
    working_copy: null,
    launch: null,
    report_hash: hash("r301"),
    acked_report_hash: hash("r301"),
    created: iso(T0 - HOUR),
  };
  writeJson(project.path("threads", "t-0301.json"), researcher);

  // Align inbox creation times with the simulated scan clock.
  let seenItem: string;
  let doneItem: string;
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  try {
    seenItem = inbox.write(project, "thread-completion", "t-0301", "completed", SECRET, SECRET, `completed:${researcher.report_hash}`);
    doneItem = inbox.write(project, "thread-state", "t-0301", "resolved", SECRET, SECRET, "resolved:t-0301");
  } finally {
    t.mock.timers.reset();
  }
  inbox.markSeen(project, [seenItem]);
  inbox.done(project, [doneItem]);

  const runId = randomUUID();
  const runDir = project.path(".state", "runs", runId);
  for (const sub of ["sent", "claimed"]) mkdirSync(join(runDir, sub), { recursive: true });
  const deliveryFile = `${sha256("repair-1")}.json`;
  const deliveryRecord = { key: "repair-1", text: SECRET, at: T0 - 5 * MIN, accepted_at: iso(T0 - 5 * MIN), state: "accepted" };
  writeJson(join(runDir, "sent", deliveryFile), deliveryRecord);
  writeJson(join(runDir, "claimed", deliveryFile), deliveryRecord);
  writeJson(join(runDir, "launch.json"), {
    id: runId,
    executor: "run",
    profile: "codex",
    model: "gpt-6.1-terra",
    binding: { thread: "t-0301" },
  });

  let rulesState: RulesState | undefined;
  rulesState = evaluateRules(rulesState, { project: SLUG, threads: [researcher], seed_baseline: true }, T0).state;

  const resolvedRecord: ThreadRecord = {
    ...researcher,
    status: "resolved",
    archived_at: iso(T0 + MIN),
    resolved_reason: "auto",
  };
  writeJson(project.path("threads", "t-0301.json"), resolvedRecord);

  const beforeTpFiles = treeSnapshot(project.dir);

  const inboxScan = scanInbox(project, T0 + MIN, {}, [resolvedRecord]);
  const launchEvents = await scanLaunches(project, { observedAt: iso(T0 + MIN), backfilled: true });
  const reviewScan = scanReviews(project, iso(T0 + MIN));
  assert.equal(launchEvents.filter((e) => e.event === "thread.prompted").length, 1);

  const step1 = evaluateRules(
    rulesState,
    { project: SLUG, threads: [resolvedRecord], events: [...inboxScan.events, ...reviewScan.events] },
    T0 + MIN,
  );
  assert.equal(step1.derived_events.filter((e) => e.event === "thread.resolved").length, 1);
  assert.deepEqual(step1.alerts, []);

  const persisted1 = serializeRulesState(step1.state);
  const reloaded1 = deserializeRulesState(persisted1, SLUG);
  const step2 = evaluateRules(reloaded1, { project: SLUG, threads: [resolvedRecord] }, T0 + 3 * MIN);
  assert.deepEqual(step2.alerts, []);

  const reloaded2 = deserializeRulesState(serializeRulesState(step2.state), SLUG);
  const step3 = evaluateRules(reloaded2, { project: SLUG, threads: [resolvedRecord] }, T0 + 3 * MIN + 30_000);
  assert.equal(step3.alerts.length, 1);
  assert.deepEqual(
    [step3.alerts[0].payload.rule, step3.alerts[0].payload.transition, step3.alerts[0].payload.severity, step3.alerts[0].payload.episode],
    ["W04", "open", "critical", 1],
  );

  const reloaded3 = deserializeRulesState(serializeRulesState(step3.state), SLUG);
  const step4 = evaluateRules(reloaded3, { project: SLUG, threads: [resolvedRecord] }, T0 + 4 * MIN);
  assert.deepEqual(step4.alerts, []);

  assert.deepEqual(treeSnapshot(project.dir), beforeTpFiles);

  await withTelemetryStore(root, (store) => {
    const writer = store(SLUG);
    for (const ev of [...step1.derived_events, ...step3.alerts]) writer.enqueue(ev);
    assert.equal(writer.flush(), true);
  });

  assert.deepEqual(
    treeSnapshot(project.dir).filter(([name]) => !String(name).startsWith("telemetry")),
    beforeTpFiles,
  );

  const cliOut = spawnSync(
    process.execPath,
    [CLI, "--root", root, "watcher", "events", SLUG, "--event", "watcher.alert", "--thread", "t-0301", "--json"],
    { encoding: "utf8", timeout: 15_000 },
  );
  assert.equal(cliOut.status, 0, cliOut.stderr);
  const queried = JSON.parse(cliOut.stdout) as { status: string; matched: number; events: TelemetryEvent[] };
  assert.equal(queried.status, "ok");
  assert.equal(queried.matched, 1);
  assert.equal(queried.events[0].event_id, step3.alerts[0].event_id);

  const ledgerText = readFileSync(project.path("telemetry", "events.jsonl"), "utf8");
  for (const blob of [ledgerText, cliOut.stdout, persisted1, serializeRulesState(step4.state)]) {
    assert.equal(blob.includes(SECRET), false);
  }
  assert.throws(() => deserializeRulesState(persisted1.replace('"version":1', '"version":1,"foreign":1'), SLUG), /未知字段|摘要不匹配/);
  void authorView;
  void prEvents;
  void launchModels(project);
  void launchBinder(new Map());
});
