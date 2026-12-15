import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import fs, { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { connect, createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { sha256 } from "../../orchestrator/lib.ts";
import { create } from "../../orchestrator/project.ts";
import { computeEventId, parseEventLine, serializeEventLine, type TelemetryEvent } from "../../orchestrator/telemetry/codec.ts";
import { emitHint, startHintServer, type Hint } from "../../orchestrator/telemetry/emit.ts";
import { withTelemetryStore } from "../../orchestrator/telemetry/store.ts";

const cli = fileURLToPath(new URL("../../bin/tp.ts", import.meta.url));
const childOptions = { cwd: new URL("../../", import.meta.url), timeout: 5000, encoding: "utf8" } as const;

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-e02-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = create(root, "example");
  const dir = project.path("telemetry");
  const tp = (...args: string[]) => spawnSync(process.execPath, [cli, "--root", root, "watcher", ...args],
    { timeout: 30000, encoding: "utf8" });
  return { root, project, dir, file: join(dir, "events.jsonl"), manifest: join(dir, "segments.json"), tp };
}

test("status and events reject linked parent directories even when the requested file is absent", t => {
  const { root, dir, tp } = fixture(t);
  const empty = join(root, "empty");
  mkdirSync(empty);
  symlinkSync(empty, dir);
  symlinkSync(empty, join(root, ".watcher"));
  assert.deepEqual([tp("status").status, tp("events", "example").status], [5, 5]);
});

function socketFixture(t: TestContext) {
  const { root } = fixture(t);
  const path = join(root, "hint.sock"), saved = process.env.TP_WATCHER_SOCKET;
  t.after(() => {
    if (saved === undefined) delete process.env.TP_WATCHER_SOCKET;
    else process.env.TP_WATCHER_SOCKET = saved;
  });
  delete process.env.TP_WATCHER_SOCKET;
  return { root, path };
}

const hint: Hint = { event: "thread.started", project: "example", thread_id: "t-0001", at_ms: 123 };

test("hints are opt-in and both disabled and enabled host paths take less than 1 ms at p99", async t => {
  const { root, path } = socketFixture(t);
  const tree = () => readdirSync(root, { recursive: true });
  const before = tree();
  assert.equal(startHintServer(path, () => assert.fail()), undefined);
  for (const enabled of [false, true]) {
    if (enabled) process.env.TP_WATCHER_SOCKET = path;
    const timings: number[] = [];
    for (let i = 0; i < 10_000; i++) {
      const start = performance.now();
      emitHint(hint);
      timings.push(performance.now() - start);
      if (enabled && i % 100 === 99) await delay(1);
    }
    const p99 = timings.sort((a, b) => a - b)[9899];
    t.diagnostic("enabled=" + enabled + " p99=" + p99.toFixed(5) + " ms");
    assert.ok(p99 < 1);
    await delay(25);
    assert.deepEqual(tree(), before);
  }
});

test("ticker hints arrive while the host sleeps between timer callbacks", async t => {
  const { path } = socketFixture(t);
  process.env.TP_WATCHER_SOCKET = path;
  const received: Hint[] = [];
  const server = startHintServer(path, value => { received.push(value); })!;
  t.after(() => { server.close(); });
  await once(server, "listening");

  const ticks: Hint[] = Array.from({ length: 5 }, (_, at_ms) => ({ project: "example", event: "ticker.tick", at_ms }));
  for (const tick of ticks) {
    await delay(25);
    emitHint(tick);
    await delay(250);
  }
  assert.deepEqual(received, ticks);
});

test("one-way hints copy scalars, reject unknown fields on both sides and isolate callback errors", async t => {
  const { path } = socketFixture(t);
  process.env.TP_WATCHER_SOCKET = path;
  const received: Hint[] = [];
  const server = startHintServer(path, value => {
    received.push(value);
    if (received.length === 1) throw new Error();
    return Promise.reject(new Error());
  })!;
  t.after(() => { server.close(); });
  await once(server, "listening");
  const value = { ...hint };
  emitHint(value);
  value.at_ms = 456;
  emitHint(value);
  let called = false;
  emitHint({ ...hint, get project() { called = true; return "example"; } });
  const invalid = [{ ...hint, message: "RAW_MARKER" }, { ...hint, event: "command" }, { ...hint, thread_id: "/tmp/x" }];
  for (const entry of invalid) emitHint(entry as Hint);
  await delay(40);
  assert.equal(called, false);
  assert.deepEqual(received, [hint, value]);
  const socket = connect(path);
  let reply = "";
  socket.on("data", data => { reply += data; });
  socket.end([...invalid, { ...hint, url: "RAW_MARKER" }].map(item => JSON.stringify(item) + "\n").join(""));
  await once(socket, "close");
  assert.equal(reply, "");
  assert.equal(received.length, 2);
});

test("a paused peer gets at most four batches and expired hints are never retried", { timeout: 5000 }, async t => {
  const { path } = socketFixture(t);
  process.env.TP_WATCHER_SOCKET = path;
  const batches: string[] = [];
  const server = createServer(socket => {
    const index = batches.push("") - 1;
    socket.on("error", () => {});
    socket.on("data", chunk => { batches[index] += chunk; });
    socket.pause();
    setTimeout(() => socket.resume(), 40);
  });
  t.after(() => { server.close(); });
  await once(server.listen(path), "listening");
  for (let i = 0; i < 10_000; i++) emitHint({ ...hint, at_ms: i });
  await delay(75);
  assert.equal(batches.length, 4);
  assert.ok(batches.every(value => value.trim().split("\n").length === 32));
  const stalled: Socket[] = [];
  const connecting = Promise.withResolvers<void>();
  t.mock.method(Socket.prototype, "connect", function (this: Socket) {
    stalled.push(this);
    connecting.resolve();
    return this;
  });
  emitHint(hint);
  await connecting.promise;
  assert.equal(stalled.length, 1);
  assert.equal(stalled[0].destroyed, false);
  await delay(40);
  assert.equal(stalled[0].destroyed, true);
  assert.equal(stalled.length, 1);
});

function recorded(i: number, project = "example"): TelemetryEvent<"thread.recorded"> {
  const thread_id = "t-" + String(i).padStart(4, "0");
  return {
    schema_version: 1, event: "thread.recorded", project, thread_id,
    event_id: computeEventId(project, "thread.recorded", [thread_id]),
    ts: null, observed_at: "2026-01-01T00:00:00.000Z", time_quality: "unknown",
    policy_version: null, launch_id: null, role: null, role_source: "unknown", profile: null,
    provider: null, model: null, family: null, repo: null, issue: null, pr: null, head_oid: null, round: null,
    task_type: null, duration_ms: null, outcome: "ok", source: "thread", backfilled: false, quality: "exact",
    missing: [], payload: { kind: "worktree" },
  };
}

const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));

test("one kernel lock owns the root, per-project FIFOs publish validated events and survive reopen", async t => {
  const { root, dir, file, manifest } = fixture(t);
  const other = create(root, "other");
  await withTelemetryStore(root, async store => {
    const writer = store("example");
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", [
      'import { withTelemetryStore } from "./orchestrator/telemetry/store.ts";',
      'import { LifecycleBusy } from "./orchestrator/lifecycle-lock.ts";',
      'try { await withTelemetryStore(process.argv[1], store => store("example")); }',
      'catch (error) { if (!(error instanceof LifecycleBusy)) throw error; process.exitCode = 4; }',
    ].join("\n"), root], childOptions);
    assert.equal(child.status, 4, child.stderr);
    assert.equal(store("example"), writer);
    assert.equal(writer.enqueue(recorded(1, "other")), false);
    assert.equal(writer.enqueue(Object.assign(recorded(1), { text: "RAW_MARKER" })), false);
    const first = recorded(1);
    assert.ok(writer.enqueue(first));
    first.thread_id = "t-9999";
    assert.ok(writer.enqueue(recorded(2)));
    assert.ok(store("other").enqueue(recorded(1, "other")));
    assert.equal(writer.health.dropped_known, 2);
    assert.ok(writer.flush());
    assert.equal(json(manifest).active.committed, statSync(file).size);
  });
  await withTelemetryStore(root, store => {
    const writer = store("example");
    writer.enqueue(recorded(1));
    writer.enqueue(recorded(3));
  });
  assert.equal(readFileSync(file, "utf8"), [1, 2, 3].map(i => serializeEventLine(recorded(i))).join(""));
  assert.equal(json(other.path("telemetry", "events.jsonl")).project, "other");
  for (const path of [dir, join(root, ".watcher")]) assert.equal(statSync(path).mode & 0o777, 0o700);
  for (const path of [file, manifest]) assert.equal(statSync(path).mode & 0o777, 0o600);
});

function clock(t: TestContext, at = "2026-01-31T23:59:59.000Z") {
  let ms = Date.parse(at);
  t.mock.method(Date, "now", () => ms);
  return (delta: number) => { ms += delta; };
}

test("a real short append leaves the damaged bytes sealed, and retries fold the complete prefix", async t => {
  const { root, file, manifest, dir, tp } = fixture(t);
  const advance = clock(t);
  const first = serializeEventLine(recorded(1)), tail = serializeEventLine(recorded(2)).slice(0, 17);
  await withTelemetryStore(root, store => {
    const writer = store("example"), write = fs.writeSync;
    let calls = 0;
    const fault = t.mock.method(fs, "writeSync", (fd: number, data: Buffer) =>
      write(fd, ++calls === 2 ? data.subarray(0, 17) : data));
    for (const i of [1, 2, 3]) assert.ok(writer.enqueue(recorded(i)));
    assert.equal(writer.flush(), false);
    fault.mock.restore();
    assert.equal(readFileSync(file, "utf8"), first + tail);
    assert.equal(json(manifest).active.committed, 0);
    assert.deepEqual(jsonEvents(tp).events, []);
    advance(1000);
    assert.ok(writer.flush());
    assert.equal(writer.health.bad_lines, 1);
  });
  const original = join(dir, "sealed", "2026-01", "000001.jsonl");
  assert.equal(readFileSync(original, "utf8"), first + tail);
  const sealed = json(manifest).sealed[0];
  assert.equal(sealed.committed, Buffer.byteLength(first));
  assert.equal(sealed.sha256, sha256(first + tail));
  assert.equal(sealed.tail_bytes, 17);
  assert.equal(sealed.tail_sha256, sha256(tail));
  assert.equal(readFileSync(file, "utf8"), serializeEventLine(recorded(2)) + serializeEventLine(recorded(3)));
  assert.deepEqual(jsonEvents(tp).events, [1, 2, 3].map(i => recorded(i)));
});

function jsonEvents(tp: ReturnType<typeof fixture>["tp"]) {
  const result = tp("events", "example", "--json");
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /RAW_MARKER/);
  return JSON.parse(result.stdout);
}

test("recover an uncheckpointed suffix with middle damage and a complete JSON object without LF", async t => {
  const { root, file, dir, manifest, tp } = fixture(t);
  clock(t);
  await withTelemetryStore(root, store => { store("example").enqueue(recorded(1)); });
  const tail = serializeEventLine(recorded(3)).trimEnd();
  fs.appendFileSync(file, "RAW_MARKER\n" + serializeEventLine(recorded(2)) + tail);
  assert.deepEqual(jsonEvents(tp).events, [recorded(1)]);
  const before = readFileSync(file);
  await withTelemetryStore(root, store => {
    const writer = store("example");
    assert.equal(writer.health.bad_lines, 2);
    for (const i of [1, 2, 3]) writer.enqueue(recorded(i));
    assert.ok(writer.flush());
  });
  assert.deepEqual(readFileSync(join(dir, "sealed", "2026-01", "000001.jsonl")), before);
  assert.equal(readFileSync(file, "utf8"), serializeEventLine(recorded(3)));
  assert.equal(json(manifest).sealed[0].tail_sha256, sha256(tail));
  assert.doesNotMatch(readFileSync(manifest, "utf8"), /RAW_MARKER/);
  const result = jsonEvents(tp);
  assert.deepEqual(result.events, [1, 2, 3].map(i => recorded(i)));
  assert.equal(result.bad_lines, 2);
});

test("a crash between rename and publication recovers by number, identity and digest", async t => {
  const { root, dir, file, manifest, tp } = fixture(t);
  const advance = clock(t);
  await withTelemetryStore(root, store => { store("example").enqueue(recorded(1)); });
  const prior = json(manifest);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", [
    'import fs from "node:fs";',
    'import { withTelemetryStore } from "./orchestrator/telemetry/store.ts";',
    'Date.now = () => Date.parse("2026-02-01T00:00:00.000Z");',
    'const rename = fs.renameSync;',
    'fs.renameSync = (from, to) => { rename(from, to); if (from.endsWith("events.jsonl")) process.exit(17); };',
    'await withTelemetryStore(process.argv[1], store => store("example").enqueue(JSON.parse(process.argv[2])));',
  ].join("\n"), root, JSON.stringify(recorded(2))], childOptions);
  assert.equal(child.status, 17, child.stderr);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(jsonEvents(tp).events, [recorded(1)]);
  const path = join(dir, "sealed", "2026-01", "000001.jsonl");
  const original = readFileSync(path);
  fs.writeFileSync(path, serializeEventLine(recorded(3)));
  advance(1000);
  await withTelemetryStore(root, store => assert.equal(store("example").health.fault, "invalid"));
  fs.writeFileSync(path, original);
  await withTelemetryStore(root, store => {
    const writer = store("example");
    writer.enqueue(recorded(1));
    writer.enqueue(recorded(2));
    assert.ok(writer.flush());
  });
  assert.deepEqual(json(manifest).sealed, [prior.active]);
  assert.equal(json(manifest).active.number, 2);
  assert.equal(readFileSync(file, "utf8"), serializeEventLine(recorded(2)));
});

const MiB = 1024 * 1024, GiB = 1024 * MiB;

test("the exact 32 MiB boundary fits, then 512 MiB including the active file evicts only the oldest whole segment", async t => {
  const { root, dir, file, manifest, project } = fixture(t);
  clock(t);
  const archive = project.path("threads", "keep.json");
  fs.writeFileSync(archive, "untouched");
  await withTelemetryStore(root, store => { store("example").enqueue(recorded(0)); });
  const first = join(dir, "sealed", "2026-01", "000001.jsonl");
  for (let i = 1; i <= 16; i++) {
    // A sparse, oversized middle line exercises real byte limits without allocating half a GiB.
    const last = recorded(i * 2 - 1);
    fs.truncateSync(file, 32 * MiB - Buffer.byteLength(serializeEventLine(last)) - 1);
    fs.appendFileSync(file, "\n");
    await withTelemetryStore(root, store => {
      const writer = store("example");
      assert.ok(writer.enqueue(last));
      assert.ok(writer.flush());
      assert.equal(statSync(file).size, 32 * MiB);
      assert.equal(json(manifest).evicted, null);
      assert.ok(writer.enqueue(recorded(i * 2)));
      assert.ok(writer.flush());
    });
    if (i < 16) assert.equal(statSync(first).size, 32 * MiB);
  }
  const m = json(manifest);
  assert.equal(m.evicted.number, 1);
  assert.equal(m.evicted.bytes, 32 * MiB);
  assert.equal(m.sealed.length, 15);
  assert.equal(m.sealed[0].number, 2);
  assert.equal(m.active.number, 17);
  assert.equal(fs.existsSync(first), false);
  assert.equal(readFileSync(file, "utf8"), serializeEventLine(recorded(32)));
  assert.equal(readFileSync(archive, "utf8"), "untouched");
});

test("UTC month and 90 day retention use write time and preserve the eviction digest and retained start", async t => {
  const { root, dir, manifest } = fixture(t);
  const advance = clock(t);
  await withTelemetryStore(root, store => {
    const writer = store("example");
    writer.enqueue(recorded(1));
    assert.ok(writer.flush());
    advance(1000);
    writer.enqueue(recorded(2));
    assert.ok(writer.flush());
    const oldest = join(dir, "sealed", "2026-01", "000001.jsonl");
    const digest = sha256(readFileSync(oldest));
    advance(90 * 86400000 - 1001);
    writer.enqueue(recorded(3));
    assert.ok(writer.flush());
    assert.ok(fs.existsSync(oldest));
    advance(1);
    writer.enqueue(recorded(4));
    assert.ok(writer.flush());
    assert.equal(fs.existsSync(oldest), false);
    const m = json(manifest);
    assert.equal(m.evicted.sha256, digest);
    assert.equal(m.retained_from, "2026-02-01T00:00:00.000Z");
    assert.equal(m.sealed[0].number, 2);
  });
});

test("1/5/30/60 s storage backoff is bounded, exposes gaps and retries the same FIFO", async t => {
  const { root, file } = fixture(t);
  const advance = clock(t);
  await withTelemetryStore(root, store => {
    const writer = store("example");
    writer.enqueue(recorded(1));
    const codes = ["ENOSPC", "EACCES", "EROFS", "EACCES", "ENOSPC"];
    let attempts = 0;
    const fault = t.mock.method(fs, "writeSync", () => { throw Object.assign(new Error(), { code: codes[attempts++] }); });
    for (const [i, seconds] of [1, 5, 30, 60, 60].entries()) {
      assert.equal(writer.flush(), false);
      assert.equal(writer.health.fault, codes[i]);
      assert.equal(writer.health.retry_at, Date.now() + seconds * 1000);
      advance(seconds * 1000 - 1);
      assert.equal(writer.flush(), false);
      assert.equal(attempts, i + 1);
      advance(1);
    }
    assert.equal(statSync(file).size, 0);
    fault.mock.restore();
    writer.enqueue(recorded(2));
    assert.ok(writer.flush());
    assert.equal(writer.health.gaps, 5);
    assert.equal(writer.health.fault, null);
    assert.equal(readFileSync(file, "utf8"), serializeEventLine(recorded(1)) + serializeEventLine(recorded(2)));
  });
});

test("free space hysteresis is shared and the 4 GiB root budget counts other projects and watcher state", async t => {
  const { root, file } = fixture(t);
  const other = create(root, "other");
  const advance = clock(t);
  await withTelemetryStore(root, store => {
    const writer = store("example");
    let free = GiB - 1;
    t.mock.method(fs, "statfsSync", () => ({ bsize: 1, bavail: free }));
    writer.enqueue(recorded(1));
    assert.equal(writer.flush(), false);
    assert.equal(writer.health.fault, "low_space");
    advance(1000);
    free = 2 * GiB - 1;
    assert.equal(writer.flush(), false);
    assert.equal(store("other").health.fault, "low_space");
    assert.equal(statSync(file).size, 0);
    advance(5000);
    free = 2 * GiB;
    assert.ok(writer.flush());
    const baseline = other.path("telemetry", "baseline");
    mkdirSync(baseline, { recursive: true, mode: 0o700 });
    const large = join(baseline, "keep"), state = join(root, ".watcher", "state");
    fs.writeFileSync(large, "");
    fs.truncateSync(large, 4 * GiB - MiB);
    fs.writeFileSync(state, "");
    fs.truncateSync(state, MiB);
    writer.enqueue(recorded(2));
    assert.equal(writer.flush(), false);
    assert.equal(writer.health.fault, "root_budget");
    assert.equal(statSync(large).size, 4 * GiB - MiB);
    assert.equal(json(file).thread_id, "t-0001");
    fs.truncateSync(large, 0);
    advance(1000);
    assert.ok(writer.flush());
  });
});

test("100 producers each submit 100 events without backpressure, interleaving or loss", async t => {
  const { root, file } = fixture(t);
  await withTelemetryStore(root, store => {
    const writer = store("example");
    const producers = Array.from({ length: 100 }, (_, producer) =>
      (round: number) => writer.enqueue(recorded(round * 100 + producer)));
    for (let round = 0; round < 100; round++) {
      for (const send of producers) assert.ok(send(round));
      if (round % 20 === 19) assert.ok(writer.flush());
    }
    assert.equal(writer.health.dropped_known, 0);
  });
  const lines = readFileSync(file, "utf8").split("\n");
  assert.equal(lines.pop(), "");
  assert.equal(lines.length, 10000);
  lines.forEach((line, i) => assert.equal(parseEventLine(line).thread_id, "t-" + String(i).padStart(4, "0")));
});

test("either 4096 records or 8 MiB stops the FIFO and counts rejected writes", async t => {
  const { root } = fixture(t);
  const file_ids = Array.from({ length: 64 }, (_, i) => sha256(String(i)));
  const launch = "034ba4a9-0e1d-48a2-a798-890e007abbcb";
  const change = (i: number): TelemetryEvent<"change.observed"> => {
    const event = recorded(i), scope = sha256("scope");
    return {
      ...event, event: "change.observed", launch_id: launch,
      event_id: computeEventId("example", "change.observed", [event.thread_id, launch, scope]),
      payload: { scope_digest: scope, batch_id: sha256("batch"), chunk: 0, chunks: 1, method: "planned",
        file_ids, expires_at: event.observed_at },
    };
  };
  await withTelemetryStore(root, store => {
    const writer = store("example");
    for (let i = 0; i < 4096; i++) assert.ok(writer.enqueue(recorded(i)));
    assert.equal(writer.enqueue(recorded(4096)), false);
    assert.equal(writer.health.queued, 4096);
    assert.ok(writer.flush());
    const size = Buffer.byteLength(serializeEventLine(change(0)));
    const limit = Math.floor(8 * MiB / size);
    assert.ok(limit < 4096);
    for (let i = 0; i < limit; i++) assert.ok(writer.enqueue(change(i)));
    assert.equal(writer.enqueue(change(limit)), false);
    assert.equal(writer.health.queued_bytes, limit * size);
    assert.equal(writer.health.dropped_known, 2);
  });
});

test("128 records or one second publishes a durable watermark, and a failed sync cannot advance it", async t => {
  const { root, file, manifest } = fixture(t);
  const advance = clock(t, "2026-02-01T00:00:00.000Z");
  await withTelemetryStore(root, async store => {
    const writer = store("example");
    for (let i = 0; i < 127; i++) writer.enqueue(recorded(i));
    await delay(20);
    assert.equal(json(manifest).active.committed, 0);
    writer.enqueue(recorded(127));
    await delay(30);
    const before = statSync(file).size;
    assert.ok(before > 0);
    assert.equal(json(manifest).active.committed, before);
    writer.enqueue(recorded(128));
    await delay(1050);
    const after = statSync(file).size;
    assert.ok(after > before);
    assert.equal(json(manifest).active.committed, after);
    writer.enqueue(recorded(129));
    const fail = t.mock.method(fs, "fdatasyncSync", () => { throw Object.assign(new Error(), { code: "ENOSPC" }); });
    assert.equal(writer.flush(), false);
    assert.equal(json(manifest).active.committed, after);
    fail.mock.restore();
    advance(1000);
    assert.ok(writer.flush());
    assert.equal(json(manifest).active.committed, statSync(file).size);
    assert.equal(readFileSync(file, "utf8").trimEnd().split("\n").length, 130);
  });
});

test("links, non-files, directory replacement and foreign registrations never receive writes", async t => {
  const { root, dir, file, project } = fixture(t);
  const advance = clock(t);
  const outside = join(root, "outside"), target = join(outside, "keep");
  mkdirSync(outside, { mode: 0o700 });
  fs.writeFileSync(target, "unchanged", { mode: 0o600 });
  const rejects = () => withTelemetryStore(root, store => assert.equal(store("example").health.fault, "invalid"));
  symlinkSync(outside, dir);
  await rejects();
  assert.deepEqual(readdirSync(outside), ["keep"]);
  fs.unlinkSync(dir);
  mkdirSync(dir, { mode: 0o700 });
  for (const createUnsafe of [
    () => symlinkSync(target, file),
    () => fs.linkSync(target, file),
    () => mkdirSync(file),
    () => { fs.writeFileSync(file, "x"); fs.chmodSync(file, 0o644); },
  ]) {
    createUnsafe();
    await rejects();
    rmSync(file, { recursive: true });
  }
  assert.equal(readFileSync(target, "utf8"), "unchanged");
  await withTelemetryStore(root, store => {
    assert.throws(() => store("../example"));
    assert.throws(() => store("outside"));
    const writer = store("example");
    writer.enqueue(recorded(1));
    fs.renameSync(dir, project.path("moved"));
    mkdirSync(dir, { mode: 0o700 });
    assert.equal(writer.flush(), false);
    advance(1000);
    assert.equal(writer.flush(), false);
    assert.deepEqual(readdirSync(dir), []);
  });
});

test("a stale active watermark ahead of the file cannot suppress a lost event", async t => {
  const { root, file, manifest } = fixture(t);
  await withTelemetryStore(root, store => {
    const writer = store("example");
    writer.enqueue(recorded(1));
    writer.enqueue(recorded(2));
  });
  const first = Buffer.byteLength(serializeEventLine(recorded(1)));
  fs.truncateSync(file, first);
  await withTelemetryStore(root, store => {
    const writer = store("example");
    assert.equal(json(manifest).active.committed, first);
    assert.equal(writer.health.gaps, 1);
    assert.equal(writer.enqueue(recorded(1)), false);
    assert.ok(writer.enqueue(recorded(2)));
  });
  assert.equal(readFileSync(file, "utf8"), serializeEventLine(recorded(1)) + serializeEventLine(recorded(2)));
});

test("the hint channel requires a private, canonical socket parent and rejects oversized or partial frames", async t => {
  const { root, path } = socketFixture(t);
  const alias = join(root, "alias");
  symlinkSync(root, alias);
  const received: Hint[] = [];
  const start = (socket: string) => {
    process.env.TP_WATCHER_SOCKET = socket;
    return startHintServer(socket, entry => { received.push(entry); });
  };
  assert.equal(start(join(alias, "hint.sock")), undefined);
  assert.equal(start(join(root, "x".repeat(104))), undefined);
  fs.chmodSync(root, 0o755);
  assert.equal(start(path), undefined);
  fs.chmodSync(root, 0o700);
  const server = start(path)!;
  t.after(() => { server.close(); });
  await once(server, "listening");
  const send = async (data: string) => {
    const socket = connect(path);
    socket.on("error", () => {});
    const closed = new Promise(resolve => socket.once("close", resolve));
    socket.end(data);
    await closed;
  };
  const line = JSON.stringify(hint);
  await send(line);
  await send(line.padStart(2048) + "\n");
  fs.chmodSync(root, 0o755);
  await send(line + "\n");
  fs.chmodSync(root, 0o700);
  assert.deepEqual(received, []);
  await send(line.padStart(2047) + "\n");
  assert.deepEqual(received, [hint]);
});

test("backpressure stops the batch at the first blocked write without a retry or a wait for a response", async t => {
  const { path } = socketFixture(t);
  process.env.TP_WATCHER_SOCKET = path;
  const server = createServer(socket => { socket.on("error", () => {}); socket.resume(); });
  t.after(() => { server.close(); });
  await once(server.listen(path), "listening");
  const connect = Socket.prototype.connect;
  let attempts = 0;
  t.mock.method(Socket.prototype, "connect", function (this: Socket, path: string, callback: () => void) {
    return connect.call(this, path, () => {
      t.mock.method(this, "write", () => { attempts++; return false; });
      callback();
    });
  });
  for (let i = 0; i < 32; i++) emitHint(hint);
  await delay(40);
  assert.equal(attempts, 1);
});

test("a zero-byte short write stops the segment and a pending eviction completes on restart", async t => {
  const { root, dir, manifest } = fixture(t);
  const advance = clock(t, "2026-01-01T10:00:00.000Z");
  const first = join(dir, "sealed", "2026-01", "000001.jsonl");
  await withTelemetryStore(root, store => {
    const writer = store("example");
    writer.enqueue(recorded(1));
    assert.ok(writer.flush());
    writer.enqueue(recorded(2));
    const short = t.mock.method(fs, "writeSync", () => 0);
    assert.equal(writer.flush(), false);
    short.mock.restore();
    advance(1000);
    assert.ok(writer.flush());
    assert.equal(readFileSync(first, "utf8"), serializeEventLine(recorded(1)));
    advance(90 * 86400000 - 1000);
    const interrupted = t.mock.method(fs, "unlinkSync", () => { throw Object.assign(new Error(), { code: "EACCES" }); });
    assert.equal(writer.flush(), false);
    interrupted.mock.restore();
    assert.equal(json(manifest).evicted.number, 1);
    assert.ok(fs.existsSync(first));
  });
  await withTelemetryStore(root, store => assert.ok(store("example").flush()));
  assert.equal(fs.existsSync(first), false);
  assert.equal(json(manifest).sealed[0].number, 2);
});

test("a short-lived host exits without running a queued connection or touching the ledger", async t => {
  const { root, path } = socketFixture(t);
  const server = createServer(socket => socket.destroy());
  t.after(() => { server.close(); });
  await once(server.listen(path), "listening");
  process.env.TP_WATCHER_SOCKET = path;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", [
    'import { Socket } from "node:net";',
    'import { emitHint } from "./orchestrator/telemetry/emit.ts";',
    'Socket.prototype.connect = () => { process.exitCode = 9; throw new Error(); };',
    'emitHint({ project: "example", event: "ticker.tick", at_ms: 1 });',
  ].join("\n")], childOptions);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(fs.existsSync(join(root, "example", "telemetry")), false);
});
