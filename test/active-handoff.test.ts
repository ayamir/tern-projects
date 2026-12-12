// #15: switching a data root with active legacy launches. Legacy launches (ui "acp", a Tern pane
// whose process is the launch's runner) that are working or waiting stay on their channel; an
// idle or ended one is handed to an independent run only after its executor is confirmed gone,
// keeping its session, session configuration, pending requests and results.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { quote, readJson, writeJson } from "../orchestrator/lib.ts";
import { released } from "../orchestrator/lifecycle-lock.ts";
import { base, eventually, fixture, startArgs } from "./fixtures/runs.ts";
import type { AcpMessage } from "../orchestrator/acp-client.ts";
import type { MigrationPreview } from "../orchestrator/migrate.ts";
import type { TernView } from "../orchestrator/frontends/tern-host.ts";
import type { CoordinatorRecord, LaunchConfig, LaunchRecord, RuntimeRecord } from "../orchestrator/types.ts";

const runner = join(base, "bin", "acp-agent.ts");

// A Tern stand-in serving a pane inventory the test edits; `close N` removes pane N. Every call is logged.
function ternStub(temp: string) {
  const inventory = join(temp, "tern-inventory.json"), log = join(temp, "tern-calls.log"), script = join(temp, "tern-stub.mjs");
  writeJson(inventory, { panes: [], sessions: [] });
  writeFileSync(script, `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const [command, ...rest] = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, [command, ...rest].join(" ") + "\\n");
// A hold file naming N stops the Nth inspect (writing <hold>.held) until the file is removed.
const hold = ${JSON.stringify(join(temp, "tern-hold"))};
if (command === "inspect" && existsSync(hold)) {
  const count = (existsSync(hold + ".count") ? Number(readFileSync(hold + ".count", "utf8")) : 0) + 1;
  writeFileSync(hold + ".count", String(count));
  if (count === Number(readFileSync(hold, "utf8"))) {
    writeFileSync(hold + ".held", "");
    while (existsSync(hold)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}
const view = JSON.parse(readFileSync(${JSON.stringify(inventory)}, "utf8"));
if (command === "--version") console.log("tern stub 1.0");
else if (command === "inspect") console.log(JSON.stringify(view));
else if (command === "send") {}
else if (command === "close") writeFileSync(${JSON.stringify(inventory)}, JSON.stringify({ ...view, panes: view.panes.filter(({ pane }) => pane !== Number(rest[0])) }));
else process.exit(1);
`);
  const program = join(temp, "tern-stub");
  writeFileSync(program, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`, { mode: 0o755 });
  return {
    program,
    show: (block: number, id: string) => writeJson(inventory, { ...readJson<TernView>(inventory), panes: [...readJson<TernView>(inventory)!.panes, { pane: block, args: [`tp-launch-${id}`] }] }),
    hide: (block: number) => writeJson(inventory, { ...readJson<TernView>(inventory), panes: readJson<TernView>(inventory)!.panes.filter(({ pane }) => pane !== block) }),
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []),
    reset: () => rmSync(log, { force: true }),
    hold: (count: number) => { rmSync(join(temp, "tern-hold.count"), { force: true }); rmSync(join(temp, "tern-hold.held"), { force: true }); writeFileSync(join(temp, "tern-hold"), String(count)); },
    held: () => existsSync(join(temp, "tern-hold.held")),
    release: () => rmSync(join(temp, "tern-hold"), { force: true }),
  };
}

function setup(context: TestContext) {
  const run = fixture(context);
  const tern = ternStub(run.temp);
  const env = { TP_TERN: tern.program };
  const tp: typeof run.tp = (args, extra = {}) => run.tp(args, { ...extra, env });
  const json: typeof run.json = (args, extra = {}) => run.json(args, { ...extra, env });
  const fail: typeof run.fail = (args, extra = {}) => run.fail(args, { ...extra, env });
  const runners = new Set<number>();
  context.after(() => { for (const pid of runners) try { process.kill(-pid, "SIGKILL"); } catch {} });
  const record = (slug: string, owner: string) => join(run.root, slug, ...(owner === "coordinator" ? [".state", "coordinator.json"] : ["threads", `${owner}.json`]));
  let blocks = 100;
  // Turns the owner's current independent launch into a legacy Tern launch of the same session: the
  // run only obtains a real session from the fixture adapter. Its runner is stopped, and the
  // launch's runner is started again under .state/panes/<id>/ as the process of Tern pane `block`.
  const legacy = async (slug: string, owner: string) => {
    const file = record(slug, owner);
    const current = readJson<{ launch: LaunchRecord }>(file)!;
    const from = join(run.root, slug, ".state", "runs", current.launch.id);
    const opened = await eventually(() => { const state = readJson<RuntimeRecord>(join(from, "runtime.json")); return state?.state === "idle" && state; }) as RuntimeRecord;
    process.kill(-opened.pid!, "SIGKILL");
    await eventually(() => released(from));
    const id = `legacy-${owner}`, block = ++blocks;
    const location = join(run.root, slug, ".state", "panes", id);
    mkdirSync(join(location, "queue"), { recursive: true });
    mkdirSync(join(location, "sent"));
    const { prompt, ...config } = readJson<LaunchConfig>(join(from, "launch.json"))!;
    writeJson(join(location, "launch.json"), { ...config, id, resume: opened.session, original: opened.session_config });
    const child = spawn(process.execPath, [runner, join(location, "launch.json"), `tp-launch-${id}`], { cwd: config.cwd, env: run.env, detached: true, stdio: "ignore" });
    child.unref();
    runners.add(child.pid!);
    writeJson(file, { ...readJson<Record<string, unknown>>(file), launch: { id, at: new Date().toISOString(), confirmed: true, ui: "acp", block } });
    tern.show(block, id);
    await eventually(() => readJson<RuntimeRecord>(join(location, "runtime.json"))?.state === "idle");
    return { id, block, location, pid: child.pid, session: opened.session, sessionConfig: opened.session_config };
  };
  return { ...run, tern, ternEnv: env, tp, json, fail, legacy };
}
type Setup = ReturnType<typeof setup>;

const show = (s: Setup, slug: string, id: string) => s.json(["thread", "show", slug, id]);
const waitState = (s: Setup, slug: string, id: string, ...states: string[]) => eventually(() => { const row = show(s, slug, id); return states.includes(row.live.state) && row; });

// The handed-off launch resumed the legacy session with its configuration and carried its history.
function assertHandedOff(s: Setup, slug: string, launch: LaunchRecord, from: { location: string; session?: string; sessionConfig?: unknown }) {
  assert.equal(launch.ui, "run");
  const config = readJson<LaunchConfig>(join(s.root, slug, ".state", "runs", launch.id, "launch.json"))!;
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

  const preview = s.json<MigrationPreview>(["migrate", "preview", "alpha"]).projects[0];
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
  assert.deepEqual((JSON.parse(readFileSync(join(s.temp, "tern-inventory.json"), "utf8")) as TernView).panes.map(({ pane }) => pane).sort(),
    [coordinator.block, legacy[working].block, legacy[blocked].block, legacy[stuck].block].sort(), "the idle launch's pane was closed after it exited");
  const opened = s.json(["open", "alpha", "--frontend", "cli", "--no-ticker"]).coordinator;
  const coordinatorLaunch = readJson<CoordinatorRecord>(join(s.root, "alpha", ".state", "coordinator.json"))!.launch!;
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

// Every file under `dir` (run directories included) with its hash.
function snapshotFiles(dir: string): Record<string, string> {
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort()
    .map((file) => [file, createHash("sha256").update(readFileSync(file)).digest("hex")]));
}

// The source tree of the release at c4df246, exported with git archive. Skips only when this clone
// does not have that commit; an export or unpack that fails is a test failure.
function exportRelease(s: Setup, context: TestContext): string | undefined {
  if (spawnSync("git", ["-C", base, "cat-file", "-e", "c4df246^{commit}"]).status !== 0) {
    context.skip("release commit c4df246 is not in this clone");
    return;
  }
  const older = join(s.temp, "tp-c4df246"), archive = join(s.temp, "c4df246.tar");
  mkdirSync(older);
  const exported = spawnSync("git", ["-C", base, "archive", "-o", archive, "c4df246"], { encoding: "utf8" });
  assert.equal(exported.status, 0, `git archive c4df246: ${exported.stderr}`);
  const unpacked = spawnSync("tar", ["-xf", archive, "-C", older], { encoding: "utf8" });
  assert.equal(unpacked.status, 0, `unpacking c4df246: ${unpacked.stderr}`);
  for (const file of ["bin/tp.mjs", "bin/acp-agent.mjs"]) assert.ok(existsSync(join(older, file)), `c4df246 has no ${file}`);
  symlinkSync(join(base, "node_modules"), join(older, "node_modules"));
  return older;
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

  // The release at c4df246 cannot open, write or re-register the project (fail closed). The
  // thread's runner waits for the answer, so its run directory holds still and is hashed too.
  const older = exportRelease(s, context);
  if (!older) return;
  const untouched = snapshotFiles(s.root);
  for (const args of [["set", "legacy", "goal", "older"], ["thread", "list", "legacy"], ["thread", "show", "legacy", thread.id],
    ["report", "--thread", `legacy/${thread.id}`, "--percent", "5", "--activity", "older"], ["ticker", "tick", "legacy"],
    ["thread", "resolve", "legacy", thread.id], ["coordinator", "prompt", "legacy", "--text", "older"], ["new", "legacy"], ["list"]]) {
    const result = spawnSync(process.execPath, [join(older, "bin", "tp.mjs"), "--root", s.root, ...args], { env: { ...s.env, TP_TERN: s.tern.program }, encoding: "utf8", timeout: 30_000 });
    assert.notEqual(result.status, 0, `c4df246 tp ${args.join(" ")} succeeded:\n${result.stdout}`);
    // Each command refuses for its own reason: the project belongs to another backend, or (new) it exists.
    assert.match(result.stderr, args[0] === "new" ? /EEXIST: file already exists, mkdir .*\/legacy'/ : /legacy belongs to another project backend/, args.join(" "));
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

// Round 1 of the #15 review (t-0237).

// Runs the owner's session (the coordinator or a thread) in a legacy pane under the c4df246 runner
// itself, with this test as the Tern ACP client on its stdin and stdout, as Tern drove it. Its
// Tern input (Escape for a stop) goes to the stand-in, which logs it.
let olderBlocks = 300;
async function olderLegacy(s: Setup, context: TestContext, older: string, owner = "coordinator") {
  const file = join(s.root, "alpha", ...(owner === "coordinator" ? [".state", "coordinator.json"] : ["threads", `${owner}.json`]));
  const current = readJson<{ launch: LaunchRecord }>(file)!;
  const from = join(s.root, "alpha", ".state", "runs", current.launch.id);
  const opened = await eventually(() => { const state = readJson<RuntimeRecord>(join(from, "runtime.json")); return state?.state === "idle" && state; }) as RuntimeRecord;
  process.kill(-opened.pid!, "SIGKILL");
  await eventually(() => released(from));
  const id = `older-${owner}`, block = ++olderBlocks;
  const location = join(s.root, "alpha", ".state", "panes", id);
  mkdirSync(join(location, "queue"), { recursive: true });
  mkdirSync(join(location, "sent"));
  const { prompt, ...config } = readJson<LaunchConfig>(join(from, "launch.json"))!;
  writeJson(join(location, "launch.json"), { ...config, id, tern: { command: s.tern.program }, resume: opened.session });
  const child = spawn(process.execPath, [join(older, "bin", "acp-agent.mjs"), join(location, "launch.json"), `tp-launch-${id}`],
    { cwd: config.cwd, env: { ...s.env, TERN_PANE: String(block) }, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  context.after(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch {} });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const messages: AcpMessage[] = [];
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(end + 1)) if (buffer.slice(0, end).trim()) messages.push(JSON.parse(buffer.slice(0, end)));
  });
  const send = (message: AcpMessage) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const reply = (id: number) => eventually(() => messages.find((message) => message.id === id && !message.method));
  send({ id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } } });
  await reply(1);
  send({ id: 2, method: "session/load", params: { sessionId: opened.session, cwd: config.cwd, mcpServers: [] } });
  assert.equal((await reply(2)).error, undefined, stderr);
  const runtime = () => readJson<RuntimeRecord>(join(location, "runtime.json"));
  await eventually(() => runtime()?.state === "idle");
  writeJson(file, { ...readJson<Record<string, unknown>>(file), launch: { id, at: new Date().toISOString(), confirmed: true, ui: "acp", block } });
  s.tern.show(block, id);
  return { id, location, child, session: opened.session, runtime, send, reply, messages, stderr: () => stderr };
}

test("#15 r1 M-1: a live c4df246 runner is never asked to end, even when a native turn starts during open; once it exited, open hands its session over", async (context) => {
  const s = setup(context);
  const older = exportRelease(s, context);
  if (!older) return;
  const source = s.repo("older-runner-repo");
  s.tp(["new", "alpha", "--repo", source]);
  s.json(["open", "alpha", "--frontend", "cli", "--no-ticker"]);
  const legacy = await olderLegacy(s, context, older);
  assert.equal(legacy.runtime()!.close_if_idle, undefined, "the c4df246 runner does not declare conditional shutdown");
  assert.equal(s.json(["migrate", "preview", "alpha"]).projects[0].handoff[0].executor, "older");
  assert.match(s.exec(["doctor", "alpha"], { env: s.ternEnv }).stdout,
    /legacy launch · coordinator · older-coordinator · idle · older executor · finish its turn in its Tern pane, exit that Agent, then hand over with tp open alpha/);
  const runCount = s.runDirs("alpha").length;

  // open saw the runner idle (first inspect); before it decides (second inspect) a native turn
  // starts in the pane and asks a question.
  s.tern.hold(2);
  const opening = s.background(["open", "alpha", "--frontend", "cli", "--no-ticker"], { env: s.ternEnv });
  await eventually(() => s.tern.held());
  legacy.send({ id: 3, method: "session/prompt", params: { sessionId: legacy.session, prompt: [{ type: "text", text: "ask structured" }] } });
  const question = await eventually(() => legacy.messages.find(({ method }) => method === "elicitation/create"));
  await eventually(() => legacy.runtime()!.state === "blocked");
  s.tern.release();
  const refused = await opening;
  assert.notEqual(refused.status, 0, refused.stdout);
  assert.match(refused.stderr, /older executor that cannot be ended only when idle.*then run .* open alpha once it has exited/s);
  // Nothing asked the runner to end; its question is still waiting and nothing new started.
  assert.equal(existsSync(join(legacy.location, "shutdown.json")), false);
  assert.deepEqual([legacy.runtime()!.state, legacy.runtime()!.ended], ["blocked", false]);
  assert.equal(released(legacy.location), false);
  assert.equal(s.runDirs("alpha").length, runCount);
  assert.equal(readJson<CoordinatorRecord>(join(s.root, "alpha", ".state", "coordinator.json"))!.launch!.id, legacy.id);

  // Answered in the pane, the turn finishes there. Idle and alive, it is still never asked to end.
  legacy.send({ id: question.id, result: { action: "accept", content: { format: "yaml" } } });
  await legacy.reply(3);
  await eventually(() => legacy.runtime()!.state === "idle");
  assert.match(s.fail(["open", "alpha", "--frontend", "cli", "--no-ticker"], { env: s.ternEnv }).stderr, /older executor/);
  assert.equal(existsSync(join(legacy.location, "shutdown.json")), false);
  assert.equal(legacy.runtime()!.ended, false);
  assert.equal(s.runDirs("alpha").length, runCount);

  // Exiting the Agent in its pane (Tern closes its input) ends the runner; open then resumes its session.
  legacy.child.stdin.end();
  await eventually(() => legacy.runtime()!.ended === true && released(legacy.location));
  const opened = s.json(["open", "alpha", "--frontend", "cli", "--no-ticker"], { env: s.ternEnv }).coordinator;
  const launch = readJson<CoordinatorRecord>(join(s.root, "alpha", ".state", "coordinator.json"))!.launch!;
  assert.deepEqual([launch.id, launch.ui], [opened.launchId, "run"]);
  const config = readJson<LaunchConfig>(join(s.root, "alpha", ".state", "runs", launch.id, "launch.json"))!;
  assert.equal(config.resume, legacy.session);
  // c4df246 recorded no session configuration, so none is carried over.
  assert.equal(config.original, undefined);
  assert.equal(s.runDirs("alpha").length, runCount + 1);
  await eventually(() => readJson<RuntimeRecord>(join(s.root, "alpha", ".state", "runs", launch.id, "runtime.json"))?.session === legacy.session);
  assert.deepEqual(s.json(["migrate", "preview", "alpha"]).projects[0].handoff, []);
});

test("#15 r1 S-2: with a Tern view recorded for its runs, the ticker observes them without asking Tern; the board asks once to show the view", async (context) => {
  const s = setup(context);
  const source = s.repo("view-record-repo");
  s.tp(["new", "alpha", "--repo", source]);
  s.json(["open", "alpha", "--frontend", "cli", "--no-ticker"]);
  const thread = s.json([...startArgs("alpha", source, "viewed")], { input: "Fixture task." });
  await waitState(s, "alpha", thread.id, "idle");
  // Each run has a view record in the layout attach writes, for the endpoint observers use.
  const endpoint = { socket: "", configDir: "" };
  const key = createHash("sha256").update(`${endpoint.socket}\0${endpoint.configDir}`).digest("hex").slice(0, 16);
  for (const launch of [readJson<CoordinatorRecord>(join(s.root, "alpha", ".state", "coordinator.json"))!.launch!, show(s, "alpha", thread.id).launch]) {
    const dir = join(s.root, "alpha", ".state", "views", "tern", launch.id, key);
    mkdirSync(dir, { recursive: true });
    writeJson(join(dir, "view.json"), { launchId: launch.id, block: 400, frontend: "tern", endpoint, at: new Date().toISOString() });
  }
  s.tern.reset();
  s.tp(["ticker", "tick", "alpha"]);
  assert.deepEqual(s.tern.calls(), []);
  s.json(["board", "alpha"]);
  assert.deepEqual(s.tern.calls(), ["inspect --json"]);
  // A CLI attach observes the run without Tern and asks once for the view's block (r2 S-3).
  s.tern.reset();
  s.json(["thread", "attach", "alpha", thread.id, "--frontend", "cli"]);
  assert.deepEqual(s.tern.calls(), ["inspect --json"]);
});

// Round 2 of the #15 review (t-0244).
test("#15 r2 M-1: after a permission is withdrawn, a plain restart keeps an idle c4df246 thread, while restart --revoke ends it, idle or waiting, and rebuilds with the new permissions", async (context) => {
  const s = setup(context);
  const older = exportRelease(s, context);
  if (!older) return;
  const source = s.repo("older-revoke-repo");
  s.tp(["new", "alpha", "--repo", source]);
  s.tp(["set", "alpha", "lark", "true"]);
  const [idle, waiting] = ["idle", "waiting"].map((key) => s.json([...startArgs("alpha", source, key, key), "--frontend", "cli"], { input: "Fixture task." }).id);
  const legacy = { [idle]: await olderLegacy(s, context, older, idle), [waiting]: await olderLegacy(s, context, older, waiting) };
  s.tp(["set", "alpha", "lark", "false"]);
  for (const id of [idle, waiting]) assert.deepEqual(show(s, "alpha", id).grant_status.changes, ["lark 1 -> off"]);
  const runCount = s.runDirs("alpha").length;

  // (a) A plain restart is the automatic handoff: the idle c4df246 runner is not asked to end.
  assert.match(s.fail(["thread", "restart", "alpha", idle, "--frontend", "cli"], { env: s.ternEnv }).stderr, /older executor that cannot be ended only when idle/);
  assert.equal(existsSync(join(legacy[idle].location, "shutdown.json")), false);
  assert.deepEqual([legacy[idle].runtime()!.state, released(legacy[idle].location), s.runDirs("alpha").length], ["idle", false, runCount]);
  assert.deepEqual(show(s, "alpha", idle).grant_status.changes, ["lark 1 -> off"]);

  // (b) --revoke ends the idle runner now, and rebuilds once it exited, on the same session.
  // (c) Likewise for one waiting for an answer in its pane.
  legacy[waiting].send({ id: 3, method: "session/prompt", params: { sessionId: legacy[waiting].session, prompt: [{ type: "text", text: "ask structured" }] } });
  await eventually(() => legacy[waiting].runtime()!.state === "blocked");
  for (const id of [idle, waiting]) {
    const restarted = s.json(["thread", "restart", "alpha", id, "--revoke", "--frontend", "cli"], { env: s.ternEnv });
    assert.deepEqual([legacy[id].runtime()!.ended, released(legacy[id].location)], [true, true], id);
    assert.equal(restarted.launch.ui, "run");
    assert.equal(readJson<LaunchConfig>(join(s.root, "alpha", ".state", "runs", restarted.launch.id, "launch.json"))!.resume, legacy[id].session);
    assert.deepEqual(show(s, "alpha", id).grant_status?.changes ?? [], [], `${id} runs with the new permissions`);
  }
  assert.equal(s.runDirs("alpha").length, runCount + 2);
});

// #43 review t-0363 P3: the refusal of an idle c4df246 thread keeps the profile switch in its retry.
test("#43 r1 P3: an idle c4df246 thread refuses --profile with a retry that keeps it; --revoke switches it on the same session", async (context) => {
  const s = setup(context);
  const older = exportRelease(s, context);
  if (!older) return;
  const source = s.repo("older-profile-repo");
  s.tp(["new", "alpha", "--repo", source]);
  const config = join(s.root, "config.json");
  writeJson(config, { ...readJson<object>(config, {}), profiles: { up: { provider: "codex/another-model", thinking: "high" } } });
  const id = s.json([...startArgs("alpha", source, "older"), "--frontend", "cli"], { input: "Fixture task." }).id;
  const legacy = await olderLegacy(s, context, older, id);
  const file = join(s.root, "alpha", "threads", `${id}.json`), before = readFileSync(file, "utf8");
  const refused = s.fail(["thread", "restart", "alpha", id, "--profile", "up", "--frontend", "cli"], { env: s.ternEnv });
  assert.match(refused.stderr, new RegExp(`older executor that cannot be ended only when idle.*thread restart alpha ${id} --profile up once it has exited`, "s"));
  assert.equal(readFileSync(file, "utf8"), before);
  // Permissions asked for with it are kept in the retry too (review r2 P3).
  const combined = s.fail(["thread", "restart", "alpha", id, "--profile", "up", "--fresh", "--lark", "--browser", "--frontend", "cli"], { env: s.ternEnv });
  assert.match(combined.stderr, new RegExp(`thread restart alpha ${id} --fresh --profile up --lark --browser once it has exited`));
  assert.equal(readFileSync(file, "utf8"), before);
  assert.deepEqual([legacy.runtime()!.state, released(legacy.location)], ["idle", false]);
  const switched = s.json(["thread", "restart", "alpha", id, "--profile", "up", "--revoke", "--frontend", "cli"], { env: s.ternEnv });
  assert.equal(switched.profile, "up");
  assert.equal(readJson<LaunchConfig>(join(s.root, "alpha", ".state", "runs", switched.launch.id, "launch.json"))!.resume, legacy.session);
  const shown = await eventually(() => { const row = show(s, "alpha", id); return row.live.state === "idle" && row; });
  assert.equal(shown.live.session_config.model, "another-model");
});
