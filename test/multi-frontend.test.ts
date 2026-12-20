import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { withLifecycleLock } from "../orchestrator/lifecycle-lock.ts";
import { readText, writeJson } from "../orchestrator/lib.ts";
import type { AcpMessage, SessionResult } from "../orchestrator/acp-client.ts";
import type { DashboardProject } from "../orchestrator/dashboard.ts";
import type { FrontendListing } from "../orchestrator/frontends.ts";
import type { ViewRef } from "../orchestrator/frontends/contract.ts";
import type { Interaction } from "../orchestrator/interactions.ts";
import type { ThreadRow } from "../orchestrator/thread-records.ts";
import type { ThreadRecord } from "../orchestrator/types.ts";
import { mockHerdr } from "./fixtures/herdr.ts";
import { openPaseo, prompt } from "./fixtures/paseo-acp.ts";
import { mockPaseo, terminalProcess } from "./fixtures/paseo.ts";
import { fakeTern, openView } from "./fixtures/tern.ts";
import { base, eventually, fixture, startArgs, type BackgroundResult } from "./fixtures/runs.ts";

const slug = "coexist";
const tp = join(base, "bin", "tp.ts");

function parsed<T>(result: BackgroundResult): T {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

function register(s: ReturnType<typeof fixture>, id: string, adapter: string, settings: object) {
  s.tp(["frontend", "add", id, "--adapter", adapter, "--settings", JSON.stringify(settings)]);
}

function paseoPid(s: ReturnType<typeof fixture>, host: Awaited<ReturnType<typeof mockPaseo>>) {
  const home = join(s.temp, "paseo-home");
  mkdirSync(home, { recursive: true });
  s.env.PASEO_HOME = home;
  writeJson(join(home, "paseo.pid"), { listen: host.address, serverId: host.serverId, pid: process.pid, startedAt: String(host.instance) });
}

test("CLI, Tern, Paseo terminal and gated ACP, and Herdr share one launch under host failures and competing answers", { timeout: 90_000 }, async (context) => {
  const s = fixture(context), tern = fakeTern(s);
  const [paseo, herdr] = await Promise.all([mockPaseo(context), mockHerdr(context, s)]);
  const source = s.repo("repo");
  s.tp(["new", slug, "--repo", source]);
  register(s, "paseo", "paseo", { url: paseo.url, native_chat: true });
  register(s, "herdr", "herdr", { socket: herdr.socket });
  paseoPid(s, paseo);
  const install = await s.background(["frontend", "install-native", "paseo"]);
  assert.equal(install.status, 0, install.stderr);
  const thread = s.json<ThreadRecord>([...startArgs(slug, source, "cli"), "--frontend", "cli"], { input: "Fixture task." });
  const { id } = thread, launch = thread.launch!.id;
  const run = join(s.root, slug, ".state", "runs", launch), log = join(run, "events.jsonl");
  const show = () => s.json<ThreadRow>(["thread", "show", slug, id, "--frontend", "cli"]).live;
  const initial = await eventually(() => {
    const live = show();
    return live.state === "idle" && live;
  });
  assert.ok(initial.pid && initial.session);
  const pid = initial.pid, session = initial.session, { ino } = statSync(log);
  const attach = async (frontend: string) => parsed<{ view: ViewRef }>(await s.background([
    "thread", "attach", slug, id, "--frontend", frontend, "--launch-id", launch, "--json",
  ])).view;
  const nativeReceipt = async () => parsed<ViewRef>(await s.background([
    "view", "native", slug, id, "--frontend", "paseo", "--launch-id", launch, "--json",
  ]));
  const terminal = (view: ViewRef) => {
    const { command, args } = paseo.terminals.get(view.viewId)!;
    return terminalProcess(context, command!, args!, s.env);
  };
  const [, paseoRef, herdrRef] = await Promise.all([attach("tern"), attach("paseo"), attach("herdr")]);
  const nativeRef = await nativeReceipt();
  const native = openPaseo(context, paseo.agents.get(nativeRef.viewId)!, s.env);
  await native.initialize();
  const sessionId = ((await native.open()).result as SessionResult).sessionId!;
  let ternView = openView(context, s.root, slug, launch);
  await ternView.load(session);
  let paseoTui = terminal(paseoRef);
  const paneEnv = {
    ...s.env, ...herdr.panes.get(herdrRef.locator.pane)!.env, HERDR_SOCKET_PATH: herdr.socket, HERDR_PANE_ID: herdrRef.locator.pane,
  };
  const herdrTui = terminalProcess(context, process.execPath, [join(base, "herdr-plugin", "index.ts"), "view"], paneEnv);
  const dashboard = async () => parsed<{ project: DashboardProject; snapshotVersion: number }>(
    await s.background(["dashboard", slug, "--json"]));
  const boardRow = (project: DashboardProject) => project.threads.find((item) => item.id === id)!;
  const owners = (project: DashboardProject) => boardRow(project).views.map(({ frontendId }) => frontendId).sort();
  const history = () => s.json<{ events: { direction: string; message: AcpMessage }[] }>(["thread", "events", slug, id, "--frontend", "cli"]).events;
  const unchanged = (state: string) => {
    const live = show();
    assert.deepEqual([live.state, live.pid, live.session], [state, pid, session]);
    assert.equal(readText(join(run, "started")).trim(), String(pid));
    assert.deepEqual(s.runDirs(slug), [launch]);
    assert.deepEqual(readdirSync(run).filter((file) => file.endsWith("events.jsonl")), ["events.jsonl"]);
    assert.equal(statSync(log).ino, ino);
    const runners = execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" }).trim().split("\n")
      .filter((command) => command.includes("/bin/acp-agent.ts ") && command.includes(join(run, "launch.json")))
      .map((command) => Number(command.trim().split(/\s+/, 1)[0]));
    assert.deepEqual(runners, [pid]);
  };
  const observeFailure = async (receipt: Pick<ViewRef, "adapter" | "frontendId" | "endpointKey">, remaining: string[], message: RegExp) => {
    const { project } = await dashboard();
    assert.deepEqual(owners(project), remaining);
    assert.equal(project.viewErrors.length, 1);
    assert.deepEqual(project.viewErrors.map(({ adapter, frontendId, endpointKey }) => [adapter, frontendId, endpointKey]),
      [[receipt.adapter, receipt.frontendId, receipt.endpointKey]]);
    assert.match(project.viewErrors[0].message, message);
    if (receipt.adapter === "tern") assert.equal(project.ternError, project.warning);
    else assert.equal(project.ternError, undefined);
    assert.ok(boardRow(project).interactions.some(({ id }) => id === request));
    unchanged("blocked");
  };

  const healthy = await dashboard();
  assert.equal(healthy.snapshotVersion, 1);
  assert.deepEqual(owners(healthy.project), ["herdr", "paseo", "paseo", "tern"]);
  assert.deepEqual(healthy.project.frontends.find(({ id }) => id === "paseo")?.nativeChat, ["text", "history", "tool-updates"]);
  assert.deepEqual(boardRow(healthy.project).views.filter(({ frontendId }) => frontendId === "paseo").map(({ kind }) => kind).sort(), ["native-chat", "terminal"]);
  assert.deepEqual(healthy.project.viewErrors, []);
  const ternRef = boardRow(healthy.project).views.find(({ adapter }) => adapter === "tern")!;
  unchanged("idle");

  prompt(native, sessionId, 3, "race for permission");
  let approval = await eventually(() => ternView.requests("session/request_permission")[0]);
  const request = String(approval.id).slice("tp-interaction-".length);
  await eventually(() => paseoTui.output().includes(request) && herdrTui.output().includes(request));
  native.send({ id: approval.id, result: { outcome: { outcome: "selected", optionId: "allow" } } });
  native.send({ method: "session/cancel", params: { sessionId } });
  native.send({ id: 4, method: "session/set_config_option", params: { sessionId, configId: "auto_accept", value: true } });
  assert.equal((await native.reply(4)).error?.code, -32601);
  native.send({ id: 5, method: "session/set_config_option", params: { sessionId, configId: "model", value: "another-model" } });
  assert.equal((await native.reply(5)).error?.code, -32601);
  assert.deepEqual(native.requests("session/request_permission"), []);
  assert.equal(s.json<Interaction>(["interaction", "show", slug, request]).state, "pending");

  ternView.close();
  await ternView.closed;
  tern.quit();
  await observeFailure(ternRef, ["herdr", "paseo", "paseo"], /Tern is not running/);
  tern.start();
  await attach("tern");
  ternView = openView(context, s.root, slug, launch);
  await ternView.load(session);
  approval = await eventually(() => ternView.requests("session/request_permission")[0]);

  herdr.inventory = false;
  await observeFailure(herdrRef, ["paseo", "paseo", "tern"], /pane\.list: unsupported/);
  assert.equal((await dashboard()).project.frontends.find(({ id }) => id === "herdr")?.operations.includes("terminal-view"), false);
  herdr.inventory = true;

  await native.close();
  paseoTui.child.stdin.end();
  await paseoTui.closed;
  await paseo.disconnected();
  await observeFailure(paseoRef, ["herdr", "tern"], /not reachable/);
  assert.deepEqual((await dashboard()).project.frontends.find(({ id }) => id === "paseo")?.operations, []);
  await paseo.start();
  paseoPid(s, paseo);
  paseoTui = terminal(await attach("paseo"));
  const recovered = await nativeReceipt();
  const reopened = openPaseo(context, paseo.agents.get(recovered.viewId)!, s.env);
  await reopened.initialize();
  assert.equal(((await reopened.open(sessionId)).result as SessionResult).sessionId, sessionId);
  assert.deepEqual(owners((await dashboard()).project), ["herdr", "paseo", "paseo", "tern"]);
  await eventually(() => paseoTui.output().includes(request));

  const race = await withLifecycleLock({ root: join(s.root, slug, ".state") }, async () => {
    const cli = s.background(["interaction", "answer", slug, request, "--launch-id", launch, "--option", "reject", "--json"]);
    ternView.send({ id: approval.id, result: { outcome: { outcome: "selected", optionId: "allow" } } });
    paseoTui.send(`/answer ${request} reject-always`);
    herdrTui.send(`/answer ${request} allow-always`);
    await sleep(150);
    return { cli };
  }, ".project.lock");
  const cli = await race.cli;
  const answer = await eventually(() => {
    const item = s.json<Interaction>(["interaction", "show", slug, request]);
    return item.state === "answered" && item.decision;
  });
  const terminalResults = await Promise.all([paseoTui, herdrTui].map((tui) => eventually(() =>
    /Interaction (decided|answered)|already answered|no longer pending/.exec(tui.output()))));
  const winners = Number(answer.option === "allow") + Number(cli.status === 0) + terminalResults.filter(([match]) => match.startsWith("Interaction")).length;
  assert.equal(winners, 1);
  assert.equal(cli.status === 0, answer.option === "reject");
  assert.deepEqual(terminalResults.map(([match]) => match.startsWith("Interaction")),
    [answer.option === "reject-always", answer.option === "allow-always"]);
  const events = history();
  const requestId = events.find(({ direction, message }) => direction === "in" && message.method === "session/request_permission")?.message.id;
  assert.ok(requestId);
  const delivered = events.filter(({ direction, message }) => direction === "out" && message.id === requestId);
  assert.deepEqual(delivered.map(({ message }) => message.result), [{ outcome: { outcome: "selected", optionId: answer.option } }]);
  assert.ok(events.every(({ message }) => message.method !== "session/cancel"));
  await eventually(() => show().state === "idle");
  unchanged("idle");
  assert.equal((await s.background(["view", "close", slug, id, "--frontend", "herdr", "--launch-id", launch])).status, 0);
  await herdrTui.closed;
  assert.deepEqual(owners((await dashboard()).project), ["paseo", "paseo", "tern"]);
  unchanged("idle");

  ternView.close();
  await ternView.closed;
  tern.quit();
  await Promise.all([paseo.disconnected(), herdr.stop()]);
  const offline = (await dashboard()).project;
  assert.deepEqual(owners(offline), []);
  assert.deepEqual(offline.frontends.filter(({ available }) => available).map(({ id }) => id), ["cli"]);
  s.tp(["thread", "prompt", slug, id, "--launch-id", launch, "--text", "Continue with all hosts offline"]);
  await eventually(() => show().state === "idle" && history().some(({ direction, message }) =>
    direction === "out" && message.method === "session/prompt" && JSON.stringify(message.params).includes("Continue with all hosts offline")));
  unchanged("idle");
});

test("frontend probes apply independent Tern endpoint, Paseo terminal/native and Herdr protocol version rules", { timeout: 35_000 }, async (context) => {
  const s = fixture(context);
  const [paseo, herdr] = await Promise.all([mockPaseo(context), mockHerdr(context, s)]);
  writeFileSync(join(s.tools, "tern"), `#!/bin/sh
case "$1" in
  --version) printf 'tern %s (fixture)\\n' "$TP_TEST_TERN_VERSION";;
  inspect)
    case "$TERN_DAEMON_SOCKET" in
      */supported.sock) printf '%s\\n' '{"panes":[],"sessions":[]}';;
      */older.sock) printf '%s\\n' '{"windows":[]}';;
      *) printf '%s\\n' 'fixture: Tern is not running' >&2; exit 1;;
    esac;;
  *) exit 1;;
esac
`, { mode: 0o755 });
  register(s, "tern-ok", "tern", { socket: join(s.temp, "supported.sock") });
  register(s, "tern-old", "tern", { socket: join(s.temp, "older.sock") });
  register(s, "tern-offline", "tern", { socket: join(s.temp, "offline.sock") });
  register(s, "paseo", "paseo", { url: paseo.url, native_chat: true });
  register(s, "herdr", "herdr", { socket: herdr.socket });
  paseoPid(s, paseo);
  const installed = await s.background(["frontend", "install-native", "paseo"]);
  assert.equal(installed.status, 0, installed.stderr);
  const list = async (ternVersion = "0.9.54") => Object.fromEntries(parsed<FrontendListing[]>(await s.background([
    "frontend", "list", "--json",
  ], { env: { TP_TEST_TERN_VERSION: ternVersion } })).map((frontend) => [frontend.id, frontend]));
  for (const version of ["0.9.41", "0.9.54", "0.10.0"]) {
    const listing = await list(version), live = listing["tern-ok"], old = listing["tern-old"], offline = listing["tern-offline"];
    assert.equal(live.version, version);
    assert.ok(live.available && live.operations.includes("focus"));
    assert.equal(old.available, false);
    assert.match(old.reason ?? "", /did not return pane inventory/);
    assert.equal(offline.available, false);
    assert.notEqual(live.endpointKey, offline.endpointKey);
  }
  for (const [version, terminal, native] of [
    ["0.13.1", false, false], ["0.13.2", true, true], ["0.13.2+build.1", true, false], ["0.14.0", true, false],
    ["0.15.9", true, false], ["0.16.1", true, false], ["0.16.2", true, true], ["0.16.99", true, false],
    ["0.16.2-rc.1", false, false], ["0.17.0", false, false],
  ] as const) {
    paseo.version = version;
    const probe = (await list()).paseo;
    assert.equal(probe.available, terminal, version);
    assert.equal(probe.operations.includes("terminal-view"), terminal, version);
    assert.equal(probe.operations.includes("native-chat"), native, version);
    if (terminal && !native) assert.match(probe.nativeChatError ?? "", /gated to Paseo/);
  }
  for (const [version, protocol, supported] of [["0.9.4", 22, false], ["0.9.5", 21, false], ["0.9.5", 22, true],
    ["0.9.5", 23, false], ["0.9.6", 22, false]] as const) {
    herdr.version = version;
    herdr.protocol = protocol;
    const probe = (await list()).herdr;
    assert.equal(probe.available, supported, `${version} / ${protocol}`);
    assert.equal(probe.operations.includes("terminal-view"), supported);
    assert.equal(probe.operations.includes("native-chat"), false);
    if (!supported) assert.match(probe.reason ?? "", /0\.9\.5 server with protocol 22/);
  }
});
