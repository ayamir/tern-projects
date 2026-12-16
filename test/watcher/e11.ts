import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { eventually, fixture as runsFixture, startArgs } from "../fixtures/runs.ts";
import { withLifecycleLock } from "../../orchestrator/lifecycle-lock.ts";
import * as inbox from "../../orchestrator/inbox.ts";
import { emitHint, hostEmitter } from "../../orchestrator/telemetry/emit.ts";
import { diagnoseNotifications } from "../../orchestrator/watcher/notify/index.ts";
import { create, set } from "../../orchestrator/project.ts";
import { readJson, sha256, writeJson } from "../../orchestrator/lib.ts";

import { onlineWatermark, readUnion, type ObservationState } from "../../orchestrator/watcher/index.ts";
import { runDaemon } from "../../orchestrator/watcher/daemon.ts";
import { canonicalJson, parseEventLine } from "../../orchestrator/telemetry/codec.ts";
import { policyVersion } from "../../orchestrator/telemetry/policy.ts";

const cli = fileURLToPath(new URL("../../bin/tp.ts", import.meta.url));
const slug = "example", secret = "synthetic-e11-secret";
const start = Date.parse("2030-01-01T00:00:00.000Z");
const at = (minutes: number) => new Date(start + minutes * 60_000).toISOString();

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-e11-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = create(root, slug);
  const dir = join(root, ".watcher");
  const tools = join(root, "tools");
  mkdirSync(tools);
  writeFileSync(join(tools, "gh"), '#!/bin/sh\ntouch "$0.called"\nexit 1\n', { mode: 0o700 });
  const env = { ...process.env, PATH: tools + ":" + process.env.PATH, TP_WATCHER_SOCKET: "" };
  const tp = (code: number, ...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, "--root", root, ...args], { encoding: "utf8", env, timeout: 15000 });
    assert.equal(result.status, code, args.join(" ") + "\n" + result.stdout + result.stderr);
    assert.ok(!(result.stdout + result.stderr).includes(secret));
    assert.ok(!existsSync(join(tools, "gh.called")));
    return result.stdout;
  };
  const watch = (code: number, ...args: string[]) => JSON.parse(tp(code, "watcher", ...args, "--json"));
  const sample = async (minutes: number, expected = 0, expectTicker?: boolean) => {
    assert.equal(await runDaemon({ root, projects: [slug], once: true, expectTicker, now: () => Date.parse(at(minutes)) }), expected);
  };
  const ledger = () => readFileSync(project.path("telemetry", "events.jsonl"), "utf8").split("\n").filter(Boolean).map(parseEventLine);
  const alerts = () => ledger().flatMap(e => e.event === "watcher.alert" ? [e] : []);
  const record = (id: string, extra: object) => writeJson(project.path("threads", id + ".json"),
    { id, kind: "tab", status: "open", created: at(0), title: secret, repo: "org/demo", origin: "https://github.com/org/demo.git", ...extra });
  const configure = (options: object) => {
    mkdirSync(dir, { mode: 0o700, recursive: true });
    writeJson(join(dir, "config.json"), { version: 1, projects: { [slug]: options } });
  };
  const launch = (thread: string, minute: number) => {
    const id = randomUUID(), location = project.path(".state", "runs", id);
    mkdirSync(location, { recursive: true });
    writeJson(join(location, "launch.json"), { id, executor: "run", profile: "codex", binding: { thread } });
    return { id, ui: "run", at: at(minute), confirmed: true };
  };
  return { project, root, dir, tp, watch, env, sample, ledger, alerts, record, configure, launch };
}

test("E11 · 单轮、暂停与只读查询共用同一数据根，其他命令仍严格解析", t => {
  const { tp, watch, project, dir } = fixture(t);
  const original = tp(0, "list", "--json");
  assert.equal(watch(0, "status").status, "not_running");
  assert.equal(watch(3, "events", slug).status, "missing");
  assert.ok(!existsSync(dir));
  assert.equal(watch(0, "run", "--once", "--interval-ms", "100").status, "completed");
  assert.equal(tp(0, "list", "--json"), original);
  project.setState({ status: "paused" });
  watch(0, "run", "--once");
  assert.equal(watch(0, "status", "--project", slug).status, "paused");
  assert.match(tp(0, "watcher", "status", "--project", slug), /监护已暂停/);
  assert.equal(watch(0, "events", slug).status, "empty");
  const help = tp(0, "help");
  for (const command of ["start", "run", "stop", "backfill"]) assert.ok(help.includes("tp watcher " + command));
  for (const option of ["--interval-ms", "--once", "--through", "--expect-input"]) tp(1, "list", option);
  for (const args of [["start", slug], ["stop", "--once"], ["start", "--json", "--json"], ["run", "--once", "--once"],
    ["run", "--interval-ms", "0"], ["run", "--interval-ms", "1.5"], ["run", "--interval-ms", "1e3"],
    ["run", "--interval-ms", "9007199254740992"], ["backfill", slug, "--publish"], ["backfill", slug, "--unknown"]]) {
    tp(2, "watcher", ...args);
  }
});

test("E11 · 后台服务按数据根独占，旧停止请求和另一数据根互不干扰", async t => {
  const a = fixture(t), b = fixture(t);
  try {
    const start = () => promisify(execFile)(process.execPath, [cli, "--root", a.root, "watcher", "start", "--json"], { env: a.env });
    const races = await Promise.allSettled([start(), start()]);
    assert.deepEqual(races.map(r => r.status === "fulfilled" ? 0 : r.reason.code).sort(), [0, 4]);
    const winner = races.find(r => r.status === "fulfilled")!;
    const one = JSON.parse(winner.value.stdout), two = b.watch(0, "start");
    assert.notEqual(one.instance, two.instance);
    assert.equal(one.pid, readJson<{ pid: number }>(join(a.dir, "daemon.json"))!.pid);
    a.tp(4, "watcher", "start");
    a.tp(4, "watcher", "run", "--once");
    writeJson(join(b.dir, "stop.json"), { instance: one.instance });
    assert.equal(a.watch(0, "stop").instance, one.instance);
    assert.equal(a.watch(0, "status").status, "not_running");
    assert.equal(b.watch(0, "stop").instance, two.instance);
    assert.equal(b.watch(0, "stop").status, "not_running");
    assert.notEqual(a.watch(0, "start").instance, one.instance);
    assert.equal(a.watch(0, "stop").status, "stopped");
    assert.equal(a.watch(0, "status").status, "not_running");
  } finally { a.watch(0, "stop"); b.watch(0, "stop"); }
});

test("E11 · 每轮都残留损坏的登记和空闲的锁文件，后台连续十二次启停均命中本次实例", t => {
  const { dir, watch } = fixture(t);
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, "daemon.lock"), "", { mode: 0o600 });
  const file = join(dir, "daemon.json");
  for (let i = 0; i < 12; i++) {
    writeFileSync(file, secret, { mode: 0o600 });
    const started = watch(0, "start");
    try {
      const record = readJson<{ version: number; running: boolean; pid: number; instance: string }>(file)!;
      assert.equal(started.status, "started");
      assert.deepEqual([record.version, record.running, record.pid, record.instance], [1, true, started.pid, started.instance]);
    } finally {
      const stopped = watch(0, "stop");
      assert.equal(stopped.status, "stopped");
      assert.equal(stopped.instance, started.instance);
    }
  }
});

test("E11 · 签名调研授权只覆盖同仓同线程，伪签、错仓、撤销和历史结案均可区分", async t => {
  const { root, project, configure, record, ledger, alerts, sample } = fixture(t);
  const policy = { rules: [{ name: "rule", bytes: secret }], routes: {}, aliases: {}, family_map: {}, rule_ids: [],
    task_version: "v1", switches: {}, project: {}, config: { profiles: {} } };
  const policy_version = policyVersion(policy);
  const file = join(root, "receipts.json"), policyFile = join(root, "policy.json");
  writeJson(policyFile, policy);
  const research = { role: "researcher", status: "resolved", resolved_reason: "auto", archived_at: at(1) };
  record("t-0004", { ...research, archived_at: at(0) });
  await sample(0);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const issue = (thread: string, repo: string, forged = false) => {
    record(thread, research);
    const binding = { project: slug, repo, pr: null, H: null, merge_oid: null, policy_version };
    const row = { issuer: thread, seq: 1, prev_hash: null, kind: "resolve_approval", ...binding, occurred_at: at(1),
      target_id: sha256(JSON.stringify([slug, thread])), result: "confirmed", payload_digest: sha256(secret) };
    const wire = JSON.stringify(Object.values(row));
    const signature = sign(null, Buffer.from(wire), forged ? generateKeyPairSync("ed25519").privateKey : privateKey).toString("base64");
    const path = file + thread;
    writeJson(path, [{ ...row, signature }]);
    return { issuer: thread, file: path, publicKey: publicKey.export({ type: "spki", format: "pem" }),
      kinds: [row.kind], bindings: [binding], checkpoint: { count: 1, head: sha256(wire) } };
  };
  const receipts = [issue("t-0001", "org/demo"), issue("t-0002", "org/other"), issue("t-0003", "org/demo", true)];
  configure({ receipts, policyFile });
  for (const minute of [1, 2, 3, 4, 5]) await sample(minute);
  assert.deepEqual(ledger().flatMap(e => e.event === "external.signal" ? [e.repo] : []), ["org/demo"]);
  const subjects = () => alerts().filter(e => e.payload.rule === "W04").map(e => e.thread_id).sort();
  assert.deepEqual(subjects(), ["t-0002", "t-0003"]);
  configure({ receipts: [{ ...receipts[0], revoked: [receipts[0].checkpoint.head] }], policyFile });
  await sample(6);
  await sample(7);
  assert.deepEqual(subjects(), ["t-0001", "t-0002", "t-0003"]);
  assert.ok(!readFileSync(project.path("telemetry", "events.jsonl"), "utf8").includes(secret));
});

test("E11 · 单个文件均未超限时仍按项目合计停采，保留原水位，并在空间恢复后续写", async t => {
  const { dir, project, watch, sample, root, tp, record } = fixture(t);
  const original = tp(0, "list", "--json");
  await sample(0);
  const local = join(dir, slug), state = join(local, "alerts.json"), extra = join(local, "index");
  const old = readFileSync(state);
  record("t-0001", { role: "worker" });
  writeFileSync(extra, "");
  const size = () => fs.readdirSync(local).reduce((sum, name) => sum + fs.statSync(join(local, name)).size, 0)
    + fs.statSync(project.path("telemetry", "segments.json")).size;
  fs.truncateSync(extra, 32 * 1024 ** 2 - size());
  await sample(1, 5);
  assert.deepEqual(readFileSync(state), old);
  assert.equal(size(), 32 * 1024 ** 2);
  assert.match(watch(0, "status", "--project", slug).message, /容量/);
  assert.equal(tp(0, "list", "--json"), original);
  rmSync(extra);
  const free = fs.statfsSync(root);
  const full = t.mock.method(fs, "statfsSync", () => ({ ...free, bavail: 0 }));
  await sample(2, 5);
  assert.match(watch(0, "status").message, /空间/);
  full.mock.restore();
  await sample(3);
  assert.notDeepEqual(readFileSync(state), old);
  writeFileSync(state, secret);
  await sample(4, 5);
  assert.equal(readFileSync(state, "utf8"), secret);
  assert.equal(tp(0, "list", "--json"), original);
});

test("E11 · W08 每轮重启，跨窗口继承的第零期正常态冷却保留整整一小时", async t => {
  const { root, project, dir, configure, sample, alerts } = fixture(t);
  const profile = { provider: "antigravity/gemini-4-neon", mode: "default" };
  writeJson(join(root, "config.json"), { profiles: { one: profile, two: profile } });
  set(project, "thread_profiles", "one,two");
  const quotaFile = join(root, "snapshot.json");
  const bodies: string[] = [];
  const hook = createServer((req, res) => {
    let content = "";
    req.on("data", data => { content += data; });
    req.on("end", () => {
      bodies.push(content);
      if (bodies.length === 1) res.writeHead(400).end(secret);
      else if (bodies.length !== 3) res.end(JSON.stringify({ code: 0 }));
    });
  });
  await new Promise<void>(resolve => hook.listen(0, "127.0.0.1", resolve));
  t.after(() => { hook.closeAllConnections(); hook.close(); });
  const address = hook.address();
  assert.ok(address && typeof address !== "string");
  const file = join(root, "hook");
  writeFileSync(file, "http://127.0.0.1:" + address.port + "/" + secret, { mode: 0o600 });
  configure({ quotaFile, lark: { group: "test", file } });
  const row = (group: string, remaining: number, reset = true) => ({
    name: "Weekly", pool: "gemini", group, remaining, ...(reset && { resetsAt: at(4320) }),
  });
  const alone = (value: number) => [row(secret, value, false)];
  const known = [row("a", 80), row(secret, 1)];
  const steps = [alone(1), alone(1), alone(80), alone(80), [row("a", 2), ...alone(80)],
    [row("a", 80), row(secret, 80)], ...Array(9).fill(known)];
  const state = join(dir, slug, "alerts.json");
  for (const [i, windows] of steps.entries()) {
    writeJson(quotaFile, { updated: at(i * 5), sources: [{ id: "antigravity",
      subscriptions: [{ provider: "antigravity", name: secret, windows }] }] });
    await sample(i * 5);
    if (i === 5) {
      const { quota } = readJson<{ state: { observation: ObservationState } }>(state)!.state.observation;
      assert.ok(Object.values(quota.alerts).some(a => a.phase === "normal" && a.episode === 0 && a.sent.critical === start + 300_000));
      assert.ok(Object.values(quota.windows).flat().some(w => w.rows && w.awaits && w.limits));
    }
  }
  assert.deepEqual(alerts().map(e => [e.ts, e.payload.transition]), [[at(5), "open"], [at(15), "recover"], [at(65), "open"]]);
  assert.ok(alerts().every(e => e.duration_ms !== null && e.duration_ms >= 300_000));
  assert.equal(bodies.length, 4);
  assert.equal(bodies[0], bodies[1]);
  assert.match(bodies[0], /W08.*最长持续 5 分钟/s);
  assert.match(bodies[2], /恢复/);
  assert.ok(!bodies.join("").includes(secret));
  assert.equal(diagnoseNotifications(project).uncertain, 1);
  for (const path of [state, join(dir, slug, "health.json"), join(dir, slug, "notifications.json"), project.path("telemetry", "events.jsonl")]) {
    assert.ok(!readFileSync(path, "utf8").includes(secret));
  }
});

test("E11 · 报告、未签复审、合并观测触发 W03，在线轮询和冻结回填并行且互不重放", async t => {
  const { project, root, env, watch, tp, record, sample, ledger, alerts, configure } = fixture(t);
  const writer = { agent: "codex", model: "gpt-6.1-terra" }, reviewer = { agent: "claude", model: "claude-opus-5-5" };
  writeJson(join(root, "config.json"), { profiles: {
    writer: { provider: writer.agent + "/" + writer.model }, reviewer: { provider: reviewer.agent + "/" + reviewer.model },
  } });
  await sample(0);
  const pr = "https://github.com/org/demo/pull/7", head_oid = "a".repeat(40);
  const author = (state: string) => record("t-0001", {
    role: "worker", profile: "writer", agent_settings: writer, pr, pr_state: state, pr_sequence: state === "OPEN" ? 1 : 2, pr_summary: { state, head_oid },
    ...(state === "MERGED" && { merged_at: at(2) }),
  });
  author("OPEN");
  record("t-0002", { role: "reviewer", profile: "reviewer", agent_settings: reviewer, reviews: pr });
  const report = "Reviewed-PR: " + pr + "\n\n## Report\n\nR1：通过。可靠合并程度 97%。无 P0/P1。\n\nH: " + head_oid + "\n\n" + secret;
  const id = sha256(report);
  mkdirSync(project.path("activity", "t-0002"), { recursive: true });
  writeFileSync(project.path("activity", "t-0002", id + ".md"), report);
  writeJson(project.path("activity", "t-0002.json"), { entries: [{ kind: "report", id, at: at(1), text: secret }] });
  await sample(1);
  author("MERGED");
  for (let i = 2; i <= 7; i++) {
    writeJson(project.path(".state", "ticker.json"), { routines: {}, last_pr_poll: at(i) });
    await sample(i);
  }
  assert.equal(alerts().length, 0);
  const window = ["backfill", slug, "--through", "t-0002", "--as-of", at(7)];
  const dry = watch(0, ...window, "--dry-run");
  assert.equal(dry.mode, "dry-run");
  assert.equal(dry.added, 0);
  assert.equal(watch(0, "backfill", slug).mode, "dry-run");
  tp(4, "watcher", ...window, "--publish", "--expect-input", "0".repeat(64));
  const online = onlineWatermark(project);
  const publish = [...window, "--publish", "--expect-input", dry.input_digest];
  const concurrent = async (...options: string[]) => {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli, "--root", root, "watcher", ...options, "--json"], { env });
    assert.ok(!(stdout + stderr).includes(secret));
    return JSON.parse(stdout);
  };
  const [again, pushed] = await Promise.all([concurrent(...window, "--dry-run"), concurrent(...publish), sample(8)]);
  assert.equal(again.input_digest, dry.input_digest);
  assert.ok(pushed.added > 0);
  assert.equal(watch(0, ...publish).added, 0);
  assert.ok(!readUnion(project, dry.dataset_id, online).events.some(e => e.event === "watcher.alert"));
  await sample(9);
  for (const kind of ["report.captured", "review.submitted", "pr.opened", "pr.merged"]) {
    assert.equal(ledger().filter(e => e.event === kind).length, 1, kind);
  }
  assert.deepEqual(alerts().map(e => [e.payload.rule, e.duration_ms]), [["W03", 360_000]]);
  assert.ok(!ledger().some(e => e.backfilled));
  const review = ledger().find(e => e.event === "review.submitted")!;
  assert.equal(review.payload.blocking_p01, 0);
  assert.equal(review.payload.cross_family, true);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const signed = (kind: "merge" | "review", digest: string) => {
    const binding = { project: slug, repo: "org/demo", pr: 7, H: head_oid,
      merge_oid: kind === "merge" ? "b".repeat(40) : null, policy_version: sha256("v1") };
    const row = { issuer: kind, seq: 1, prev_hash: null, kind, ...binding, occurred_at: kind === "merge" ? at(2) : at(1),
      target_id: kind === "merge" ? sha256(pr) : review.event_id, result: "confirmed", payload_digest: digest };
    const wire = canonicalJson(Object.values(row));
    const file = join(root, kind + ".json");
    writeJson(file, [{ ...row, signature: sign(null, Buffer.from(wire), privateKey).toString("base64") }]);
    return { issuer: kind, file, publicKey: publicKey.export({ type: "spki", format: "pem" }), kinds: [kind],
      bindings: [binding], checkpoint: { count: 1, head: sha256(wire) } };
  };
  const merge = signed("merge", sha256(pr));
  configure({ receipts: [merge, signed("review", sha256("错误内容"))] });
  await sample(10);
  await sample(11);
  assert.equal(alerts().length, 1);
  const digest = sha256(canonicalJson([review.thread_id, review.ts, review.round, review.family, review.payload]));
  configure({ receipts: [merge, signed("review", digest)] });
  await sample(12);
  await sample(13);
  assert.deepEqual(alerts().map(e => e.payload.transition), ["open", "recover"]);
  assert.equal(watch(0, "events", slug, "--event", "pr.merged", "--thread", "t-0001", "--limit", "1").matched, 1);
});

test("E11 · 两名工作线程的实测热点与单线程重启分别累计，旧清理结果、GC 和残留只记一次", async t => {
  const { project, root, dir, record, configure, sample, launch, ledger, alerts } = fixture(t);
  await sample(0);
  const changesFile = join(root, "changes.json"), gcFile = join(root, "gc.json");
  configure({ changesFile, gcFile });
  const changes = ["t-0001", "t-0002"].map(thread_id => {
    const current = launch(thread_id, 1);
    record(thread_id, { role: "worker", launch: current, last_group: "working" });
    return { thread_id, launch_id: current.id, repo: "org/demo", files: ["src/" + secret + ".ts"], method: "measured", origin: "inventory" };
  });
  const thread = "t-0004";
  const path = project.agentPath("scratch", "threads", thread), thread_dir = project.agentPath("threads", thread);
  for (const location of [path, thread_dir]) mkdirSync(location, { recursive: true });
  record(thread, { status: "resolved", created: at(-120), archived_at: at(-61), thread_dir, cwd: path,
    cleanup: { scratch: { path, blocked: "dependency uses this directory: " + secret, bytes: 11 * 1024 ** 3 } } });
  writeJson(gcFile, { project: slug, dryRun: false, categories: { runs: {
    items: [{ status: "removed", path: join(root, secret), bytes: 100 }] } } });
  for (const i of [1, 2, 3, 4, 5, 6, 16]) {
    if (i <= 4) record("t-0003", { role: "worker", launch: launch("t-0003", i) });
    writeJson(changesFile, { at: at(i), changes });
    await sample(i);
    if (i === 4) assert.deepEqual(alerts(), []);
  }
  const events = ledger();
  assert.equal(events.filter(e => e.event === "thread.restarted").length, 3);
  assert.equal(events.filter(e => e.event === "cleanup.completed" && e.payload.resource === "runs").length, 1);
  assert.equal(events.filter(e => e.event === "cleanup.completed" && e.payload.resource === "scratch").length, 1);
  assert.deepEqual(alerts().map(e => e.payload.rule).sort(), ["W05", "W06", "W07"]);
  assert.ok(alerts().every(e => e.duration_ms !== null && e.duration_ms >= 180_000));
  assert.ok(existsSync(path));
  assert.deepEqual(fs.readdirSync(project.path("inbox")), ["done"]);
  assert.ok(diagnoseNotifications(project).suppressed >= 3);
  for (const file of [join(dir, slug, "alerts.json"), project.path("telemetry", "events.jsonl")]) {
    assert.ok(!readFileSync(file, "utf8").includes(secret));
  }
});

test("E11 · W01、W02、W09 在同一轮评估，百件积压只桥接一批，原始收件和回合不变", async t => {
  const { project, configure, record, sample, alerts, ledger, dir } = fixture(t);
  const id = randomUUID(), pid = process.pid, location = project.path(".state", "runs", id);
  mkdirSync(location, { recursive: true });
  project.setCoordinator({ launch: { id, confirmed: true, ui: "run", pid } });
  writeJson(join(location, "launch.json"), { id, executor: "run", binding: { coordinator: slug } });
  writeFileSync(join(location, "started"), String(pid));
  const runtime = join(location, "runtime.json");
  writeJson(runtime, { state: "working", pid, opened: true, turn: randomUUID(), at: at(0) });
  writeFileSync(join(location, "events.jsonl"), JSON.stringify({ at: at(0), seq: 1, direction: "out",
    message: { method: "session/prompt", params: { prompt: secret } } }) + "\n");
  const original = readFileSync(runtime, "utf8"), originals = new Map<string, string>();
  for (let i = 1; i <= 100; i++) {
    const thread = "t-" + String(i).padStart(4, "0"), hash = sha256(secret + i);
    record(thread, { launch: null, report_hash: hash });
    const key = inbox.write(project, "thread-completion", thread, "completed", secret, secret, "completed:" + hash);
    const path = project.path("inbox", key + ".md");
    const content = readFileSync(path, "utf8").replace(/^created = .+$/m, 'created = "' + at(-5) + '"');
    writeFileSync(path, content);
    originals.set(path, content);
  }
  configure({ inbox: true });
  await withLifecycleLock({ root: location }, async () => {
    for (let i = 0; i <= 15; i++) await sample(i, 0, true);
  }, ".agent.lock");
  assert.deepEqual([...new Set(alerts().map(e => e.payload.rule))].sort(), ["W01", "W02", "W09"]);
  const bridges = fs.readdirSync(project.path("inbox")).filter(name => name.includes("-watcher-"));
  assert.equal(bridges.length, 1);
  assert.match(readFileSync(project.path("inbox", bridges[0]), "utf8"), /待核 100 项[\s\S]*silent = true/);
  assert.equal(ledger().filter(e => e.event === "inbox.changed").length, 100);
  assert.equal(readFileSync(runtime, "utf8"), original);
  for (const [path, content] of originals) assert.equal(readFileSync(path, "utf8"), content);
  for (const path of ["alerts.json", "notifications.json", "health.json"]) {
    assert.ok(!readFileSync(join(dir, slug, path), "utf8").includes(secret));
  }
});

test("E11 · 原 CLI 在未启动、故障及关闭后均能开单、报告和复用，提示不可用不阻塞", async t => {
  const { root, repo, env, tools, tp, json, exec } = runsFixture(t);
  delete env.TP_WATCHER_SOCKET;
  writeFileSync(join(tools, "gh"), '#!/bin/sh\ntouch "$0.called"\nexit 1\n', { mode: 0o700 });
  const source = repo("example-repo"), dir = join(root, ".watcher");
  tp(["new", slug, "--repo", source]);
  const opened = json(["open", slug, "--frontend", "cli", "--no-ticker"]);
  await eventually(() => json(["board", slug]).coordinator.state === "idle");
  assert.ok(!existsSync(dir));
  assert.ok(!existsSync(join(root, ".ticker.json")));
  const args = startArgs(slug, source, "offline");
  const input = "验证离线工作流。";
  mkdirSync(dir, { mode: 0o500 });
  try {
    env.TP_WATCHER_SOCKET = join(dir, "absent.sock");
    assert.equal(exec(["watcher", "run", "--once"]).status, 5);
    const row = json(args, { input });
    await eventually(() => /Approved in fixture/.test(json(["thread", "show", slug, row.id]).report));
    assert.deepEqual(fs.readdirSync(dir), []);
    fs.chmodSync(dir, 0o700);
    writeFileSync(join(dir, "daemon.json"), secret, { mode: 0o600 });
    assert.equal(json(args, { input }).launch.id, row.launch.id);
    assert.equal(json(["open", slug, "--no-ticker"]).coordinator.launchId, opened.coordinator.launchId);
    delete env.TP_WATCHER_SOCKET;
    json(["watcher", "start"]);
    try {
      await eventually(() => existsSync(join(dir, slug, "health.json")));
    } finally { json(["watcher", "stop"]); }
    const before = readFileSync(join(dir, "daemon.json"), "utf8");
    assert.equal(json(args, { input }).launch.id, row.launch.id);
    assert.equal(readFileSync(join(dir, "daemon.json"), "utf8"), before);
    assert.ok(!existsSync(join(tools, "gh.called")));
  } finally { fs.chmodSync(dir, 0o700); }
});

test("E11 · 无接收端时热路径一万次排队 p99 小于一毫秒，不创建任何目录", t => {
  const { dir } = fixture(t);
  const prior = process.env.TP_WATCHER_SOCKET;
  process.env.TP_WATCHER_SOCKET = join(dir, "unavailable.sock");
  try {
    const samples = Array.from({ length: 10_000 }, (_, sequence) => {
      const at = performance.now();
      emitHint({ project: slug, event: "ticker.tick", sequence });
      return performance.now() - at;
    });
    const p99 = samples.sort((a, b) => a - b)[9899];
    t.diagnostic("一万次提示排队 p99 = " + p99.toFixed(5) + " ms");
    assert.ok(p99 < 1);
    assert.ok(!existsSync(dir));
  } finally {
    if (prior === undefined) delete process.env.TP_WATCHER_SOCKET;
    else process.env.TP_WATCHER_SOCKET = prior;
  }
});

test("E11 · 宿主移除端点后仍能单向提示，只有当前确认启动的受限标量计入阻塞观察", async t => {
  const { root, dir, record, launch, ledger } = fixture(t);
  const current = launch("t-0001", 0);
  record("t-0001", { role: "worker", launch: current });
  const prior = process.env.TP_WATCHER_SOCKET;
  mkdirSync(dir, { mode: 0o700 });
  const path = join(dir, "host.sock");
  process.env.TP_WATCHER_SOCKET = path;
  const send = hostEmitter()!;
  const controller = new AbortController();
  const running = runDaemon({ root, projects: [slug], signal: controller.signal, now: () => start + 1000, intervalMs: 200 });
  try {
    await eventually(() => existsSync(path) && existsSync(join(dir, slug, "health.json")));
    delete process.env.TP_WATCHER_SOCKET;
    const hint = { project: slug, event: "agent.error", at_ms: start, thread_id: "t-0001", launch_id: current.id,
      phase: "service", origin: "service", capability: "browser", status: 403 } as const;
    send({ ...hint, launch_id: randomUUID() });
    send({ ...hint, thread_id: "t-0002" });
    send({ ...hint, at_ms: start + 2000 });
    send(hint);
    send(hint);
    await eventually(() => ledger().some(e => e.event === "friction.span"));
    const denies = ledger().filter(e => e.event === "sandbox.denied");
    assert.equal(denies.length, 1);
    assert.equal(denies[0].launch_id, current.id);
    const spans = ledger().filter(e => e.event === "friction.span");
    assert.equal(spans.length, 1);
    assert.equal(spans[0].duration_ms, null);
  } finally {
    controller.abort();
    await running;
    if (prior === undefined) delete process.env.TP_WATCHER_SOCKET;
    else process.env.TP_WATCHER_SOCKET = prior;
  }
});
