import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { sha256, writeJson } from "../../orchestrator/lib.ts";
import { withLifecycleLock } from "../../orchestrator/lifecycle-lock.ts";
import { Project } from "../../orchestrator/project.ts";
import { Segments } from "../../orchestrator/telemetry/segments.ts";
import { backfill, onlineWatermark, readUnion } from "../../orchestrator/watcher/backfill.ts";
import { canonicalJson, parseEventLine, serializeEventLine } from "../../orchestrator/telemetry/codec.ts";
import { clearance, reviewRounds } from "../../orchestrator/watcher/review.ts";

const at = "2026-12-15T01:00:00.000Z", later = "2026-12-15T02:00:00.000Z";
const window = { through: "t-0587", asOf: "2026-12-15T10:00:00.000Z" };
const future = "2026-12-16T00:00:00.000Z", secret = "private-canary";
const pr = "https://github.com/example/demo/pull/7";

function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "t-0623-e05-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = new Project(root, "example");
  const path = (...parts: string[]) => project.path(...parts);
  function put(file: string, value: unknown) {
    const name = path(file);
    fs.mkdirSync(dirname(name), { recursive: true, mode: 0o700 });
    if (typeof value === "string") fs.writeFileSync(name, value, { mode: 0o600 });
    else writeJson(name, value);
    return name;
  }
  put(".state/project.json", { owner: "tern-projects", schemaVersion: 2, status: "active" });
  put("PROJECT.md", "+++\n+++\n");
  const thread = (id: string, fields: object = {}) =>
    put(`threads/${id}.json`, { id, kind: "tab", status: "open", created: at, title: secret, ...fields });
  function snapshot() {
    return fs.readdirSync(root, { recursive: true, withFileTypes: true }).map(entry => {
      const name = join(entry.parentPath, entry.name);
      return [relative(root, name), entry.isFile() ? sha256(fs.readFileSync(name)) : entry.isSymbolicLink() ? fs.readlinkSync(name) : "/"];
    }).sort();
  }
  return { project, root, path, put, thread, snapshot };
}

test("默认预览零写入，隔离损坏、越界、迟到与缺角结案，只使用有出处的时间", async t => {
  const { project, put, thread, path, snapshot } = fixture(t);
  thread("t-0010", { status: "resolved", updated: later, profile: secret });
  thread("t-0002", { status: "resolved", archived_at: later, resolved_reason: "manual" });
  put("threads/t-0003.json", "{" + secret);
  thread("t-0004", { id: "t-0005" });
  thread("t-0006", { schemaVersion: 99 });
  thread("t-0007", { created: future });
  thread("t-0588");
  thread("t-10000");
  fs.symlinkSync(put("library/Work/ignored.json", { id: "t-0008" }), path("threads/t-0008.json"));
  thread("t-0009", { created: "2026-02-30T00:00:00.000Z", updated: later });
  const before = snapshot();
  const { events, summary } = await backfill(project, window);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(events.map(e => [e.event, e.thread_id, e.ts]), [
    ["thread.recorded", "t-0002", at], ["thread.recorded", "t-0010", at],
    ["thread.resolved", "t-0002", later], ["thread.recorded", "t-0009", null],
  ]);
  assert.deepEqual(summary.bad_records, { invalid_json: 1, identity: 1, schema: 1, unsafe: 1, invalid_time: 1 });
  assert.equal(summary.excluded.after_cutoff, 1);
  assert.equal(summary.excluded.incomplete_resolution, 1);
  assert.equal(summary.candidates, 4);
  assert.equal(summary.coverage.threads.known, 3);
  assert.equal(summary.unknown, 1);
  assert.match(summary.input_digest, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify({ events, summary }).includes(secret));
  for (const e of events) {
    assert.ok(e.backfilled && e.observed_at === window.asOf);
    assert.deepEqual(parseEventLine(serializeEventLine(e)), e);
  }
});

const uuid = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");

test("当前归属优先，旧窗格回执无确认时间时不归到当前启动，删失目录和未绑定启动不证明首次或终止", async t => {
  const { project, thread, put, snapshot } = fixture(t);
  const old = uuid(1), live = uuid(2), pane = uuid(3), lost = uuid(4), late = uuid(5);
  thread("t-0001", { launch: { id: live, ui: "run", at: later, confirmed: true }, profile: "codex" });
  thread("t-0002", { launch: { id: pane, ui: "acp", at, confirmed: true }, profile: "codex" });
  thread("t-0003", { launch: { id: lost, ui: "run", at, confirmed: true }, updated: later });
  thread("t-0004", { launch: { id: late, ui: "run", at: future, confirmed: true } });
  for (const id of [old, live, late]) {
    const dir = ".state/runs/" + id;
    put(dir + "/launch.json", { id, binding: { thread: id === late ? "t-0004" : "t-0001" },
      executor: "run", profile: "codex", prompt: secret });
    put(dir + "/sent/" + sha256("launch") + ".json", { at: 1, text: secret });
    put(dir + "/sent/" + sha256("a") + ".json", { at: 2, accepted_at: at, state: "accepted", text: secret });
    put(dir + "/sent/" + sha256("b") + ".json", { at: 3, accepted_at: future, text: secret });
  }
  const transcript = { seq: 4, at, direction: "out", message: { method: "session/prompt", params: { prompt: secret } } };
  put(".state/runs/" + old + "/events.jsonl", JSON.stringify(transcript) + "\n{bad\n{");
  put(".state/runs/" + live + "/runtime.json", { state: "idle", ended: true, at: future, session: secret });
  put(".state/panes/" + pane + "/launch.json", { id: pane, profile: "codex" });
  put(".state/panes/" + pane + "/sent/" + sha256("c") + ".json", { at: 5, text: secret });
  put(".state/panes/" + uuid(6) + "/launch.json", { id: uuid(6) });
  put(".state/runs/" + uuid(7) + "/launch.json", { id: uuid(7), executor: "run",
    binding: { project: "other", thread: "t-0001" } });
  put(".state/runs/" + uuid(7) + "/sent/" + sha256("foreign") + ".json", { at: 7, accepted_at: later });
  const before = snapshot();
  const { summary, events } = await backfill(project, window);
  assert.deepEqual(snapshot(), before);
  assert.ok(!events.some(e => e.event === "thread.started" || e.event === "thread.restarted" || e.launch_id === late));
  const launches = events.filter(e => e.event === "launch.observed");
  assert.ok(launches.some(e => e.launch_id === live && e.payload.stage === "confirmed" && e.ts === null));
  assert.ok(!launches.some(e => ["gone", "exited"].includes(e.payload.stage)));
  assert.deepEqual(launches.filter(e => e.launch_id === lost).map(e => e.payload.stage), ["unconfirmed"]);
  assert.deepEqual(events.filter(e => e.event === "thread.prompted").map(e =>
    [e.payload.at_ms, e.ts, e.launch_id, e.profile]), [[2, at, null, null], [5, null, null, null]]);
  assert.equal(summary.excluded.censored_launch, 1);
  assert.equal(summary.excluded.truncated_prefix, 1);
  assert.equal(summary.bad_records.truncated_tail, 1);
  assert.equal(summary.bad_records.invalid_line, 1);
  assert.ok(!JSON.stringify({ summary, events }).includes(secret));
});

test("读中替换重试一次，持续变化记 unstable，同轮保留其他记录", async t => {
  const { project, thread } = fixture(t);
  const once = thread("t-0001"), changing = thread("t-0002");
  thread("t-0003");
  const ids = [once, changing].map(path => fs.statSync(path).ino);
  const read = fs.readFileSync;
  const attempts = [0, 0];
  t.mock.method(fs, "readFileSync", (file: string | number, ...args: []) => {
    const bytes = read(file, ...args);
    const index = typeof file === "number" ? ids.indexOf(fs.fstatSync(file).ino) : -1;
    if (index >= 0 && (++attempts[index] === 1 || index === 1)) {
      const path = thread(index ? "t-0002" : "t-0001", { kind: "checkout", updated: later });
      ids[index] = fs.statSync(path).ino;
    }
    return bytes;
  });
  const { events, summary } = await backfill(project, window);
  assert.equal(summary.bad_records.unstable, 1);
  assert.deepEqual(attempts, [2, 2]);
  assert.deepEqual(events.filter(e => e.event === "thread.recorded").map(e => [e.thread_id, e.payload.kind]).sort(),
    [["t-0001", "checkout"], ["t-0003", "tab"]]);
});

test("同一文件读中被替换，重试后又在归并期间变化，只重试一次", async t => {
  const { project, thread } = fixture(t);
  const initial = fs.statSync(thread("t-0001")).ino;
  thread("t-0002");
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file: string | number, ...args: []) => {
    const bytes = read(file, ...args);
    if (typeof file === "number" && fs.fstatSync(file).ino === initial) {
      thread("t-0001", { kind: "checkout" });
      queueMicrotask(() => thread("t-0001", { updated: later }));
    }
    return bytes;
  });
  const { events, summary } = await backfill(project, window);
  assert.deepEqual(summary.bad_records, { unstable: 1 });
  assert.deepEqual(events.map(e => e.thread_id), ["t-0002"]);
});

test("跨轮核对逐文件重试，轮流持续变化的记录保持隔离，稳定记录可用", async t => {
  const { project, thread, path } = fixture(t);
  for (const id of ["t-0001", "t-0002", "t-0003", "t-0004"]) thread(id);
  const edits = ["t-0001", "t-0001", "t-0002", "t-0002", "t-0003"];
  const list = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (...args: Parameters<typeof list>) => {
    const names = list(...args);
    // Replace one file after the projection, before E03's join is validated.
    if (args[0] === path("threads")) {
      const id = edits.shift();
      if (id) queueMicrotask(() => thread(id, { kind: "checkout", updated: later }));
    }
    return names;
  });
  const { events, summary } = await backfill(project, window);
  assert.equal(edits.length, 0);
  assert.deepEqual(summary.bad_records, { unstable: 2 });
  assert.deepEqual(events.filter(e => e.event === "thread.recorded").map(e => [e.thread_id, e.payload.kind]).sort(),
    [["t-0003", "checkout"], ["t-0004", "tab"]]);
});

test("明确绑定到 through 范围外的运行和窗格不改变预览、发布或重复发布", async t => {
  const { project, thread, put } = fixture(t);
  thread(window.through);
  const preview = await backfill(project, window);
  const options = { ...window, publish: true, expectInput: preview.summary.input_digest };
  thread("t-0588", { launch: { id: uuid(1), ui: "run", at } });
  const run = ".state/runs/" + uuid(1);
  const config = { id: uuid(1), executor: "run", binding: { project: project.slug, thread: "t-0588" } };
  put(run + "/launch.json", config);
  put(run + "/events.jsonl", "{");
  put(".state/panes/" + uuid(2) + "/launch.json", { id: uuid(2), binding: { thread: "t-10000" } });
  assert.deepEqual(await backfill(project, window), preview);
  assert.equal((await backfill(project, options)).added, 1);
  put(run + "/launch.json", { ...config, profile: "codex" });
  assert.equal((await backfill(project, options)).added, 0);
  put(run + "/launch.json", { ...config, binding: { thread: window.through } });
  await assert.rejects(backfill(project, options), { exitCode: 4 });
});

const head = "a".repeat(40);
function report(url: string, round: number, score: number, oid: string, label: string) {
  return `Reviewed-PR: ${url}\n\n## Report\n\nR${round}：${score >= 90 ? "通过" : "退回"}。可靠合并程度 ${score}%。\n\nH: ${oid}\n\n${label}\n`;
}

test("T4 · 三案七快照归为五组，反序、重复、坏条目、错仓、迟到与多链接旁证均不改变裁决", async t => {
  const { project, thread, put, snapshot } = fixture(t);
  const second = pr.replace("demo", "other"), third = pr.replace("/7", "/17");
  const cases = [
    [pr, "t-0001", "t-0002", [45, 45, 93]], [second, "t-0003", "t-0004", [35, 97]],
    [third, "t-0005", "t-0006", [78, 78]],
  ] as const;
  for (const [url, author, reviewer, scores] of cases) {
    thread(author, { pr: url, pr_summary: { state: "MERGED", head_oid: head, comment_count: 3 }, merged_at: later });
    thread(reviewer, { role: "reviewer", reviews: url, reviewed_pr: { url, state: "MERGED", merged_at: later } });
    const entries: unknown[] = scores.map((score, i) => {
      const text = report(url, score < 90 ? 1 : 2, score, score < 90 ? head : "b".repeat(40), secret + i);
      const id = sha256(text);
      put(`activity/${reviewer}/${id}.md`, text);
      return { kind: "report", id, text: secret, at: score < 90 ? at : later };
    });
    const invalid = sha256("broken");
    put(`activity/${reviewer}/${invalid}.md`, secret);
    entries.push(entries[0], null, { kind: "report", id: invalid, at }, { kind: "report", id: "../bad", at },
      { kind: "report", id: sha256("missing"), at }, { kind: "report", id: sha256("future"), at: future },
      { kind: "note", at, text: secret + " 通过 " + url });
    put(`activity/${reviewer}.json`, { entries: entries.reverse() });
  }
  put("agent/records/queue.md", `t-0001 ${pr}；t-0003 ${second}\nt-0001 t-0003 ${third} ${second}\n${secret} ${pr}\n`);
  const before = snapshot();
  const { summary, events } = await backfill(project, window);
  assert.deepEqual(snapshot(), before);
  assert.equal(summary.bad_records.hash_mismatch, 3);
  assert.equal(summary.bad_records.missing, 3);
  assert.equal(summary.links.bound, 5);
  assert.equal(summary.links.ambiguous, 2);
  assert.equal(events.filter(e => e.event === "report.captured").length, 7);
  assert.equal(events.filter(e => e.event === "review.submitted").length, 7);
  assert.equal(events.filter(e => e.event === "pr.merged").length, 3);
  assert.ok(!events.some(e => ["pr.updated", "pr.opened", "watcher.alert"].includes(e.event)));
  assert.ok(events.filter(e => e.event === "pr.merged").every(e => e.time_quality === "observed" && e.ts === later));
  assert.deepEqual(reviewRounds(events).map(r => [r.reviewer, r.round, r.score_pct, r.reports.length]), [
    ["t-0002", 1, 45, 2], ["t-0002", 2, 93, 1], ["t-0006", 1, 78, 2], ["t-0004", 1, 35, 1], ["t-0004", 2, 97, 1],
  ]);
  assert.ok(!JSON.stringify({ summary, events }).includes(secret));
  assert.equal(clearance(events, { repo: "example/other", pr: 17, head_oid: head }).status, "pending");
  assert.equal(clearance(events, { repo: "example/demo", pr: 7, head_oid: "c".repeat(40) }).status, "pending");
  assert.ok(events.every(e => e.backfilled && e.observed_at === window.asOf));
});

test("单份无 H 通过报告与自身快照不冲突，裁决以 partial 留在只读并集", async t => {
  const { project, put, thread } = fixture(t);
  thread("t-0001", { role: "reviewer", reviews: pr });
  const text = `Reviewed-PR: ${pr}\n\n## Report\n\nR1：通过。可靠合并程度 95%。`;
  const id = sha256(text);
  put("activity/t-0001/" + id + ".md", text);
  put("activity/t-0001.json", { entries: [{ kind: "report", id, at }] });
  const { events, summary } = await backfill(project, window);
  const review = events.find(e => e.event === "review.submitted")!;
  assert.equal(events.find(e => e.event === "report.captured")?.payload.report_hash, review.payload.report_hash);
  assert.equal(review.outcome, "pass");
  assert.equal(review.head_oid, null);
  assert.equal(review.quality, "partial");
  assert.equal(summary.conflicts, 0);
  await backfill(project, { ...window, publish: true, expectInput: summary.input_digest });
  const union = readUnion(project, summary.dataset_id, onlineWatermark(project));
  assert.deepEqual(union.conflicts, []);
  assert.deepEqual(union.events.filter(e => e.event === "review.submitted"), [review]);
});

test("早于首次可证启动、同毫秒无 H 撤销、时间未知的报告均不能证明跨族放行", async t => {
  const { project, put, thread } = fixture(t);
  thread("t-0001", { pr });
  thread("t-0002", { role: "reviewer", reviews: pr });
  for (const [n, owner, profile, model, start] of [
    [1, "t-0001", "codex", "gpt-6.1-terra", at], [2, "t-0002", "claude", "claude-opus-5-5", later],
  ] as const) {
    const id = uuid(n), dir = ".state/runs/" + id;
    put(dir + "/launch.json", { id, executor: "run", binding: { thread: owner }, profile });
    put(dir + "/runtime.json", { session_config: { model } });
    put(dir + "/events.jsonl", JSON.stringify({ seq: 1, at: start, direction: "out", message: {} }) + "\n");
  }
  const entries = [
    [at, report(pr, 1, 92, head, "early")], [later, report(pr, 2, 94, head, "tie")],
    [later, `Reviewed-PR: ${pr}\n\n## Report\n\nR2：撤销放行，待补测。`],
    ["?", report(pr, 3, 96, head, "unknown")],
  ].map(([time, text]) => {
    const id = sha256(text);
    put("activity/t-0002/" + id + ".md", text);
    return { kind: "report", id, at: time };
  });
  const index = "activity/t-0002.json";
  put(index, { entries });
  const { events } = await backfill(project, window);
  const reviews = events.filter(e => e.event === "review.submitted");
  assert.equal(reviews.length, 2);
  assert.equal(reviews[0].family, null);
  assert.equal(reviews[0].payload.cross_family, null);
  assert.equal(reviews[1].quality, "conflict");
  assert.equal(clearance(events, { repo: "example/demo", pr: 7, head_oid: head }).cross_family_pass, false);
  assert.equal(events.filter(e => e.event === "report.captured" && !e.ts).length, 1);
  put(index, { entries: entries.reverse() });
  assert.deepEqual((await backfill(project, window)).events, events);
});

test("每百线程分片，中断后只复用完整块，同批并发幂等，拒绝覆盖损坏的已发布基线", async t => {
  const { project, path, put, thread, snapshot } = fixture(t);
  for (let i = 101; i > 0; i--) thread("t-" + String(i).padStart(4, "0"));
  const online = put("telemetry/events.jsonl", "untouched\n");
  const before = snapshot();
  const { summary } = await backfill(project, window);
  const options = { ...window, publish: true, expectInput: summary.input_digest };
  const base = path("telemetry/baseline"), final = join(base, summary.dataset_id);
  const rename = fs.renameSync;
  const interruption = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (to === final) throw new Error("interrupted");
    rename(from, to);
  });
  await assert.rejects(backfill(project, options), /interrupted/);
  interruption.mock.restore();
  assert.equal(fs.existsSync(final), false);
  const work = join(base, fs.readdirSync(base, { withFileTypes: true }).find(e => e.isDirectory())!.name);
  const chunks = fs.readdirSync(work).filter(name => name.endsWith(".jsonl")).sort();
  assert.equal(chunks.length, 2);
  const first = fs.statSync(join(work, chunks[0])).ino;
  fs.writeFileSync(join(work, chunks[1]), "corrupt\n");
  fs.writeFileSync(join(work, chunks[1] + "." + uuid(8) + ".tmp"), "unfinished", { mode: 0o600 });
  const published = await Promise.all([backfill(project, options), backfill(project, options)]);
  assert.deepEqual(published.map(result => result.added).sort(), [0, 101]);
  assert.equal(fs.statSync(join(final, chunks[0])).ino, first);
  const manifest = JSON.parse(fs.readFileSync(join(final, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.shards.map((s: { count: number }) => s.count), [100, 1]);
  assert.equal(manifest.dataset_id, sha256(JSON.stringify([1, manifest.parser_version, summary.input_digest, window.through, window.asOf])));
  assert.match(manifest.tool_sha, /^[a-f0-9]{64}$/);
  for (const [i, name] of chunks.entries()) {
    const file = join(final, name), bytes = fs.readFileSync(file);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(sha256(bytes), manifest.shards[i].sha256);
    assert.ok(bytes.toString().trim().split("\n").map(parseEventLine).every(e => e.backfilled));
  }
  assert.deepEqual(snapshot().filter(([name]) => !name.startsWith("example/telemetry/baseline")), before);
  assert.equal(fs.readFileSync(online, "utf8"), "untouched\n");
  for (const name of fs.readdirSync(final)) assert.ok(!fs.readFileSync(join(final, name), "utf8").includes(secret));
  const saved = snapshot();
  assert.equal((await backfill(project, options)).added, 0);
  assert.deepEqual(snapshot(), saved);
  fs.appendFileSync(join(final, chunks[0]), "tamper");
  const tampered = snapshot();
  await assert.rejects(backfill(project, options), { exitCode: 4, message: /回填输入或已发布内容不一致/ });
  assert.deepEqual(snapshot(), tampered);
});

test("重复发布区分工具版本变化和内容损坏，旧版仍可只读且不被覆盖", async t => {
  const { project, path, thread, snapshot } = fixture(t);
  thread("t-0001");
  const { summary, events } = await backfill(project, window);
  const options = { ...window, publish: true, expectInput: summary.input_digest };
  await backfill(project, options);
  const dir = path("telemetry/baseline", summary.dataset_id);
  const file = join(dir, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  const bytes = canonicalJson({ ...manifest, tool_sha: "0".repeat(64) }) + "\n";
  fs.writeFileSync(file, bytes);
  await assert.rejects(backfill(project, options), { exitCode: 4, message: /回填输入或已发布内容不一致/ });
  fs.writeFileSync(join(dir, "manifest.sha256"), sha256(bytes) + "\n");
  const before = snapshot();
  await assert.rejects(backfill(project, options), { exitCode: 4, message: /工具版本已变化/ });
  assert.deepEqual(readUnion(project, summary.dataset_id, onlineWatermark(project)).events, events);
  assert.deepEqual(snapshot(), before);
});

test("等待发布锁满 15 秒只提示稍后重试，释放后可继续发布", async t => {
  const { project, path, thread } = fixture(t);
  thread("t-0001");
  const { summary } = await backfill(project, window);
  const options = { ...window, publish: true, expectInput: summary.input_digest };
  const root = path("telemetry/baseline");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const release = Promise.withResolvers<void>();
  const holder = withLifecycleLock({ root }, () => release.promise, ".publish.lock");
  // Exercise actual contention, advancing the clock only during lock retries.
  let elapsed = 0;
  const start = Date.now();
  t.mock.method(Date, "now", () => start + elapsed);
  t.mock.method(Atomics, "wait", () => { elapsed += 1000; });
  try {
    await assert.rejects(backfill(project, options), { exitCode: 4, message: /发布锁.*15 秒.*稍后重试/ });
    assert.equal(elapsed, 15_000);
    assert.ok(!fs.existsSync(join(root, summary.dataset_id)));
  } finally {
    release.resolve();
    await holder;
  }
  assert.equal((await backfill(project, options)).added, 1);
});

test("预览后输入变化拒绝发布，分片同步期间变化在改名前也能发现", async t => {
  const { project, path, thread } = fixture(t);
  thread("t-0001");
  const { summary } = await backfill(project, window);
  const options = { ...window, publish: true, expectInput: summary.input_digest };
  await assert.rejects(backfill(project, { ...options, expectInput: "0".repeat(64) }), { exitCode: 4 });
  assert.ok(!fs.existsSync(path("telemetry")));
  const create = fs.mkdirSync;
  t.mock.method(fs, "mkdirSync", (name: string, options: fs.MakeDirectoryOptions) => {
    const result = create(name, options);
    if (name === path("telemetry/baseline")) thread("t-0002");
    return result;
  });
  await assert.rejects(backfill(project, options), { exitCode: 4 });
  assert.ok(!fs.existsSync(path("telemetry/baseline", summary.dataset_id)));
});


test("只读并集限定一版和已提交水位，在线同事实优先，核心冲突保留两个摘要，不进入推断", async t => {
  const { project, thread, snapshot } = fixture(t);
  for (const id of ["t-0001", "t-0002", "t-0003"]) thread(id);
  const preview = await backfill(project, window);
  const first = await backfill(project, { ...window, publish: true, expectInput: preview.summary.input_digest });
  thread("t-0004");
  const second = await backfill(project, { ...window, publish: true, expectInput: (await backfill(project, window)).summary.input_digest });
  const record = (id: string) => {
    const e = second.events.find(e => e.thread_id === id)!;
    return { ...e, backfilled: false, quality: "exact", observed_at: later } as const;
  };
  const same = record("t-0001"), conflict = { ...record("t-0002"), payload: { kind: "checkout" } };
  const weak = { ...record("t-0003"), quality: "partial" };
  const online = new Segments(project, () => {});
  online.recover();
  const write = (e: typeof same | typeof conflict | typeof weak) => online.write([{ id: e.event_id, data: Buffer.from(serializeEventLine(e)) }]);
  write(same);
  write(conflict);
  write(weak);
  const frozen = onlineWatermark(project);
  write(record("t-0004")); // late arriving row has the same source timestamp
  const before = snapshot();
  const result = readUnion(project, first.summary.dataset_id, frozen);
  assert.deepEqual(result.events.map(e => [e.thread_id, e.backfilled]).sort(), [["t-0001", false], ["t-0003", true]]);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0].event_id, conflict.event_id);
  assert.deepEqual(result.conflicts[0].sources.map(e => e.sha256).sort(),
    [conflict, first.events.find(e => e.thread_id === "t-0002")].map(e => sha256(serializeEventLine(e))).sort());
  assert.equal(readUnion(project, first.summary.dataset_id, onlineWatermark(project)).events.length, 3);
  assert.equal(readUnion(project, second.summary.dataset_id, frozen).events.length, 3);
  assert.throws(() => readUnion(project, first.summary.dataset_id, { ...frozen, sha256: "0".repeat(64) }));
  assert.throws(() => readUnion(project, "../escape", frozen));
  assert.deepEqual(snapshot(), before);
});

test("离线入口默认预览，拒绝重复或互斥参数，显式发布和摘要冲突分别返回 0 与 4", t => {
  const { root, thread, snapshot } = fixture(t);
  thread("t-0001");
  const run = (...extra: string[]) => spawnSync(process.execPath, ["orchestrator/watcher/backfill.ts", "--root", root,
    "example", "--through", window.through, "--as-of", window.asOf, "--json", ...extra], { encoding: "utf8" });
  const before = snapshot();
  const preview = run();
  assert.equal(preview.status, 0, preview.stderr);
  const digest = JSON.parse(preview.stdout).input_digest;
  assert.match(digest, /^[0-9a-f]{64}$/);
  for (const args of [["--through", "t-0001"], ["--publish"], ["--publish", "--dry-run", "--expect-input", digest], ["--expect-input", digest]]) {
    assert.equal(run(...args).status, 2);
  }
  assert.deepEqual(snapshot(), before);
  const publish = () => run("--publish", "--expect-input", digest);
  assert.equal(JSON.parse(publish().stdout).added, 1);
  assert.equal(JSON.parse(publish().stdout).added, 0);
  thread("t-0002");
  const stale = publish();
  assert.equal(stale.status, 4);
  assert.ok(![stale.stderr, preview.stdout].some(text => text.includes(secret) || text.includes(root)));
});

test("PR 镜像和活动报告只保留可核实身份，目录链接不得中断相邻来源", async t => {
  const { thread, path, put, project, snapshot } = fixture(t);
  thread("t-0001", { pr, pr_summary: { state: "OPEN" }, profile: secret, agent_settings: { agent: "codex", model: secret } });
  thread("t-0002", { role: "reviewer", reviews: pr, profile: secret });
  const text = report(pr, 1, 95, head, secret), id = sha256(text);
  put("activity/t-0002/" + id + ".md", text);
  put("activity/t-0002.json", { entries: [{ id, kind: "report", at }] });
  const first = await backfill(project, window);
  assert.ok(!JSON.stringify(first).includes(secret));
  fs.symlinkSync(path("activity"), path(".state/runs"));
  const before = snapshot();
  const guarded = await backfill(project, window);
  assert.deepEqual(guarded.events, first.events);
  assert.ok(guarded.summary.bad_records.unsafe);
  assert.deepEqual(snapshot(), before);
});

test("启动来源时间截止、版本与确认链独立检查，同一回执的矛盾副本不能靠顺序恢复", async t => {
  const { project, thread, put } = fixture(t);
  thread("t-0001", { launch: { id: uuid(1), ui: "run", confirmed: true, at } });
  thread("t-0002", { launch: { id: uuid(2), ui: "run", confirmed: true, at } });
  for (const i of [1, 2, 3, 4]) {
    const dir = ".state/runs/" + uuid(i);
    put(dir + "/launch.json", { id: uuid(i), executor: "run", binding: { thread: i === 1 ? "t-0001" : "t-0002" } });
    if (i === 1) put(dir + "/runtime.json", { schemaVersion: 27, ended: true, at: later });
    else put(dir + "/sent/" + sha256("same") + ".json", { at: 3, accepted_at: i === 3 ? later : at });
  }
  const { events, summary } = await backfill(project, window);
  assert.equal(events.filter(e => e.event === "thread.started").length, 1);
  assert.ok(!events.some(e => e.event === "launch.observed" && e.payload.stage === "exited"));
  assert.ok(!events.some(e => e.event === "thread.prompted"));
  assert.equal(summary.bad_records.schema, 1);
  assert.equal(summary.conflicts, 1);
});

test("双进程从同一预览并发发布，只有一版，无业务锁、在线文件、通知或历史告警", async t => {
  const { project, root, thread, path, snapshot } = fixture(t);
  thread("t-0001", { status: "resolved", resolved_reason: "manual", archived_at: later });
  const before = snapshot();
  const { summary } = await backfill(project, window);
  const publish = async () => {
    const result = await promisify(execFile)(process.execPath, ["orchestrator/watcher/backfill.ts", "--root", root,
      project.slug, "--through", window.through, "--as-of", window.asOf, "--json", "--publish", "--expect-input", summary.input_digest]);
    return JSON.parse(result.stdout);
  };
  const results = await Promise.all([publish(), publish()]);
  assert.deepEqual(results.map(r => r.added).sort(), [0, 2]);
  assert.ok(results.every(r => r.dataset_id === summary.dataset_id && !r.event_counts["watcher.alert"]));
  assert.deepEqual(fs.readdirSync(path("telemetry/baseline")).sort(), [".publish.lock", summary.dataset_id]);
  assert.deepEqual(fs.readdirSync(path("telemetry")), ["baseline"]);
  assert.deepEqual(snapshot().filter(([name]) => !name.startsWith("example/telemetry")), before);
});

test("变更目录枚举顺序保持输入摘要不变，存储预算不足保留旧基线", async t => {
  const { project, thread, path } = fixture(t);
  thread("t-0010", { pr, pr_summary: { state: "OPEN" } });
  thread("t-0002");
  const first = await backfill(project, window);
  const options = { ...window, publish: true, expectInput: first.summary.input_digest };
  const list = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (...args: Parameters<typeof list>) => list(...args).reverse());
  assert.deepEqual(await backfill(project, window), first);
  await backfill(project, options);
  const file = path("telemetry/baseline", first.summary.dataset_id, "manifest.json");
  const bytes = fs.readFileSync(file);
  thread("t-0003");
  const changed = await backfill(project, window);
  assert.notEqual(changed.summary.dataset_id, first.summary.dataset_id);
  t.mock.method(fs, "statfsSync", () => ({ bavail: 0, bsize: 4096 }));
  await assert.rejects(backfill(project, { ...options, expectInput: changed.summary.input_digest }));
  assert.equal(fs.existsSync(path("telemetry/baseline", changed.summary.dataset_id)), false);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test("多个作者报告同一 PR 时按事实去重，已知 H 矛盾保留证据，原始镜像不丢失", async t => {
  const { project, thread } = fixture(t);
  thread("t-0001", { pr, pr_summary: { state: "OPEN", head_oid: head } });
  thread("t-0002", { pr, pr_summary: { state: "OPEN", head_oid: head } });
  const first = await backfill(project, window);
  assert.equal(first.summary.event_counts["pr.opened"], 1);
  assert.equal(first.summary.event_counts["pr.observed"], 2);
  thread("t-0002", { pr, pr_summary: { state: "OPEN", head_oid: "c".repeat(40) } });
  const { summary } = await backfill(project, window);
  assert.equal(summary.conflicts, 1);
  const { events } = await backfill(project, { ...window, publish: true, expectInput: summary.input_digest });
  assert.equal(new Set(events.map(e => e.event_id)).size, events.length);
  const union = readUnion(project, summary.dataset_id, onlineWatermark(project));
  assert.equal(union.conflicts[0].sources.length, 2);
  assert.equal(union.events.filter(e => e.event === "pr.observed").length, 2);
  assert.ok(!union.events.some(e => e.event === "pr.opened"));
});

test("时间、覆盖率和历史缺口传递给并集，协调者不接收截止后的回合", async t => {
  const { project, put, thread } = fixture(t);
  thread("t-0001", { created: at });
  thread("t-0003", { created: future });
  put("threads/t-0002.json", "{");
  put("activity/t-0001.json", { entries: [{ id: sha256(secret), kind: "report", at }] });
  const id = uuid(33), dir = ".state/runs/" + id;
  put(".state/coordinator.json", { launch: { id, at, ui: "run", confirmed: true } });
  put(dir + "/launch.json", { id, executor: "run", binding: { coordinator: project.slug } });
  put(dir + "/runtime.json", { turn: uuid(9), opened: true });
  put(dir + "/events.jsonl", [{ at, seq: 1, message: { method: "initialize" } },
    { at: future, seq: 2, message: { id: "rpc", method: "session/prompt", params: secret } }]
    .map(f => JSON.stringify({ direction: "out", ...f }) + "\n").join(""));
  const { summary, events } = await backfill(project, window);
  assert.ok(!events.some(e => e.event === "coordinator.turn"));
  assert.equal(summary.coverage.threads.eligible, 2);
  assert.equal(summary.coverage.threads.known, 1);
  assert.equal(summary.coverage.reports.unknown, 1);
  await backfill(project, { ...window, publish: true, expectInput: summary.input_digest });
  assert.equal(readUnion(project, summary.dataset_id, onlineWatermark(project)).partial, true);
});

test("运行记录损坏不吞同目录回执，旧启动绑定才可恢复，搬运副本和未来完成不增加轮次", async t => {
  const { project, thread, put } = fixture(t);
  thread("t-0001", { launch: { id: uuid(2), ui: "run", confirmed: true, at } });
  for (const n of [1, 2]) {
    const dir = ".state/" + (n === 1 ? "panes/" : "runs/") + uuid(n);
    put(dir + "/launch.json", { id: uuid(n), binding: { thread: "t-0001" }, executor: n === 2 ? "run" : "pane" });
    put(dir + "/sent/" + sha256("carried") + ".json", { at: 1, accepted_at: at, completed: { at: future } });
    put(dir + "/sent/" + sha256("item" + n) + ".json", { at: n + 1, accepted_at: at, completed: { at: later } });
  }
  put(".state/runs/" + uuid(2) + "/runtime.json", "{" + secret);
  const { summary, events } = await backfill(project, window);
  assert.equal(summary.bad_records.invalid_json, 1);
  const deliveries = events.filter(e => e.event === "thread.prompted");
  assert.deepEqual(deliveries.map(e => [e.payload.at_ms, e.duration_ms]).sort(), [[1, null], [2, 3600000], [3, 3600000]]);
  assert.equal(deliveries.find(e => e.payload.at_ms === 1)?.launch_id, null);
});
