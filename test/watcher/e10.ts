// E10 uses frozen inputs. Only the host integration cases need a disposable project root.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { sha256 } from "../../orchestrator/lib.ts";
import { sandboxWorker, withWorkerSandbox } from "../../orchestrator/safehouse.ts";
import { parseEventLine, serializeEventLine, validateEvent, type TelemetryEvent } from "../../orchestrator/telemetry/codec.ts";
import { policyVersion } from "../../orchestrator/telemetry/policy.ts";
import { verifyReceipts, type Receipt } from "../../orchestrator/telemetry/receipts.ts";
import { frictionBill, frictionEvents, type Failure } from "../../orchestrator/watcher/friction.ts";
import * as services from "../../orchestrator/worker-services.ts";

const marker = "synthetic-e10-private";
const policy = {
  rules: [{ name: "repo/AGENTS.md", bytes: Buffer.from("A\r\n") }, { name: "project/common.md", bytes: "B" }],
  routes: { review: "group/fast" }, aliases: { "group/fast": "codex/model-a" },
  family_map: { "codex/model-a": "gpt" }, rule_ids: ["C1"], task_version: "v1", switches: { probe: true },
  project: { thread_profiles: ["worker", "reviewer"], pr_checks: false, goal: marker },
  config: {
    native: false, defaults: { thread_profile: "worker", host: marker },
    profiles: { worker: { provider: "codex/model-a", thinking: "high", description: marker } },
  },
};

test("E10 policy identity includes effective order, original bytes, mappings and only policy settings", () => {
  const version = policyVersion(policy);
  assert.match(version!, /^[a-f0-9]{64}$/);
  assert.equal(policyVersion(structuredClone(policy)), version);
  const project = { goal: "other", pr_checks: false, thread_profiles: ["worker", "reviewer"] };
  const worker = { description: "other", thinking: "high", provider: "codex/model-a" };
  const config = { defaults: { thread_profile: "worker", host: "other" }, profiles: { worker }, native: false };
  assert.equal(policyVersion({ ...policy, project, config }), version);
  for (const change of [
    { rules: policy.rules.toReversed() },
    { rules: [{ name: "repo/AGENTS.md", bytes: "A\n" }, policy.rules[1]] },
    { aliases: { "group/fast": "codex/model-b" } }, { routes: { review: "group/slow" } },
    { family_map: { "codex/model-a": "gemini" } }, { switches: { probe: false } },
    { project: { ...project, pr_checks: true } }, { config: { ...config, native: true } },
    { config: { ...config, profiles: { worker: { ...worker, thinking: "low" } } } },
  ]) {
    const changed = policyVersion({ ...policy, ...change });
    assert.ok(changed && changed !== version);
  }
  assert.equal(policyVersion({ ...policy, rules: [{ name: "required", bytes: null }] }), null);
});

test("E10 an explicitly applicable rule requires bytes and hashes its content", () => {
  const name = "repo/AGENTS.md";
  const version = (bytes: string | null) => policyVersion({ ...policy, rules: [{ name, bytes, applicable: true }] });
  assert.equal(version(null), null);
  assert.ok(version("v1") && version("v2"));
  assert.notEqual(version("v1"), version("v2"));
  assert.equal(version("v1"), policyVersion({ ...policy, rules: [{ name, bytes: "v1" }] }));
  const skipped = policyVersion({ ...policy, rules: [{ name, applicable: false }] });
  assert.ok(skipped && version("") && skipped !== version(""));
  for (const applicable of [null, undefined, 0, "false"]) {
    const input = { name, bytes: "v1", applicable };
    // @ts-expect-error A non-boolean manifest field must also fail at the type boundary.
    assert.equal(policyVersion({ ...policy, rules: [input] }), null);
  }
});

test("E10 policy identity requires a nonempty set of canonical relative logical names", () => {
  assert.equal(policyVersion({ ...policy, rules: [] }), null);
  for (const name of ["", "/a", "a\\b", "C:/a", "a:b", "a\0b", "a\nb", "a\u007fb", "a\u0085b",
    "a//b", "a/", ".", "..", "./a", "../a", "a/./b", "a/../b", "a/.", "a/.."]) {
    assert.equal(policyVersion({ ...policy, rules: [{ name, bytes: "v1" }] }), null);
    assert.equal(policyVersion({ ...policy, rules: [{ name, applicable: false }] }), null);
  }
  assert.ok(policyVersion({ ...policy, rules: [{ name: "项目/.rules/a..b", bytes: "" }] }));
});

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
const scope = {
  project: "demo", repo: "example/demo", pr: 17, H: "a".repeat(40), merge_oid: "b".repeat(40),
  policy_version: sha256("policy"),
};
const keys = generateKeyPairSync("ed25519");
const trust = { issuer: "forge", publicKey: keys.publicKey, bindings: [scope], kinds: ["merge", "regression"] as const };
const base: Omit<Receipt, "signature"> = {
  ...scope, issuer: "forge", seq: 1, prev_hash: null, kind: "merge", occurred_at: at(1),
  target_id: sha256("merge"), result: "confirmed", payload_digest: sha256(marker),
};

// Independent publisher fixture. The signed wire format is the ordered tuple in §7.2.
function issue(changes: Partial<typeof base> = {}, key = keys.privateKey) {
  const r = { ...base, ...changes };
  const wire = JSON.stringify([r.issuer, r.seq, r.prev_hash, r.kind, r.project, r.repo, r.pr, r.H,
    r.merge_oid, r.policy_version, r.occurred_at, r.target_id, r.result, r.payload_digest]);
  const signature = sign(null, Buffer.from(wire), key).toString("base64");
  return { row: { ...r, signature }, id: sha256(wire) };
}
const first = issue();
const next = {
  kind: "regression", seq: 2, prev_hash: first.id, occurred_at: at(2),
  target_id: sha256("regression"), payload_digest: sha256("second"),
} as const;
const second = issue(next);
function check(rows: Receipt[], head = second.id, count = rows.length) {
  return verifyReceipts(rows, trust, { count, head }, at(5));
}

test("E10 verifies an externally anchored Ed25519 chain and projects only v1 evidence", () => {
  const events = check([first.row, second.row])!;
  assert.deepEqual(events.map(event => event.payload.receipt_id), [first.id, second.id]);
  const wire = events.map(serializeEventLine).join("");
  for (const event of events) {
    assert.equal(event.event, "external.signal");
    assert.equal(event.source, "receipt");
    assert.equal(event.head_oid, scope.H);
    assert.equal(event.payload.merge_oid, scope.merge_oid);
    assert.deepEqual(parseEventLine(serializeEventLine(event)), event);
  }
  for (const secret of [marker, first.row.signature, second.row.signature, base.payload_digest,
    keys.publicKey.export({ type: "spki", format: "der" }).toString("base64")]) assert.ok(!wire.includes(secret));
});

test("E10 rejects wrong identity, key, scope, time, gaps, replay, fork, truncated tail or altered signed fields", () => {
  const other = generateKeyPairSync("ed25519");
  for (const change of [
    { issuer: "other" }, { project: "other" }, { repo: "example/other" }, { pr: 18 },
    { H: "c".repeat(40) }, { merge_oid: "c".repeat(40) }, { policy_version: sha256("drift") },
    { occurred_at: at(6) }, { occurred_at: "2026-02-30T00:00:00.000Z" }, { payload_digest: marker },
    { kind: "deployment" as const }, { seq: 0 }, { prev_hash: sha256("phantom") },
  ]) {
    const invalid = issue(change);
    assert.equal(check([invalid.row], invalid.id), null);
  }
  assert.equal(check([issue({}, other.privateKey).row], first.id), null);
  assert.equal(check([second.row]), null);
  assert.equal(check([first.row], second.id, 2), null);
  assert.equal(check([first.row, second.row], first.id), null);
  assert.equal(check([first.row, first.row], first.id), null);
  for (const invalid of [
    issue({ ...next, seq: 3 }), issue({ ...next, prev_hash: sha256("fork") }),
    issue({ ...next, occurred_at: at(0) }), issue({ seq: 2, prev_hash: first.id }),
  ]) assert.equal(check([first.row, invalid.row], invalid.id), null);
  const tampered = issue({ ...next, result: "rejected" });
  assert.equal(check([first.row, { ...tampered.row, signature: second.row.signature }], tampered.id), null);
  assert.equal(check([first.row, { ...second.row, signature: second.row.signature + "!" }]), null);
  // Signature verification and projection must read the same immutable value.
  let reads = 0;
  const mutable = { ...first.row, get result() { return ++reads === 1 ? "confirmed" as const : "rejected" as const; } };
  assert.equal(check([mutable], first.id), null);
  assert.equal(reads, 0);
});

test("E10 signed corrections supersede one live ID in the same scope and revocation cannot resurrect it", () => {
  const edit = { ...next, kind: "correction", target_id: first.id, result: "rejected" } as const;
  const correction = issue(edit);
  const corrected = check([first.row, correction.row], correction.id)!;
  assert.deepEqual(corrected.map(e => [e.payload.kind, e.payload.decision, e.payload.target_id]),
    [["correction", "rejected", first.id]]);
  const revoke = issue({ ...edit, seq: 3, prev_hash: correction.id, target_id: correction.id, result: "revoked" });
  assert.deepEqual(check([first.row, correction.row, revoke.row], revoke.id), []);
  const replay = issue({ ...edit, seq: 3, prev_hash: correction.id });
  assert.equal(check([first.row, correction.row, replay.row], replay.id), null);
  const missing = issue({ ...edit, target_id: sha256("absent") });
  assert.equal(check([first.row, missing.row], missing.id), null);
  const foreign = issue({ ...edit, pr: 18 });
  assert.equal(verifyReceipts([first.row, foreign.row], { ...trust, bindings: [scope, { ...scope, pr: 18 }] },
    { count: 2, head: foreign.id }, at(5)), null);
  const revoked = issue({ result: "revoked" });
  assert.equal(check([revoked.row], revoked.id), null);
  const remaining = verifyReceipts([first.row, second.row], { ...trust, revoked: new Set([first.id]) },
    { count: 2, head: second.id }, at(5));
  assert.deepEqual(remaining?.map(event => event.payload.receipt_id), [second.id]);
  const extra = { ...first.row, supersedes: marker };
  assert.equal(check([extra], first.id), null);
});

function temporaryRoot(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-e10-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.after(() => services.setWorkerObserver());
  return root;
}

test("E10 service hooks are optional and isolated from HTTP results, grants and child exit codes", async t => {
  const dir = temporaryRoot(t);
  const seen: services.WorkerObservation[] = [];
  async function exercise(enabled: boolean) {
    const instance = await services.startWorkerServices({ hostTest: enabled }, {
      hostTestRoots: [dir], hostTestRuntime: { dir, hostHome: join(dir, "home"), chiposHome: join(dir, "data") },
      hostTestOptions: { environment: { home: dir, host: {} } },
    });
    try {
      const { TP_SERVICE_PORT, TP_SERVICE_TOKEN } = instance.env;
      assert.deepEqual(Object.keys(instance.env).sort(), ["TP_SERVICE_PORT", "TP_SERVICE_TOKEN"]);
      const post = async (action: string, token = TP_SERVICE_TOKEN) => {
        const res = await fetch("http://127.0.0.1:" + TP_SERVICE_PORT, {
          method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify({ action, args: [process.execPath, "-e", "process.exit(23)", marker], cwd: dir }),
        });
        return [res.status, await res.text()];
      };
      assert.deepEqual(await post("host-test", marker), [403, ""]);
      assert.deepEqual(await post("host-test"), enabled ? [200, '{"code":23}\n'] : [403, ""]);
      assert.deepEqual(await post("hdiutil"), [403, ""]);
      assert.deepEqual(await post("snapshot"), [403, ""]);
      await tick();
      for (const value of [marker, dir, TP_SERVICE_TOKEN]) assert.ok(!JSON.stringify(seen).includes(value));
    } finally { await instance.close(); }
  }
  for (const enabled of [true, false]) await exercise(enabled);
  services.setWorkerObserver(observation => {
    seen.push(observation);
    if (observation.capability === "unknown") throw new Error(marker);
    return Promise.reject(new Error(marker));
  });
  for (const enabled of [true, false]) await exercise(enabled);
  assert.deepEqual(seen.map(o => o.capability), ["unknown", "release", "browser", "unknown", "host_test", "release", "browser"]);
  assert.ok(seen.every(o => o.origin === "service" && o.status === 403));
  assert.ok(seen.every(o => frictionEvents(context, o)[0].event === "sandbox.denied"));
});

test("E10 malformed service requests stay HTTP 400 without becoming capability denials", async t => {
  temporaryRoot(t);
  const instance = await services.startWorkerServices({});
  t.after(() => instance.close());
  const seen: services.WorkerObservation[] = [];
  services.setWorkerObserver(hint => { seen.push(hint); });
  const response = await fetch("http://127.0.0.1:" + instance.env.TP_SERVICE_PORT, {
    method: "POST", body: marker,
    headers: { authorization: "Bearer " + instance.env.TP_SERVICE_TOKEN, "content-type": "application/json" },
  });
  assert.equal(response.status, 400);
  await response.text();
  await tick();
  assert.deepEqual(seen.map(o => o.status), [400]);
  assert.ok(!JSON.stringify(seen).includes(marker));
  const events = frictionEvents(context, seen[0]);
  assert.deepEqual(events.map(event => event.event), ["agent.error"]);
});

test("E10 preflight observes a denial asynchronously, preserving the original error and omitting its data", async t => {
  const cwd = temporaryRoot(t);
  const seen: services.WorkerObservation[] = [];
  services.setWorkerObserver(async observation => { seen.push(observation); throw new Error(marker); });
  const denial = Object.assign(new Error(join(cwd, marker)), { code: "EACCES" });
  const config = { cwd, profile: "codex", releasePackaging: true, adapter: { command: marker, args: [marker] } };
  let ran = false;
  await assert.rejects(withWorkerSandbox(config, cwd, { PATH: marker }, () => { ran = true; }, () => { throw denial; }),
    error => error === denial);
  assert.equal(ran, false);
  assert.equal(seen.length, 0);
  await tick();
  assert.deepEqual(seen.map(o => [o.origin, o.capability, o.code]), [["preflight", "release", "EACCES"]]);
  assert.ok(!JSON.stringify(seen).includes(marker));
});

test("E10 enabling an observer changes no adapter args, grants, environment, result or run failure", {
  skip: process.platform !== "darwin",
}, async t => {
  const cwd = temporaryRoot(t), location = join(cwd, ".state/runs/id");
  const env = { PATH: "/usr/bin:/bin", TP_WATCHER_SOCKET: marker, SAFEHOUSE_ADD_DIRS: marker };
  const adapter = { command: "/usr/bin/true", args: ["--example"] };
  const configs = ["claude", "codex", "antigravity"].map(profile => ({ profile, cwd, adapter }));
  const before = configs.map(config => sandboxWorker(config, cwd, env));
  const seen: services.WorkerObservation[] = [];
  services.setWorkerObserver(observation => { seen.push(observation); throw new Error(marker); });
  for (const [i, config] of configs.entries()) {
    assert.equal(await withWorkerSandbox(config, location, env, launch => {
      assert.deepEqual(launch, before[i]);
      assert.deepEqual(launch.env, { PATH: env.PATH });
      assert.ok(!launch.args.some(arg => arg.includes(marker) || arg.startsWith("--add-dirs=")));
      return 37;
    }), 37);
  }
  const adapterError = Object.assign(new Error(marker), { code: "EPERM" });
  await assert.rejects(withWorkerSandbox(configs[0], location, env, () => { throw adapterError; }), e => e === adapterError);
  await assert.rejects(withWorkerSandbox({ ...configs[0], profile: marker }, location, env, () => assert.fail()),
    /unsupported sandbox agent/);
  await tick();
  assert.deepEqual(seen.map(o => [o.origin, o.reason]), [["preflight", "capability_denied"]]);
});

const context = {
  project: scope.project, repo: scope.repo, thread_id: "t-0001", launch_id: "00000000-0000-4000-8000-000000000001",
  policy_version: scope.policy_version, incident_id: sha256("incident"), ts: at(0), observed_at: at(20),
};

test("E10 rejected observer promises cannot change the runner exit code or leak into JSONL and stderr", t => {
  const root = temporaryRoot(t);
  const script = `
    import { setImmediate as tick } from "node:timers/promises";
    import { withWorkerSandbox } from "./orchestrator/safehouse.ts";
    import { setWorkerObserver } from "./orchestrator/worker-services.ts";
    import { frictionEvents } from "./orchestrator/watcher/friction.ts";
    import { serializeEventLine } from "./orchestrator/telemetry/codec.ts";
    const [, flag, cwd] = process.argv;
    const secret = ${JSON.stringify(marker)};
    if (flag !== "--root" || !cwd) process.exit(1);
    setWorkerObserver(async hint => {
      for (const event of frictionEvents(${JSON.stringify(context)}, hint)) process.stdout.write(serializeEventLine(event));
      throw new Error(secret);
    });
    const config = { cwd, grant: null, adapter: { command: secret, args: [secret] } };
    try { await withWorkerSandbox(config, cwd, { PATH: secret }, () => process.exit(2)); }
    catch { process.exitCode = 27; }
    await tick();
  `;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script, "--", "--root", root],
    { cwd: join(import.meta.dirname, "../.."), env: { HOME: root, TP_ROOT: root }, encoding: "utf8" });
  assert.equal(run.status, 27);
  assert.equal(run.stderr.length, 0);
  assert.ok(!run.stdout.includes(marker) && !run.stdout.includes(root));
  assert.deepEqual(run.stdout.trim().split("\n").map(line => parseEventLine(line).event), ["sandbox.denied", "friction.span"]);
});

test("E10 classifies only structured 403, permission and parser evidence, without billing model errors", () => {
  const cases: [Failure, string, string][] = [
    [{ phase: "turn", origin: "model", status: 403 }, "agent.error", "http_403"],
    [{ phase: "adapter", origin: "api", status: 403 }, "agent.error", "http_403"],
    [{ phase: "service", origin: "proxy", status: 403 }, "sandbox.denied", "http_403"],
    [{ phase: "service", origin: "service", status: 403, capability: "host_test" }, "sandbox.denied", "capability_denied"],
    [{ phase: "prepare", origin: "preflight", reason: "capability_denied" }, "sandbox.denied", "capability_denied"],
    [{ phase: "tool", origin: "sandbox", code: "EPERM" }, "sandbox.denied", "eperm"],
    [{ phase: "tool", origin: "acp", code: "EACCES" }, "sandbox.denied", "eacces"],
    [{ phase: "test", origin: "environment", code: "EPERM" }, "agent.error", "eperm"],
    [{ phase: "startup", origin: "preflight", reason: "environment_init" }, "agent.error", "environment_init"],
    [{ phase: "adapter", origin: "acp", reason: "invalid_json" }, "agent.error", "invalid_json"],
    [{ phase: "adapter", origin: "acp", reason: "invalid_json", unexpected_eof: true }, "agent.error", "json_truncated"],
    [{ phase: "turn", origin: "model", code: "403" }, "agent.error", "unknown"],
  ];
  for (const [input, event, cause] of cases) {
    const raw = { ...input, message: "403 EPERM " + marker, path: "/" + marker };
    const events = frictionEvents(context, raw);
    assert.equal(events[0].event, event);
    assert.equal(events[0].payload.cause, cause);
    if (input.origin === "model" || input.origin === "api" || input.reason === "invalid_json") assert.equal(events.length, 1);
    for (const fact of events) {
      const line = serializeEventLine(fact);
      assert.ok(!line.includes(marker));
      assert.deepEqual(parseEventLine(line), fact);
    }
  }
});

test("E10 CI requires an exact registered failure for this repo, branch, baseline, check, name and feature", () => {
  const known = { repo: scope.repo, branch: "main", baseline: "a".repeat(40), check: "build", failure: "artifact", feature: marker };
  const failure = { phase: "ci", origin: "ci", ci: known } as const;
  const [error, span] = frictionEvents(context, failure, { knownFailures: [known] });
  assert.equal(error.payload.cause, "known_ci");
  assert.ok(span.event === "friction.span");
  assert.match(span.payload.known_failure_id!, /^[a-f0-9]{64}$/);
  assert.ok(!serializeEventLine(span).includes(marker));
  for (const field of Object.keys(known)) {
    const mismatch = { ...known, [field]: "different" };
    const events = frictionEvents(context, failure, { knownFailures: [mismatch] });
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.cause, "unknown");
  }
  assert.equal(frictionEvents({ ...context, repo: "example/other" }, failure, { knownFailures: [known] }).length, 1);
  assert.equal(frictionEvents(context, failure).length, 1);
});

const permission = { phase: "tool", origin: "sandbox", code: "EPERM", capability: "workspace" } as const;
const setup = { phase: "startup", origin: "environment", reason: "environment_init" } as const;

test("E10 bills only a verified block ending at recovery of the same operation", () => {
  const { incident_id } = context;
  const [operation, missing] = frictionEvents(context, { ...permission, duration_ms: 250 });
  assert.equal(operation.duration_ms, 250);
  assert.equal(missing.duration_ms, null);
  const model = frictionEvents(context, { phase: "turn", origin: "model", code: "EPERM" },
    { block: { incident_id, confirmed: true, recovered_at: at(7) } });
  assert.equal(model.length, 1);
  const [denial, span] = frictionEvents(context, permission, { block: { incident_id, confirmed: true, recovered_at: at(7) } });
  assert.equal(denial.duration_ms, null);
  assert.equal(span.duration_ms, 420_000);
  assert.equal(span.outcome, "recovered");
  assert.equal(span.ts, context.ts);
  for (const block of [
    { incident_id, confirmed: false, recovered_at: at(7) },
    { incident_id: sha256("other"), confirmed: true, recovered_at: at(7) },
    { incident_id, confirmed: true, recovered_at: at(-1) },
    { incident_id, confirmed: true, recovered_at: at(30) },
    { incident_id, confirmed: true, recovered_at: "not a clock" },
  ]) {
    const [, unknown] = frictionEvents(context, permission, { block });
    assert.equal(unknown.duration_ms, null);
    assert.equal(unknown.outcome, "unknown");
  }
  const [, pending] = frictionEvents(context, permission, { block: { incident_id, confirmed: true, ongoing: true } });
  assert.equal(pending.duration_ms, null);
  assert.equal(pending.outcome, "pending");
  assert.notEqual(pending.event_id, span.event_id);
});

const minute = 60_000;

function blocked(name: string, failure: Failure, start: number, end: number | "pending" | null, thread_id = context.thread_id) {
  const incident_id = sha256(name);
  const block = end === null ? undefined : { incident_id, confirmed: true, ongoing: end === "pending",
    recovered_at: typeof end === "number" ? at(end) : undefined };
  return frictionEvents({ ...context, thread_id, incident_id, ts: at(start) }, failure, { block });
}

function snapshot(failure: Failure, start: number, end: number | "pending" | null) {
  const [, span] = blocked("same-incident", failure, start, end);
  assert.ok(span.event === "friction.span");
  return span;
}

function inBothOrders(...spans: TelemetryEvent<"friction.span">[]) {
  for (const span of spans) validateEvent(span);
  const bill = frictionBill("demo", spans);
  assert.deepEqual(frictionBill("demo", spans.toReversed()), bill);
  return bill;
}

test("E10 a duration on an unclosed span cannot establish recovery", () => {
  const measured = snapshot(permission, 1, 5);
  for (const outcome of ["pending", "cancelled", "unknown"] as const) {
    const bill = inBothOrders({ ...measured, outcome });
    assert.equal(bill.thread_ms, 0);
    assert.equal(bill.calendar_ms, 0);
    assert.equal(bill.unknown_count, outcome === "pending" ? 0 : 1);
    assert.deepEqual(bill.ongoing.map(item => item.waited_ms), outcome === "pending" ? [19 * minute] : []);
  }
});

test("E10 late source recovery replaces unknown, observed and pending snapshots even when the start changes", () => {
  const early = snapshot(setup, 3, null);
  const pending = snapshot(setup, 2, "pending");
  const recovered = snapshot(permission, 1, 4);
  const bill = inBothOrders(
    { ...early, time_quality: "unknown", ts: null, missing: ["ts", "duration_ms"] },
    { ...early, time_quality: "observed", ts: at(5), observed_at: at(5) },
    { ...pending, observed_at: at(6) }, recovered,
  );
  assert.deepEqual(bill, frictionBill("demo", [recovered]));
  assert.equal(bill.incidents, 1);
  assert.equal(bill.unknown_count, 0);
  assert.equal(bill.ongoing.length, 0);
  assert.equal(bill.thread_ms, 3 * minute);
});

test("E10 conflicting recovery starts, durations or grouping fields leave one unpriced incident", () => {
  const a = snapshot(permission, 1, 3);
  const other: TelemetryEvent<"friction.span">[] = [
    snapshot(permission, 5, 8), snapshot(permission, 2, 4), snapshot(permission, 1, 5),
    { ...a, repo: "example/other" },
    { ...a, payload: { ...a.payload, phase: "service" } },
    { ...a, payload: { ...a.payload, capability: "browser" } },
    { ...a, payload: { ...a.payload, cause: "eacces" } },
    { ...a, payload: { ...a.payload, known_failure_id: sha256("entry") } },
  ];
  for (const b of other) {
    const bill = inBothOrders(a, b);
    assert.equal(bill.incidents, 1);
    assert.equal(bill.unknown_count, 1);
    assert.equal(bill.top.length, 1);
    assert.equal(bill.top[0].unknown_count, 1);
    assert.equal(bill.thread_ms, 0);
    assert.equal(bill.calendar_ms, 0);
    assert.deepEqual(bill.ongoing, []);
  }
  const b = snapshot(setup, 1, 5), c = snapshot(permission, 4, 8);
  assert.deepEqual(inBothOrders(a, b, c), inBothOrders(c, a, b));
  assert.deepEqual(inBothOrders(a, b, c), inBothOrders(b, c, a));
});

test("E10 equal-rank ties are stable even for the same event ID, and identical IDs stay distinct across threads", () => {
  const pending = snapshot(permission, 1, "pending"), other = snapshot(setup, 1, "pending");
  assert.equal(pending.event_id, other.event_id);
  assert.equal(inBothOrders(pending, other).ongoing.length, 1);
  const resolved = snapshot(setup, 3, 6);
  const bill = inBothOrders(resolved, { ...resolved, source: "receipt" });
  assert.equal(bill.thread_ms, 3 * minute);
  const parallel = inBothOrders(pending, { ...pending, thread_id: "t-0002" });
  assert.equal(parallel.incidents, 2);
  assert.equal(parallel.ongoing.length, 2);
});

test("E10 same thread [0,7) + [5,9) costs nine minutes, two shared unless the primary is verified", () => {
  const events = [...blocked("a", permission, 0, 7), ...blocked("b", setup, 5, 9)];
  const bill = frictionBill("demo", events);
  assert.equal(bill.incidents, 2);
  assert.equal(bill.thread_ms, 9 * minute);
  assert.equal(bill.calendar_ms, 9 * minute);
  assert.equal(bill.shared_ms, 2 * minute);
  const costs = (b: typeof bill) => Object.fromEntries(b.top.map(row => [row.cause, row.thread_ms / minute]));
  assert.deepEqual(costs(bill), { eperm: 5, environment_init: 2, shared: 2 });
  const primary = new Set([sha256("a")]);
  assert.deepEqual(costs(frictionBill("demo", events, { primary })), { eperm: 7, environment_init: 2 });
  primary.add(sha256("b"));
  assert.deepEqual(frictionBill("demo", events, { primary }), bill);
  assert.deepEqual(frictionBill("demo", [...events, ...events].reverse()), bill);
});

test("E10 Top-N ranks per-thread totals separately from calendar time and merges same-cause overlaps", () => {
  const events = [...blocked("a", permission, 0, 7), ...blocked("b", setup, 5, 9),
    ...blocked("c", setup, 0, 3, "t-0002"), ...blocked("d", setup, 2, 4, "t-0002")];
  const bill = frictionBill("demo", events, { top: 1 });
  assert.equal(bill.incidents, 4);
  assert.equal(bill.thread_ms, 13 * minute);
  assert.equal(bill.calendar_ms, 9 * minute);
  assert.equal(bill.shared_ms, 2 * minute);
  assert.equal(bill.top.length, 1);
  const [row] = bill.top;
  assert.equal(row.cause, "environment_init");
  assert.equal(row.thread_ms, 6 * minute);
  assert.equal(row.threads, 2);
  assert.equal(row.p90_ms, 4 * minute);
  assert.deepEqual(row.sources, ["runner"]);
  assert.equal(row.owner, "environment");
  assert.equal(frictionBill("other", events).thread_ms, 0);
});

test("E10 missing recovery counts once, pending reports a lower bound and recovery supersedes both", () => {
  const events = [...blocked("x", permission, 0, null), ...blocked("y", setup, 5, "pending")];
  const bill = frictionBill("demo", [...events, ...events]);
  assert.equal(bill.incidents, 2);
  assert.equal(bill.unknown_count, 1);
  assert.equal(bill.top.find(row => row.cause === "eperm")?.unknown_count, 1);
  assert.deepEqual(bill.ongoing, [{ incident_id: sha256("y"), thread_id: context.thread_id, waited_ms: 15 * minute }]);
  assert.equal(bill.thread_ms, 0);
  assert.equal(bill.calendar_ms, 0);
  const later = [...blocked("x", permission, 0, 2), ...blocked("y", setup, 5, 9), ...events];
  const recovered = frictionBill("demo", later);
  assert.equal(recovered.unknown_count, 0);
  assert.equal(recovered.ongoing.length, 0);
  assert.equal(recovered.thread_ms, 6 * minute);
});

test("E10 conflicting recoveries stay unpriced and a measured zero stays distinct from missing time", () => {
  const events = [...blocked("a", permission, 1, 6), ...blocked("a", permission, 1, 7), ...blocked("b", setup, 6, 6)];
  for (const order of [events, events.toReversed()]) {
    const bill = frictionBill("demo", order);
    assert.equal(bill.thread_ms, 0);
    assert.equal(bill.unknown_count, 1);
    assert.equal(bill.top.find(row => row.cause === "eperm")?.p90_ms, null);
    assert.equal(bill.top.find(row => row.cause === "environment_init")?.p90_ms, 0);
  }
});
