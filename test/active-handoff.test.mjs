// #15: switching a data root with active legacy launches. Legacy launches (ui "acp", a Tern pane
// whose process is the launch's runner) that are working or waiting stay on their channel; an
// idle or ended one is handed to an independent run only after its executor is confirmed gone,
// keeping its session, session configuration, pending requests and results.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { quote, readJson, writeJson } from "../orchestrator/lib.mjs";
import { released } from "../orchestrator/lifecycle-lock.mjs";
import { base, eventually, fixture, startArgs } from "./fixtures/runs.mjs";

const runner = join(base, "bin", "acp-agent.mjs");

// A Tern stand-in serving a pane inventory the test edits; `close N` removes pane N. Every call is logged.
function ternStub(temp) {
  const inventory = join(temp, "tern-inventory.json"), log = join(temp, "tern-calls.log"), script = join(temp, "tern-stub.mjs");
  writeJson(inventory, { panes: [], sessions: [] });
  writeFileSync(script, `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const [command, ...rest] = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, [command, ...rest].join(" ") + "\\n");
const view = JSON.parse(readFileSync(${JSON.stringify(inventory)}, "utf8"));
if (command === "--version") console.log("tern stub 1.0");
else if (command === "inspect") console.log(JSON.stringify(view));
else if (command === "close") writeFileSync(${JSON.stringify(inventory)}, JSON.stringify({ ...view, panes: view.panes.filter(({ pane }) => pane !== Number(rest[0])) }));
else process.exit(1);
`);
  const program = join(temp, "tern-stub");
  writeFileSync(program, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`, { mode: 0o755 });
  return {
    program,
    show: (block, id) => writeJson(inventory, { ...readJson(inventory), panes: [...readJson(inventory).panes, { pane: block, args: [`tp-launch-${id}`] }] }),
    hide: (block) => writeJson(inventory, { ...readJson(inventory), panes: readJson(inventory).panes.filter(({ pane }) => pane !== block) }),
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []),
    reset: () => rmSync(log, { force: true }),
  };
}

function setup(context) {
  const run = fixture(context);
  const tern = ternStub(run.temp);
  const env = { TP_TERN: tern.program };
  const tp = (args, extra = {}) => run.tp(args, { ...extra, env });
  const json = (args, extra = {}) => run.json(args, { ...extra, env });
  const fail = (args, extra = {}) => run.fail(args, { ...extra, env });
  const runners = new Set();
  context.after(() => { for (const pid of runners) try { process.kill(-pid, "SIGKILL"); } catch {} });
  const record = (slug, owner) => join(run.root, slug, ...(owner === "coordinator" ? [".state", "coordinator.json"] : ["threads", `${owner}.json`]));
  let blocks = 100;
  // Turns the owner's current independent launch into a legacy Tern launch of the same session: the
  // run only obtains a real session from the fixture adapter. Its runner is stopped, and the
  // launch's runner is started again under .state/panes/<id>/ as the process of Tern pane `block`.
  const legacy = async (slug, owner) => {
    const file = record(slug, owner);
    const current = readJson(file);
    const from = join(run.root, slug, ".state", "runs", current.launch.id);
    const opened = await eventually(() => { const state = readJson(join(from, "runtime.json")); return state?.state === "idle" && state; });
    process.kill(-opened.pid, "SIGKILL");
    await eventually(() => released(from));
    const id = `legacy-${owner}`, block = ++blocks;
    const location = join(run.root, slug, ".state", "panes", id);
    mkdirSync(join(location, "queue"), { recursive: true });
    mkdirSync(join(location, "sent"));
    const { prompt, ...config } = readJson(join(from, "launch.json"));
    writeJson(join(location, "launch.json"), { ...config, id, resume: opened.session, original: opened.session_config });
    const child = spawn(process.execPath, [runner, join(location, "launch.json"), `tp-launch-${id}`], { cwd: config.cwd, env: run.env, detached: true, stdio: "ignore" });
    child.unref();
    runners.add(child.pid);
    writeJson(file, { ...readJson(file), launch: { id, at: new Date().toISOString(), confirmed: true, ui: "acp", block } });
    tern.show(block, id);
    await eventually(() => readJson(join(location, "runtime.json"))?.state === "idle");
    return { id, block, location, pid: child.pid, session: opened.session, sessionConfig: opened.session_config };
  };
  return { ...run, tern, ternEnv: env, tp, json, fail, legacy };
}

const show = (s, slug, id) => s.json(["thread", "show", slug, id]);
const waitState = (s, slug, id, ...states) => eventually(() => { const row = show(s, slug, id); return states.includes(row.live.state) && row; });

// The handed-off launch resumed the legacy session with its configuration and carried its history.
function assertHandedOff(s, slug, launch, from) {
  assert.equal(launch.ui, "run");
  const config = readJson(join(s.root, slug, ".state", "runs", launch.id, "launch.json"));
  assert.equal(config.resume, from.session);
  assert.deepEqual(config.original, from.sessionConfig);
  // The legacy executor is gone: it no longer holds its launch lock.
  assert.equal(released(from.location), true);
}

test("#15: working, waiting, idle and ended legacy launches hand over to independent runs only after their executor exits", async (context) => {
  const s = setup(context);
  const source = s.repo("handoff-repo");
  s.tp(["new", "alpha", "--repo", source]);
  s.json(["open", "alpha", "--frontend", "cli", "--no-ticker"]);
  const ids = [];
  for (const key of ["working", "blocked", "idle", "ended", "stuck"]) ids.push(s.json([...startArgs("alpha", source, key, key)], { input: "Fixture task." }).id);
  const [working, blocked, idle, ended, stuck] = ids;
  const coordinator = await s.legacy("alpha", "coordinator");
  const legacy = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await s.legacy("alpha", id)])));

  // A turn that keeps running, and one waiting for an approval, on their legacy channel.
  s.json(["thread", "prompt", "alpha", working, "--request-id", "busy", "--text", "wait for interrupt"]);
  s.json(["thread", "prompt", "alpha", blocked, "--request-id", "ask", "--text", "ask structured"]);
  await waitState(s, "alpha", working, "working");
  const [request] = (await waitState(s, "alpha", blocked, "blocked")).live.interactions;
  // The ended launch's executor is gone together with its pane.
  process.kill(-legacy[ended].pid, "SIGKILL");
  s.tern.hide(legacy[ended].block);
  await eventually(() => released(legacy[ended].location));

  const preview = s.json(["migrate", "preview", "alpha"]).projects[0];
  assert.deepEqual(preview.handoff.map(({ target, state, approval }) => [target, state, approval]), [
    ["coordinator", "idle", false], [working, "working", false], [blocked, "blocked", true], [idle, "idle", false], [ended, "idle", false], [stuck, "idle", false],
  ]);
  const doctor = () => s.exec(["doctor", "alpha"], { env: s.ternEnv }).stdout;
  assert.match(doctor(), new RegExp(`legacy launch · ${blocked} · legacy-${blocked} · blocked · approval pending · hand over with tp thread restart alpha ${blocked} once idle`));
  assert.match(doctor(), /legacy launch · coordinator · legacy-coordinator · idle · hand over with tp open alpha once idle/);
  const runCount = s.runDirs("alpha").length;

  // Working and waiting launches stay where they are: a restart starts nothing.
  for (const id of [working, blocked]) {
    assert.equal(s.json(["thread", "restart", "alpha", id, "--frontend", "cli"]).launch.id, legacy[id].id);
  }
  assert.equal(s.runDirs("alpha").length, runCount);

  // Idle and ended launches hand over, resuming the same session with its configuration.
  for (const id of [idle, ended]) {
    const handed = s.json(["thread", "restart", "alpha", id, "--frontend", "cli"]);
    assertHandedOff(s, "alpha", handed.launch, legacy[id]);
    assert.equal((await waitState(s, "alpha", id, "idle")).live.session, legacy[id].session);
  }
  assert.deepEqual(JSON.parse(readFileSync(join(s.temp, "tern-inventory.json"), "utf8")).panes.map(({ pane }) => pane).sort(),
    [coordinator.block, legacy[working].block, legacy[blocked].block, legacy[stuck].block].sort(), "the idle launch's pane was closed after it exited");
  const opened = s.json(["open", "alpha", "--frontend", "cli", "--no-ticker"]).coordinator;
  const coordinatorLaunch = readJson(join(s.root, "alpha", ".state", "coordinator.json")).launch;
  assert.equal(coordinatorLaunch.id, opened.launchId);
  assertHandedOff(s, "alpha", coordinatorLaunch, coordinator);

  // An executor that does not confirm its exit is never joined by a second one.
  process.kill(legacy[stuck].pid, "SIGSTOP");
  try {
    const refused = s.fail(["thread", "restart", "alpha", stuck, "--frontend", "cli"]);
    assert.match(refused.stderr, /could not be confirmed/);
    assert.equal(show(s, "alpha", stuck).launch.id, legacy[stuck].id);
  } finally { process.kill(legacy[stuck].pid, "SIGCONT"); }
  assertHandedOff(s, "alpha", s.json(["thread", "restart", "alpha", stuck, "--frontend", "cli"]).launch, legacy[stuck]);

  // The waiting request is answered on its original channel; once idle the thread hands over and
  // the request stays readable with its decision.
  s.json(["interaction", "answer", "alpha", request.id, "--text", "yaml"]);
  await waitState(s, "alpha", blocked, "idle");
  assertHandedOff(s, "alpha", s.json(["thread", "restart", "alpha", blocked, "--frontend", "cli"]).launch, legacy[blocked]);
  const kept = s.json(["interaction", "show", "alpha", request.id]);
  assert.equal(kept.thread, null, "it belongs to the earlier, legacy launch");
  assert.match(JSON.stringify(kept.decision), /yaml/);
  // The running turn is stopped on its channel, then the thread hands over.
  s.tp(["thread", "stop", "alpha", working]);
  await waitState(s, "alpha", working, "idle");
  assertHandedOff(s, "alpha", s.json(["thread", "restart", "alpha", working, "--frontend", "cli"]).launch, legacy[working]);
  assert.deepEqual(s.json(["migrate", "preview", "alpha"]).projects[0].handoff, []);
  assert.doesNotMatch(doctor(), /legacy launch/);
  // Each handoff started exactly one run.
  assert.equal(s.runDirs("alpha").length, runCount + 6);

  // From here on nothing asks Tern: dispatch, delivery, the ticker, the board, resolve and cleanup.
  s.tern.reset();
  s.json(["thread", "prompt", "alpha", idle, "--request-id", "after", "--text", "Summary"]);
  await eventually(() => s.json(["thread", "delivery", "alpha", idle, "--request-id", "after"])?.completed);
  const next = s.json([...startArgs("alpha", source, "after-handoff", "after handoff")], { input: "Fixture task." });
  await waitState(s, "alpha", next.id, "idle");
  s.tp(["ticker", "tick", "alpha"]);
  s.json(["board", "alpha"]);
  s.json(["thread", "attach", "alpha", ended, "--frontend", "cli"]);
  s.tp(["thread", "resolve", "alpha", ended]);
  assert.deepEqual(s.tern.calls(), []);
});

// Every file under `dir` with its hash, leaving out launch directories a live runner writes.
function snapshotFiles(dir) {
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => !/\/\.state\/runs\//.test(file)).sort()
    .map((file) => [file, createHash("sha256").update(readFileSync(file)).digest("hex")]));
}

test("#15: with schemaVersion 2 runs and pending records, compatible TP reconciles with legacy writers on and off, rollback refuses, and the c4df246 binary cannot open or overwrite the project", async (context) => {
  const s = setup(context);
  const source = s.repo("rollback-repo");
  // A legacy project as the release at c4df246 left it, migrated to schemaVersion 2.
  const dir = join(s.root, "legacy");
  for (const sub of [".state", "threads", "inbox/done", "library", "routines", "uploads", "agent/records/memory"]) mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, "PROJECT.md"), `+++\nname = "Legacy"\nthread_profile = "codex"\n\n[[repos]]\npath = "${source}"\n+++\n\n# Instructions\n`);
  writeJson(join(dir, ".state", "project.json"), { backend: "tern", status: "active", created: "2026-01-01T00:00:00.000Z", socket: "", tern_config: "" });
  assert.equal(s.json(["migrate", "apply", "legacy"]).projects[0].outcome, "migrated");

  // New-version activity with a pending request and an unfinished delivery.
  // The migration kept Tern as the root's preferred frontend; this drill uses the CLI.
  const thread = s.json([...startArgs("legacy", source, "v2"), "--frontend", "cli"], { input: "Fixture task." });
  await waitState(s, "legacy", thread.id, "idle");
  s.json(["thread", "prompt", "legacy", thread.id, "--request-id", "question", "--text", "ask structured"]);
  const [request] = (await waitState(s, "legacy", thread.id, "blocked")).live.interactions;
  assert.equal(s.json(["thread", "delivery", "legacy", thread.id, "--request-id", "question"]).completed, undefined);

  // Restoring the pre-migration registration would orphan the new run: refused, nothing changes.
  const registration = () => ["PROJECT.md", ".state/project.json"].map((file) => readFileSync(join(dir, file), "utf8"));
  const before = registration();
  assert.match(s.fail(["migrate", "rollback", "legacy"]).stderr, /started after the migration/);
  assert.deepEqual(registration(), before);

  // The release at c4df246 cannot open, write or re-register the project (fail closed).
  const older = join(s.temp, "tp-c4df246");
  mkdirSync(older);
  spawnSync("sh", ["-c", 'git -C "$1" archive c4df246 | tar -x -C "$2"', "sh", base, older]);
  if (!existsSync(join(older, "bin", "tp.mjs"))) return context.skip("release commit c4df246 is not available in this clone");
  symlinkSync(join(base, "node_modules"), join(older, "node_modules"));
  const untouched = snapshotFiles(s.root);
  for (const args of [["set", "legacy", "goal", "older"], ["thread", "list", "legacy"], ["thread", "show", "legacy", thread.id],
    ["report", "--thread", `legacy/${thread.id}`, "--percent", "5", "--activity", "older"], ["ticker", "tick", "legacy"],
    ["thread", "resolve", "legacy", thread.id], ["coordinator", "prompt", "legacy", "--text", "older"], ["new", "legacy"], ["list"]]) {
    const result = spawnSync(process.execPath, [join(older, "bin", "tp.mjs"), "--root", s.root, ...args], { env: { ...s.env, TP_TERN: s.tern.program }, encoding: "utf8", timeout: 30_000 });
    assert.notEqual(result.status, 0, `c4df246 tp ${args.join(" ")} succeeded:\n${result.stdout}`);
    if (args[0] !== "new") assert.match(result.stderr, /legacy belongs to another project backend/, args.join(" "));
  }
  assert.deepEqual(snapshotFiles(s.root), untouched, "the c4df246 binary changed the data root");

  // The compatible TP reconciles under the legacy writers protocol and after it is off.
  s.tp(["legacy-writers", "on"]);
  assert.ok(["decided", "delivered"].includes(s.json(["interaction", "answer", "legacy", request.id, "--text", "yaml"]).state));
  await waitState(s, "legacy", thread.id, "idle");
  assert.ok(s.json(["thread", "delivery", "legacy", thread.id, "--request-id", "question"]).completed);
  s.tp(["legacy-writers", "off"]);
  s.json(["thread", "prompt", "legacy", thread.id, "--request-id", "after", "--text", "Summary"]);
  await eventually(() => s.json(["thread", "delivery", "legacy", thread.id, "--request-id", "after"])?.completed);
  const preview = s.json(["migrate", "preview", "legacy"]).projects[0];
  assert.deepEqual([preview.status, preview.handoff], ["current", []]);
});
