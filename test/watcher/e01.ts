import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { writeJson } from "../../orchestrator/lib.ts";
import { create } from "../../orchestrator/project.ts";
import {
  canonicalJson, computeEventId, factKey, parseEventLine, serializeEventLine, validateEvent,
  type EventName, type FactKey, type TelemetryEvent, type TelemetryFact,
} from "../../orchestrator/telemetry/codec.ts";
import schema from "../../orchestrator/telemetry/event.schema.json" with { type: "json" };

const thread = "t-0710", launch = "034ba4a9-0e1d-48a2-a798-890e007abbcb";
const hash = "a".repeat(64), other = "b".repeat(64), turn = "00000000-1234-4000-8000-123456789abc";
const report = "96f6860564f661573118cf1f83c78c82f7d1a26799827bad47c9dd914a5484de";
const at = "2026-12-15T10:03:00.000Z", repo = "example/demo", pr = 18;
const base = {
  schema_version: 1, project: "example", ts: at, observed_at: at, time_quality: "source", thread_id: thread,
  launch_id: launch, role: "worker", role_source: "explicit", profile: "worker", provider: "codex", model: "gpt-example",
  family: "gpt", repo, pr, issue: 15, head_oid: "b0675a356be6fdd211e6705ec2583fd3a51f06d0", round: 1,
  policy_version: hash, task_type: "bug", duration_ms: null, outcome: "ok", source: "thread", backfilled: false, quality: "exact",
} as const;
const common = { ...base, missing: [] };
const prData = { state: "OPEN", sequence: 2, change: "snapshot", evidence: "author" } as const;

// Each expected key is supplied independently of the encoder.
const examples: [TelemetryFact, FactKey][] = [
  [{ ...common, event: "thread.recorded", payload: { kind: "worktree" } }, [thread]],
  [{ ...common, event: "task.assigned", source: "assignment", payload: {
    receipt_id: hash, cluster_id: other, complexity: "small", arm: "a", probe: true, pm_first: false, research_tier: null,
  } }, [thread]],
  [{ ...common, event: "launch.observed", source: "run", payload: { executor: "run", stage: "confirmed", planned: true } }, [launch, "confirmed"]],
  [{ ...common, event: "thread.started", payload: { executor: "pane" } }, [thread, launch]],
  [{ ...common, event: "thread.restarted", payload: {
    previous_launch: turn, from_profile: null, to_profile: "worker", fresh: false, reason: "recover",
  } }, [thread, launch]],
  [{ ...common, event: "thread.prompted", outcome: "accepted", source: "queue", payload: {
    delivery_id: hash, at_ms: 123456, purpose: "repair", steer: true, review_id: other,
  } }, [thread, hash, 123456]],
  [{ ...common, event: "inbox.changed", source: "inbox", payload: {
    item_id: hash, stage: "created", kind: "completion", silent: false, report_hash: report,
  } }, [hash, "created"]],
  [{ ...common, event: "report.captured", source: "activity", payload: { report_hash: report, parse: "parsed" } }, [thread, report]],
  [{ ...common, event: "pr.observed", source: "ticker", payload: prData },
    [repo, pr, thread, "60c7b58419b7b8116e8a82594433f1e4424d1a190760ad173d9c12a3504a53c4"]],
  [{ ...common, event: "pr.opened", source: "ticker", payload: { ...prData, change: "first" } }, [repo, pr]],
  [{ ...common, event: "pr.updated", source: "ticker", payload: { ...prData, change: "head" } }, [repo, pr, thread, 2]],
  [{ ...common, event: "pr.merged", source: "ticker", outcome: "merged", payload: { ...prData, state: "MERGED" } }, [repo, pr]],
  [{ ...common, event: "review.submitted", role: "reviewer", source: "receipt", outcome: "reject", duration_ms: 180000, payload: {
    report_hash: report, author_thread: "t-0709", author_family: "claude", cross_family: true, verdict: "reject", score_pct: 78.5,
    p0: 0, p1: 1, p2: 0, p3: 0, attributed_p1: 1, blocking_p01: 1, rule_ids: ["CONC-01"], evidence: "verified", receipt_id: hash,
  } }, [thread, report]],
  [{ ...common, event: "thread.resolved", outcome: "resolved", payload: { reason: "manual", approval_id: null } }, [thread]],
  [{ ...common, event: "cleanup.completed", thread_id: null, source: "gc", outcome: "removed", payload: {
    resource: "runs", resource_id: hash, attempt_id: other, released_bytes: 0, residual_bytes: null, measurement: "blocks", reason: "none",
  } }, [null, hash, other]],
  [{ ...common, event: "agent.error", source: "runner", outcome: "error", payload: {
    phase: "startup", cause: "environment_init", incident_id: hash, retryable: null,
  } }, [launch, hash]],
  [{ ...common, event: "sandbox.denied", source: "sandbox", outcome: "denied", payload: {
    phase: "tool", cause: "eperm", incident_id: hash, capability: "workspace", origin: "runtime",
  } }, [launch, hash]],
  [{ ...common, event: "coordinator.turn", role: "coordinator", thread_id: null, payload: {
    turn_id: turn, stage: "begin", progress_seq: 0,
  } }, [launch, turn, "begin"]],
  [{ ...common, event: "quota.sampled", source: "quota", payload: {
    sample_id: hash, quota_provider: "codex", pool: "model", window_min: 60, remaining_pct: 53.25,
    resets_at: at, availability: "available", failure: null,
  } }, ["worker", hash]],
  [{ ...common, event: "change.observed", source: "inventory", payload: {
    scope_digest: hash, batch_id: other, chunk: 0, chunks: 1, file_ids: [hash, other], method: "measured", expires_at: at,
  } }, [thread, launch, hash]],
  [{ ...common, event: "friction.span", source: "ci", payload: {
    incident_id: hash, span_id: other, phase: "test", cause: "ci_flake", capability: "test_runtime", known_failure_id: null, confirmed: true,
  } }, [hash, other]],
  [{ ...common, event: "external.signal", source: "receipt", payload: {
    receipt_id: hash, kind: "merge", target_id: other, merge_oid: hash, severity: null, decision: "confirmed",
  } }, [hash]],
  [{ ...common, event: "watcher.alert", source: "watcher", outcome: "open", payload: {
    alert_key: hash, rule: "W01", episode: 1, transition: "open", severity: "warning", channels: ["local", "inbox"], subject_id: other,
  } }, [hash, 1, "open"]],
];

function sample(name: EventName): TelemetryEvent {
  const [fact, key] = examples.find(([entry]) => entry.event === name)!;
  return { ...fact, event_id: computeEventId(fact.project, name, key) };
}

test("v1 covers the complete, closed Draft 2020-12 dictionary", () => {
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.equal(schema.additionalProperties, false);
  assert.equal(examples.length, 23);
  assert.deepEqual(examples.map(([fact]) => fact.event), schema.properties.event.enum);
  assert.deepEqual(schema.oneOf.map(branch => branch.properties.event.const), schema.properties.event.enum);
  assert.deepEqual(Object.keys(schema.properties).sort(), schema.required.toSorted());
});

for (const [fact, key] of examples) {
  test("v1 key, validation and line round trip for " + fact.event, () => {
    const event = sample(fact.event);
    assert.deepEqual(factKey(fact), key);
    validateEvent(event);
    const line = serializeEventLine(event);
    assert.equal(line.split("\n").length, 2);
    assert.ok(line.endsWith("\n"));
    assert.deepEqual(parseEventLine(line), event);
    assert.deepEqual(parseEventLine(line.slice(0, -1)), event);
    assert.equal(serializeEventLine(parseEventLine(line)), line);
  });
}

test("v1 accepts the Triager role in thread events", () => {
  for (const name of ["thread.recorded", "thread.started", "thread.restarted", "thread.prompted"] as const) {
    const event = { ...sample(name), role: "triager" as const, profile: "Triager" };
    assert.deepEqual(parseEventLine(serializeEventLine(event)), event);
  }
});

test("canonical JSON sorts nested names including numeric-looking names, preserves arrays and matches the published SHA-256", () => {
  assert.equal(canonicalJson({ z: ["甲", false, { b: 0, a: null }], "2": 2, "10": 10, a: true }),
    '{"10":10,"2":2,"a":true,"z":["甲",false,{"a":null,"b":0}]}');
  const id = computeEventId("example", "review.submitted", [thread, report]);
  assert.equal(id, "d8096e5e618cbd3316adfe89e9423e8e6c80c16807f6e7d8f79507695c3f794d");
  assert.equal(computeEventId("example", "thread.recorded", [thread]), "2ec0a00da7d46ebcff61e62d81c21f974c5f450a71e2fe43dd1e0f12fc019286");
  assert.notEqual(id, computeEventId("example", "review.submitted", [report, thread]));
  assert.notEqual(id, computeEventId("example", "report.captured", [thread, report]));
  assert.notEqual(id, computeEventId("other", "review.submitted", [thread, report]));
  assert.throws(() => computeEventId("example", "thread.recorded", ["非 ASCII"]));
  assert.throws(() => computeEventId("../example", "thread.recorded", [thread]));
  const cyclic: unknown[] = [];
  cyclic.push(cyclic);
  for (const value of [NaN, Infinity, -Infinity, 0.5, 2 ** 53, undefined, 1n, Symbol(), new Date(), new Map(), [, 1], cyclic, "\ud800",
    { x: undefined }, { [Symbol()]: 0 }, { get hidden() { return false; } }, { toJSON: () => 1 }]) {
    assert.throws(() => canonicalJson(value));
  }
});

const recorded = sample("thread.recorded");
const invalid: [string, unknown][] = [];
for (const name of Object.keys(recorded)) {
  const value: Record<string, unknown> = { ...recorded };
  delete value[name];
  invalid.push(["missing " + name, value]);
}
for (const [fact] of examples) {
  const event = sample(fact.event);
  const payload = { ...event.payload, extra: "RAW_MARKER" };
  invalid.push([fact.event + " extra field", { ...event, payload }]);
  for (const name of Object.keys(event.payload)) {
    const fields: Record<string, unknown> = { ...event.payload };
    delete fields[name];
    invalid.push([fact.event + " missing " + name, { ...event, payload: fields }]);
  }
}
const badFields: Record<string, unknown[]> = {
  schema_version: [0, 2, "1"], event_id: ["", hash, "F".repeat(64), "ab", "g".repeat(64)],
  project: ["", "../demo", "-slug", "A", "x".repeat(41)], event: ["thread.opened", null], extra: ["RAW_MARKER"],
  ts: [null, "2025-02-29T00:00:00.000Z", "2026-12-15T24:00:00.000Z", "2026-12-15T10:03:00Z", "2026-12-15T10:03:00.000+00:00"],
  observed_at: [null, "now", "2026-12-15T10:02:59.999Z"], time_quality: ["unknown", "derived"],
  thread_id: [null, "t-123", "t-1234567890123", "t-test", "../t-0710"], launch_id: ["", "xxx", "urn:uuid:" + launch, launch.slice(1)],
  policy_version: [hash.toUpperCase(), hash.slice(1)], role: ["coordinator", "pm"], role_source: ["guessed"],
  profile: ["", "x".repeat(97), "x y"], provider: ["anything"], model: ["[x]", "a".repeat(129), "/tmp/x"], family: ["other"],
  repo: ["Repo/NAME", "a", "../repo", "a/b/c", "owner/../demo", "x/" + "y".repeat(101)],
  issue: [0, 1e9, 1.5], pr: [-1, "4"], head_oid: [hash.slice(0, 41), "A".repeat(40), "x".repeat(64)], round: [0, 1e9],
  task_type: ["fix"], duration_ms: [-1, 0.5, 2 ** 53], source: ["log"], backfilled: [0, "true"], quality: ["ok"],
  outcome: ["failed", "invalid"], missing: [["other"], ["duration_ms", "duration_ms"], ["outcome"], ["ts"], ["pr"], null],
  payload: [null, [], { kind: "invalid" }, { kind: "tab", prompt: "RAW_MARKER" }],
};
for (const [name, values] of Object.entries(badFields)) {
  for (const [i, value] of values.entries()) invalid.push([name + " #" + i, { ...recorded, [name]: value }]);
}
function badEvent(name: EventName, fields: object, payload?: object) {
  const event = sample(name);
  invalid.push([name + " " + JSON.stringify([fields, payload]), { ...event, ...fields, payload: { ...event.payload, ...payload } }]);
}
badEvent("thread.recorded", { ts: null, time_quality: "observed" });
badEvent("thread.recorded", { ts: "2026-12-15T10:02:00.000Z", time_quality: "observed" });
badEvent("thread.recorded", { thread_id: "t-0711" });
badEvent("launch.observed", { launch_id: null });
badEvent("thread.started", { role: null });
badEvent("thread.restarted", {}, { previous_launch: "not-uuid" });
badEvent("thread.prompted", { round: null });
badEvent("thread.prompted", {}, { review_id: null });
badEvent("thread.prompted", {}, { at_ms: -1 });
badEvent("inbox.changed", {}, { stage: "acked", report_hash: null });
badEvent("pr.opened", {}, { state: "MERGED" });
badEvent("pr.merged", {}, { state: "CLOSED" });
badEvent("pr.updated", {}, { sequence: null });
badEvent("pr.observed", { thread_id: null });
badEvent("review.submitted", { role: "worker" });
badEvent("review.submitted", { outcome: "pass" });
badEvent("review.submitted", { head_oid: null });
badEvent("review.submitted", { round: null });
for (const payload of [{ receipt_id: null }, { rule_ids: ["A", "A"] }, { rule_ids: Array.from({ length: 25 }, (_, i) => "x" + i) },
  { p0: -1 }, { p1: 1.5 }, { score_pct: -0.1 }, { score_pct: 100.1 }, { author_family: null }, { cross_family: false }]) {
  badEvent("review.submitted", {}, payload);
}
for (const outcome of ["blocked", "error", "retained", "already_gone"]) badEvent("cleanup.completed", { outcome });
badEvent("agent.error", { thread_id: null, launch_id: null });
badEvent("sandbox.denied", { launch_id: null });
badEvent("sandbox.denied", {}, { cause: "timeout" });
badEvent("coordinator.turn", { duration_ms: 0 });
badEvent("coordinator.turn", { thread_id: thread });
badEvent("quota.sampled", {}, { remaining_pct: 101 });
badEvent("quota.sampled", {}, { resets_at: "2026-11-31T10:03:00.000Z" });
badEvent("change.observed", {}, { file_ids: [hash, hash] });
badEvent("change.observed", {}, { file_ids: Array.from({ length: 65 }, (_, i) => i.toString(16).padStart(64, "0")) });
badEvent("external.signal", {}, { merge_oid: "abc" });
badEvent("watcher.alert", { backfilled: true });
badEvent("watcher.alert", { outcome: "recovered" });
badEvent("watcher.alert", {}, { rule: "W10" });
badEvent("watcher.alert", {}, { channels: ["local", "local"] });

test("all three entry points reject " + invalid.length + " invalid events without disclosing content", () => {
  assert.ok(invalid.length >= 80);
  for (const [why, value] of invalid) {
    const safe = (e: Error) => !e.message.includes("RAW_MARKER");
    assert.throws(() => validateEvent(value), safe, why);
    assert.throws(() => serializeEventLine(value), safe, why);
    assert.throws(() => parseEventLine(JSON.stringify(value) + "\n"), safe, why);
  }
});

test("observed time, unknown time, nullable fields, counts and incident and report identities", () => {
  validateEvent({ ...recorded, time_quality: "observed", duration_ms: 0, issue: 999999999, pr: 1 });
  validateEvent({ ...recorded, time_quality: "unknown", ts: null, missing: ["ts"], duration_ms: Number.MAX_SAFE_INTEGER });
  validateEvent({ ...recorded, ts: "2024-02-29T10:00:00.000Z", time_quality: "observed", backfilled: true, model: "group/demo[1]" });
  const error = sample("agent.error");
  validateEvent({ ...error, launch_id: null, event_id: computeEventId("example", error.event, [thread, hash]) });
  const ack = sample("inbox.changed");
  validateEvent({ ...ack, payload: { ...ack.payload, stage: "acked" },
    event_id: computeEventId("example", ack.event, [thread, report, "acked"]) });
  for (const [transition, outcome] of [["escalate", "escalated"], ["recover", "recovered"]]) {
    const alert = sample("watcher.alert");
    validateEvent({ ...alert, outcome, payload: { ...alert.payload, transition },
      event_id: computeEventId("example", alert.event, [hash, 1, transition]) });
  }
});

test("line framing charges the LF and wire bytes before parsing, and never echoes JSON fragments", () => {
  const line = serializeEventLine(recorded), full = line.padStart(8192);
  assert.deepEqual(parseEventLine(full), recorded);
  assert.deepEqual(parseEventLine(full.slice(0, -1)), recorded);
  for (const input of ["", "\n", " \n", "null", "[]", "RAW_MARKER", '{"RAW_MARKER":', "\n" + line, line + "\n", line + line,
    line.replace("\n", "\r\n"), " " + full, " " + full.slice(0, -1)]) {
    assert.throws(() => parseEventLine(input), (e: Error) => !e.message.includes("RAW_MARKER"));
  }
  assert.throws(() => parseEventLine("甲".repeat(3000)), RangeError);
});

test("raw JSON cannot hide a duplicate property or round an invalid number into range", () => {
  const line = serializeEventLine(sample("review.submitted"));
  assert.deepEqual(parseEventLine(line.replace("78.5", "7.850e1")), sample("review.submitted"));
  for (const [field, token] of [
    ['"issue":15', '"issue":15.0000000000000001'],
    ['"p1":1', '"p1":-1e-400'],
    ['"score_pct":78.5', '"score_pct":100.000000000000001'],
    ['"score_pct":78.5', '"score_pct":-1,"score_pct":78.5'],
    ['"issue":15', '"\\u0069ssue":"RAW_MARKER","issue":15'],
  ]) {
    assert.ok(line.includes(field));
    assert.throws(() => parseEventLine(line.replace(field, token)), (error: Error) => !error.message.includes("RAW_MARKER"), token);
  }
});

const cli = fileURLToPath(new URL("../../bin/tp.ts", import.meta.url));
const fixedTime = "data:text/javascript,Date.now%3D()%3D%3E" + Date.parse(at);

function fixture(context: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-watcher-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const project = create(root, "example");
  const tp = (code: number, ...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, ["--import", fixedTime, cli, "--root", root, ...args],
      { timeout: 30000, encoding: "utf8" });
    assert.equal(status, code, args.join(" ") + "\n" + stdout + stderr);
    assert.doesNotMatch(stdout + stderr, /RAW_MARKER/);
    if (!code) assert.equal(stderr, "");
    return stdout || stderr;
  };
  const snapshot = () => readdirSync(root, { recursive: true, withFileTypes: true }).map(entry => {
    const file = join(entry.parentPath, entry.name);
    return [file, entry.isFile() ? readFileSync(file) : null];
  });
  return { root, project, tp, snapshot };
}

test("status and events leave an unmonitored project alone and make missing data explicit", context => {
  const { tp, snapshot } = fixture(context);
  const before = snapshot();
  assert.match(tp(0, "watcher", "status"), /监护未运行/);
  const status = JSON.parse(tp(0, "watcher", "status", "--project", "example", "--json"));
  assert.equal(status.status, "not_running");
  assert.equal(status.heartbeat_at, null);
  const ledger = JSON.parse(tp(3, "watcher", "events", "example", "--json"));
  assert.equal(ledger.status, "missing");
  assert.deepEqual(ledger.events, []);
  assert.equal(ledger.bad_lines, 0);
  assert.deepEqual(snapshot(), before);
});

test("status reads service and project independently at 120 s, reports gaps, stale and malformed data safely", context => {
  const { root, tp, snapshot } = fixture(context);
  const dir = join(root, ".watcher"), daemon = join(dir, "daemon.json"), health = join(dir, "example", "health.json");
  mkdirSync(join(dir, "example"), { recursive: true });
  const stamp = (ms: number) => new Date(Date.parse(at) - ms).toISOString();
  const project = ["watcher", "status", "--project", "example"];
  writeJson(daemon, { heartbeat_at: stamp(120000), note: "RAW_MARKER" });
  assert.equal(JSON.parse(tp(0, "watcher", "status", "--json")).status, "healthy");
  assert.equal(JSON.parse(tp(0, ...project, "--json")).status, "not_running");
  writeJson(health, { last_ok: at, bad_lines: 1, dropped_known: 4, gaps: ["RAW_MARKER"] });
  const before = snapshot();
  const result = JSON.parse(tp(0, ...project, "--json"));
  assert.equal(result.status, "healthy");
  assert.equal(result.project, "example");
  assert.equal(result.gaps, 1);
  assert.equal(result.bad_lines, 1);
  assert.equal(result.dropped_known, 4);
  assert.deepEqual(snapshot(), before);
  writeJson(health, { last_ok: stamp(120001) });
  assert.match(tp(0, ...project), /监护数据已过期/);
  writeJson(health, { last_ok: at });
  writeJson(daemon, { heartbeat_at: stamp(120001) });
  assert.equal(JSON.parse(tp(0, ...project, "--json")).status, "stale");
  writeJson(daemon, { heartbeat_at: stamp(-1) });
  assert.equal(JSON.parse(tp(0, "watcher", "status", "--json")).status, "unknown");
  writeFileSync(daemon, "RAW_MARKER");
  assert.match(tp(5, "watcher", "status"), /无法读取/);
});

test("events validates complete lines, isolates projects, skips long lines, deduplicates before applying the limit and preserves file order", context => {
  const { project, tp, snapshot } = fixture(context);
  mkdirSync(project.path("telemetry"));
  const file = project.path("telemetry", "events.jsonl");
  const line = serializeEventLine(recorded);
  const another = { ...recorded, thread_id: "t-0711", event_id: computeEventId("example", recorded.event, ["t-0711"]) };
  const foreign = { ...recorded, project: "other", event_id: computeEventId("other", recorded.event, [thread]) };
  const started = sample("thread.started");
  // The first real line crosses a 64 KiB block boundary. The final complete JSON object lacks LF.
  writeFileSync(file, [
    "x".repeat(65500) + "\n", line, "RAW_MARKER\n", serializeEventLine(foreign), "\n", serializeEventLine(another),
    '{"schema_version":2}\n', "x".repeat(140000) + "\n", serializeEventLine(started), line, serializeEventLine(sample("thread.resolved")).trimEnd(),
  ].join(""));
  const before = snapshot(), args = ["watcher", "events", "example"];
  const all = JSON.parse(tp(0, ...args, "--json"));
  assert.deepEqual(all.events, [recorded, another, started]);
  assert.equal(all.partial, true);
  assert.equal(all.bad_lines, 7);
  assert.equal(all.duplicates, 1);
  assert.deepEqual(JSON.parse(tp(0, ...args, "--thread", thread, "--json")).events, [recorded, started]);
  assert.deepEqual(JSON.parse(tp(0, ...args, "--event", "thread.recorded", "--limit", "1", "--json")).events, [another]);
  assert.deepEqual(JSON.parse(tp(0, ...args, "--thread", thread, "--event", "thread.recorded", "--json")).events, [recorded]);
  assert.deepEqual(JSON.parse(tp(0, ...args, "--event", "pr.merged", "--json")).events, []);
  const page = JSON.parse(tp(0, ...args, "--limit", "2", "--json"));
  assert.equal(page.matched, 3);
  assert.deepEqual(page.events, [another, started]);
  assert.match(tp(0, ...args, "--limit", "1"), /thread\.started.*t-0710.*\n共 3 .*最近 1 .*\n.*7.*1/);
  assert.deepEqual(snapshot(), before);
  writeFileSync(file, "RAW_MARKER\n");
  assert.equal(JSON.parse(tp(3, ...args, "--json")).status, "invalid");
  writeFileSync(file, "");
  assert.equal(JSON.parse(tp(0, ...args, "--json")).status, "empty");
});

test("watcher refuses unknown actions, duplicate or unrelated flags, paths and unregistered projects", context => {
  const { root, tp, project } = fixture(context);
  mkdirSync(join(root, "foreign", ".state"), { recursive: true });
  writeJson(join(root, "foreign", ".state", "project.json"), { owner: "foreign", schemaVersion: 2 });
  writeFileSync(join(root, "foreign", "PROJECT.md"), "RAW_MARKER");
  symlinkSync(project.dir, join(root, "alias"));
  for (const args of [
    [], ["unknown"], ["status", "example"], ["status", "--event", "thread.recorded"], ["status", "--project", "../example"],
    ["status", "--project", "example", "--project", "example"], ["events"], ["events", "example", "--project", "example"],
    ["events", "../example"], ["events", project.dir], ["events", "foreign"], ["events", "alias"], ["events", "example", "--json", "--json"],
    ["events", "example", "--thread", "../t-0001"], ["events", "example", "--event", "unknown"],
    ...["0", "-1", "1.5", "1e2", "9007199254740992"].map(n => ["events", "example", "--limit", n]),
  ]) tp(2, "watcher", ...args);
  mkdirSync(project.path("telemetry"));
  symlinkSync(project.path("PROJECT.md"), project.path("telemetry", "events.jsonl"));
  assert.match(tp(5, "watcher", "events", "example"), /无法读取/);
});

test("help lists both read-only commands while existing commands keep their JSON and strict options", context => {
  const { tp } = fixture(context);
  const help = tp(0, "help");
  for (const entry of [
    "tp ticker tick <slug>", "tp thread events <slug> <id> [--frontend ID] [--cursor CURSOR] [--json]",
    "tp watcher status [--project SLUG] [--json]", "tp watcher events <slug> [--event NAME] [--thread ID] [--limit N] [--json]",
  ]) assert.ok(help.split("\n").includes(entry), entry);
  assert.deepEqual(JSON.parse(tp(0, "list", "--json")), [{ slug: "example", name: "Example", status: "active" }]);
  for (const option of ["--project", "--limit", "--event"]) assert.match(tp(1, "list", option, "watcher"), /Unknown option/);
  assert.match(tp(1, "thread", "events", "example", thread, "--limit", "1"), /Unknown option/);
});
