// Values TP reads from outside its own control: hand-edited PROJECT.md and inbox files, adapter
// notifications, and a runner whose state cannot be verified. Each is checked where it is read.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { codex } from "../orchestrator/agent-codex.ts";
import * as inbox from "../orchestrator/inbox.ts";
import { writeJson } from "../orchestrator/lib.ts";
import { create } from "../orchestrator/project.ts";
import * as runs from "../orchestrator/runs.ts";
import type { LaunchRecord, LegacyAgentClient } from "../orchestrator/types.ts";

function project(context: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-boundary-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  return create(root, "alpha");
}

test("a hand-edited PROJECT.md setting of the wrong type is refused when the project is read", (context) => {
  const alpha = project(context);
  assert.equal(alpha.displayName(), "Alpha");
  const file = alpha.path("PROJECT.md");
  const original = readFileSync(file, "utf8");
  const set = (key: string, value: string) => original.replace(new RegExp(`^${key} = .*$`, "m"), `${key} = ${value}`);
  for (const [key, value, type] of [["name", "7", "string"], ["nudge", '"yes"', "boolean"], ["max_parallel_threads", '"10"', "number"]]) {
    writeFileSync(file, set(key, value));
    assert.throws(() => alpha.read(), new RegExp(`^Error: alpha: ${key} must be a ${type}$`));
  }
  writeFileSync(file, original.replace(/^\+\+\+\n/, '+++\nrepos = "not a table"\n'));
  assert.throws(() => alpha.read(), /alpha: repos must be \[\[repos\]\] tables with a path/);
  writeFileSync(file, set("name", '"Named"'));
  assert.equal(alpha.displayName(), "Named");
});

test("an inbox file missing a field TP writes is skipped, as one that does not parse", (context) => {
  const alpha = project(context);
  const id = inbox.write(alpha, "thread-state", "t-0001", "waiting on you", "Needs a decision");
  writeFileSync(alpha.path("inbox", "0-hand-written.md"), '+++\nkind = "thread-state"\nevent = "waiting on you"\n+++\n');
  writeFileSync(alpha.path("inbox", "1-bad-silent.md"), readFileSync(alpha.path("inbox", `${id}.md`), "utf8")
    .replace(/^id = .*$/m, 'id = "1-bad-silent"\nsilent = "no"'));
  assert.deepEqual(inbox.unhandled(alpha).map((item) => item.id), [id]);
});

test("a Codex turn notification without its turn ID or status is a protocol error naming the method", () => {
  const turns: string[] = [];
  const client = { turnStarted: (id: string) => turns.push(`started ${id}`), turnEnded: (id: string, status: string) => turns.push(`${id} ${status}`) };
  const agent = codex({ cwd: "/" }, client as unknown as LegacyAgentClient);
  assert.throws(() => agent.receive({ method: "turn/started", params: {} }), /^Error: Codex sent turn\/started without a turn ID$/);
  assert.throws(() => agent.receive({ method: "turn/started", params: { turn: null } }), /without a turn ID/);
  assert.throws(() => agent.receive({ method: "turn/completed", params: { turn: { id: "t1" } } }), /Codex sent turn\/completed without a turn status/);
  agent.receive({ method: "turn/started", params: { turn: { id: "t1" } } });
  agent.receive({ method: "turn/completed", params: { turn: { id: "t1", status: "completed" } } });
  assert.deepEqual(turns, ["started t1", "t1 completed"]);
});

// The state recover() met when a runner exited before its launch was confirmed: neither an opened
// session (outcome restarted) nor a failure, so ready() reports it as unconfirmed, never as opened.
test("ready() reports a launch whose runner state cannot be verified as pending, and one that ended as failed", (context) => {
  const alpha = project(context);
  const launch = { id: "c0ffee00-0000-4000-8000-000000000001", ui: "run" } as LaunchRecord;
  const dir = runs.runPath(alpha, launch.id);
  mkdirSync(dir, { recursive: true });
  writeJson(join(dir, "launch.json"), { cwd: alpha.dir });
  // A runner that started (its PID is recorded), released its lock and left no final state.
  writeFileSync(join(dir, "started"), "999999");
  writeJson(join(dir, "runtime.json"), { state: "idle", session: "s1" });
  const hints = { fresh: "tp open alpha --fresh", check: "tp recover alpha" };
  assert.equal(runs.live(alpha, launch).state, "uncertain");
  assert.throws(() => runs.ready(alpha, launch, hints, 100), (error: Error & { pending?: boolean; state?: string }) => {
    assert.equal(error.pending, true);
    assert.equal(error.state, "uncertain");
    assert.match(error.message, /could not be verified: the runner exited before its launch was confirmed\. No other session was opened\. Check it with tp recover alpha/);
    return true;
  });
  // Its final state, once written, is what live() reports for a released runner.
  writeJson(join(dir, "runtime.json"), { state: "idle", session: "s1", ended: true, error: "Fixture session expired" });
  assert.equal(runs.live(alpha, launch).state, "exited");
  assert.throws(() => runs.ready(alpha, launch, hints, 100), (error: Error & { pending?: boolean }) => {
    assert.equal(error.pending, undefined);
    assert.match(error.message, /ended before its session opened: Fixture session expired/);
    return true;
  });
});

// The liveness check of live() runs between its reads; each case runs a runner's start or exit
// inside that check, so the observation straddles it.
test("live() straddling a runner's start reports it running, and straddling its exit reports its final state, never uncertain", (context) => {
  const alpha = project(context);
  const launch = { id: "c0ffee00-0000-4000-8000-000000000002", ui: "run" } as LaunchRecord;
  const dir = runs.runPath(alpha, launch.id);
  mkdirSync(dir, { recursive: true });
  writeJson(join(dir, "launch.json"), { cwd: alpha.dir });

  // Start: `started` is absent before the check; the runner takes its lock and writes it after the
  // check found the lock free. The stale result must not stand.
  const checks: boolean[] = [];
  const starting = (location: string) => {
    if (!checks.length) {
      writeFileSync(join(location, "started"), String(process.pid));
      writeJson(join(location, "runtime.json"), { state: "starting" });
      checks.push(true);
      return true;
    }
    checks.push(false);
    return false;
  };
  const started = runs.live(alpha, launch, starting);
  assert.deepEqual(checks, [true, false]);
  assert.equal(started.state, "starting");
  assert.equal(started.pid, process.pid);

  // Exit: the runner writes its final state and releases its lock during the check.
  writeJson(join(dir, "runtime.json"), { state: "idle", session: "s1" });
  const exiting = (location: string) => {
    writeJson(join(location, "runtime.json"), { state: "idle", session: "s1", ended: true });
    return true;
  };
  const ended = runs.live(alpha, launch, exiting);
  assert.equal(ended.state, "exited");
  assert.equal(ended.ended, true);
});
