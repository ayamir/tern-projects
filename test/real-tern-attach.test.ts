// #7 with a real, isolated Tern (TP_REAL_TERN=1; its own TERN_CONFIG_DIR, daemon socket and data
// root, never the user's Tern). Workers launched from Tern keep running when their panes close and
// Tern quits; the CLI observes, continues and approves them; reattaching shows the same launch in a
// new native view, and native and CLI answers race to one decision. Every launch ID, decision and
// report is written to TP_REAL_TERN_EVIDENCE when set. A second test keeps the legacy Tern-owned
// ACP bridge (launches from before #7) working.
// TP_REAL_TERN_BIN names the tern program when PATH lookup cannot be used.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { TP_LAUNCHER, quote, readJson, sha256, writeJson } from "../orchestrator/lib.ts";
import { Project } from "../orchestrator/project.ts";
import * as runs from "../orchestrator/runs.ts";
import { eventually, fixture, startArgs } from "./fixtures/runs.ts";
import type { AcpMessage, InitializeResult, PromptParams, SessionUpdate, TurnResult } from "../orchestrator/acp-client.ts";
import type { Delivery } from "../orchestrator/prompt-queue.ts";
import type { TernPane } from "../orchestrator/frontends/tern-host.ts";
import type { DisplayedLive } from "../orchestrator/frontends/presentation.ts";
import type { LaunchConfig, RuntimeRecord } from "../orchestrator/types.ts";

// One line of the attach trace (TP_ATTACH_TRACE): a frame the view sent or received.
interface TraceEntry {
  launchId: string;
  direction: "in" | "out";
  frame: AcpMessage;
}

const ternBin = process.env.TP_REAL_TERN_BIN
  || process.env.PATH!.split(delimiter).map((dir) => join(dir, "tern")).find((path) => existsSync(path));
const skip = process.platform !== "darwin" || process.env.TP_REAL_TERN !== "1";

// An isolated Tern daemon and a data root that uses it. TP talks to Tern through a shim that can
// lose the reply of the next `tern new` (dropReply) or leave one block open on `close` (keepBlock).
function realTern(context: TestContext) {
  const run = fixture(context);
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "tp-real-tern-")));
  const socket = join(temp, "sock"), config = join(temp, "config"), trace = join(temp, "attach.jsonl");
  const shim = join(temp, "tern-shim"), drop = join(temp, "drop-reply"), keep = join(temp, "keep-block");
  mkdirSync(config);
  writeFileSync(shim, `#!/bin/sh
if [ "$1" = new ] && [ -f ${quote(drop)} ]; then
  rm ${quote(drop)}
  ${quote(ternBin)} "$@" >/dev/null || exit "$?"
  echo 'fixture: launch reply lost' >&2
  exit 123
fi
if [ "$1" = close ] && [ -f ${quote(keep)} ] && [ "$2" = "$(cat ${quote(keep)})" ]; then exit 0; fi
exec ${quote(ternBin)} "$@"
`, { mode: 0o755 });
  // Only `tp new` gets the endpoint, which the project then keeps (.state/tern.json); launches
  // started by tp do not inherit it.
  const endpoint = { TERN_DAEMON_SOCKET: socket, TERN_CONFIG_DIR: config };
  const ternEnv = { TP_TERN: shim, STENCIL_LOG_DIR: join(temp, "logs"), TP_ATTACH_TRACE: trace };
  const env = (extra: Record<string, string> = {}) => ({ env: { ...ternEnv, ...extra } });
  const tp: typeof run.tp = (args, extra) => run.tp(args, { ...extra, env: { ...ternEnv, ...extra?.env } });
  const json: typeof run.json = (args, extra) => run.json(args, { ...extra, env: { ...ternEnv, ...extra?.env } });
  const fail: typeof run.fail = (args, extra) => run.fail(args, { ...extra, env: { ...ternEnv, ...extra?.env } });
  const background: typeof run.background = (args, extra) => run.background(args, { ...extra, env: { ...ternEnv, ...extra?.env } });
  const tern = (...args: string[]): string => {
    const result = spawnSync(ternBin!, args, { env: { ...process.env, ...ternEnv, ...endpoint, TERN_PANE: "", TERN_WINDOW_KEY: "" }, encoding: "utf8", timeout: 15_000 });
    assert.equal(result.status, 0, `tern ${args.join(" ")}\n${result.stdout}${result.stderr}`);
    return result.stdout;
  };
  let daemon: ChildProcess | undefined;
  const startTern = async () => {
    daemon = spawn(ternBin!, ["daemon", "--socket", socket], { env: { ...process.env, ...ternEnv, ...endpoint, TERN_PANE: "", TERN_WINDOW_KEY: "" }, stdio: "ignore" });
    await eventually(() => existsSync(socket));
  };
  const quitTern = async () => {
    spawnSync(ternBin!, ["daemon", "stop", "--socket", socket], { env: { ...process.env, ...ternEnv, ...endpoint }, timeout: 15_000 });
    if (daemon!.exitCode === null && daemon!.signalCode === null) await once(daemon!, "exit");
  };
  context.after(async () => {
    if (daemon) await quitTern();
    rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  });
  const frames = (launchId: string): TraceEntry[] => (existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [])
    .filter((entry) => entry.launchId === launchId);
  const shown = (launchId: string, text: string) => frames(launchId).some(({ direction, frame }) => direction === "out"
    && frame.method === "session/update" && (frame.params as SessionUpdate).update!.content?.text === text);
  const inventory = (): TernPane[] => JSON.parse(tern("inspect", "--json")).panes;
  const panes = () => inventory().map(({ pane }) => pane);
  // Panes running a launch's view (or a legacy launch).
  const panesOf = (launchId: string) => inventory().filter(({ args }) => args?.some((arg) => arg.includes(`tp-launch-${launchId}`))).map(({ pane }) => pane);
  const show = (slug: string, id: string) => json(["thread", "show", slug, id]);
  const state = (slug: string, id: string, wanted: string) => eventually(() => show(slug, id).live.state === wanted, 30_000);
  // Submits text from a pane's native composer, as a person would.
  const submit = (block: number, text: string) => tern("send", String(block), "text", `\x1b_tsp;e;${JSON.stringify({ ev: "send", sf: "acp", id: "dock.composer.line.input", text })}\x1b\\`);
  const project = (slug: string, source: string) => tp(["new", slug, "--repo", source], { env: endpoint });
  return {
    ...run, fixtureEnv: run.env, temp, socket, config, ternEnv, env, tp, project, json, fail, background, tern, startTern, quitTern, frames, shown, panes, panesOf, show, state, submit,
    dropReply: () => writeFileSync(drop, ""), keepBlock: (block?: number) => block ? writeFileSync(keep, String(block)) : rmSync(keep, { force: true }),
  };
}

test("#7 real Tern: close panes and quit Tern while working and awaiting approval; the CLI continues the same launches and a reattached view answers natively", {
  skip, timeout: 300_000,
}, async (context) => {
  const { tools, repo, runDirs, temp, env, tp, project, json, fail, background, tern, startTern, quitTern, frames, shown, panes, panesOf, show, state, submit, dropReply, keepBlock } = realTern(context);
  const evidence: { tern: string; steps: Record<string, unknown>[] } = { tern: tern("--version").trim(), steps: [] };
  const note = (step: string, data: Record<string, unknown>) => evidence.steps.push({ step, at: new Date().toISOString(), ...data });

  await startTern();
  const chipos = repo("chipos-repo"), other = repo("other-repo");
  project("chipos", chipos);
  project("other", other);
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
  const before: Record<string, DisplayedLive> = Object.fromEntries([blocked, working].map(({ id }) => [id, show("chipos", id).live]));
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
  // The reply to the first pane Tern creates is lost; that view is still found and recorded once.
  await startTern();
  const launchesBefore = runDirs("chipos");
  dropReply();
  for (const thread of [blocked, working]) {
    const attached = json(["thread", "attach", "chipos", thread.id, "--frontend", "tern"]);
    assert.equal(attached.thread.launch.id, thread.launch.id);
    assert.equal(attached.view.reused, false);
    assert.deepEqual(panesOf(thread.launch.id), [attached.view.block]);
    thread.view = attached.view;
  }
  await eventually(() => shown(blocked.launch.id, "Fixture done") && shown(working.launch.id, "Question answered"), 30_000);
  assert.deepEqual(runDirs("chipos"), launchesBefore);
  note("reattached", { threads: [blocked, working].map(({ id, launch, view }) => ({ id, launchId: launch.id, block: view.block })) });

  // Native input from the reattached view reaches the same launch.
  submit(working.view.block, "Summary");
  const native = await eventually(() => json<Delivery[]>(["thread", "delivery", "chipos", working.id]).find(({ key, completed }) => key.startsWith("tern-") && completed), 30_000);
  note("native input", { key: native.key, completed: native.completed });

  // Native steering: a second native input while the first native turn is still running is
  // injected into that turn, which then completes.
  const inFrame = (launchId: string, method: string, text: string) => frames(launchId).find(({ direction, frame }) => direction === "in" && frame.method === method
    && (frame.params as Partial<PromptParams> | undefined)?.prompt?.some((part: { text?: string }) => part.text === text))?.frame;
  const replyTo = (launchId: string, id: AcpMessage["id"]) => frames(launchId).find(({ direction, frame }) => direction === "out" && frame.id === id && !frame.method)?.frame;
  const initialized = frames(working.launch.id).find(({ direction, frame }) => direction === "out" && (frame.result as InitializeResult | undefined)?.protocolVersion)?.frame.result as InitializeResult;
  assert.deepEqual(initialized._meta, { steering: { supported: true } });
  submit(working.view.block, "hold for steering");
  const held = await eventually(() => inFrame(working.launch.id, "session/prompt", "hold for steering"), 30_000);
  const { turn } = await eventually(() => { const live = show("chipos", working.id).live; return live.state === "working" && live.turn && live; }, 30_000);
  submit(working.view.block, "steer me");
  const steer = await eventually(() => inFrame(working.launch.id, "_session/steering", "steer me"), 30_000);
  const injected = await eventually(() => replyTo(working.launch.id, steer.id), 30_000);
  assert.deepEqual(injected.result, { outcome: "injected" });
  assert.equal(replyTo(working.launch.id, held.id), undefined, "the native turn is still active");
  assert.equal(show("chipos", working.id).live.turn, turn);
  submit(working.view.block, "steer as turn ends");
  const ended = await eventually(() => replyTo(working.launch.id, held.id), 30_000);
  assert.equal((ended.result as TurnResult).stopReason, "end_turn");
  await state("chipos", working.id, "idle");
  const steered = json<Delivery[]>(["thread", "delivery", "chipos", working.id]).find(({ text }) => text === "steer me")!;
  assert.deepEqual([steered.state, steered.steer, steered.key.startsWith("tern-")], ["accepted", true, true]);
  note("native steering", { launchId: working.launch.id, turn, prompt: held, steering: steer, reply: injected, turnEnd: ended, delivery: steered });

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

  // The other project's t-0001 stays its own, in Tern and in the CLI. Concurrent attaches of it
  // converge on one pane.
  const second = json([...startArgs("other", other, "first"), "--frontend", "cli"], { input: "Other task." });
  assert.equal(second.id, "t-0001");
  const attaches = await Promise.all(Array.from({ length: 4 }, () => background(["thread", "attach", "other", "t-0001", "--frontend", "tern", "--json"])));
  for (const { status, stderr } of attaches) assert.equal(status, 0, stderr);
  const views = attaches.map(({ stdout }) => JSON.parse(stdout));
  assert.ok(views.every(({ thread }) => thread.launch.id === second.launch.id));
  assert.equal(new Set(views.map(({ view }) => view.block)).size, 1);
  assert.deepEqual(panesOf(second.launch.id), [views[0].view.block]);
  assert.equal(json(["thread", "attach", "other", "t-0001", "--frontend", "tern"]).view.reused, true);
  note("concurrent attaches", { launchId: second.launch.id, blocks: views.map(({ view }) => view.block), panes: panesOf(second.launch.id) });
  assert.equal(json(["thread", "attach", "chipos", "t-0001", "--frontend", "cli"]).thread.launch.id, blocked.launch.id);
  // Display operations stay with Tern; the CLI refuses them by name.
  assert.match(fail(["thread", "focus", "chipos", blocked.id, "--frontend", "cli"]).stderr, /frontend cli does not support focus/);
  assert.equal(tp(["thread", "focus", "chipos", blocked.id, "--frontend", "tern"]), `Tern block ${blocked.view.block}`);
  // Resolving closes the view with the splits and PiPs of its tab; other views stay.
  const hold = ["--cwd", temp, "--json", "--keep-open", "--", "/bin/sh", "-c", "while IFS= read -r line; do :; done"];
  const split = JSON.parse(tern("split", String(blocked.view.block), "right", ...hold)).block;
  const pip = JSON.parse(tern("split", String(blocked.view.block), "down", ...hold)).block;
  tern("pip", String(pip), "--over", String(blocked.view.block), "--json");
  // A split Tern keeps open fails resolve and leaves the thread open; the retry completes it.
  keepBlock(split);
  assert.match(fail(["thread", "resolve", "chipos", blocked.id]).stderr, new RegExp(`Tern block ${split} is still open`));
  assert.equal(show("chipos", blocked.id).status, "open");
  keepBlock();
  tp(["thread", "resolve", "chipos", blocked.id]);
  const left = panes();
  assert.deepEqual([blocked.view.block, split, pip].filter((block) => left.includes(block)), []);
  assert.ok(left.includes(working.view.block));
  note("final", { reports: Object.fromEntries([blocked, working, denied, raced].map(({ id, launch }) => [id, { launchId: launch.id, report: show("chipos", id).report.split("\n").find((line: string) => /in fixture/.test(line)) }])) });
  if (process.env.TP_REAL_TERN_EVIDENCE) writeFileSync(process.env.TP_REAL_TERN_EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`);
});

test("#7 real Tern: a legacy Tern-owned ACP launch is still observed, prompted and closed", { skip, timeout: 120_000 }, async (context) => {
  const { root, fixtureEnv, repo, socket, tp, project: newProject, json, tern, startTern, panesOf, show, state } = realTern(context);
  await startTern();
  const source = repo("legacy-repo");
  newProject("legacy", source);
  const thread = json(startArgs("legacy", source, "legacy", "Legacy"), { input: "Fixture task." });
  await state("legacy", thread.id, "idle");
  // Rebuild it as TP before #7 dispatched Tern launches: Tern's own ACP client in a pane runs
  // bin/acp-agent.ts, and the thread records that pane as its launch.
  const project = Project.open(root, "legacy");
  runs.close(project, thread.launch);
  const id = "00000000-0000-4000-8000-00000000000a", marker = `tp-launch-${id}`;
  const location = project.path(".state", "panes", id), native = join(location, "tern");
  for (const dir of ["queue", "sent", "tern"]) mkdirSync(join(location, dir), { recursive: true });
  const { executor, ...config } = readJson<LaunchConfig>(runs.runPath(project, thread.launch.id, "launch.json"))!;
  assert.equal(executor, "run");
  writeJson(join(location, "launch.json"), { ...config, id, tern: { command: ternBin, socket, configDir: "" } });
  writeJson(join(native, "settings.json"), { agents: { custom: [{ id: marker, name: "Codex", command: TP_LAUNCHER, args: ["--node", join(import.meta.dirname, "..", "bin", "acp-agent.ts"), join(location, "launch.json"), marker] }], own_tools: [marker] } });
  const session = `tp-legacy-${sha256(project.dir).slice(0, 10)}`;
  const { block, tab } = JSON.parse(tern("new", "session", session, "--json", "--keep-open", "--cwd", config.cwd, "--", "/usr/bin/env", `PATH=${fixtureEnv.PATH}`, `TERN_CONFIG_DIR=${native}`, ternBin!, "acp", marker));
  const record = project.path("threads", `${thread.id}.json`);
  writeJson(record, { ...readJson<Record<string, unknown>>(record), launch: { id, at: new Date().toISOString(), confirmed: true, ui: "acp", block, tab } });

  await state("legacy", thread.id, "idle");
  assert.deepEqual([show("legacy", thread.id).live.ui, show("legacy", thread.id).live.block], ["acp", block]);
  tp(["thread", "prompt", "legacy", thread.id, "--text", "Summary", "--request-id", "legacy-summary"]);
  const delivered = await eventually(() => json(["thread", "delivery", "legacy", thread.id, "--request-id", "legacy-summary"])?.completed, 30_000);
  assert.equal(delivered.stopReason, "end_turn");
  // Resolving ends the launch and closes its pane, as before #7.
  assert.equal(json(["thread", "resolve", "legacy", thread.id]).status, "resolved");
  assert.deepEqual(panesOf(id), []);
  assert.equal(readJson<RuntimeRecord>(join(location, "runtime.json"))!.ended, true);
});
