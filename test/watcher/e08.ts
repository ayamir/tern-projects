// E08: Governance rules W03 (merge & cross-family review), W04 (researcher resolution),
// W06 (thread restart oscillation) and the unified cross-restart incident state machine.
// Every test uses a disposable temporary --root, deterministic clocks, zero network/model calls,
// and zero external notifications.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import * as inbox from "../../orchestrator/inbox.ts";
import { sha256, writeJson } from "../../orchestrator/lib.ts";
import { create, type Project } from "../../orchestrator/project.ts";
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
import type { ThreadRecord } from "../../orchestrator/types.ts";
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
import { authorView, prEvents } from "../../orchestrator/watcher/pr.ts";
import { launchBinder, launchModels, scanReviews } from "../../orchestrator/watcher/review.ts";
import {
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

function prMergedEvent(atMs: number, head: string | null = H1, evidence: "author" | "reviewer" | "receipt" = "author", repo = REPO, pr = PR_NUM) {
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
    evidence = "parsed",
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
    source: evidence === "verified" ? "receipt" : "activity",
    quality: missing.length || crossFamily === null ? "partial" : "exact",
    missing,
    payload: {
      report_hash: hash(`report:${reportTag}`),
      author_thread: author,
      author_family: authorFamily,
      cross_family: crossFamily,
      verdict,
      score_pct: verdict === "pass" ? 95 : 40,
      p0: 0,
      p1: blocking ?? 0,
      p2: 0,
      p3: 0,
      attributed_p1: blocking ?? 0,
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
  } = options;
  return makeEvent<"external.signal">({
    ...baseFields(atMs),
    event: "external.signal",
    source: "receipt",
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
  return {
    get state() {
      return state!;
    },
    step(offsetMs: number, patch: Omit<RulesSnapshot, "project"> = {}) {
      const result = evaluateRules(state, { project: SLUG, ...patch }, T0 + offsetMs);
      state = result.state;
      for (const alert of result.alerts) {
        const line = serializeEventLine(alert);
        assert.deepEqual(parseEventLine(line), alert);
        assert.ok(!line.includes(SECRET));
      }
      return result;
    },
    restart() {
      const wire = serializeRulesState(state!);
      assert.ok(!wire.includes(SECRET));
      state = deserializeRulesState(wire, SLUG);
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

// ---- 1. Incident state machine (incidents.ts) & T5 invariants ---------------------------------

test("incidents.ts: 稳定 alert_key 校验、完整生命周期、跨重启只开一单、缺样冻结、连续 2 次恢复与复发递增 episode", () => {
  const key = computeAlertKey(SLUG, "W03", "pr", w03Scope(REPO, PR_NUM, H1));
  assert.equal(key, sha256(canonicalJson([SLUG, "W03", "pr", `${REPO}/${PR_NUM}/${H1}`])));
  assert.equal(computeSubjectId(SLUG, "pr", w03Scope(REPO, PR_NUM, H1)), sha256(canonicalJson([SLUG, "pr", `${REPO}/${PR_NUM}/${H1}`])));

  // Reject free prose, whitespace, empty scopes, invalid rules, and bad project slugs.
  assert.throws(() => computeAlertKey(SLUG, "W03", "pr", "contains free text"));
  assert.throws(() => computeAlertKey(SLUG, "W03", "pr", ""));
  assert.throws(() => computeAlertKey(SLUG, "W99" as never, "pr", "t-0001"));
  assert.throws(() => computeAlertKey("Invalid Slug", "W03", "pr", "t-0001"));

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
  assert.deepEqual(res.alerts, []);

  res = advanceIncidents(state, { project: SLUG, now: T0 + 90_000, signals: [sig("warning")] });
  state = res.state;
  assert.equal(phaseOf(state, key), "open");
  assert.equal(res.alerts.length, 1);
  assert.deepEqual(
    [res.alerts[0].outcome, res.alerts[0].payload.transition, res.alerts[0].payload.episode, res.alerts[0].payload.severity, res.alerts[0].payload.channels],
    ["open", "open", 1, "warning", ["local", "inbox"]],
  );
  assert.equal(res.cards[0].due, true);

  // Persist across restart (even after a >90s restart gap): same anomaly never opens a duplicate episode or re-notifies inside 24h cooldown.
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

  // Escalation to critical takes 2 consecutive critical samples and bypasses the 24h cooldown once.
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

  // 1 clear sample + missing data freezes state (does NOT falsely recover on missing data, and resets consecutive clear count).
  res = advanceIncidents(state, { project: SLUG, now: T0 + 7 * MIN + 30_000, signals: [] });
  state = res.state;
  assert.equal(state.incidents[key].clear, 1);
  assert.deepEqual(res.alerts, []);

  res = advanceIncidents(state, { project: SLUG, now: T0 + 8 * MIN, signals: [], missing: true });
  state = res.state;
  assert.equal(phaseOf(state, key), "escalated");
  assert.equal(state.incidents[key].clear, 0);
  assert.deepEqual(res.alerts, []);

  // Requires 2 consecutive valid clear samples after missing data ends to recover.
  res = advanceIncidents(state, { project: SLUG, now: T0 + 8 * MIN + 30_000, signals: [] });
  state = res.state;
  assert.equal(phaseOf(state, key), "escalated");
  assert.deepEqual(res.alerts, []);

  res = advanceIncidents(state, { project: SLUG, now: T0 + 9 * MIN, signals: [] });
  state = res.state;
  assert.equal(phaseOf(state, key), "recovered");
  assert.equal(res.alerts.length, 1);
  assert.deepEqual(
    [res.alerts[0].outcome, res.alerts[0].payload.transition, res.alerts[0].payload.episode, res.alerts[0].payload.severity],
    ["recovered", "recover", 1, "info"],
  );

  // Recurrence after recovery increments episode to 2.
  res = advanceIncidents(state, { project: SLUG, now: T0 + 9 * MIN + 30_000, signals: [sig("warning")] });
  state = res.state;
  assert.equal(phaseOf(state, key), "candidate");
  assert.equal(state.incidents[key].episode, 1);

  res = advanceIncidents(state, { project: SLUG, now: T0 + 10 * MIN, signals: [sig("warning")] });
  state = res.state;
  assert.equal(phaseOf(state, key), "open");
  assert.equal(res.alerts.length, 1);
  assert.deepEqual([res.alerts[0].payload.transition, res.alerts[0].payload.episode], ["open", 2]);

  // Tampered checkpoint digest, episode, project, or duplicate JSON keys are strictly rejected.
  const validJson = serializeIncidentState(state);
  const tamperedEpisode = validJson.replace('"episode":2', '"episode":1');
  assert.throws(() => deserializeIncidentState(tamperedEpisode, SLUG), /摘要不匹配/);
  assert.throws(() => deserializeIncidentState(validJson, "other-project"), /不匹配/);
  const duplicateField = `{"version":1,${validJson.slice(1)}`;
  assert.throws(() => deserializeIncidentState(duplicateField, SLUG), /重复字段/);
});

test("incidents.ts: 休眠、时钟回拨与 >90s 间隔重采，静音/暂停/维护期零外发", () => {
  const sig: IncidentSignal = { rule: "W06", subject: "thread", scope: "t-0099", severity: "warning" };
  const key = w06AlertKey(SLUG, "t-0099");

  // Exact 90_000ms gap remains continuous; 90_001ms, negative clock jump, and suspended reset candidate hits.
  let s = advanceIncidents(undefined, { project: SLUG, now: T0, signals: [sig] }).state;
  const at90s = advanceIncidents(s, { project: SLUG, now: T0 + 90_000, signals: [sig] });
  assert.equal(at90s.alerts.length, 1, "exact 90s boundary stays continuous");

  for (const [secondNow, suspended] of [[T0 + 90_001, false], [T0 - 1000, false], [T0 + 30_000, true]] as const) {
    let cur = advanceIncidents(undefined, { project: SLUG, now: T0, signals: [sig] }).state;
    const afterGap = advanceIncidents(cur, { project: SLUG, now: secondNow, signals: [sig], suspended });
    assert.deepEqual(afterGap.alerts, [], "gap/rollback/suspend must reset prior candidate hit and require 2 fresh samples");
    cur = afterGap.state;
    const confirmed = advanceIncidents(cur, { project: SLUG, now: secondNow + 30_000, signals: [sig] });
    assert.equal(confirmed.alerts.length, 1);
  }

  // Mute and paused keep local transition tracking but strip inbox/lark channels and suppress due cards.
  s = advanceIncidents(undefined, { project: SLUG, now: T0, signals: [sig], mute: true }).state;
  const mutedOpen = advanceIncidents(s, { project: SLUG, now: T0 + 30_000, signals: [sig], mute: true });
  assert.deepEqual(mutedOpen.alerts[0].payload.channels, ["local"]);
  assert.equal(mutedOpen.cards[0].due, false);
  assert.deepEqual(mutedOpen.cards[0].channels, ["local"]);

  // Maintenance freezes transitions completely.
  const maint1 = advanceIncidents(undefined, { project: SLUG, now: T0, signals: [sig], maintenance: true });
  const maint2 = advanceIncidents(maint1.state, { project: SLUG, now: T0 + 30_000, signals: [sig], maintenance: true });
  assert.deepEqual(maint2.alerts, []);
  assert.equal(phaseOf(maint2.state, key), "normal");
});

// ---- 2. W03 (Merge & Cross-Family Review Clearance) -------------------------------------------

test("W03: 5 min + 2 次成功 PR 观察周期宽限、乱序补证消警、10 min 无法轮询只报证据缺失", (t) => {
  // (A) 2 PR polls happen early (1m, 2m), but < 5 min still waits; fires only at >= 5 min after 2 samples.
  const r1 = createRunner();
  const merged = prMergedEvent(T0, H1);
  r1.step(0, { events: [merged], last_pr_poll_at: T0 });
  const key = w03AlertKey(SLUG, REPO, PR_NUM, H1);
  assert.equal(phaseOf(r1.state.incidents, key), "candidate");

  r1.step(1 * MIN, { last_pr_poll_at: T0 + 1 * MIN });
  r1.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
  assert.equal(r1.step(5 * MIN - 1000).alerts.length, 0, "5m - 1s must stay in grace");
  assert.equal(r1.step(5 * MIN).alerts.length, 0, "5m exact is debounce sample 1");
  const opened = r1.step(5 * MIN + 30_000);
  assert.equal(opened.alerts.length, 1);
  assert.deepEqual(
    [opened.alerts[0].payload.rule, opened.alerts[0].payload.severity, opened.alerts[0].payload.channels, opened.w03.findings[0].reason],
    ["W03", "warning", ["local", "inbox"], "missing_pass"],
  );
  // 24h cooldown: not due at 24h - 1s (even with 2 consecutive post-gap samples), due at exact 24h, then quiet again.
  assert.equal(r1.step(6 * MIN).cards[0].due, false);
  r1.step(5 * MIN + 30_000 + W03_COOLDOWN_MS - 2000);
  assert.equal(r1.step(5 * MIN + 30_000 + W03_COOLDOWN_MS - 1000).cards[0].due, false);
  const reminder = r1.step(5 * MIN + 30_000 + W03_COOLDOWN_MS);
  assert.deepEqual(reminder.alerts, [], "cooldown reminder never creates a new watcher.alert");
  assert.equal(reminder.cards[0].due, true);
  assert.equal(r1.step(5 * MIN + 30_000 + W03_COOLDOWN_MS + 30_000).cards[0].due, false);

  // (B) >= 5 min elapsed, but only 1 PR poll cycle completed: continues waiting until 2nd poll arrives (e.g. at 7m).
  const r2 = createRunner();
  r2.step(0, { events: [merged], last_pr_poll_at: T0 });
  r2.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
  assert.equal(r2.step(5 * MIN).w03.findings[0].grace, true);
  assert.equal(r2.step(6 * MIN).alerts.length, 0, "still only 1 post-merge poll at 6m");
  r2.step(7 * MIN, { last_pr_poll_at: T0 + 7 * MIN }); // 2nd poll!
  assert.equal(r2.step(7 * MIN + 30_000).alerts[0]?.payload.transition, "open");

  // (C) Out-of-order arrival during grace: PR merge seen at t=0, pre-merge E04 archived cross-family pass arrives at t=3m -> cancels candidate!
  const { project } = tempFixture(t);
  const authorThread = {
    id: "t-0527", title: "author", repo: "", origin: "", branch: "", base: "", status: "open", kind: "worktree",
    role: "worker", profile: "worker-l0-gpt", agent_settings: { agent: "codex", model: "gpt-6.1-terra" },
    pr: PR_URL, cwd: "", thread_dir: "", directory: "", working_copy: null, launch: null, created: iso(T0 - HOUR),
  } as unknown as ThreadRecord;
  const reviewerThread = {
    id: "t-0529", title: "reviewer", repo: "", origin: "", branch: "", base: "", status: "open", kind: "worktree",
    role: "reviewer", profile: "reviewer-claude", agent_settings: { agent: "claude", model: "claude-opus-5-5" },
    reviews: PR_URL, cwd: "", thread_dir: "", directory: "", working_copy: null, launch: null, created: iso(T0 - HOUR),
  } as unknown as ThreadRecord;
  writeJson(project.path("threads", "t-0527.json"), authorThread);
  writeJson(project.path("threads", "t-0529.json"), reviewerThread);

  const reportText = `Reviewed-PR: ${PR_URL}\n\n## Report\n\n### 独立复审 R1：放行\n\n**可靠合并程度：96%。** 无 P0/P1/P2/P3。\n\n| 锚点 | SHA |\n|---|---|\n| H | \`${H1}\` |\n`;
  const reportId = sha256(reportText);
  mkdirSync(project.path("activity", "t-0529"), { recursive: true });
  writeFileSync(project.path("activity", "t-0529", `${reportId}.md`), reportText);
  writeJson(project.path("activity", "t-0529.json"), {
    entries: [{ id: reportId, kind: "report", text: "摘要", at: iso(T0 - 2 * MIN) }],
  });

  const r3 = createRunner();
  r3.step(0, { events: [merged], last_pr_poll_at: T0 });
  assert.equal(phaseOf(r3.state.incidents, key), "candidate");
  r3.restart(); // Restart mid-grace!
  r3.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
  const scanned = scanReviews(project, iso(T0 + 3 * MIN));
  assert.equal(scanned.gaps, 0);
  const clearedStep = r3.step(3 * MIN, { events: scanned.events });
  assert.deepEqual(clearedStep.alerts, []);
  assert.deepEqual(clearedStep.w03.cleared, [{ repo: REPO, pr: PR_NUM, head_oid: H1 }]);
  assert.equal(phaseOf(r3.state.incidents, key), "normal");
  // Even past 5m + 2 polls, zero alerts open!
  r3.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  assert.deepEqual(r3.step(5 * MIN).alerts, []);
  assert.deepEqual(r3.step(6 * MIN).alerts, []);

  // (D) Unable to poll PRs for 10 min -> stops waiting and reports ONLY warning (poll_timeout_evidence_missing).
  const r4 = createRunner();
  r4.step(0, { events: [merged] });
  assert.equal(r4.step(10 * MIN - 1000).w03.findings[0].grace, true);
  const pollTimeout1 = r4.step(10 * MIN, { pr_poll_failed: true });
  assert.equal(pollTimeout1.w03.findings[0].grace, false);
  assert.equal(pollTimeout1.w03.findings[0].reason, "poll_timeout_evidence_missing");
  assert.equal(pollTimeout1.alerts.length, 0);
  const pollTimeout2 = r4.step(10 * MIN + 30_000, { pr_poll_failed: true });
  assert.equal(pollTimeout2.alerts.length, 1);
  assert.deepEqual(
    [pollTimeout2.alerts[0].payload.severity, pollTimeout2.alerts[0].payload.channels],
    ["warning", ["local", "inbox"]],
  );
});

test("W03: 未签/解析不完整/H与家族或时间不明仅报警告；完整回执确证旧 H、同族、后置裁决升级紧急；纯测试确认例外单列", () => {
  // 1. Unknown H / unknown family / unknown time / unsigned structured receipt -> all stay warning (local + inbox).
  for (const [label, mergeEv, reviews, expectedReason] of [
    ["reviewer-only merge (unknown H)", prMergedEvent(T0, null, "reviewer"), [], "unknown_head"],
    [
      "unknown family (alias route)",
      prMergedEvent(T0, H2),
      [reviewSubmittedEvent({ atMs: T0 - MIN, head: H2, authorFamily: null, reviewerFamily: "claude", evidence: "parsed" })],
      "unknown_family",
    ],
    [
      "unknown review timestamp",
      prMergedEvent(T0, H2),
      [reviewSubmittedEvent({ atMs: T0 - MIN, head: H2, unknownTime: true, evidence: "parsed" })],
      "unknown_time",
    ],
    [
      "unsigned structured self-report",
      prMergedEvent(T0, H2),
      [reviewSubmittedEvent({ atMs: T0 - MIN, head: H2, evidence: "structured", receiptId: null })],
      "missing_pass",
    ],
    [
      "Markdown-only same-family without verified receipt",
      prMergedEvent(T0, H2),
      [reviewSubmittedEvent({ atMs: T0 - MIN, head: H2, authorFamily: "claude", reviewerFamily: "claude", evidence: "parsed" })],
      "missing_pass",
    ],
  ] as const) {
    const runner = createRunner();
    runner.step(0, { events: [mergeEv, ...reviews], last_pr_poll_at: T0 });
    runner.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
    runner.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
    runner.step(5 * MIN);
    const out = runner.step(5 * MIN + 30_000);
    assert.equal(out.alerts.length, 1, label);
    assert.deepEqual(
      [out.alerts[0].payload.severity, out.alerts[0].payload.channels, out.w03.findings[0].reason],
      ["warning", ["local", "inbox"], expectedReason],
      label,
    );
  }

  // 2. Complete verified receipts proving wrong_head (old H1 passed, H2 merged), same_family, and post_merge -> critical (local + lark).
  for (const [label, reviewEv, expectedReason] of [
    [
      "wrong_head (old H1 passed, H2 merged)",
      reviewSubmittedEvent({ atMs: T0 - 2 * MIN, head: H1, evidence: "verified" }),
      "wrong_head",
    ],
    [
      "same_family (verified Claude reviewing Claude)",
      reviewSubmittedEvent({ atMs: T0 - 2 * MIN, head: H2, authorFamily: "claude", reviewerFamily: "claude", evidence: "verified" }),
      "same_family",
    ],
    [
      "post_merge (verified review submitted after merge)",
      reviewSubmittedEvent({ atMs: T0 + MIN, observedMs: T0 + MIN, head: H2, evidence: "verified" }),
      "post_merge",
    ],
  ] as const) {
    const runner = createRunner();
    const mergeReceipt = prMergedEvent(T0, H2, "receipt");
    runner.step(0, { events: [mergeReceipt], last_pr_poll_at: T0 });
    runner.step(2 * MIN, { events: [reviewEv], last_pr_poll_at: T0 + 2 * MIN });
    runner.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
    assert.deepEqual(runner.step(5 * MIN).alerts, []);
    const out = runner.step(5 * MIN + 30_000);
    assert.equal(out.alerts.length, 1, label);
    assert.deepEqual(
      [out.alerts[0].payload.transition, out.alerts[0].payload.severity, out.alerts[0].payload.channels, out.w03.findings[0].reason],
      ["open", "critical", ["local", "lark"], expectedReason],
      label,
    );
  }

  // 3. Warning opens first (no review), then verified same-family receipt arrives -> escalates open -> escalated!
  const esc = createRunner();
  esc.step(0, { events: [prMergedEvent(T0, H3, "receipt")], last_pr_poll_at: T0 });
  esc.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
  esc.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  esc.step(5 * MIN);
  const warnOpen = esc.step(5 * MIN + 30_000);
  assert.equal(warnOpen.alerts[0].payload.severity, "warning");
  const sameFamReceipt = reviewSubmittedEvent({
    atMs: T0 - MIN,
    observedMs: T0 + 6 * MIN,
    head: H3,
    authorFamily: "gpt",
    reviewerFamily: "gpt",
    evidence: "verified",
  });
  assert.deepEqual(esc.step(6 * MIN, { events: [sameFamReceipt] }).alerts, []);
  const escalated = esc.step(6 * MIN + 30_000);
  assert.equal(escalated.alerts.length, 1);
  assert.deepEqual(
    [escalated.alerts[0].payload.transition, escalated.alerts[0].payload.severity, escalated.alerts[0].payload.channels, escalated.alerts[0].payload.alert_key],
    ["escalate", "critical", ["local", "lark"], warnOpen.alerts[0].payload.alert_key],
  );

  // 4. Confirmed pure-test / mock exception is listed separately in w03.exceptions and never alerts;
  //    an exception bound to old H1 never exempts H2!
  const exRunner = createRunner();
  const exH1 = externalSignalEvent({
    atMs: T0,
    kind: "exception",
    repo: REPO,
    pr: PR_NUM,
    head: H1,
    targetId: sha256(canonicalJson([SLUG, REPO, PR_NUM, H1])),
  });
  const exStep = exRunner.step(0, { events: [prMergedEvent(T0, H1), exH1], last_pr_poll_at: T0 });
  assert.equal(exStep.w03.exceptions.length, 1);
  assert.deepEqual(exStep.w03.exceptions[0], { repo: REPO, pr: PR_NUM, head_oid: H1, receipt_id: exH1.payload.receipt_id });
  exRunner.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
  exRunner.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  assert.deepEqual(exRunner.step(5 * MIN).alerts, []);
  assert.deepEqual(exRunner.step(5 * MIN + 30_000).alerts, []);

  // Exception on H1 does NOT exempt PR #348 merged at H2.
  const wrongEx = createRunner();
  const exOld = externalSignalEvent({
    atMs: T0,
    kind: "exception",
    repo: REPO,
    pr: 348,
    head: H1,
    targetId: sha256(canonicalJson([SLUG, REPO, 348, H1])),
  });
  wrongEx.step(0, { events: [prMergedEvent(T0, H2, "author", REPO, 348), exOld], last_pr_poll_at: T0 });
  wrongEx.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
  wrongEx.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  wrongEx.step(5 * MIN);
  const notExempt = wrongEx.step(5 * MIN + 30_000);
  assert.equal(notExempt.w03.exceptions.length, 0);
  assert.equal(notExempt.alerts.length, 1);
});

// ---- 3. W04 (Researcher & PM Thread Resolution) -----------------------------------------------

test("W04: auto/merged 紧急、manual 待核警告、旧 fable/research-* 推断角色仅本机提示、显式 worker 排除与 2 min 补证消警", () => {
  // (A) 2-min grace supplement: explicit researcher auto-resolved at t=0, approval receipt arrives at 1m30s -> 0 alerts!
  const graceRunner = createRunner();
  graceRunner.step(0, {
    events: [resolvedEvent({ atMs: T0, threadId: "t-0100", role: "researcher", roleSource: "explicit", profile: "research-gpt", reason: "auto" })],
  });
  assert.equal(phaseOf(graceRunner.state.incidents, w04AlertKey(SLUG, "t-0100")), "candidate");
  assert.deepEqual(graceRunner.step(2 * MIN - 1000).alerts, [], "2m - 1s stays in grace");

  const approval = externalSignalEvent({
    atMs: T0 + 90_000,
    kind: "resolve_approval",
    threadId: "t-0100",
    targetId: sha256(canonicalJson([SLUG, "t-0100"])),
  });
  const cancelled = graceRunner.step(2 * MIN - 500, { events: [approval] });
  assert.deepEqual(cancelled.alerts, []);
  assert.equal(phaseOf(graceRunner.state.incidents, w04AlertKey(SLUG, "t-0100")), "normal");
  assert.deepEqual(graceRunner.step(3 * MIN).alerts, []);

  // (B) Role x Profile x Reason cross matrix after 2 min + 2 samples.
  const matrix = createRunner();
  const events: TelemetryEvent[] = [
    // 1–3: Explicit researcher (including PM profile) with auto / merged / reviewed PR merged -> critical (local + lark).
    resolvedEvent({ atMs: T0, threadId: "t-0101", role: "researcher", roleSource: "explicit", profile: "research-gpt", reason: "auto" }),
    resolvedEvent({ atMs: T0, threadId: "t-0102", role: "researcher", roleSource: "explicit", profile: "pm-antigravity", taskType: "pm", reason: "merged" }),
    resolvedEvent({ atMs: T0, threadId: "t-0103", role: "researcher", roleSource: "explicit", profile: "pm-claude", reason: "reviewed PR merged" }),
    // 4: Explicit researcher with manual and no approval_id -> warning pending check (local + inbox), not claiming violation.
    resolvedEvent({ atMs: T0, threadId: "t-0104", role: "researcher", roleSource: "explicit", profile: "research-claude", reason: "manual" }),
    // 5–6: Legacy inferred role on fable / research-* -> info local prompt only (["local"]).
    resolvedEvent({ atMs: T0, threadId: "t-0105", role: "worker", roleSource: "inferred", profile: "fable", reason: "auto" }),
    resolvedEvent({ atMs: T0, threadId: "t-0106", role: "researcher", roleSource: "inferred", profile: "research-antigravity", reason: "manual" }),
    // 7–9: Explicit worker on research-* / fable / pm-* -> EXCLUDED!
    resolvedEvent({ atMs: T0, threadId: "t-0107", role: "worker", roleSource: "explicit", profile: "research-gpt", reason: "merged" }),
    resolvedEvent({ atMs: T0, threadId: "t-0108", role: "worker", roleSource: "explicit", profile: "fable", reason: "auto" }),
    resolvedEvent({ atMs: T0, threadId: "t-0109", role: "worker", roleSource: "explicit", profile: "pm-gpt", reason: "auto" }),
    // 10: Explicit researcher with inline approval_id -> CLEARED!
    resolvedEvent({ atMs: T0, threadId: "t-0110", role: "researcher", roleSource: "explicit", profile: "research-gpt", reason: "manual", approvalId: hash("user-approved") }),
    // 11: Reviewer -> EXCLUDED!
    resolvedEvent({ atMs: T0, threadId: "t-0111", role: "reviewer", roleSource: "explicit", profile: "reviewer-gpt", reason: "reviewed PR merged" }),
  ];

  matrix.step(0, { events });
  assert.deepEqual(matrix.step(2 * MIN - 1000).alerts, []);
  assert.deepEqual(matrix.step(2 * MIN).alerts, [], "sample 1 after 2m grace");
  const fired = matrix.step(2 * MIN + 30_000);

  const byThread = new Map(fired.alerts.map((a) => [a.thread_id, a.payload]));
  assert.equal(fired.alerts.length, 6);
  for (const id of ["t-0101", "t-0102", "t-0103"]) {
    assert.deepEqual([byThread.get(id)?.severity, byThread.get(id)?.channels], ["critical", ["local", "lark"]], id);
  }
  assert.deepEqual([byThread.get("t-0104")?.severity, byThread.get("t-0104")?.channels], ["warning", ["local", "inbox"]]);
  assert.equal(fired.w04.findings.find((f) => f.thread_id === "t-0104")?.classification, "manual_missing_approval");
  for (const id of ["t-0105", "t-0106"]) {
    assert.deepEqual([byThread.get(id)?.severity, byThread.get(id)?.channels], ["info", ["local"]], id);
    assert.equal(fired.w04.findings.find((f) => f.thread_id === id)?.classification, "inferred_role_check");
  }
  for (const excluded of ["t-0107", "t-0108", "t-0109", "t-0110", "t-0111"]) {
    assert.equal(byThread.has(excluded), false, `${excluded} must not alert`);
    assert.equal(phaseOf(matrix.state.incidents, w04AlertKey(SLUG, excluded)), "normal");
  }

  // 24h cooldown check on W04.
  assert.equal(matrix.step(3 * MIN).cards.every((c) => !c.due), true);
  assert.equal(matrix.step(2 * MIN + 30_000 + W04_COOLDOWN_MS - 1000).cards.every((c) => !c.due), true);
});

// ---- 4. W06 (Thread Restart Oscillation) ------------------------------------------------------

test("W06: 15m/3 次警告、30m/5 次无推进升级紧急、有新 H 或新报告推进不升级、排除 recheck/计划交接/重复命令、切档链与未知原因不归咎模型", () => {
  const tid = "t-0200";
  const initialLaunch = randomUUID();
  const started = makeEvent<"thread.started">({
    ...baseFields(T0),
    event: "thread.started",
    thread_id: tid,
    launch_id: initialLaunch,
    role: "worker",
    role_source: "explicit",
    profile: "worker-l0-gpt",
    provider: "codex",
    model: "gpt-6.1-terra",
    family: "gpt",
    outcome: "ok",
    source: "run",
    payload: { executor: "run" },
  });

  // (A) Ignored restarts: explicit recheck, planned handoff (planned: true & clean pane handoff), unconfirmed launch,
  //     duplicate launch_id (repeated command), initial launch replay, backfilled restart.
  const unconfirmedId = randomUUID();
  const plannedId = randomUUID();
  const panePrev = randomUUID();
  const paneNext = randomUUID();
  const real1 = randomUUID();
  const real2 = randomUUID();
  const real3 = randomUUID();

  const runner = createRunner();
  runner.step(0, {
    events: [
      started,
      // Excluded 1: explicit recheck
      restartedEvent({ atMs: T0 + 10_000, threadId: tid, reason: "recheck" }),
      // Excluded 2: planned launch.observed(planned: true)
      launchObservedEvent({ atMs: T0 + 20_000, threadId: tid, launchId: plannedId, stage: "confirmed", planned: true }),
      restartedEvent({ atMs: T0 + 20_000, threadId: tid, launchId: plannedId, reason: "grant" }),
      // Excluded 3: legacy pane -> run clean idle handoff (fresh: false)
      launchObservedEvent({ atMs: T0 + 25_000, threadId: tid, launchId: panePrev, executor: "pane", stage: "exited", outcome: "ok" }),
      restartedEvent({ atMs: T0 + 26_000, threadId: tid, launchId: paneNext, previousLaunch: panePrev, fresh: false, reason: "manual" }),
      // Excluded 4: unconfirmed launch
      launchObservedEvent({ atMs: T0 + 30_000, threadId: tid, launchId: unconfirmedId, stage: "unconfirmed", outcome: "uncertain" }),
      restartedEvent({ atMs: T0 + 30_000, threadId: tid, launchId: unconfirmedId, reason: "unknown" }),
      // Excluded 5: backfilled restart
      restartedEvent({ atMs: T0 + 35_000, threadId: tid, backfilled: true }),
      // Real restart 1 & duplicate command with same launch_id
      restartedEvent({
        atMs: T0 + 1 * MIN,
        threadId: tid,
        launchId: real1,
        previousLaunch: initialLaunch,
        fromProfile: "worker-l0-gpt",
        toProfile: "worker-l1-claude",
        reason: "profile",
      }),
      restartedEvent({
        atMs: T0 + 1 * MIN,
        threadId: tid,
        launchId: real1,
        previousLaunch: initialLaunch,
        fromProfile: "worker-l0-gpt",
        toProfile: "worker-l1-claude",
        reason: "profile",
      }),
      // Real restart 2 (unknown reason, carries model, must NOT blame model!)
      restartedEvent({
        atMs: T0 + 5 * MIN,
        threadId: tid,
        launchId: real2,
        previousLaunch: real1,
        fromProfile: "worker-l1-claude",
        toProfile: "worker-l1-claude",
        reason: "unknown",
        model: "gpt-6.1-terra",
      }),
    ],
  });

  // Only 2 real restarts so far (< 3): zero findings, zero alerts.
  assert.deepEqual(runner.step(6 * MIN).w06.findings, []);
  assert.deepEqual(runner.step(6 * MIN + 30_000).alerts, []);

  // Real restart 3 at 10m (switches profile to worker-l2-antigravity) -> 3 in 15m -> Warning!
  const r3Ev = restartedEvent({
    atMs: T0 + 10 * MIN,
    threadId: tid,
    launchId: real3,
    previousLaunch: real2,
    fromProfile: "worker-l1-claude",
    toProfile: "worker-l2-antigravity",
    reason: "profile",
  });
  assert.deepEqual(runner.step(10 * MIN, { events: [r3Ev] }).alerts, [], "debounce sample 1");
  const warnStep = runner.step(10 * MIN + 30_000);
  assert.equal(warnStep.alerts.length, 1);
  assert.deepEqual(
    [warnStep.alerts[0].payload.rule, warnStep.alerts[0].payload.severity, warnStep.alerts[0].payload.channels],
    ["W06", "warning", ["local", "inbox"]],
  );
  const finding = warnStep.w06.findings[0];
  assert.deepEqual(finding.profile_chain, ["worker-l0-gpt", "worker-l1-claude", "worker-l2-antigravity"]);
  assert.equal(finding.switches.length, 2);
  assert.equal(finding.unknown_reason_count, 1);
  assert.equal(finding.model_attributed, false);
  assert.equal(finding.blamed_model, null);

  // Add restarts 4 and 5 within 30m WITHOUT new report or new H (only a PR comment metadata update on same H1!) -> escalates to Critical!
  const authorH1 = authorView({
    id: tid, title: tid, repo: "", origin: "", branch: "", base: "", status: "open", kind: "worktree",
    role: "worker", pr: PR_URL, pr_sequence: 1, pr_state: "OPEN",
    pr_summary: { state: "OPEN", review_decision: "", failing_checks: [], comment_count: 0, commenters: [], activity: {}, head_oid: H1 },
    cwd: "", thread_dir: "", directory: "", working_copy: null, launch: null, created: iso(T0),
  } as ThreadRecord)!;
  const authorCommentOnly = { ...authorH1, sequence: 2, metadata: hash("comment") };
  const metadataPrEvents = [
    ...prEvents(SLUG, null, authorH1, iso(T0 + 30_000)),
    ...prEvents(SLUG, authorH1, authorCommentOnly, iso(T0 + 15 * MIN)),
  ];
  const real4 = restartedEvent({ atMs: T0 + 18 * MIN, threadId: tid, previousLaunch: real3, reason: "recover" });
  const real5 = restartedEvent({ atMs: T0 + 24 * MIN, threadId: tid, previousLaunch: real4.launch_id, reason: "resume_failed" });

  runner.step(18 * MIN, { events: [...metadataPrEvents, real4] });
  assert.deepEqual(runner.step(24 * MIN, { events: [real5] }).alerts, [], "critical escalation sample 1");
  const critStep = runner.step(24 * MIN + 30_000);
  assert.equal(critStep.alerts.length, 1);
  assert.deepEqual(
    [critStep.alerts[0].payload.transition, critStep.alerts[0].payload.severity, critStep.alerts[0].payload.channels, critStep.w06.findings[0].progressed],
    ["escalate", "critical", ["local", "lark"], false],
  );

  // Rolling window expiry & recurrence: past t = 54m01s, all 5 restarts (1m..24m) are >30m old -> 2 samples recover, then new burst opens episode 2!
  assert.deepEqual(runner.step(55 * MIN).alerts, []);
  const recovered = runner.step(55 * MIN + 30_000);
  assert.equal(recovered.alerts.length, 1);
  assert.deepEqual([recovered.alerts[0].payload.transition, recovered.alerts[0].payload.episode], ["recover", 1]);

  const burst = [0, 10_000, 20_000].map((d) => restartedEvent({ atMs: T0 + 56 * MIN + d, threadId: tid, fresh: true, reason: "manual" }));
  assert.deepEqual(runner.step(56 * MIN + 20_000, { events: burst }).alerts, []);
  const recurred = runner.step(56 * MIN + 50_000);
  assert.equal(recurred.alerts.length, 1);
  assert.deepEqual([recurred.alerts[0].payload.transition, recurred.alerts[0].payload.episode], ["open", 2]);
  assert.equal(W06_COOLDOWN_MS, 30 * MIN);

  // (B) 5 restarts in 30m WITH new H progress (H1 -> H2) or new report.captured -> does NOT escalate to critical!
  for (const progressKind of ["head", "report"] as const) {
    const pRunner = createRunner();
    const initialPr = prEvents(SLUG, null, authorH1, iso(T0));
    const five = [1, 6, 12, 18, 24].map((m) => restartedEvent({ atMs: T0 + m * MIN, threadId: "t-0201", reason: "recover" }));
    const progressEvents: TelemetryEvent[] = progressKind === "head"
      ? prEvents(SLUG, authorH1, { ...authorH1, thread: "t-0201", sequence: 2, head_oid: H2 }, iso(T0 + 15 * MIN))
      : [
          makeEvent<"report.captured">({
            ...baseFields(T0 + 15 * MIN),
            event: "report.captured",
            thread_id: "t-0201",
            source: "activity",
            payload: { report_hash: hash("new-report-v2"), parse: "not_review" },
          }),
        ];
    const seededPr = initialPr.map((ev) =>
      makeEvent({ ...ev, thread_id: "t-0201" } as unknown as TelemetryFact),
    );
    pRunner.step(24 * MIN, { events: [...seededPr, ...five, ...progressEvents] });
    const checked = pRunner.step(24 * MIN + 30_000);
    assert.equal(checked.w06.findings[0].count_30m, 5);
    assert.equal(checked.w06.findings[0].progressed, true, progressKind);
    assert.equal(checked.w06.findings[0].severity, "warning", `${progressKind} progress must prevent critical escalation`);
    assert.equal(checked.alerts[0].payload.severity, "warning");
    assert.deepEqual(checked.alerts[0].payload.channels, ["local", "inbox"]);
  }
});

// ---- 5. T3 / End-to-End Integration with E01–E06 on Disposable --root -------------------------

test("T3 / E08 端到端：一次性 --root 下串联 E03/E04/E06 扫描与 E02 账本落盘，TP 原目录与收件箱零改动且零泄密", async (t) => {
  const { root, project } = tempFixture(t);

  // Seed threads: an unapproved auto-resolved researcher thread with secret title/report, plus inbox items & run deliveries.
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

  // Populate inbox (seen, done, unhandled) and run sent/claimed receipts to verify T3 read-only invariant.
  const seenItem = inbox.write(project, "thread-completion", "t-0301", "completed", SECRET, SECRET, `completed:${researcher.report_hash}`);
  const doneItem = inbox.write(project, "thread-state", "t-0301", "resolved", SECRET, SECRET, "resolved:t-0301");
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

  // Baseline snapshot while t-0301 is open, then transition t-0301 -> resolved (reason: "auto").
  let rulesState: RulesState | undefined;
  rulesState = evaluateRules(rulesState, { project: SLUG, threads: [researcher], seed_baseline: true }, T0).state;

  const resolvedRecord: ThreadRecord = {
    ...researcher,
    status: "resolved",
    archived_at: iso(T0 + MIN),
    resolved_reason: "auto",
  };
  writeJson(project.path("threads", "t-0301.json"), resolvedRecord);

  // Capture exact filesystem snapshot of all non-telemetry TP project files before Watcher scans & evaluates.
  const beforeTpFiles = treeSnapshot(project.dir);

  const inboxScan = scanInbox(project, T0 + MIN, {}, [resolvedRecord]);
  const launchEvents = await scanLaunches(project, { observedAt: iso(T0 + MIN), backfilled: true });
  const reviewScan = scanReviews(project, iso(T0 + MIN));
  assert.equal(launchEvents.filter((e) => e.event === "thread.prompted").length, 1, "sent + claimed coexist as one delivery");

  // Step 1 at T0 + 1m: t-0301 transitions open -> resolved("auto"), enters 2-min W04 grace candidate.
  const step1 = evaluateRules(
    rulesState,
    { project: SLUG, threads: [resolvedRecord], events: [...inboxScan.events, ...reviewScan.events] },
    T0 + MIN,
  );
  assert.equal(step1.derived_events.filter((e) => e.event === "thread.resolved").length, 1);
  assert.deepEqual(step1.alerts, []);

  // Persist checkpoint across simulated process restart, then advance past 2-min grace (T0 + 3m and T0 + 3m30s).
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

  // Another restart while active: must NOT open a second episode!
  const reloaded3 = deserializeRulesState(serializeRulesState(step3.state), SLUG);
  const step4 = evaluateRules(reloaded3, { project: SLUG, threads: [resolvedRecord] }, T0 + 4 * MIN);
  assert.deepEqual(step4.alerts, []);

  // Verify zero mutation of TP's own directories (threads/, inbox/, inbox/done/, .state/) before writing telemetry!
  assert.deepEqual(treeSnapshot(project.dir), beforeTpFiles);

  // Commit derived thread.resolved + watcher.alert into E02 telemetry store and query via E01 CLI.
  await withTelemetryStore(root, (store) => {
    const writer = store(SLUG);
    for (const ev of [...step1.derived_events, ...step3.alerts]) writer.enqueue(ev);
    assert.equal(writer.flush(), true);
  });

  assert.deepEqual(
    treeSnapshot(project.dir).filter(([name]) => !String(name).startsWith("telemetry")),
    beforeTpFiles,
    "only telemetry/ changed; seen, ack, done and inbox contents are untouched",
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

  // Secret scan across ledger, CLI stdout, and serialized checkpoints.
  const ledgerText = readFileSync(project.path("telemetry", "events.jsonl"), "utf8");
  for (const blob of [ledgerText, cliOut.stdout, persisted1, serializeRulesState(step4.state)]) {
    assert.equal(blob.includes(SECRET), false, "synthetic secret marker must never leak");
  }
  void launchModels(project);
  void launchBinder(new Map());
});

test("对抗边界回归：新轮跨族放行覆盖旧轮同族、受审 H 被明确退回不误判错 H、缺样/休眠冻结宽限计时与授权撤销复发", () => {
  // 1. R1 same-family pass on H2 followed by R2 pre-merge cross-family pass on H2 -> cleared, zero alerts!
  const rClear = createRunner();
  rClear.step(0, {
    events: [
      prMergedEvent(T0, H2, "receipt"),
      reviewSubmittedEvent({
        atMs: T0 - 4 * MIN,
        reviewer: "t-0528",
        head: H2,
        round: 1,
        authorFamily: "gpt",
        reviewerFamily: "gpt",
        evidence: "verified",
      }),
      reviewSubmittedEvent({
        atMs: T0 - 2 * MIN,
        reviewer: "t-0529",
        head: H2,
        round: 2,
        authorFamily: "gpt",
        reviewerFamily: "claude",
        evidence: "verified",
      }),
    ],
    last_pr_poll_at: T0,
  });
  rClear.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
  rClear.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  assert.deepEqual(rClear.step(5 * MIN).alerts, []);
  const afterR2 = rClear.step(5 * MIN + 30_000);
  assert.deepEqual(afterR2.alerts, []);
  assert.deepEqual(afterR2.w03.cleared, [{ repo: REPO, pr: PR_NUM, head_oid: H2 }]);

  // 2. R1 passed H1, then R2 reviewed H2 and REJECTED H2 -> H2 WAS reviewed (and blocked), so reason is missing_pass (warning), not wrong_head.
  const rBlocked = createRunner();
  rBlocked.step(0, {
    events: [
      prMergedEvent(T0, H2, "receipt"),
      reviewSubmittedEvent({ atMs: T0 - 5 * MIN, head: H1, round: 1, verdict: "pass", evidence: "verified" }),
      reviewSubmittedEvent({ atMs: T0 - 2 * MIN, head: H2, round: 2, verdict: "reject", blocking: 1, evidence: "verified" }),
    ],
    last_pr_poll_at: T0,
  });
  rBlocked.step(2 * MIN, { last_pr_poll_at: T0 + 2 * MIN });
  rBlocked.step(4 * MIN, { last_pr_poll_at: T0 + 4 * MIN });
  rBlocked.step(5 * MIN);
  const blockedOut = rBlocked.step(5 * MIN + 30_000);
  assert.equal(blockedOut.w03.findings[0].reason, "missing_pass");
  assert.equal(blockedOut.alerts[0].payload.severity, "warning");

  // 3. Host sleep (suspended) or missing data during W04 2-min grace freezes the grace clock instead of prematurely firing,
  //    and revoking a later approval after recovery opens episode 2.
  const rFreeze = createRunner();
  rFreeze.step(0, {
    events: [resolvedEvent({ atMs: T0, threadId: "t-0400", role: "researcher", roleSource: "explicit", profile: "research-gpt", reason: "auto" })],
  });
  // Host sleeps for 5 minutes: grace clock shifts by 5m, so at 5m + 1m (only 1m measured!) it is STILL in grace!
  rFreeze.step(5 * MIN, { suspended: true });
  assert.equal(rFreeze.step(6 * MIN).w04.findings[0].grace, true);
  // At 7m (2m measured awake time), grace ends -> 2 samples open episode 1.
  assert.deepEqual(rFreeze.step(7 * MIN).alerts, []);
  const ep1 = rFreeze.step(7 * MIN + 30_000);
  assert.deepEqual([ep1.alerts[0].payload.transition, ep1.alerts[0].payload.episode], ["open", 1]);

  // Late approval recovers episode 1 after 2 samples; subsequent revocation opens episode 2!
  const approveSig = externalSignalEvent({
    atMs: T0 + 8 * MIN,
    kind: "resolve_approval",
    threadId: "t-0400",
    targetId: sha256(canonicalJson([SLUG, "t-0400"])),
    decision: "confirmed",
  });
  assert.deepEqual(rFreeze.step(8 * MIN, { events: [approveSig] }).alerts, []);
  const rec1 = rFreeze.step(8 * MIN + 30_000);
  assert.deepEqual([rec1.alerts[0].payload.transition, rec1.alerts[0].payload.episode], ["recover", 1]);

  const revokeSig = externalSignalEvent({
    atMs: T0 + 9 * MIN,
    kind: "resolve_approval",
    threadId: "t-0400",
    targetId: sha256(canonicalJson([SLUG, "t-0400"])),
    decision: "revoked",
  });
  assert.deepEqual(rFreeze.step(9 * MIN, { events: [revokeSig] }).alerts, []);
  const ep2 = rFreeze.step(9 * MIN + 30_000);
  assert.deepEqual([ep2.alerts[0].payload.transition, ep2.alerts[0].payload.episode], ["open", 2]);

  // 4. RulesState serialization rejects tampered digests and project mismatches.
  const wire = serializeRulesState(rFreeze.state);
  assert.throws(() => deserializeRulesState(wire.replace('"episode":2', '"episode":1'), SLUG), /摘要不匹配/);
  assert.throws(() => deserializeRulesState(wire, "wrong-slug"), /不匹配/);
});
