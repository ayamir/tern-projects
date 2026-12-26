// #8: a research recheck resumes its session, and opens a new one only when the client no longer knows it.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
// A namespace import keeps each case reporting its own gap on a baseline without these exports.
import { eventually, fixture, startArgs } from "./fixtures/runs.ts";
import type { AcpError } from "../src/core/acp.ts";

import { threadTools, type ShownThread } from "./fixtures/sessions.ts";

test("#8: a research recheck whose session cannot be resumed keeps its controlled fallback to a fresh session and records the provenance", async (context) => {
  const run = fixture(context);
  const { temp, tp, json, repo } = run;
  const source = repo("recheck-repo");
  tp(["init", "gamma", "--repo", source]);
  const thread = json(startArgs("gamma", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "gamma", thread.id);
  const original = (await eventually(() => { const row = t.show(); return row.live.state === "idle" && /Approved/.test(row.report ?? "") && row; }) as ShownThread).live.session;
  tp(["thread", "defer", "gamma", thread.id, "--github", "https://github.com/fixtures/example/issues/1", "--base", thread.base, "--text", "Run the fixture"]);
  const deferredLaunch = t.show().launch!.id;
  const expired = join(temp, "expired");
  writeFileSync(expired, "");
  const rechecked = json(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: run.adapter("codex", { TP_FIXTURE_EXPIRED_SESSION: expired }) });
  assert.equal(rechecked.recheck.commit, thread.base);
  const resumeAttempt = rechecked.launch.fresh_from?.launch;
  assert.ok(resumeAttempt && resumeAttempt !== deferredLaunch);
  assert.equal(t.launchFile(resumeAttempt).resume, original);
  assert.deepEqual(rechecked.launch.fresh_from, { launch: resumeAttempt, session: original });
  const renewed = await t.state("idle");
  assert.notEqual(renewed.live.session, original);
});

test("#8 O-1: a recheck whose resume fails for another reason than an unknown session fails visibly and opens no new session", async (context) => {
  const run = fixture(context);
  const { tp, json, fail, repo, runDirs } = run;
  const source = repo("recheck-fail-repo");
  tp(["init", "gamma", "--repo", source]);
  const thread = json(startArgs("gamma", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "gamma", thread.id);
  await eventually(() => { const row = t.show(); return row.live.state === "idle" && /Approved/.test(row.report ?? "") && row; });
  tp(["thread", "defer", "gamma", thread.id, "--github", "https://github.com/fixtures/example/issues/1", "--base", thread.base, "--text", "Run the fixture"]);
  const failed = fail(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: run.adapter("codex", { TP_FIXTURE_RESUME_OTHER: "1" }) });
  assert.match(failed.stderr, /resumed a different session/);
  assert.equal(runDirs("gamma").length, 2);
  assert.equal(t.show().live.state, "error");
});

test("#8 M-3 r4: a recheck whose resume hits a temporary service error fails visibly; only a session the client no longer knows falls back to a new one", async (context) => {
  const run = fixture(context);
  const { temp, tp, json, fail, repo, runDirs } = run;
  const source = repo("recheck-transient-repo");
  tp(["init", "gamma", "--repo", source]);
  const thread = json(startArgs("gamma", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "gamma", thread.id);
  const original = (await eventually(() => { const row = t.show(); return row.live.state === "idle" && /Approved/.test(row.report ?? "") && row; }) as ShownThread).live.session;
  tp(["thread", "defer", "gamma", thread.id, "--github", "https://github.com/fixtures/example/issues/1", "--base", thread.base, "--text", "Run the fixture"]);

  // -32603: the session may still exist, so it is not replaced.
  const failed = fail(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: run.adapter("codex", { TP_FIXTURE_LOAD_UNAVAILABLE: "1" }) });
  assert.match(failed.stderr, new RegExp(`could not resume session ${original}: Session service temporarily unavailable`));
  assert.match(failed.stderr, /thread recheck gamma \S+ --ref \S+ --fresh/);
  assert.equal(runDirs("gamma").length, 2);
  assert.equal(t.show().live.state, "error");
  assert.equal(t.show().live.resume_failed, false);

  // An expired session: the controlled fallback to a new session.
  const expired = join(temp, "expired");
  writeFileSync(expired, "");
  const rechecked = json(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: run.adapter("codex", { TP_FIXTURE_EXPIRED_SESSION: expired }) });
  assert.equal(runDirs("gamma").length, 4);
  assert.equal(rechecked.launch.fresh_from.session, original);
  assert.notEqual((await t.state("idle")).live.session, original);
});

test("#8 S-1 r4: a recheck whose session is still opening when the wait ends fails with its launch ID and leaves it running", async (context) => {
  const run = fixture(context);
  const { tp, json, fail, repo, tools, runDirs } = run;
  const source = repo("recheck-stall-repo");
  tp(["init", "gamma", "--repo", source]);
  const thread = json(startArgs("gamma", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "gamma", thread.id);
  await eventually(() => { const row = t.show(); return row.live.state === "idle" && /Approved/.test(row.report ?? "") && row; });
  tp(["thread", "defer", "gamma", thread.id, "--github", "https://github.com/fixtures/example/issues/1", "--base", thread.base, "--text", "Run the fixture"]);
  // An adapter that does not answer within the recheck's 15-second wait.
  writeFileSync(join(tools, "acp-stall"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
  const failed = fail(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: { TP_CODEX_ACP: join(tools, "acp-stall"), TP_READY_TIMEOUT_MS: "500" } });
  const launch = t.show().launch.id;
  assert.match(failed.stderr, new RegExp(`launch ${launch} has not opened its session.*thread show gamma ${thread.id}`));
  assert.equal(runDirs("gamma").length, 2);
  assert.equal(t.show().live.state, "starting");
});

test("#8 M-3 r5 (unit): only an error about the session itself is an unknown session; \"an unknown error\" from the session service is not", async () => {
  const { unknownSession } = await import("../src/core/acp.ts");
  for (const error of [{ code: -32002, message: "Resource not found" }, { code: -32602, message: "Unknown session" }, { code: -32602, message: "Fixture session expired" },
    { message: "Session not found" }, { message: "session id was not found" }, { message: "No such session: abc" }, { message: "Session does not exist" }]) {
    assert.equal(unknownSession(error), true, error.message);
  }
  for (const error of [{ code: -32603, message: "Session service returned an unknown error" }, { code: -32603, message: "Session service temporarily unavailable" },
    { message: "unknown error while loading the session" }, { message: "Internal error" }, {}]) {
    assert.equal(unknownSession(error), false, error.message);
  }

});

test("#8 M-3 r5: a recheck whose load fails with \"an unknown error\" from the session service fails visibly; \"Unknown session\" (-32002) falls back", async (context) => {
  const run = fixture(context);
  const { tp, json, fail, repo, runDirs } = run;
  const source = repo("recheck-unknown-error-repo");
  tp(["init", "gamma", "--repo", source]);
  const thread = json(startArgs("gamma", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "gamma", thread.id);
  const original = (await eventually(() => { const row = t.show(); return row.live.state === "idle" && /Approved/.test(row.report ?? "") && row; }) as ShownThread).live.session;
  tp(["thread", "defer", "gamma", thread.id, "--github", "https://github.com/fixtures/example/issues/1", "--base", thread.base, "--text", "Run the fixture"]);
  const loadError = (error: AcpError) => run.adapter("codex", { TP_FIXTURE_LOAD_ERROR: JSON.stringify(error) });
  const failed = fail(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: loadError({ code: -32603, message: "Session service returned an unknown error" }) });
  assert.match(failed.stderr, new RegExp(`could not resume session ${original}: Session service returned an unknown error`));
  assert.equal(runDirs("gamma").length, 2);
  assert.deepEqual([t.show().live.state, t.show().live.resume_failed, t.show().live.session], ["error", false, original]);
  // "Unknown session" with ACP's resource-not-found code: the controlled fallback.
  const rechecked = json(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: loadError({ code: -32002, message: "Unknown session" }) });
  assert.equal(runDirs("gamma").length, 4);
  assert.equal(rechecked.launch.fresh_from.session, original);
});

test("#8 S-2 r5: retrying a recheck whose fallback session failed to open keeps the original session as its source", async (context) => {
  const run = fixture(context);
  const { temp, tp, json, fail, repo, runDirs } = run;
  const source = repo("recheck-retry-repo");
  tp(["init", "gamma", "--repo", source]);
  const thread = json(startArgs("gamma", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "gamma", thread.id);
  const original = (await eventually(() => { const row = t.show(); return row.live.state === "idle" && /Approved/.test(row.report ?? "") && row; }) as ShownThread).live.session;
  tp(["thread", "defer", "gamma", thread.id, "--github", "https://github.com/fixtures/example/issues/1", "--base", thread.base, "--text", "Run the fixture"]);
  const expired = join(temp, "expired");
  writeFileSync(expired, "");
  // The session expired, and the fallback's new session cannot be opened either.
  fail(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: run.adapter("codex", { TP_FIXTURE_EXPIRED_SESSION: expired, TP_FIXTURE_NEW_ERROR: "1" }) });
  assert.equal(runDirs("gamma").length, 3);
  const fallback = t.show().launch;
  assert.equal(fallback.fresh_from!.session, original);
  assert.equal(t.show().live.state, "error");
  // The retry opens a new session that still records the original one as its source.
  const retried = json(["thread", "recheck", "gamma", thread.id, "--ref", thread.base]);
  assert.equal(runDirs("gamma").length, 4);
  assert.notEqual(retried.launch.id, fallback.id);
  assert.deepEqual(retried.launch.fresh_from, fallback.fresh_from);
  assert.deepEqual(t.launchFile().fresh_from, fallback.fresh_from);
  assert.notEqual((await t.state("idle")).live.session, original);
});

// Round 6 (review t-0234).
test("#8 M-3 r6 (unit): an invalid session configuration is not an unknown session; a session that has expired is", async () => {
  const { unknownSession } = await import("../src/core/acp.ts");
  for (const error of [{ code: -32602, message: "Session has expired" }, { message: "session was expired" }, { message: "Session is missing" },
    { message: "Session no longer exists" }, { message: "session id does not exist" }, { message: "Unknown session: abc" }, { message: "nonexistent session" }]) {
    assert.equal(unknownSession(error), true, error.message);
  }
  for (const error of [{ code: -32603, message: "Invalid session configuration" }, { message: "Unknown session mode" }, { message: "missing session token" },
    { message: "expired session parameters" }, { message: "Invalid session" }, { code: -32603, message: "Session service returned an unknown error" }]) {
    assert.equal(unknownSession(error), false, error.message);
  }
});

test("#8 M-3 r6: a recheck whose load fails with an invalid session configuration fails visibly and keeps the session; \"Session has expired\" falls back with its source", async (context) => {
  const run = fixture(context);
  const { tp, json, fail, repo, runDirs } = run;
  const source = repo("recheck-invalid-config-repo");
  tp(["init", "gamma", "--repo", source]);
  const thread = json(startArgs("gamma", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "gamma", thread.id);
  const original = (await eventually(() => { const row = t.show(); return row.live.state === "idle" && /Approved/.test(row.report ?? "") && row; }) as ShownThread).live.session;
  tp(["thread", "defer", "gamma", thread.id, "--github", "https://github.com/fixtures/example/issues/1", "--base", thread.base, "--text", "Run the fixture"]);
  const loadError = (error: AcpError) => run.adapter("codex", { TP_FIXTURE_LOAD_ERROR: JSON.stringify(error) });
  const failed = fail(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: loadError({ code: -32603, message: "Invalid session configuration" }) });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, new RegExp(`could not resume session ${original}: Invalid session configuration`));
  assert.equal(runDirs("gamma").length, 2);
  assert.deepEqual([t.show().live.state, t.show().live.resume_failed, t.show().live.session], ["error", false, original]);
  const attempt = t.show().launch.id;
  const rechecked = json(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: loadError({ code: -32602, message: "Session has expired" }) });
  assert.equal(runDirs("gamma").length, 4);
  const resumeAttempt = rechecked.launch.fresh_from.launch;
  assert.notEqual(resumeAttempt, attempt);
  assert.deepEqual(rechecked.launch.fresh_from, { launch: resumeAttempt, session: original });
  assert.notEqual((await t.state("idle")).live.session, original);
});

// #15 (review t-0234 r6 M-3): "missing" with an object names a missing argument, not a missing session.
test("#15 M-3 (unit): \"Session is missing a required token\" is not an unknown session; the session-gone messages still are", async () => {
  const { unknownSession } = await import("../src/core/acp.ts");
  for (const error of [{ code: -32002, message: "Resource not found" }, { message: "Unknown session" }, { message: "Session has expired" },
    { message: "Session not found" }, { message: "Session does not exist" }, { message: "Session no longer exists" }, { message: "no such session" },
    { message: "Session is missing" }, { message: "session was missing." }]) {
    assert.equal(unknownSession(error), true, error.message);
  }
  for (const error of [{ code: -32602, message: "Session is missing a required token" }, { message: "session was missing its credentials" },
    { message: "Session missing required parameter cwd" }]) {
    assert.equal(unknownSession(error), false, error.message);
  }
});

test("#15 M-3: a recheck whose load fails with \"Session is missing a required token\" fails visibly and keeps the original session", async (context) => {
  const run = fixture(context);
  const { tp, json, fail, repo, runDirs } = run;
  const source = repo("recheck-missing-token-repo");
  tp(["init", "gamma", "--repo", source]);
  const thread = json(startArgs("gamma", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "gamma", thread.id);
  const original = (await eventually(() => { const row = t.show(); return row.live.state === "idle" && /Approved/.test(row.report ?? "") && row; }) as ShownThread).live.session;
  tp(["thread", "defer", "gamma", thread.id, "--github", "https://github.com/fixtures/example/issues/1", "--base", thread.base, "--text", "Run the fixture"]);
  const failed = fail(["thread", "recheck", "gamma", thread.id, "--ref", thread.base],
    { env: run.adapter("codex", { TP_FIXTURE_LOAD_ERROR: JSON.stringify({ code: -32602, message: "Session is missing a required token" }) }) });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, new RegExp(`could not resume session ${original}: Session is missing a required token`));
  // The resume attempt is the only new launch: no fallback session was opened.
  assert.equal(runDirs("gamma").length, 2);
  assert.deepEqual([t.show().live.state, t.show().live.resume_failed, t.show().live.session], ["error", false, original]);
});

// #15 review t-0237 S-4: the clause must name the session as gone; an attribute, token or
// parameter of the session is a configuration error that keeps the original session.
test("#15 r1 S-4 (unit): \"Unknown session attribute\" keeps the session; \"Session is missing from storage\" does not", async () => {
  const { unknownSession } = await import("../src/core/acp.ts");
  for (const message of ["Unknown session", "Unknown session: abc", "Unknown session 4b391461-00bb", "Session not found", "Session not found in storage",
    "Session has expired", "Session is missing from storage", "session id was not found", "Session no longer exists"]) {
    assert.equal(unknownSession({ message }), true, message);
  }
  for (const message of ["Unknown session attribute", "Unknown session attribute: color", "Session is missing a required token", "Unknown session mode",
    "Invalid session configuration", "Session has expired credentials", "Session not found handler", "Session parameter cwd is missing"]) {
    assert.equal(unknownSession({ code: -32602, message }), false, message);
  }
});

// #15 review t-0244 S-1: -32002 is about the session only unless it names another resource
// (ACP resourceNotFound carries data.uri; sessionNotFound carries data.sessionId).
test("#15 r2 S-1 (unit): a -32002 that names a missing file keeps the session; sessionNotFound and a bare -32002 do not", async () => {
  const { unknownSession } = await import("../src/core/acp.ts");
  for (const error of [{ code: -32002, message: "Resource not found", data: { sessionId: "s-1" } }, { code: -32002, message: "Resource not found" },
    { code: -32002, message: "Resource not found", data: { uri: "file:///x", sessionId: "s-1" } }, { message: "Unknown session ID: abc-123" },
    { message: "No such session: abc" }, { message: "no such session" }]) {
    assert.equal(unknownSession(error), true, JSON.stringify(error));
  }
  for (const error of [{ code: -32002, message: "Resource not found: file:///fixture/missing-input", data: { uri: "file:///fixture/missing-input" } },
    { message: "No such session attribute" }, { message: "No such session option mode" }]) {
    assert.equal(unknownSession(error), false, JSON.stringify(error));
  }
});

test("#15 r2 S-1: a recheck whose load reports a missing file (-32002 with data.uri) fails visibly and keeps the session", async (context) => {
  const run = fixture(context);
  const { tp, json, fail, repo, runDirs } = run;
  const source = repo("recheck-missing-file-repo");
  tp(["init", "gamma", "--repo", source]);
  const thread = json(startArgs("gamma", source, "first"), { input: "Fixture task." });
  const t = threadTools(run, "gamma", thread.id);
  const original = (await eventually(() => { const row = t.show(); return row.live.state === "idle" && /Approved/.test(row.report ?? "") && row; }) as ShownThread).live.session;
  tp(["thread", "defer", "gamma", thread.id, "--github", "https://github.com/fixtures/example/issues/1", "--base", thread.base, "--text", "Run the fixture"]);
  const missing = { code: -32002, message: "Resource not found: file:///fixture/missing-input", data: { uri: "file:///fixture/missing-input" } };
  const failed = fail(["thread", "recheck", "gamma", thread.id, "--ref", thread.base], { env: run.adapter("codex", { TP_FIXTURE_LOAD_ERROR: JSON.stringify(missing) }) });
  assert.match(failed.stderr, new RegExp(`could not resume session ${original}: Resource not found: file:///fixture/missing-input`));
  assert.equal(runDirs("gamma").length, 2);
  assert.deepEqual([t.show().live.state, t.show().live.resume_failed, t.show().live.session], ["error", false, original]);
});
