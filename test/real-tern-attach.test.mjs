// #7 with a real, isolated Tern (TP_REAL_TERN=1; its own TERN_CONFIG_DIR, daemon socket and data
// root, never the user's Tern). Workers launched from Tern keep running when their panes close and
// Tern quits; the CLI observes, continues and approves them; reattaching shows the same launch in a
// new native view, and native and CLI answers race to one decision. Every launch ID, decision and
// report is written to TP_REAL_TERN_EVIDENCE when set.
// TP_REAL_TERN_BIN names the tern program when PATH lookup cannot be used.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { eventually, fixture, startArgs } from "./fixtures/runs.mjs";

const ternBin = process.env.TP_REAL_TERN_BIN
  || process.env.PATH.split(delimiter).map((dir) => join(dir, "tern")).find((path) => existsSync(path));

test("#7 real Tern: close panes and quit Tern while working and awaiting approval; the CLI continues the same launches and a reattached view answers natively", {
  skip: process.platform !== "darwin" || process.env.TP_REAL_TERN !== "1", timeout: 240_000,
}, async (context) => {
  const run = fixture(context);
  const { root, tools, repo, runDirs } = run;
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "tp-real-tern-")));
  const socket = join(temp, "sock"), config = join(temp, "config"), trace = join(temp, "attach.jsonl");
  mkdirSync(config);
  const ternEnv = { TP_TERN: ternBin, TERN_DAEMON_SOCKET: socket, TERN_CONFIG_DIR: config, STENCIL_LOG_DIR: join(temp, "logs"), TP_ATTACH_TRACE: trace };
  const env = (extra = {}) => ({ env: { ...ternEnv, ...extra } });
  const tp = (args, extra) => run.tp(args, { ...extra, env: { ...ternEnv, ...extra?.env } });
  const json = (args, extra) => run.json(args, { ...extra, env: { ...ternEnv, ...extra?.env } });
  const fail = (args, extra) => run.fail(args, { ...extra, env: { ...ternEnv, ...extra?.env } });
  const background = (args, extra) => run.background(args, { ...extra, env: { ...ternEnv, ...extra?.env } });
  const tern = (...args) => {
    const result = spawnSync(ternBin, args, { env: { ...process.env, ...ternEnv, TERN_PANE: "", TERN_WINDOW_KEY: "" }, encoding: "utf8", timeout: 15_000 });
    assert.equal(result.status, 0, `tern ${args.join(" ")}\n${result.stdout}${result.stderr}`);
    return result.stdout;
  };
  let daemon;
  const startTern = async () => {
    daemon = spawn(ternBin, ["daemon", "--socket", socket], { env: { ...process.env, ...ternEnv, TERN_PANE: "", TERN_WINDOW_KEY: "" }, stdio: "ignore" });
    await eventually(() => existsSync(socket));
  };
  const quitTern = async () => {
    spawnSync(ternBin, ["daemon", "stop", "--socket", socket], { env: { ...process.env, ...ternEnv }, timeout: 15_000 });
    if (daemon.exitCode === null && daemon.signalCode === null) await once(daemon, "exit");
  };
  context.after(async () => {
    if (daemon) await quitTern();
    rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  });
  const frames = (launchId) => (existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [])
    .filter((entry) => entry.launchId === launchId);
  const shown = (launchId, text) => frames(launchId).some(({ direction, frame }) => direction === "out"
    && frame.method === "session/update" && frame.params.update.content?.text === text);
  const panes = () => JSON.parse(tern("inspect", "--json")).panes.map(({ pane }) => pane);
  const show = (slug, id) => json(["thread", "show", slug, id]);
  const state = (slug, id, wanted) => eventually(() => show(slug, id).live.state === wanted, 30_000);
  const evidence = { tern: tern("--version").trim(), steps: [] };
  const note = (step, data) => evidence.steps.push({ step, at: new Date().toISOString(), ...data });

  await startTern();
  const chipos = repo("chipos-repo"), other = repo("other-repo");
  tp(["new", "chipos", "--repo", chipos]);
  tp(["new", "other", "--repo", other]);
  const waiting = env({ TP_CODEX_ACP: join(tools, "acp-wait") });

  // Tern opens the coordinator and two Workers: one waiting for approval, one working.
  const opened = json(["open", "chipos", "--frontend", "tern", "--no-ticker"]);
  assert.ok(panes().includes(opened.view.block));
  const blocked = json([...startArgs("chipos", chipos, "blocked", "Awaiting approval"), "--frontend", "tern"], { input: "Fixture task.", ...waiting });
  const working = json([...startArgs("chipos", chipos, "working", "Working"), "--frontend", "tern"], { input: "Fixture task." });
  await state("chipos", blocked.id, "blocked");
  await state("chipos", working.id, "idle");
  tp(["thread", "prompt", "chipos", working.id, "--text", "wait for interrupt"]);
  await state("chipos", working.id, "working");
  await eventually(() => frames(blocked.launch.id).some(({ frame }) => frame.method === "session/request_permission"), 30_000);
  const before = Object.fromEntries([blocked, working].map(({ id }) => [id, show("chipos", id).live]));
  note("before close", { coordinator: opened.coordinator.launchId, threads: Object.fromEntries(Object.entries(before).map(([id, live]) => [id, { launchId: blocked.id === id ? blocked.launch.id : working.launch.id, state: live.state, pid: live.pid, block: live.block }])) });

  // Close both panes, then quit Tern: the Workers keep their state and process.
  for (const { view } of [blocked, working]) tern("close", String(view.block));
  assert.equal(panes().some((pane) => [blocked.view.block, working.view.block].includes(pane)), false);
  await quitTern();
  for (const thread of [blocked, working]) {
    const live = show("chipos", thread.id).live;
    assert.equal(show("chipos", thread.id).launch.id, thread.launch.id);
    assert.equal(live.state, before[thread.id].state);
    assert.equal(live.pid, before[thread.id].pid);
    process.kill(live.pid, 0);
  }
  note("after quitting Tern", { states: Object.fromEntries([blocked, working].map(({ id }) => [id, show("chipos", id).live.state])) });

  // The CLI continues both: it answers the approval, stops the working turn and follows up.
  const [request] = json(["thread", "attach", "chipos", blocked.id, "--frontend", "cli"]).thread.live.interactions;
  json(["interaction", "answer", "chipos", request.id, "--option", "allow"]);
  await state("chipos", blocked.id, "idle");
  assert.match(show("chipos", blocked.id).report, /Approved in fixture/);
  tp(["thread", "stop", "chipos", working.id]);
  await state("chipos", working.id, "idle");
  tp(["thread", "prompt", "chipos", working.id, "--text", "Summary", "--request-id", "cli-summary"]);
  await eventually(() => json(["thread", "delivery", "chipos", working.id, "--request-id", "cli-summary"])?.completed, 30_000);
  note("CLI continued", { approval: json(["interaction", "show", "chipos", request.id]) });

  // Tern again: new views of the same launches show what happened meanwhile; nothing is dispatched.
  await startTern();
  const launchesBefore = runDirs("chipos");
  for (const thread of [blocked, working]) {
    const attached = json(["thread", "attach", "chipos", thread.id, "--frontend", "tern"]);
    assert.equal(attached.thread.launch.id, thread.launch.id);
    assert.equal(attached.view.reused, false);
    assert.ok(panes().includes(attached.view.block));
    thread.view = attached.view;
  }
  await eventually(() => shown(blocked.launch.id, "Fixture done") && shown(working.launch.id, "Question answered"), 30_000);
  assert.deepEqual(runDirs("chipos"), launchesBefore);
  note("reattached", { threads: [blocked, working].map(({ id, launch, view }) => ({ id, launchId: launch.id, block: view.block })) });

  // Native input from the reattached view reaches the same launch.
  const submit = { ev: "send", sf: "acp", id: "dock.composer.line.input", text: "Summary" };
  tern("send", String(working.view.block), "text", `\x1b_tsp;e;${JSON.stringify(submit)}\x1b\\`);
  const native = await eventually(() => json(["thread", "delivery", "chipos", working.id]).find(({ key, completed }) => key.startsWith("tern-") && completed), 30_000);
  note("native input", { key: native.key, completed: native.completed });

  // An answer from the CLI first: the view withdraws the request and a late native answer changes nothing.
  const denied = json([...startArgs("chipos", chipos, "denied", "Denied"), "--frontend", "tern"], { input: "Fixture task.", ...waiting });
  await state("chipos", denied.id, "blocked");
  await eventually(() => frames(denied.launch.id).some(({ frame }) => frame.method === "session/request_permission"), 30_000);
  const [deniedRequest] = show("chipos", denied.id).live.interactions;
  json(["interaction", "answer", "chipos", deniedRequest.id, "--option", "reject"]);
  await eventually(() => frames(denied.launch.id).some(({ frame }) => frame.method === "$/cancel_request"), 30_000);
  tern("send", String(denied.view.block), "keys", "Enter");
  await state("chipos", denied.id, "idle");
  await sleep(1000);
  const lateNative = json(["interaction", "show", "chipos", deniedRequest.id]);
  assert.deepEqual([lateNative.state, lateNative.decision.option], ["answered", "reject"]);
  assert.match(show("chipos", denied.id).report, /Denied in fixture/);
  note("late native answer dropped", { launchId: denied.launch.id, decision: lateNative.decision, nativeReplies: frames(denied.launch.id).filter(({ direction, frame }) => direction === "in" && !frame.method && String(frame.id).startsWith("tp-interaction-")).map(({ frame }) => frame) });

  // Native approval and a CLI answer at the same time: one decision reaches the agent.
  const raced = json([...startArgs("chipos", chipos, "raced", "Raced"), "--frontend", "tern"], { input: "Fixture task.", ...waiting });
  await state("chipos", raced.id, "blocked");
  await eventually(() => frames(raced.launch.id).some(({ frame }) => frame.method === "session/request_permission"), 30_000);
  const [racedRequest] = show("chipos", raced.id).live.interactions;
  const cli = background(["interaction", "answer", "chipos", racedRequest.id, "--option", "reject"]);
  tern("send", String(raced.view.block), "keys", "Enter");
  await cli;
  await state("chipos", raced.id, "idle");
  const decided = json(["interaction", "show", "chipos", racedRequest.id]);
  assert.equal(decided.state, "answered");
  assert.match(show("chipos", raced.id).report, decided.decision.option === "allow" ? /Approved in fixture/ : /Denied in fixture/);
  note("native and CLI race", { launchId: raced.launch.id, decision: decided.decision });

  // The other project's t-0001 stays its own, in Tern and in the CLI.
  const second = json([...startArgs("other", other, "first"), "--frontend", "cli"], { input: "Other task." });
  assert.equal(second.id, "t-0001");
  assert.equal(json(["thread", "attach", "other", "t-0001", "--frontend", "tern"]).thread.launch.id, second.launch.id);
  assert.equal(json(["thread", "attach", "chipos", "t-0001", "--frontend", "cli"]).thread.launch.id, blocked.launch.id);
  // Display operations stay with Tern; the CLI refuses them by name.
  assert.match(fail(["thread", "focus", "chipos", blocked.id, "--frontend", "cli"]).stderr, /frontend cli does not support focus/);
  assert.equal(tp(["thread", "focus", "chipos", blocked.id, "--frontend", "tern"]), `Tern block ${blocked.view.block}`);
  // Resolving closes the view with the splits and PiPs of its tab; other views stay.
  const hold = ["--cwd", temp, "--json", "--keep-open", "--", "/bin/sh", "-c", "while IFS= read -r line; do :; done"];
  const split = JSON.parse(tern("split", String(blocked.view.block), "right", ...hold)).block;
  const pip = JSON.parse(tern("split", String(blocked.view.block), "down", ...hold)).block;
  tern("pip", String(pip), "--over", String(blocked.view.block), "--json");
  tp(["thread", "resolve", "chipos", blocked.id]);
  const left = panes();
  assert.deepEqual([blocked.view.block, split, pip].filter((block) => left.includes(block)), []);
  assert.ok(left.includes(working.view.block));
  note("final", { reports: Object.fromEntries([blocked, working, denied, raced].map(({ id, launch }) => [id, { launchId: launch.id, report: show("chipos", id).report.split("\n").find((line) => /in fixture/.test(line)) }])) });
  if (process.env.TP_REAL_TERN_EVIDENCE) writeFileSync(process.env.TP_REAL_TERN_EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`);
});
