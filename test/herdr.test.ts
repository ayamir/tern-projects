import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { commands, dataRoot, viewInvocation } from "../herdr-plugin/commands.ts";
import { focusedProject } from "../herdr-plugin/index.ts";
import { herdrAdapter } from "../orchestrator/frontends/herdr.ts";
import { agentMetadata, HEAD_MARK, reportHerdrView } from "../orchestrator/frontends/herdr-agent-reporter.ts";
import { agents, getAgent, herdrEndpointKey, hostAt, paneAddress, record } from "../orchestrator/frontends/herdr-host.ts";
import { herdrDescriptor, type HerdrSettings } from "../orchestrator/frontends/herdr-settings.ts";
import { HOME_MARK, projectWorkspace, workspaceProject } from "../orchestrator/frontends/herdr-workspaces.ts";
import { displayWidth } from "../orchestrator/frontends/tui-format.ts";
import { decide, open as openInteraction } from "../orchestrator/interactions.ts";
import { readJson, readText, sha256, writeJson } from "../orchestrator/lib.ts";
import { withLifecycleLock } from "../orchestrator/lifecycle-lock.ts";
import { Project } from "../orchestrator/project.ts";
import { acceptDelivery, beginDelivery, promptFiles, queuePrompt } from "../orchestrator/prompt-queue.ts";
import type { ViewRef } from "../orchestrator/frontends/contract.ts";
import type { TerminalSnapshot } from "../orchestrator/frontends/terminal-view.ts";
import type { FrontendListing } from "../orchestrator/frontends.ts";
import type { GcReport } from "../orchestrator/gc.ts";
import type { BoardGroup } from "../orchestrator/thread-records.ts";
import type { LiveState, ThreadRecord } from "../orchestrator/types.ts";
import type { GrantStatus } from "../orchestrator/threads.ts";
import { mockHerdr } from "./fixtures/herdr.ts";
import { terminalProcess } from "./fixtures/paseo.ts";
import { base, eventually, fixture, startArgs, type BackgroundResult } from "./fixtures/runs.ts";

const slug = "herdr-case", frontend = "herdr-test";
type Fixture = ReturnType<typeof fixture>;
type Receipt = ViewRef & { reused: boolean };
type Attached = { view: Receipt; viewError?: string };
type HerdrGcReport = GcReport & { categories: { herdr_workspaces: GcReport["categories"]["views"] } };
const parse = <T>(result: BackgroundResult): T => {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout) as T;
};
const register = (s: Fixture, id: string, settings: object) =>
  s.tp(["frontend", "add", id, "--adapter", "herdr", "--settings", JSON.stringify(settings)]);
const attach = (s: Fixture, id: string, alias = frontend, project = slug) =>
  s.background(["thread", "attach", project, id, "--frontend", alias, "--json"]).then(parse<Attached>);
const snapshot = (s: Fixture, id: string): TerminalSnapshot => s.json(["view", "snapshot", slug, id]);
const recordPath = (s: Pick<Fixture, "root">, launchId: string, key: string) => join(s.root, slug, ".state", "views", "herdr", launchId, key, "view.json");
const viewFile = (view: ViewRef) => recordPath({ root: view.target.root }, view.target.launchId, view.endpointKey);
const sequenceFile = (view: ViewRef) => join(dirname(viewFile(view)), `agent-seq-${view.viewId}.json`);
const workspaceFile = (s: Fixture, socket: string, project = slug, owner = "coordinator") =>
  join(s.root, project, ".state", "herdr-workspaces", herdrEndpointKey(socket) + (owner === "coordinator" ? "" : "." + owner) + ".json");
const closedView = (s: Fixture, id: string) =>
  s.background(["view", "close", slug, id, "--frontend", frontend, "--json"]).then(parse<ViewRef[]>);

async function setup(context: TestContext, settings: HerdrSettings = {}) {
  const s = fixture(context), host = await mockHerdr(context, s);
  const source = s.repo("source");
  s.tp(["new", slug, "--repo", source]);
  register(s, frontend, { socket: host.socket, ...settings });
  const start = (request: string, extra: string[] = [], waiting = false) => s.json<ThreadRecord>([...startArgs(slug, source, request), ...extra], {
    input: "Fixture task.", ...(waiting && { env: { TP_CODEX_ACP: join(s.tools, "acp-wait") } }),
  });
  return { s, host, start };
}

test("a project frontend applies to open, start, restart and attach with the existing offline policies", async (context) => {
  const { s, host } = await setup(context);
  s.tp(["frontend", "add", "root-cli", "--adapter", "cli"]);
  const config = join(s.root, "config.json");
  writeJson(config, { ...readJson<object>(config), defaults: { frontend: "root-cli" } });
  const open = (...args: string[]) => s.background(["open", slug, "--no-ticker", "--coordinator-only", "--json", ...args]);
  const lookedUp = (action: "attach" | "restart", ...args: string[]) => s.background(["coordinator", action, slug, "--json", ...args]);
  type Selected = { frontend: string; fallback?: { from: string }; view?: Receipt };
  assert.equal(parse<Selected>(await open()).frontend, "root-cli");
  assert.match(s.fail(["set", slug, "frontend", "missing"]).stderr, /not registered/);
  s.tp(["frontend", "disable", frontend]);
  assert.match(s.fail(["set", slug, "frontend", frontend]).stderr, /disabled/);
  s.tp(["frontend", "enable", frontend]);
  assert.equal(s.json<{ frontend: string }>(["set", slug, "frontend", frontend]).frontend, frontend);
  assert.equal(parse<Selected>(await open()).view?.frontendId, frontend);
  assert.equal(parse<Selected>(await open("--frontend", "cli")).frontend, "cli");
  assert.equal(parse<Selected>(await lookedUp("attach")).view?.frontendId, frontend);
  await eventually(() => snapshot(s, "coordinator").state === "idle");
  assert.equal(parse<Selected>(await lookedUp("restart")).view?.frontendId, frontend);

  const start = ["thread", "start", slug, "--kind", "tab", "--title", "Preference", "--task-file", "-", "--json"];
  const started = parse<ThreadRecord & Selected>(await s.background(start, { input: "Fixture task" }));
  assert.equal(started.view?.frontendId, frontend);
  await eventually(() => snapshot(s, started.id).state === "idle");
  const restarted = parse<ThreadRecord & Selected>(await s.background(["thread", "restart", slug, started.id, "--fresh", "--json"]));
  assert.equal(restarted.view?.frontendId, frontend);
  const attachThread = (...args: string[]) => s.background(["thread", "attach", slug, started.id, "--json", ...args]);
  assert.equal(parse<Selected>(await attachThread()).view?.frontendId, frontend);
  assert.equal(parse<Selected>(await attachThread("--frontend", "cli")).frontend, "cli");

  await host.stop();
  const previous = s.runDirs(slug);
  const failedStart = await s.background(start, { input: "Fixture task" });
  assert.equal(failedStart.status, 1);
  assert.match(failedStart.stderr, new RegExp(`frontend ${frontend} is unavailable`));
  assert.equal((await lookedUp("restart", "--frontend", frontend)).status, 1);
  assert.deepEqual(s.runDirs(slug), previous);
  for (const result of [await open(), await lookedUp("attach"), await attachThread(), await lookedUp("restart")]) {
    const selected = parse<Selected>(result);
    assert.equal(selected.frontend, "cli");
    assert.equal(selected.fallback?.from, frontend);
  }
  assert.equal(s.json<{ frontend: string }>(["set", slug, "frontend", "default"]).frontend, "");
  assert.equal(parse<Selected>(await open()).frontend, "root-cli");
  assert.equal(s.json<{ frontend: string }>(["set", slug, "frontend", frontend]).frontend, frontend, "setting a configured endpoint does not probe it");
  assert.equal(s.json<{ frontend: string }>(["set", slug, "frontend", ""]).frontend, "");
  assert.equal(parse<Selected>(await lookedUp("attach")).frontend, "root-cli");
});

async function reporterFixture(context: TestContext) {
  const s = fixture(context), host = await mockHerdr(context, s);
  s.tp(["new", slug]);
  register(s, frontend, { socket: host.socket });
  const launchId = randomUUID(), project = Project.open(s.root, slug);
  const run = project.path(".state", "runs", launchId);
  for (const dir of ["queue", "sent"]) mkdirSync(join(run, dir), { recursive: true });
  writeJson(join(run, "launch.json"), { id: launchId, executor: "run", binding: { coordinator: slug }, cwd: project.dir });
  const coordinator = project.path(".state", "coordinator.json");
  writeJson(coordinator, { launch: { id: launchId, ui: "run", confirmed: true } });
  const state = (value: string, fields = {}) => writeJson(join(run, "runtime.json"), { state: value, ...fields });
  const held = Promise.withResolvers<void>();
  const lock = withLifecycleLock({ root: run }, () => held.promise, ".agent.lock");
  context.after(() => { held.resolve(); return lock; });
  const attach = () => s.background(["coordinator", "attach", slug, "--frontend", frontend, "--json"]).then(parse<Attached>);
  const mutations = () => host.calls.filter(({ method, params }) => /^pane\.(?:report_|release_)/.test(method) && !params.tokens);
  const startView = (pane: { pane_id: string; env?: Record<string, string> }) => terminalProcess(
    context, process.execPath, [join(base, "herdr-plugin", "index.ts"), "view"],
    { ...s.env, ...pane.env, HERDR_SOCKET_PATH: host.socket, HERDR_PANE_ID: pane.pane_id },
  );
  return { host, run, coordinator, state, attach, mutations, startView };
}

test("Herdr agent metadata bounds Unicode presentation and token keys and values", () => {
  const metadata = agentMetadata("slug", "w1:p1", {
    id: "t-0001", status: "open", group: "working", title: "Patch\r\n\x1b[1m\u2066" + "🙂".repeat(100),
    progress: { percent: 40, activity: "\u202eWriting\n" + "🙂".repeat(100), at: "" },
  }, "working");
  assert.equal([...metadata.display_agent].length, 80);
  assert.match(metadata.display_agent, /^t-0001 · Patch 🙂/);
  assert.doesNotMatch(metadata.display_agent, /[\p{Cc}\p{Cf}\p{Cs}]/u);
  assert.equal(metadata.tokens.tp_group, "slug!1!4!t-0001");
  assert.match(metadata.tokens.tp_sub!, /^~40% · Writing 🙂/);
  assert.equal([...metadata.tokens.tp_sub!].length, 80);
  const head = agentMetadata("slug", "w1:p9", "My\u200b\x1b[1m " + "🙂".repeat(100), "idle");
  assert.equal([...head.display_agent].length, 80);
  assert.equal(head.display_agent, "My " + "🙂".repeat(76) + HEAD_MARK);
  assert.deepEqual(head.tokens, { tp_project: "slug", tp_owner: "coordinator", tp_rank: "0", tp_group: "slug!0!w1:p9", tp_sub: null });
});

test("Herdr sidebar cards sort by project and urgency, with concise review and progress lines", () => {
  const thread = (id: string, group: BoardGroup, state: LiveState["state"], pr?: string) =>
    agentMetadata("alpha", "w1:p3", { id, status: "open", title: id, group, pr }, state);
  const blocked = thread("t-0007", "waiting-on-you", "blocked");
  const review = thread("t-0004", "ready-for-review", "idle", "https://github.com/org/repo/pull/19");
  const landing = thread("t-0002", "landing", "idle", "https://github.com/org/repo/pull/20");
  const working = thread("t-0003", "working", "working");
  const idle = thread("t-0001", "idle", "idle");
  const head = agentMetadata("alpha", "w1:p9", "Alpha", "idle"), next = agentMetadata("alpha-beta", "w2:p1", "Other project", "working");
  const order = [head, blocked, review, landing, working, idle, next].map(({ tokens }) => tokens.tp_group);
  assert.deepEqual([...order].sort(), order);
  assert.deepEqual([blocked, review, landing, working, idle].map(({ tokens }) => tokens.tp_sub), [
    "needs you · blocked", "review · PR #19", "landing · PR #20", null, null,
  ]);
  assert.equal(thread("t-0008", "ready-for-review", "idle").tokens.tp_sub, "review · report");
});

test("Herdr publishes the project sort and renews and clears thread tokens while the binding is live", async (context) => {
  const { s, host, start } = await setup(context);
  const thread = start("sidebar", ["--title", "Sidebar\nthread"]);
  const progressFile = join(thread.thread_dir, "progress.json");
  await eventually(() => existsSync(progressFile) && snapshot(s, thread.id).state === "idle");
  rmSync(progressFile);
  const { view } = await attach(s, thread.id);
  assert.deepEqual(host.calls.find(({ method }) => method === "agent.view.set")?.params, {
    source: "tp", label: "projects", sort: [{ field: { token: "tp_group" }, order: "asc" }, { field: { token: "tp_rank" }, order: "asc" }],
  });
  const ctrl = new AbortController();
  let at = 0;
  const done = reportHerdrView(view.target, view.viewId, host.socket, view.locator.pane, ctrl.signal, () => at);
  context.after(() => { ctrl.abort(); return done; });
  const tokens = () => host.paneTokens.get(view.locator.terminal);
  const writes = () => host.calls.filter(({ method, params }) => method === "pane.report_metadata" && params.tokens);
  await eventually(() => tokens()?.tp_rank === "5");
  assert.deepEqual(tokens(), { tp_project: slug, tp_owner: thread.id, tp_group: `${slug}!1!5!${thread.id}`, tp_rank: "5" });
  assert.equal((await getAgent(hostAt(host.socket), view.locator.pane))?.displayAgent, `${thread.id} · Sidebar thread`);
  assert.equal(writes()[0].params.ttl_ms, 300_000);
  assert.equal(writes()[0].params.tokens.tp_sub, null);
  at += 100_001;
  await eventually(() => writes().length === 2);
  assert.deepEqual(writes()[1].params.tokens, writes()[0].params.tokens);

  const record = join(s.root, slug, "threads", `${thread.id}.json`);
  writeJson(record, { ...thread, title: "Renamed", report_hash: "pending", pr: "https://github.com/org/repo/pull/42", pr_state: "OPEN" });
  await eventually(() => tokens()?.tp_sub === "review · PR #42");
  assert.equal(tokens()?.tp_group, `${slug}!1!2!${thread.id}`);
  assert.equal((await getAgent(hostAt(host.socket), view.locator.pane))?.displayAgent, `${thread.id} · Renamed`);
  writeJson(record, thread);
  await eventually(() => tokens()?.tp_rank === "5");
  assert.equal(tokens()?.tp_sub, undefined);
  ctrl.abort();
  await done;
  assert.deepEqual(tokens(), {});

  host.beforeRequest = ({ method }) => method === "agent.view.set" ? "reject" : undefined;
  assert.equal((await attach(s, thread.id)).view.reused, true);
});

test("Herdr reports a committed binding from starting through blocked and idle, then releases it", async (context) => {
  const { host, run, state, attach, mutations, startView } = await reporterFixture(context);
  const creating = host.create;
  const child = Promise.withResolvers<ReturnType<typeof startView>>();
  host.create = async (pane) => {
    // Herdr can start the view before returning the create receipt.
    const tui = startView(pane);
    await eventually(() => tui.output().includes("starting"));
    await sleep(350);
    child.resolve(tui);
    assert.deepEqual(mutations(), []);
    return creating(pane);
  };
  const { view } = await attach();
  const tui = await child.promise;
  const pane = host.panes.get(view.locator.pane)!;
  const current = (state: string) => eventually(() => host.agents.get(pane.terminal_id)?.state === state);
  await current("unknown");
  const [metadata] = mutations();
  const { seq: _seq, ...params } = metadata.params;
  const source = "tp:" + view.viewId;
  assert.equal(metadata.method, "pane.report_metadata");
  assert.deepEqual(params, {
    pane_id: pane.pane_id, source: "tp:ui", applies_to_source: source, agent: "tp", display_agent: "Herdr Case" + HEAD_MARK,
    state_labels: { blocked: "待回应" },
  });
  assert.ok(host.calls.some(({ method }) => method === "agent.get"));

  queuePrompt(run, "Private prompt", "test-queue");
  state("idle");
  await current("working");
  const [queued] = promptFiles(join(run, "queue"));
  assert.ok(beginDelivery(run, queued));
  await sleep(420);
  assert.equal(host.agents.get(pane.terminal_id)?.state, "working");
  assert.deepEqual(mutations().slice(1).map(({ params }) => params.state), ["unknown", "working"]);
  state("working", { turn: "turn" });
  acceptDelivery(run, queued);
  const approval = openInteraction(run, { method: "session/request_permission", params: { toolCall: { title: "Private tool body" } } });
  state("blocked", { turn: "turn" });
  const message = (value: string) => eventually(() => mutations().at(-1)?.params.message === value);
  await message("1 approval pending");
  const question = openInteraction(run, { method: "elicitation/create", params: { mode: "form", message: "Private question body" } });
  await message("2 requests pending");
  decide(run, approval, { option: "allow" });
  await message("1 question pending");
  decide(run, question, { action: "accept" });
  await current("working");
  assert.equal(readJson<{ state: string }>(join(run, "runtime.json"))?.state, "blocked");
  state("idle");
  await current("idle");
  await sleep(950);
  assert.equal(mutations().filter(({ method }) => method === "pane.report_metadata").length, 1);
  assert.deepEqual(host.paneTokens.get(pane.terminal_id), {
    tp_project: slug, tp_owner: "coordinator", tp_group: `${slug}!0!${pane.pane_id}`, tp_rank: "0",
  });
  tui.send("/quit");
  assert.deepEqual(await tui.closed, [0, null]);
  assert.deepEqual(await agents(hostAt(host.socket)), []);
  assert.deepEqual(host.paneTokens.get(pane.terminal_id), {});
  const statusReports = mutations().slice(1);
  assert.deepEqual(statusReports.map(({ params }) => params.state), ["unknown", "working", "blocked", "blocked", "blocked", "working", "idle", undefined]);
  assert.equal(statusReports.at(-1)?.method, "pane.release_agent");
  assert.ok(statusReports.every(({ params }) => params.source === source && params.agent === "tp"));
  assert.doesNotMatch(JSON.stringify(mutations()), /Private|notification\.show/);
  const sequences = host.calls.filter(({ method }) => /^pane\.(?:report_|release_)/.test(method)).map(({ params }) => params.seq);
  assert.ok(sequences.every((seq, i) => Number.isSafeInteger(seq) && seq > (sequences[i - 1] ?? 0)));
  assert.ok(!host.calls.some(({ method }) => method === "notification.show"));

  const future = Date.now() + 60_000;
  const checkpoint = mutations().length;
  writeJson(sequenceFile(view), { bindingId: view.viewId, seq: future });
  const restarted = startView(pane);
  await current("idle");
  restarted.send("/quit");
  assert.deepEqual(await restarted.closed, [0, null]);
  const replay = mutations().slice(checkpoint);
  assert.deepEqual(replay.map(({ method }) => method), ["pane.report_metadata", "pane.report_agent", "pane.release_agent"]);
  assert.deepEqual(replay.slice(0, 2).map(({ params }) => params.seq), [future + 1, future + 2]);
  assert.ok(replay[2].params.seq >= future + 4, "the resumed reporter sequences its token clear before release");
});

test("Herdr follows a moved terminal and continues reporting when another source changes its display name", async (context) => {
  for (const crossWorkspace of [false, true]) await context.test(crossWorkspace ? "another workspace" : "another tab", async (context) => {
    const { host, run, attach, state, mutations, startView } = await reporterFixture(context);
    state("working", { turn: "turn" });
    const { view } = await attach();
    const before = host.panes.get(view.locator.pane)!;
    const tui = startView(before);
    const current = (state: string) => eventually(() => host.agents.get(before.terminal_id)?.state === state);
    await current("working");
    const connected = hostAt(host.socket);
    const workspace = crossWorkspace ? host.userWorkspace(before.cwd, "Destination").workspace_id : before.workspace_id;
    const { tab, root_pane: rootPane } = await connected.request("tab.create", { workspace_id: workspace, cwd: before.cwd });
    const unrelated = paneAddress(rootPane);
    const result = await connected.request("pane.move", {
      pane_id: before.pane_id, destination: { type: "tab", tab_id: record(tab).tab_id, split: "right" },
    });
    const moved = paneAddress(record(result.move_result).pane);
    assert.equal(moved.terminal, before.terminal_id);
    assert.notEqual(moved.tab, before.tab_id);
    assert.equal(moved.workspace, workspace);
    assert.equal(moved.pane === before.pane_id, !crossWorkspace);
    await connected.request("pane.report_metadata", {
      pane_id: moved.pane, source: "fixture:ui", display_agent: "Renamed in Herdr", seq: 1,
    });
    const start = host.calls.length;
    const approval = openInteraction(run, { method: "session/request_permission", params: {} });
    state("blocked", { turn: "turn" });
    await current("blocked");
    assert.equal((await getAgent(connected, moved.pane))?.displayAgent, "Renamed in Herdr");
    if (crossWorkspace) {
      assert.ok(host.calls.slice(start).some(({ method }) => method === "pane.list"));
      assert.ok(host.calls.slice(start).some(({ method, params }) => method === "agent.get" && params.target === moved.pane));
    }

    const attached = (await attach()).view;
    assert.equal(attached.reused, true);
    assert.equal(attached.viewId, view.viewId);
    assert.equal(attached.locator.pane, moved.pane);
    decide(run, approval, { option: "allow" });
    state("idle");
    await current("idle");
    tui.send("/quit");
    assert.deepEqual(await tui.closed, [0, null]);
    assert.deepEqual(await agents(connected), []);
    const reports = mutations().filter(({ method }) => method === "pane.report_agent" || method === "pane.release_agent");
    assert.equal(reports[0].params.state, "working");
    assert.ok(reports.some(({ params }) => params.state === "blocked" && params.pane_id === moved.pane));
    assert.equal(reports.at(-2)?.params.state, "idle");
    assert.equal(reports.at(-1)?.method, "pane.release_agent");
    assert.ok(reports.slice(1).every(({ params }) => params.pane_id === moved.pane && params.source === `tp:${view.viewId}`));
    assert.ok(!mutations().some(({ params }) => params.pane_id === unrelated.pane));
    assert.equal(host.panes.get(unrelated.pane)?.terminal_id, unrelated.terminal);
  });
});

test("Herdr retries a release after the runner ends and verifies the pane again", async (context) => {
  const { host, state, attach, mutations, startView } = await reporterFixture(context);
  state("working", { turn: "turn" });
  const { view } = await attach();
  const pane = host.panes.get(view.locator.pane)!;
  const tui = startView(pane);
  await eventually(() => host.agents.get(pane.terminal_id)?.state === "working");
  let attempts = 0;
  host.beforeRequest = ({ method }) => {
    if (method === "pane.release_agent" && ++attempts === 1) return "reject";
  };
  state("exited", { ended: true });
  await eventually(() => !host.agents.has(pane.terminal_id));
  assert.equal(attempts, 2);
  const first = host.calls.findIndex(({ method }) => method === "pane.release_agent");
  const second = host.calls.findLastIndex(({ method }) => method === "pane.release_agent");
  assert.ok(host.calls.slice(first + 1, second).some(({ method, params }) => method === "pane.get" && params.pane_id === pane.pane_id));
  assert.ok(host.calls[second].params.seq > host.calls[first].params.seq);
  assert.deepEqual(mutations().filter(({ method }) => method === "pane.report_agent").map(({ params }) => params.state), ["working"]);
  tui.send("/quit");
  assert.deepEqual(await tui.closed, [0, null]);
});

test("Herdr rechecks a temporarily covered blocked label and resumes without writing while ownership is unclear", async (context) => {
  const { host, state, attach, mutations, startView } = await reporterFixture(context);
  state("idle");
  const { view } = await attach();
  const pane = host.panes.get(view.locator.pane)!;
  const tui = startView(pane);
  const connected = hostAt(host.socket);
  await eventually(() => host.agents.get(pane.terminal_id)?.state === "idle");
  await connected.request("pane.report_metadata", {
    pane_id: pane.pane_id, source: "fixture:labels", state_labels: { blocked: "Needs you" }, seq: 1,
  });
  const readStart = host.calls.length, writeStart = mutations().length;
  const reads = () => host.calls.slice(readStart).filter(({ method }) => method === "pane.get").length;
  state("working", { turn: "next" });
  await eventually(() => reads() >= 2);
  assert.equal(host.agents.get(pane.terminal_id)?.state, "idle");
  assert.deepEqual(mutations().slice(writeStart), []);
  await connected.request("pane.report_metadata", { pane_id: pane.pane_id, source: "fixture:labels", state_labels: {}, seq: 2 });
  await eventually(() => host.agents.get(pane.terminal_id)?.state === "working");
  assert.deepEqual(mutations().slice(writeStart).map(({ method }) => method), ["pane.report_metadata", "pane.report_agent"]);
  tui.send("/quit");
  assert.deepEqual(await tui.closed, [0, null]);
  assert.equal(mutations().at(-1)?.method, "pane.release_agent");
});

test("Herdr rechecks covered ownership before releasing an ended runner", async (context) => {
  for (const restore of [true, false]) await context.test(restore ? "restored label" : "view exits first", async (context) => {
    const { host, state, attach, mutations, startView } = await reporterFixture(context);
    state("working");
    const { view } = await attach();
    const pane = host.panes.get(view.locator.pane)!;
    const tui = startView(pane);
    const connected = hostAt(host.socket);
    await eventually(() => host.agents.get(pane.terminal_id)?.state === "working");
    await connected.request("pane.report_metadata", {
      pane_id: pane.pane_id, source: "fixture:labels", state_labels: { blocked: "Needs you" }, seq: 1,
    });
    state("exited", { ended: true });
    const start = host.calls.length;
    const releases = () => mutations().filter(({ method }) => method === "pane.release_agent");
    await eventually(() => host.calls.slice(start).filter(({ method }) => method === "pane.get").length >= 2, 4_000);
    assert.equal(releases().length, 0);
    assert.equal(host.agents.get(pane.terminal_id)?.state, "working");
    if (restore) {
      await connected.request("pane.report_metadata", {
        pane_id: pane.pane_id, source: "fixture:labels", state_labels: {}, seq: 2,
      });
      await eventually(() => !host.agents.has(pane.terminal_id));
    }
    tui.send("/quit");
    assert.deepEqual(await tui.closed, [0, null]);
    assert.equal(releases().length, restore ? 1 : 0);
  });
});

test("Herdr tries a failed release once on view exit", async (context) => {
  const { host, state, attach, mutations, startView } = await reporterFixture(context);
  state("working");
  const { view } = await attach();
  const pane = host.panes.get(view.locator.pane)!;
  const tui = startView(pane);
  await eventually(() => host.agents.get(pane.terminal_id)?.state === "working");
  host.beforeRequest = ({ method }) => { if (method === "pane.release_agent") return "reject"; };
  tui.send("/quit");
  assert.deepEqual(await tui.closed, [0, null]);
  assert.equal(mutations().filter(({ method }) => method === "pane.release_agent").length, 1);
});

test("Herdr diagnoses an unreadable sequence for the same binding and starts fresh on reattach", async (context) => {
  for (const legacy of [true, false]) await context.test(legacy ? "legacy checkpoint" : "binding checkpoint", async (context) => {
    const { host, state, attach, mutations, startView } = await reporterFixture(context);
    state("working");
    const first = (await attach()).view;
    const oldPane = host.panes.get(first.locator.pane)!;
    let file = sequenceFile(first);
    if (legacy) {
      file = join(dirname(viewFile(first)), "agent-seq.json");
      const { agentSequence: _agentSequence, ...binding } = readJson<Record<string, unknown>>(viewFile(first))!;
      writeJson(viewFile(first), binding);
    }
    const damaged = legacy ? '{"bindingId":' : "";
    writeFileSync(file, damaged);
    const tui = startView(oldPane);
    const diagnostic = join(dirname(file), "agent-report-error.json");
    await eventually(() => existsSync(diagnostic));
    const error = readJson<{ bindingId: string; message: string }>(diagnostic)!;
    assert.equal(error.bindingId, first.viewId);
    assert.match(error.message, /Cannot recover the Herdr agent sequence.*invalid JSON/);
    assert.ok(error.message.includes(file));
    tui.send("/cursor");
    await eventually(() => tui.output().includes("Cursor "));
    assert.deepEqual(mutations(), []);
    tui.send("/quit");
    assert.deepEqual(await tui.closed, [0, null]);

    host.panes.delete(oldPane.pane_id);
    const next = (await attach()).view;
    assert.notEqual(next.viewId, first.viewId);
    const start = Date.now();
    const newView = startView(host.panes.get(next.locator.pane)!);
    await eventually(() => host.agents.get(next.locator.terminal)?.state === "working");
    assert.ok(mutations()[0].params.seq >= start);
    assert.equal(readFileSync(file, "utf8"), damaged);
    newView.send("/quit");
    assert.deepEqual(await newView.closed, [0, null]);
  });
});

test("Herdr reporting recovers lost receipts, RPC rejection, timeout and disconnection while the view remains usable", async (context) => {
  const { host, run, attach, state, mutations, startView } = await reporterFixture(context);
  const { view } = await attach();
  const pane = host.panes.get(view.locator.pane)!;
  let attempts = 0;
  host.beforeRequest = ({ method }) => {
    if (method === "pane.report_agent") {
      attempts++;
      if (attempts === 1) return "loseReceipt";
      if (attempts === 2) return "reject";
      if (attempts === 3) return "stall";
    }
  };
  const tui = startView(pane);
  await eventually(() => host.agents.get(pane.terminal_id)?.state === "unknown");
  const disconnected = host.calls.length;
  host.online = false;
  state("working", { turn: "turn" });
  await eventually(() => host.calls.slice(disconnected).some(({ method }) => method === "pane.get"));
  tui.send("/cursor");
  await eventually(() => tui.output().includes("Cursor "));
  host.online = true;
  await eventually(() => attempts === 3);
  const check = host.calls.length;
  const id = openInteraction(run, { method: "session/request_permission", params: {} });
  state("blocked", { turn: "turn" });
  await eventually(() => tui.output().includes(id));
  decide(run, id, { option: "allow" });
  state("idle");
  await eventually(() => host.agents.get(pane.terminal_id)?.state === "idle");
  assert.ok(host.calls.slice(check).some(({ method }) => method === "agent.get"));
  assert.deepEqual(mutations().filter(({ method }) => method === "pane.report_agent").map(({ params }) => params.state),
    ["unknown", "working", "working", "idle"]);
  tui.send("/quit");
  assert.deepEqual(await tui.closed, [0, null]);
  assert.equal(mutations().at(-1)?.method, "pane.release_agent");
});

test("Herdr does not turn runner exit or a replaced launch into a completion", async (context) => {
  for (const end of ["error", "exited", "replaced"] as const) await context.test(end, { timeout: 15_000 }, async (context) => {
    const { host, coordinator, attach, state, mutations } = await reporterFixture(context);
    state("working", { turn: "turn" });
    const { view } = await attach();
    const ctrl = new AbortController();
    const done = reportHerdrView(view.target, view.viewId, host.socket, view.locator.pane, ctrl.signal);
    context.after(() => { ctrl.abort(); return done; });
    await eventually(() => host.agents.get(view.locator.terminal)?.state === "working");
    if (end === "replaced") writeJson(coordinator, { launch: { id: randomUUID(), ui: "run" } });
    else state(end, { ended: true });
    await eventually(() => mutations().at(-1)?.method === "pane.release_agent");
    await done;
    assert.deepEqual(mutations().filter(({ method }) => method === "pane.report_agent").map(({ params }) => params.state), ["working"]);
    assert.deepEqual(await agents(hostAt(host.socket)), []);
  });
});

test("Herdr stops writing on identity conflicts and never releases another integration", async (context) => {
  for (const change of ["foreign claim", "different source", "different terminal", "different binding", "different socket", "release conflict"] as const) {
    await context.test(change, { timeout: 15_000 }, async (context) => {
      const { host, attach, state, mutations } = await reporterFixture(context);
      const { view } = await attach();
      const pane = host.panes.get(view.locator.pane)!;
      const ctrl = new AbortController();
      const foreign = { source: "another:integration", name: change === "release conflict" ? "other" : "tp", state: "blocked" };
      if (change === "foreign claim") host.agents.set(pane.terminal_id, foreign);
      const done = reportHerdrView(view.target, view.viewId, host.socket, view.locator.pane, ctrl.signal);
      context.after(() => { ctrl.abort(); return done; });
      let retained = foreign;
      if (change !== "foreign claim") {
        const original = await eventually(() => host.agents.get(pane.terminal_id));
        const metadata = host.metadata.get(pane.terminal_id)!;
        if (change === "different terminal") pane.terminal_id = "term_9";
        if (change === "different binding") {
          const file = recordPath({ root: view.target.root }, view.target.launchId, view.endpointKey);
          writeJson(file, { ...readJson<object>(file), bindingId: randomUUID() });
        }
        if (change === "different socket") {
          await host.stop();
          await host.start();
          const replacement = host.unrelated(pane.cwd);
          Object.assign(replacement, pane);
        }
        retained = change === "different source" || change === "release conflict" ? foreign : original;
        host.agents.set(pane.terminal_id, retained);
        host.metadata.set(pane.terminal_id, metadata);
        if (change === "release conflict") ctrl.abort();
        else state("working");
      }
      await done;
      assert.deepEqual(host.agents.get(pane.terminal_id), retained);
      assert.deepEqual(mutations().map(({ method }) => method), change === "foreign claim" ? [] : ["pane.report_metadata", "pane.report_agent"]);
    });
  }
});

test("Herdr settings validate offline, and the probe reports only the operations of the selected 0.9.5 server", async (context) => {
  const s = fixture(context), host = await mockHerdr(context, s);
  for (const settings of [
    { path: "/bin/sh" }, { command: "/bin/sh" }, { exec: "/bin/sh" }, { token: "secret" }, { unknown: true },
    { socket: "herdr.sock" }, { socket: "ssh://user:pass@localhost" }, { socket: "/tmp/user@socket" },
    { socket: "/tmp/herdr.sock?auth=secret" }, { socket: "/tmp/herdr.sock\n" }, { socket: "/tmp/\0herdr.sock" },
    { session: "--version" }, { session: "name\n" }, { session: "user:password" }, { workspace: "/bin/sh" }, { workspace: false },
    { workspace_mode: "auto" }, { workspace_mode: "PROJECT" }, { workspace_mode: false }, { workspace_mode: null },
    { workspace: "w2", workspace_mode: "project" },
  ]) {
    assert.throws(() => herdrDescriptor.settings(settings), /Herdr/);
    assert.match(s.fail(["frontend", "add", "bad", "--adapter", "herdr", "--settings", JSON.stringify(settings)]).stderr, /Herdr/);
  }
  assert.throws(() => herdrDescriptor.settings({ workspace: "w1", workspace_mode: "project" }), /workspace cannot be combined.*"project"/);
  for (const settings of [{}, { workspace: "w2", session: "fixture" }, { workspace_mode: "project" }, { workspace_mode: "shared", workspace: "w2" }]) {
    assert.deepEqual(herdrDescriptor.settings(settings), settings);
  }
  register(s, frontend, { socket: host.socket, workspace: "w2" });
  assert.equal(host.connections, 0);
  assert.equal(existsSync(host.cliLog), false);
  const listing = async () => (await s.background(["frontend", "list", "--json"]).then(parse<FrontendListing[]>)).find(({ id }) => id === frontend)!;
  const full = await listing();
  assert.equal(full.available, true);
  assert.equal(full.version, "0.9.5");
  assert.deepEqual([...full.operations].sort(), [...herdrDescriptor.operations].sort());
  host.inventory = false;
  assert.deepEqual((await listing()).operations, ["install-plugin", "dashboard"]);
  host.inventory = true;
  host.pluginManagement = false;
  assert.deepEqual((await listing()).operations, ["list-views", "focus", "close-view"]);
  host.pluginManagement = true;
  host.version = "0.9.4";
  assert.match((await listing()).reason ?? "", /0\.9\.5 server/);
  host.version = "0.9.5";
  await host.stop();
  assert.match((await listing()).reason ?? "", /not reachable/);
});

test("four aliased attaches create one Herdr pane and two threads sharing cwd retain independent bindings", async (context) => {
  const { s, host, start } = await setup(context, { workspace: "w2" });
  const link = join(s.temp, "alias.sock");
  symlinkSync(host.socket, link);
  register(s, "socket-alias", { socket: join(s.temp, ".", "alias.sock"), workspace: "w2" });
  register(s, "session-alias", { session: "fixture", workspace: "w2" });
  const a = start("a", ["--kind", "checkout"]), b = start("b", ["--kind", "checkout"]);
  assert.equal(a.cwd, b.cwd);
  assert.deepEqual(host.calls, []);
  const results = await Promise.all([frontend, "session-alias", "socket-alias", frontend].map((id) => attach(s, a.id, id)));
  const [first] = results.map(({ view }) => view);
  assert.equal(results.filter(({ view }) => !view.reused).length, 1);
  assert.deepEqual([...new Set(results.map(({ view }) => view.endpointKey))], [first.endpointKey]);
  assert.deepEqual([...new Set(results.map(({ view }) => view.viewId))], [first.viewId]);
  assert.equal(host.calls.filter(({ method }) => method === "plugin.pane.open").length, 1);
  const second = (await attach(s, b.id)).view;
  assert.notEqual(first.viewId, second.viewId);
  assert.notEqual(first.locator.pane, second.locator.pane);
  assert.equal(second.endpointKey, first.endpointKey);
  for (const view of [first, second]) {
    const pane = host.panes.get(view.locator.pane)!;
    const file = recordPath(s, view.target.launchId, view.endpointKey);
    assert.deepEqual(viewInvocation(pane.env!).args.slice(1), ["--root", s.root, "view", "tui", slug,
      view.target.owner.kind === "thread" && view.target.owner.id, "--launch-id", view.target.launchId, "--herdr-binding", view.viewId]);
    assert.equal(pane.workspace_id, "w2");
    assert.equal(pane.cwd, a.cwd);
    assert.equal(readJson<{ bindingId: string }>(file)?.bindingId, view.viewId);
  }
  const list = await s.background(["view", "list", slug, "--frontend", "socket-alias", "--json"]).then(parse<ViewRef[]>);
  assert.deepEqual(list.map(({ viewId }) => viewId), [first.viewId, second.viewId]);
  assert.equal((await closedView(s, a.id))[0].viewId, first.viewId);
  assert.deepEqual([...host.panes.keys()], [second.locator.pane]);
  const connection = hostAt(host.socket);
  assert.equal(await workspaceProject(s.root, connection, "w2"), slug);
  host.panes.get(second.locator.pane)!.terminal_title = "Unverified title";
  assert.equal(await workspaceProject(s.root, connection, "w2"), undefined);
});

test("project mode puts the coordinator and scratch tabs at home and gives Git threads their own working directories", async (context) => {
  const { s, host, start } = await setup(context, { workspace_mode: "project" });
  s.tp(["set", slug, "name", "Project\x1b[31m name\x1b[0m"]);
  const worktree = start("worktree"), checkout = start("checkout", ["--kind", "checkout"]);
  const tab = s.json<ThreadRecord>(["thread", "start", slug, "--kind", "tab", "--title", "Scratch", "--task-file", "-", "--frontend", "cli"], { input: "Test" });
  const { view: coordinator } = parse<Attached>(await s.background(["open", slug, "--frontend", frontend, "--coordinator-only", "--no-ticker", "--json"]));
  const [{ view: treeView }, { view: checkoutView }, { view: tabView }] = await Promise.all([worktree, checkout, tab].map(({ id }) => attach(s, id)));
  const home = coordinator.locator.workspace;
  assert.equal(tabView.locator.workspace, home);
  assert.notEqual(tabView.locator.tab, coordinator.locator.tab);
  assert.equal(new Set([home, treeView.locator.workspace, checkoutView.locator.workspace]).size, 3);

  const connection = hostAt(host.socket), projectDir = realpathSync(join(s.root, slug));
  const placements = [
    { owner: "coordinator", cwd: projectDir, label: `Project name [${slug}]\u2800`, view: coordinator },
    { owner: worktree.id, cwd: realpathSync(worktree.cwd), label: `${worktree.id} · ${worktree.title}`, view: treeView },
    { owner: checkout.id, cwd: realpathSync(checkout.cwd), label: `${checkout.id} · ${checkout.title}`, view: checkoutView },
  ];
  for (const { owner, cwd, label, view } of placements) {
    const id = view.locator.workspace;
    const mapping = readJson<Record<string, unknown>>(workspaceFile(s, host.socket, slug, owner))!;
    assert.deepEqual([mapping.version, mapping.state, mapping.owner, mapping.socketPath, mapping.server, mapping.expectedDir, mapping.workspaceId],
      [1, "attached", owner, host.socket, connection.instance, cwd, id]);
    assert.equal(host.workspaces.get(id)?.label, label);
    assert.equal(host.panes.get(view.locator.pane)?.cwd, cwd);
    assert.deepEqual(host.workspaces.get(id)?.tokens, {
      tp_project: slug, tp_root: sha256(realpathSync(s.root)), tp_ref: mapping.nonce,
      ...(owner !== "coordinator" && { tp_owner: owner }),
    });
    const initial = [...host.panes.values()].filter((pane) => pane.workspace_id === id && pane.env === undefined);
    assert.deepEqual(initial.map(({ cwd }) => cwd), owner === "coordinator" ? [projectDir] : []);
    assert.equal(await workspaceProject(s.root, connection, id), slug);
    assert.equal(await focusedProject(s.root, host.socket, { TP_HERDR_TRIGGER_WORKSPACE: id }), slug);
  }
  assert.equal(host.panes.get(tabView.locator.pane)?.cwd, realpathSync(tab.cwd));
  assert.deepEqual([...host.workspaces.keys()], placements.map(({ view }) => view.locator.workspace));
  const creates = host.calls.filter(({ method }) => method === "workspace.create");
  assert.equal(creates.length, 3);
  assert.ok(creates.every(({ params }) => params.focus === false));
  assert.equal(host.calls.filter(({ method }) => method === "pane.close").length, 2);
  assert.equal((await closedView(s, worktree.id))[0].viewId, treeView.viewId);
  assert.equal(host.workspaces.has(treeView.locator.workspace), false);
  assert.equal(existsSync(workspaceFile(s, host.socket, slug, worktree.id)), false);
  assert.ok(host.workspaces.has(home));
});

test("project blocks use the minimum number of workspace moves and recover after a rejected or stale move", async (context) => {
  const { s, host, start } = await setup(context, { workspace_mode: "project" });
  const beta = "zeta", source = s.repo("other");
  s.tp(["new", beta, "--repo", source]);
  const connection = hostAt(host.socket);
  const zetaHome = await projectWorkspace(Project.open(s.root, beta), connection);
  const zetaThread = s.json<ThreadRecord>([...startArgs(beta, source, "zeta"), "--kind", "checkout"], { input: "Fixture task." });
  const userA = host.userWorkspace(s.temp, "User A").workspace_id;
  const { view: zetaView } = await attach(s, zetaThread.id, frontend, beta);
  const userB = host.userWorkspace(s.temp, "User B").workspace_id;
  const a = start("first"), b = start("second", ["--kind", "checkout"]);
  const { view: later } = await attach(s, b.id);
  const ownHome = await projectWorkspace(Project.open(s.root, slug), connection);
  const { view: earlier } = await attach(s, a.id);
  const managed = [ownHome, earlier.locator.workspace, later.locator.workspace, zetaHome, zetaView.locator.workspace];
  const wanted = [...managed, userA, userB];
  assert.deepEqual([...host.workspaces.keys()], wanted);

  const order = (ids: string[]) => {
    const entries = ids.map((id) => host.workspaces.get(id)!);
    host.workspaces.clear();
    for (const entry of entries) host.workspaces.set(entry.workspace_id, entry);
  };
  const moves = () => host.calls.filter(({ method }) => method === "workspace.move").map(({ params }) => [params.workspace_id, params.insert_index]);
  const disordered = [userA, ...managed, userB];
  order(disordered);
  host.calls.length = 0;
  host.beforeRequest = ({ method }) => method === "workspace.move" ? "reject" : undefined;
  assert.equal((await attach(s, a.id)).view.reused, true);
  assert.deepEqual([...host.workspaces.keys()], disordered);
  assert.deepEqual(moves(), [[userA, 6]]);

  let added: string | undefined;
  host.beforeRequest = ({ method }) => {
    if (method === "workspace.move" && !added) added = host.userWorkspace(s.temp, "Concurrent Space").workspace_id;
  };
  order([userA, managed[2], managed[0], managed[1], ...managed.slice(3), userB]);
  host.calls.length = 0;
  assert.equal((await attach(s, b.id)).view.reused, true);
  assert.equal(moves().length, 1, "a changed inventory ends the current sort");
  host.beforeRequest = () => {};
  order([...disordered, added!]);
  host.calls.length = 0;
  assert.equal((await attach(s, a.id)).view.viewId, earlier.viewId);
  assert.deepEqual([...host.workspaces.keys()], [...wanted, added]);
  assert.deepEqual(moves(), [[userA, 6]]);
  host.calls.length = 0;
  await attach(s, a.id);
  assert.deepEqual(moves(), [], "an ordered sidebar requires no moves");
  assert.equal(await workspaceProject(s.root, connection, zetaView.locator.workspace), beta);
});

test("the initial shell stays open for foreground and background jobs, and can be reclaimed once idle", async (context) => {
  const { s, host, start } = await setup(context, { workspace_mode: "project" });
  const create = host.createWorkspace;
  for (const job of ["foreground", "background"] as const) {
    let initial = "";
    host.createWorkspace = (entry, shell) => {
      initial = shell.pane_id;
      host.jobs.set(initial, job);
      return create(entry, shell);
    };
    const thread = start(job);
    const { view } = await attach(s, thread.id);
    const id = view.locator.workspace, file = workspaceFile(s, host.socket, slug, thread.id);
    assert.ok(host.panes.has(initial));
    assert.ok(!host.closed.includes(initial));
    assert.equal((await closedView(s, thread.id))[0].viewId, view.viewId);
    assert.ok(host.panes.has(initial));
    assert.ok(host.workspaces.has(id) && existsSync(file));
    host.jobs.delete(initial);
    assert.equal((await attach(s, thread.id)).view.locator.workspace, id);
    assert.ok(host.panes.has(initial), "reuse leaves an existing initial shell alone");
    host.beforeRequest = ({ method }) => method === "workspace.close" && job === "background" ? "loseReceipt" : undefined;
    await s.background(["thread", "resolve", slug, thread.id, "--json"]).then(parse);
    assert.ok(host.calls.some(({ method, params }) => method === "workspace.close" && params.workspace_id === id));
    assert.equal(host.workspaces.has(id), false);
    assert.equal(existsSync(file), false);
  }
});

test("a fresh initial shell gets startup grace and stays open if its pane changes during the wait", async (context) => {
  const { s, host, start } = await setup(context, { workspace_mode: "project" });
  const create = host.createWorkspace;
  let initial = "";
  host.createWorkspace = (entry, shell) => {
    initial = shell.pane_id;
    host.jobs.set(initial, "foreground");
    return create(entry, shell);
  };
  for (const changed of [false, true]) {
    const thread = start(`shell-startup-${changed}`);
    let reads = 0;
    host.beforeRequest = ({ method, params }) => {
      if (method === "pane.process_info" && params.pane_id === initial && ++reads === 3) {
        host.jobs.delete(initial);
        if (changed) host.panes.get(initial)!.revision = 1;
      }
    };
    await attach(s, thread.id);
    assert.ok(reads >= 3, "a busy initialization is checked again");
    assert.equal(host.panes.has(initial), changed);
    assert.equal(host.closed.includes(initial), !changed);
  }
});

test("resolve and GC revisit detached thread Spaces and keep extra panes intact", async (context) => {
  const { s, host, start } = await setup(context, { workspace_mode: "project" });
  const resolve = (id: string) => s.background(["thread", "resolve", slug, id, "--json"]).then(parse<ThreadRecord>);
  const gc = (preview: boolean) => s.background(["gc", slug, "--json", ...(preview ? ["--dry-run"] : [])])
    .then(parse<HerdrGcReport>);
  const connect = hostAt(host.socket);
  host.beforeRequest = ({ method }) => method === "pane.close" ? "reject" : undefined;
  const first = start("resolve-detached"), second = start("gc-detached");
  const firstView = (await attach(s, first.id)).view, secondView = (await attach(s, second.id)).view;
  const firstFile = workspaceFile(s, host.socket, slug, first.id), secondFile = workspaceFile(s, host.socket, slug, second.id);
  const firstSpace = firstView.locator.workspace, secondSpace = secondView.locator.workspace;
  const firstShell = readJson<{ rootPane: { pane: string } }>(firstFile)!.rootPane.pane;
  host.jobs.set(firstShell, "background");
  const extra = host.unrelated(second.cwd, `${secondSpace}:pabc`);
  await closedView(s, first.id);
  await closedView(s, second.id);
  assert.ok(!existsSync(viewFile(firstView)) && !existsSync(viewFile(secondView)));
  assert.ok(existsSync(firstFile) && existsSync(secondFile));

  host.jobs.delete(firstShell);
  assert.equal((await resolve(first.id)).status, "resolved");
  assert.ok(!host.workspaces.has(firstSpace) && !existsSync(firstFile));
  await resolve(second.id);
  const blocked = await gc(false);
  assert.equal(blocked.categories.herdr_workspaces.counts.blocked, 1);
  assert.ok(host.panes.has(extra.pane_id) && existsSync(secondFile));

  host.beforeRequest = () => {};
  await connect.request("pane.close", { pane_id: extra.pane_id });
  const before = host.calls.length;
  const preview = await gc(true);
  assert.deepEqual(preview.categories.herdr_workspaces.items, [{ path: secondFile, thread: second.id, status: "would-remove" }]);
  assert.ok(host.workspaces.has(secondSpace) && existsSync(secondFile));
  assert.ok(!host.calls.slice(before).some(({ method }) => method === "workspace.close"));
  assert.equal((await gc(false)).categories.herdr_workspaces.counts.removed, 1);
  assert.ok(!host.workspaces.has(secondSpace) && !existsSync(secondFile));
});

test("GC drops missing and replaced-server thread mappings without closing a reused Workspace ID", async (context) => {
  const { s, host, start } = await setup(context, { workspace_mode: "project" });
  const stale = async (name: string) => {
    host.beforeRequest = ({ method }) => method === "pane.close" ? "reject" : undefined;
    const thread = start(name);
    const { view } = await attach(s, thread.id);
    const id = view.locator.workspace, file = workspaceFile(s, host.socket, slug, thread.id);
    host.unrelated(thread.cwd, `${id}:pabc`);
    await closedView(s, thread.id);
    await s.background(["thread", "resolve", slug, thread.id]).then((result) => assert.equal(result.status, 0, result.stderr));
    assert.ok(existsSync(file));
    return { id, file };
  };
  const gc = () => s.background(["gc", slug, "--json"]).then(parse<HerdrGcReport>);
  const missing = await stale("missing-space");
  await hostAt(host.socket).request("workspace.close", { workspace_id: missing.id });
  assert.equal((await gc()).categories.herdr_workspaces.counts.removed, 1);
  assert.ok(!existsSync(missing.file));

  const replaced = await stale("replaced-server");
  await host.stop();
  await host.start();
  let user = host.userWorkspace(s.temp, "User space");
  while (user.workspace_id !== replaced.id) user = host.userWorkspace(s.temp, "User space");
  const before = host.calls.length;
  assert.equal((await gc()).categories.herdr_workspaces.counts.removed, 1);
  assert.ok(!existsSync(replaced.file));
  assert.equal(host.workspaces.get(user.workspace_id), user);
  assert.ok(!host.calls.slice(before).some(({ method }) => method === "workspace.close"));
});

test("an online reuse updates managed Home and thread names while preserving user labels", async (context) => {
  const { s, host, start } = await setup(context, { workspace_mode: "project" });
  const tab = start("home", ["--kind", "tab"]), thread = start("thread", ["--kind", "checkout"]);
  const { view: home } = await attach(s, tab.id), { view } = await attach(s, thread.id);
  const homeSpace = home.locator.workspace, threadSpace = view.locator.workspace;
  const record = join(s.root, slug, "threads", `${thread.id}.json`);
  const title = (value: string) => writeJson(record, { ...readJson<ThreadRecord>(record), title: value });
  const changes = host.calls.length;

  s.tp(["set", slug, "name", "New Home"]);
  title("New Title");
  assert.equal((await attach(s, tab.id)).view.reused, true);
  assert.equal((await attach(s, thread.id)).view.reused, true);
  assert.equal(host.workspaces.get(homeSpace)?.label, `New Home [${slug}]${HOME_MARK}`);
  assert.equal(host.workspaces.get(threadSpace)?.label, `${thread.id} · New Title`);
  assert.equal(readJson<{ defaultLabel: string }>(workspaceFile(s, host.socket, slug, thread.id))?.defaultLabel, `${thread.id} · New Title`);

  const connect = hostAt(host.socket);
  await connect.request("workspace.rename", { workspace_id: homeSpace, label: "Personal Home" });
  await connect.request("workspace.rename", { workspace_id: threadSpace, label: "Personal thread" });
  s.tp(["set", slug, "name", "Renamed Home"]);
  title("Renamed thread");
  await attach(s, tab.id);
  await attach(s, thread.id);
  assert.equal(host.workspaces.get(homeSpace)?.label, "Personal Home");
  assert.equal(host.workspaces.get(threadSpace)?.label, "Personal thread");
  assert.ok(!host.calls.slice(changes).some(({ method }) => method === "workspace.create" || method === "plugin.pane.open"));
});

test("closing views keeps a Workspace when an extra pane appears or its TP owner token changes", async (context) => {
  const { s, host, start } = await setup(context, { workspace_mode: "project" });
  host.beforeRequest = ({ method }) => method === "pane.close" ? "reject" : undefined;
  const a = start("extra-pane"), b = start("changed-owner");
  const { view: first } = await attach(s, a.id);
  const { view: second } = await attach(s, b.id);
  const firstId = first.locator.workspace, secondId = second.locator.workspace;
  let added: string | undefined;
  host.beforeRequest = ({ method }) => {
    if (method === "pane.process_info" && !added) added = host.unrelated(a.cwd, `${firstId}:pabc`).pane_id;
  };
  await closedView(s, a.id);
  assert.ok(added && host.panes.has(added));
  assert.ok(host.workspaces.has(firstId));
  assert.ok(existsSync(workspaceFile(s, host.socket, slug, a.id)));

  host.workspaces.get(secondId)!.tokens.tp_owner = a.id;
  await closedView(s, b.id);
  assert.ok(host.workspaces.has(secondId));
  assert.ok(existsSync(workspaceFile(s, host.socket, slug, b.id)));
  assert.ok(!host.calls.some(({ method }) => method === "workspace.close"));
});

test("reuses a version 1 Home from the single-repo layout and upgrades its default label", async (context) => {
  const { s, host, start } = await setup(context, { workspace_mode: "project" });
  const project = Project.open(s.root, slug), connection = hostAt(host.socket);
  const thread = start("home-tab", ["--kind", "tab"]);
  const file = workspaceFile(s, host.socket);
  const oldLabel = `Legacy name [${slug}]`;
  const old = host.userWorkspace(thread.repo, oldLabel);
  const rootHash = sha256(realpathSync(s.root)), nonce = "c".repeat(24);
  old.tokens = { tp_project: slug, tp_root: rootHash, tp_ref: nonce };
  mkdirSync(dirname(file), { recursive: true });
  writeJson(file, {
    version: 1, rootHash, slug, socketPath: host.socket, server: connection.instance,
    workspaceId: old.workspace_id, expectedDir: thread.repo, nonce, state: "attached", defaultLabel: oldLabel,
  });
  assert.equal(await workspaceProject(s.root, connection, old.workspace_id), slug);
  assert.equal((await attach(s, thread.id)).view.locator.workspace, old.workspace_id);
  assert.equal(readJson<{ owner: string; expectedDir: string }>(file)?.owner, "coordinator");
  assert.equal(readJson<{ expectedDir: string }>(file)?.expectedDir, thread.repo);
  assert.equal(old.label, `${project.displayName()} [${slug}]${HOME_MARK}`);
  assert.ok(!host.calls.some(({ method }) => method === "workspace.create" || method === "pane.close"));
});

test("project-mode simultaneous first attaches share one workspace and preserve its initial shell and user names", async (context) => {
  const { s, host, start } = await setup(context, { workspace_mode: "project" });
  const a = start("a", ["--kind", "tab"]), b = start("b", ["--kind", "tab"]);
  const threadPath = join(s.root, slug, "threads", a.id + ".json");
  const longTitle = "修复\x1b[31m彩色\x1b[0m\u202e " + "👩‍💻中文é".repeat(25);
  writeJson(threadPath, { ...a, title: longTitle });
  host.beforeRequest = ({ method, params }) => {
    if (method !== "workspace.create" && method !== "workspace.report_metadata") return;
    withLifecycleLock({ root: join(s.root, slug, ".state") }, () => {}, ".project.lock", { wait: 500 });
    const mapping = readJson<{ state: string; nonce: string; workspaceId?: string }>(workspaceFile(s, host.socket));
    assert.equal(mapping?.state, "creating");
    if (method === "workspace.create") assert.ok(params.label.includes(mapping!.nonce));
    else assert.equal(mapping?.workspaceId, params.workspace_id);
  };
  const [{ view: first }, { view: second }] = await Promise.all([attach(s, a.id), attach(s, b.id)]);
  assert.equal(first.locator.workspace, second.locator.workspace);
  assert.equal(host.calls.filter(({ method }) => method === "workspace.create").length, 1);
  assert.equal(host.calls.filter(({ method }) => method === "workspace.report_metadata").length, 1);
  host.beforeRequest = () => {};
  const pane = host.panes.get(first.locator.pane)!;
  assert.match(pane.label!, new RegExp(`^${a.id} · 修复彩色 👩‍💻.*…$`));
  assert.ok(displayWidth(pane.label!) <= 64);
  assert.equal(host.tabs.get(first.locator.tab)?.label, pane.label);
  assert.equal(pane.terminal_title, "TP view " + first.viewId);
  const entry = host.workspaces.get(first.locator.workspace)!;
  entry.label = "My workspace";
  pane.label = "My pane";
  s.tp(["set", slug, "name", "New project name"]);
  writeJson(threadPath, { ...a, title: "New thread title" });
  assert.equal((await attach(s, a.id)).view.viewId, first.viewId);
  assert.equal(pane.label, "My pane");
  assert.equal(host.tabs.get(first.locator.tab)?.label, `${a.id} · New thread title`);
  host.tabs.get(first.locator.tab)!.label = "My tab";
  assert.equal((await attach(s, a.id)).view.viewId, first.viewId);
  assert.equal(host.tabs.get(first.locator.tab)?.label, "My tab");

  // A verified pane lets TP repair missing tokens for its own workspace.
  entry.tokens = {};
  host.naming = false;
  s.tp(["open", slug, "--frontend", "cli", "--no-ticker"]);
  const coordinator = parse<Attached>(await s.background(["coordinator", "attach", slug, "--frontend", frontend, "--json"])).view;
  assert.equal(coordinator.locator.workspace, first.locator.workspace);
  assert.equal(host.panes.get(coordinator.locator.pane)?.cwd, join(s.root, slug));
  assert.equal(entry.tokens.tp_project, slug);
  assert.equal(entry.label, "My workspace");
  host.naming = true;
  assert.equal(parse<Attached>(await s.background(["coordinator", "attach", slug, "--frontend", frontend, "--json"])).view.viewId, coordinator.viewId);
  assert.equal(host.panes.get(coordinator.locator.pane)?.label, "coordinator");
  assert.equal(host.tabs.get(coordinator.locator.tab)?.label, "coordinator");
  await Promise.all([closedView(s, a.id), closedView(s, b.id)]);
  await s.background(["view", "close", slug, "coordinator", "--frontend", frontend, "--json"]).then(parse<ViewRef[]>);
  assert.equal(host.workspaces.get(coordinator.locator.workspace)?.label, "My workspace");
  assert.deepEqual([...host.panes.values()].map(({ terminal_title, cwd }) => [terminal_title, cwd]), [["Initial user shell", join(s.root, slug)]]);
  assert.ok(!host.calls.some(({ method }) => method === "workspace.close" || method === "tab.close"));
});

test("project workspace mappings are endpoint-specific and restarted servers cannot inherit ownership by ID or label", async (context) => {
  const { s, host, start } = await setup(context, { workspace_mode: "project" });
  const otherDir = join(s.temp, "alternate");
  mkdirSync(otherDir);
  const alternate = await mockHerdr(context, { temp: otherDir, tools: otherDir });
  register(s, "other", { socket: alternate.socket, workspace_mode: "project" });
  const thread = start("scope");
  const [{ view: first }, { view: second }] = await Promise.all([attach(s, thread.id), attach(s, thread.id, "other")]);
  assert.equal(first.locator.workspace, "w1");
  assert.equal(second.locator.workspace, "w1");
  assert.notEqual(first.endpointKey, second.endpointKey);
  const label = host.workspaces.get("w1")!.label;
  const file = workspaceFile(s, host.socket, slug, thread.id);
  const previous = readJson<{ server: string; nonce: string }>(file)!;
  const tokens = { ...host.workspaces.get("w1")!.tokens };
  assert.notEqual(previous.nonce, readJson<{ nonce: string }>(workspaceFile(s, alternate.socket, slug, thread.id))?.nonce);
  await host.stop();
  await host.start();
  const shell = host.userWorkspace(thread.repo, label);
  Object.assign(shell.tokens, tokens);
  assert.equal(await workspaceProject(s.root, hostAt(host.socket), shell.workspace_id), undefined);
  host.calls.length = 0;
  const after = (await attach(s, thread.id)).view;
  assert.equal(shell.workspace_id, "w1");
  assert.equal(after.locator.workspace, "w2");
  assert.deepEqual(shell.tokens, tokens);
  assert.equal(shell.label, label);
  assert.ok(!host.calls.some(({ method, params }) => params.workspace_id === "w1" && ["workspace.rename", "workspace.report_metadata", "workspace.focus"].includes(method)));
  assert.notEqual(readJson<{ server: string }>(file)?.server, previous.server);
  assert.notEqual(readJson<{ nonce: string }>(file)?.nonce, previous.nonce);
});

test("workspace receipts recover by nonce and ambiguous creation is never retried", async (context) => {
  const { s, host, start } = await setup(context, { workspace_mode: "project" });
  const thread = start("lost-workspace");
  const file = workspaceFile(s, host.socket, slug, thread.id);
  const create = host.createWorkspace;
  host.createWorkspace = async (entry, shell) => {
    const intent = readJson<{ nonce: string; state: string; workspaceId?: string }>(file)!;
    assert.equal(intent.state, "creating");
    assert.equal(intent.workspaceId, undefined);
    assert.ok(entry.label.includes(intent.nonce));
    await create(entry, shell);
    return { drop: true };
  };
  const { view } = await attach(s, thread.id);
  assert.ok([...host.panes.values()].some((pane) => pane.workspace_id === view.locator.workspace && pane.env === undefined),
    "an unacknowledged create does not authorize closing the initial shell");
  assert.equal(view.locator.workspace, readJson<{ workspaceId: string }>(file)?.workspaceId);
  assert.equal((await attach(s, thread.id)).view.viewId, view.viewId);
  assert.equal(host.calls.filter(({ method }) => method === "workspace.create").length, 1);
  assert.ok(host.calls.some(({ method }) => method === "workspace.list"));

  await closedView(s, thread.id);
  host.workspaces.delete(view.locator.workspace);
  host.createWorkspace = async () => ({ skip: true });
  const failed = () => s.background(["thread", "attach", slug, thread.id, "--frontend", frontend, "--json"]);
  assert.match(JSON.parse((await failed()).stdout).viewError, /workspace creation.*unconfirmed/);
  const intent = readJson<Record<string, unknown>>(file)!;
  assert.equal(intent.state, "creating");
  const pendingLabel = host.calls.filter(({ method }) => method === "workspace.create").at(-1)!.params.label;
  const first = host.userWorkspace(thread.repo, pendingLabel), second = host.userWorkspace(thread.repo, pendingLabel);
  const agedIntent = { ...intent, createdAt: Date.now() - 60_000 };
  writeJson(file, agedIntent);
  const error = JSON.parse((await failed()).stdout).viewError;
  assert.match(error, /workspace creation.*unconfirmed.*Multiple workspaces/);
  assert.ok(error.includes(pendingLabel));
  assert.ok(error.includes(file));
  assert.deepEqual(readJson(file), agedIntent);
  assert.equal(host.calls.filter(({ method }) => method === "workspace.create").length, 2);
  assert.deepEqual([first.tokens, second.tokens], [{}, {}]);
});

test("an unprocessed workspace create is retried only after the grace period", async (context) => {
  const { s, host } = await setup(context);
  const project = Project.open(s.root, slug), connection = hostAt(host.socket), file = workspaceFile(s, host.socket);
  let time = 1_000;
  const open = () => projectWorkspace(project, connection, () => time);
  const create = host.createWorkspace;
  const requests = () => host.calls.filter(({ method }) => method === "workspace.create");
  host.createWorkspace = async () => ({ skip: true });
  await assert.rejects(open, /workspace creation.*unconfirmed/);
  const prior = readJson<{ nonce: string; state: string; createdAt: number }>(file)!;
  host.createWorkspace = create;
  time += 29_999;
  const waiting = await open().then(() => assert.fail("retried during the grace period"), (error: Error) => error.message);
  assert.equal(requests().length, 1);
  assert.deepEqual(readJson(file), prior);
  time += 2;
  const id = await open();
  assert.equal(prior.state, "creating");
  assert.equal(prior.createdAt, 1_000);
  assert.ok(waiting.includes(requests()[0].params.label));
  assert.ok(waiting.includes(file));
  assert.equal(requests().length, 2);
  assert.notEqual(requests()[0].params.label, requests()[1].params.label);
  const next = readJson<{ nonce: string; state: string }>(file)!;
  assert.equal(next.state, "attached");
  assert.notEqual(next.nonce, prior.nonce);
  assert.equal(host.workspaces.get(id)?.tokens.tp_ref, next.nonce);
});

test("a lost receipt and a closed temporary workspace require a successful inventory before retrying", async (context) => {
  const { s, host } = await setup(context);
  const project = Project.open(s.root, slug), connection = hostAt(host.socket), file = workspaceFile(s, host.socket);
  let time = 1_000;
  const open = () => projectWorkspace(project, connection, () => time);
  const create = host.createWorkspace;
  host.createWorkspace = async (entry, shell) => {
    await create(entry, shell);
    host.online = false;
    return { drop: true };
  };
  await assert.rejects(open, /workspace creation.*unconfirmed/);
  const prior = readJson(file);
  const [temporary] = host.workspaces.values();
  assert.ok(temporary);
  host.workspaces.delete(temporary.workspace_id);
  for (const [id, pane] of host.panes) {
    if (pane.workspace_id === temporary.workspace_id) {
      host.panes.delete(id);
      host.tabs.delete(pane.tab_id);
    }
  }
  host.createWorkspace = create;
  time += 30_001;
  await assert.rejects(open, /workspace creation.*unconfirmed/);
  assert.deepEqual(readJson(file), prior);
  assert.equal(host.calls.filter(({ method }) => method === "workspace.create").length, 1);
  host.online = true;
  const id = await open();
  assert.notEqual(id, temporary.workspace_id);
  assert.equal(host.workspaces.size, 1);
  assert.equal(host.workspaces.get(id)?.tokens.tp_project, slug);
});

test("an older pending mapping starts its grace period when first reconciled", async (context) => {
  const { s, host } = await setup(context);
  const project = Project.open(s.root, slug), connection = hostAt(host.socket), file = workspaceFile(s, host.socket);
  let time = 1_000;
  const open = () => projectWorkspace(project, connection, () => time);
  const create = host.createWorkspace;
  host.createWorkspace = async () => ({ skip: true });
  await assert.rejects(open, /workspace creation.*unconfirmed/);
  const { createdAt: _createdAt, owner: _owner, ...legacy } = readJson<Record<string, unknown>>(file)!;
  writeJson(file, legacy);
  host.createWorkspace = create;
  time += 60_000;
  await assert.rejects(open, /workspace creation.*unconfirmed/);
  assert.deepEqual(readJson(file), { ...legacy, createdAt: time });
  assert.equal(host.calls.filter(({ method }) => method === "workspace.create").length, 1);
  time += 30_001;
  assert.equal(host.workspaces.get(await open())?.tokens.tp_project, slug);
});

test("a clock rollback starts a new workspace creation grace period", async (context) => {
  const { s, host } = await setup(context);
  const project = Project.open(s.root, slug), connection = hostAt(host.socket), file = workspaceFile(s, host.socket);
  let time = 1_000_000;
  const open = () => projectWorkspace(project, connection, () => time);
  const create = host.createWorkspace;
  host.createWorkspace = async () => ({ skip: true });
  await assert.rejects(open, /workspace creation.*unconfirmed/);
  const prior = readJson<{ nonce: string; createdAt: number }>(file)!;
  host.createWorkspace = create;
  time -= 100_000;
  await assert.rejects(open, /30-second grace period/);
  assert.deepEqual(readJson(file), { ...prior, createdAt: time });
  time += 29_999;
  await assert.rejects(open, /30-second grace period/);
  assert.equal(host.calls.filter(({ method }) => method === "workspace.create").length, 1);
  time++;
  assert.equal(host.workspaces.get(await open())?.tokens.tp_project, slug);
  assert.equal(host.calls.filter(({ method }) => method === "workspace.create").length, 2);
});

test("a lost workspace receipt reports the specific invalid peer mapping and recovers the original workspace", async (context) => {
  const { s, host } = await setup(context);
  s.tp(["new", "beta"]);
  const file = workspaceFile(s, host.socket, "beta");
  mkdirSync(join(s.root, "beta", ".state", "herdr-workspaces"), { recursive: true });
  writeFileSync(file, '{"version":');
  const project = Project.open(s.root, slug), connection = hostAt(host.socket);
  const create = host.createWorkspace;
  host.createWorkspace = async (entry, shell) => {
    await create(entry, shell);
    return { drop: true };
  };
  const check = (error: Error) => error.message.includes("Cannot verify workspace mapping for beta") && error.message.includes(file);
  let time = 1_000;
  const open = () => projectWorkspace(project, connection, () => time);
  await assert.rejects(open, check);
  time += 60_000;
  await assert.rejects(open, check);
  const [original] = host.workspaces.keys();
  rmSync(file);
  assert.equal(await open(), original);
  assert.equal(host.calls.filter(({ method }) => method === "workspace.create").length, 1);
});

test("shared workspace lookup isolates invalid view bindings and identifies the affected project", async (context) => {
  const { s, host, start } = await setup(context);
  const beta = "beta", repo = s.repo("beta-repo");
  s.tp(["new", beta, "--repo", repo]);
  const other = host.userWorkspace(s.temp, "Other Workspace");
  const thread = s.json<ThreadRecord>(startArgs(beta, repo, "beta"), { input: "Fixture task." });
  const { view: betaView } = await attach(s, thread.id, frontend, beta);
  host.focusedWorkspace = host.userWorkspace(s.temp, "First Workspace").workspace_id;
  const { view: alphaView } = await attach(s, start("alpha").id);
  const connection = hostAt(host.socket);
  const lookup = (id: string) => workspaceProject(s.root, connection, id);
  assert.equal(await lookup(other.workspace_id), beta);
  const file = join(s.root, beta, ".state", "views", "herdr", betaView.target.launchId, betaView.endpointKey, "view.json");
  writeFileSync(file, '{"launchId":');
  assert.equal(await lookup(alphaView.locator.workspace), slug);
  await assert.rejects(() => lookup(other.workspace_id), /Cannot verify Herdr view binding for beta: /);
});

test("a verified workspace still opens views and locates its project beside an invalid mapping", async (context) => {
  const { s, host, start } = await setup(context, { workspace_mode: "project" });
  const connection = hostAt(host.socket);
  const { view } = await attach(s, start("owner", ["--kind", "tab"]).id);
  const id = view.locator.workspace;
  s.tp(["new", "beta"]);
  const betaId = await projectWorkspace(Project.open(s.root, "beta"), connection);
  const file = workspaceFile(s, host.socket, "beta");
  const good = readJson<Record<string, unknown>>(file)!;
  const alpha = Project.open(s.root, slug), entry = host.workspaces.get(id)!;
  const tokens = { ...entry.tokens };
  for (const [name, invalid] of [["future", JSON.stringify({ ...good, version: 2 })], ["truncated", '{"version":']] as const) {
    writeFileSync(file, invalid);
    const { view: next } = await attach(s, start(name, ["--kind", "tab"]).id);
    assert.equal(next.locator.workspace, id);
    assert.equal(await focusedProject(s.root, host.socket, { TP_HERDR_TRIGGER_WORKSPACE: id }), slug);
    await assert.rejects(() => focusedProject(s.root, host.socket, { TP_HERDR_TRIGGER_WORKSPACE: betaId }), /mapping.*beta/i);
    entry.tokens = {};
    await assert.rejects(() => projectWorkspace(alpha, connection), /mapping.*beta/i);
    assert.deepEqual(entry.tokens, {});
    entry.tokens = { ...tokens };
    assert.equal(readFileSync(file, "utf8"), invalid);
  }
  s.tp(["new", "gamma"]);
  const fresh = await projectWorkspace(Project.open(s.root, "gamma"), connection);
  assert.equal(await workspaceProject(s.root, connection, fresh), "gamma");
});

test("moving the project root invalidates the mapping even on the same Herdr server", async (context) => {
  const { s, host } = await setup(context);
  const connection = hostAt(host.socket);
  const id = await projectWorkspace(Project.open(s.root, slug), connection);
  const prior = host.workspaces.get(id)!;
  const priorTokens = { ...prior.tokens };
  const moved = s.root + "-moved";
  renameSync(s.root, moved);
  try {
    host.calls.length = 0;
    const next = await projectWorkspace(Project.open(moved, slug), connection);
    assert.notEqual(next, id);
    assert.deepEqual(prior.tokens, priorTokens);
    assert.ok(host.calls.every(({ params }) => params.workspace_id !== id));
    const record = readJson<{ rootHash: string; server: string; workspaceId: string; nonce: string }>(
      join(moved, slug, ".state", "herdr-workspaces", herdrEndpointKey(host.socket) + ".json"))!;
    assert.equal(record.rootHash, sha256(realpathSync(moved)));
    assert.equal(record.server, connection.instance);
    assert.equal(record.workspaceId, next);
    assert.notEqual(record.nonce, priorTokens.tp_ref);
    assert.equal(await workspaceProject(moved, connection, id), undefined);
    assert.equal(await workspaceProject(moved, connection, next), slug);
  } finally { renameSync(moved, s.root); }
});

test("a successful rename whose mapping write was lost can follow the next project name", async (context) => {
  const { s, host } = await setup(context);
  const connection = hostAt(host.socket), project = Project.open(s.root, slug);
  const file = workspaceFile(s, host.socket);
  const id = await projectWorkspace(project, connection);
  const prior = readFileSync(file, "utf8");
  s.tp(["set", slug, "name", "Second"]);
  assert.equal(await projectWorkspace(project, connection), id);
  assert.equal(host.workspaces.get(id)?.label, `Second [${slug}]${HOME_MARK}`);
  writeFileSync(file, prior);
  await projectWorkspace(project, connection);
  s.tp(["set", slug, "name", "Third"]);
  await projectWorkspace(project, connection);
  assert.equal(host.workspaces.get(id)?.label, `Third [${slug}]${HOME_MARK}`);
  assert.equal(readJson<{ defaultLabel: string }>(file)?.defaultLabel, `Third [${slug}]${HOME_MARK}`);
});

test("another live project claim prevents reusing a workspace, even with matching metadata", async (context) => {
  const { s, host, start } = await setup(context, { workspace_mode: "project" });
  const a = start("owner", ["--kind", "tab"]), b = start("claim-check", ["--kind", "tab"]);
  const { view } = await attach(s, a.id);
  const claimed = readJson<Record<string, unknown>>(workspaceFile(s, host.socket))!;
  s.tp(["new", "other-claim"]);
  const other = workspaceFile(s, host.socket, "other-claim");
  mkdirSync(join(other, ".."));
  writeJson(other, { ...claimed, slug: "other-claim" });
  const result = await s.background(["thread", "attach", slug, b.id, "--frontend", frontend, "--json"]);
  assert.equal(result.status, 1);
  assert.match(JSON.parse(result.stdout).viewError, /claimed by another project/);
  assert.equal(host.calls.filter(({ method }) => method === "plugin.pane.open").length, 1);
  assert.equal(host.workspaces.get(view.locator.workspace)?.tokens.tp_project, slug);
});

test("a missing launch directory fails before creating a workspace or opening a pane", async (context) => {
  const { s, host, start } = await setup(context, { workspace_mode: "project" });
  const thread = start("missing-cwd");
  await eventually(() => snapshot(s, thread.id).state === "idle");
  renameSync(thread.cwd, thread.cwd + "-parked");
  try {
    const result = await s.background(["thread", "attach", slug, thread.id, "--frontend", frontend, "--json"]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(JSON.parse(result.stdout).viewError, /launch working directory is missing or invalid/);
    assert.ok(!host.calls.some(({ method }) => method === "workspace.create" || method === "plugin.pane.open"));
  } finally { renameSync(thread.cwd + "-parked", thread.cwd); }
});

test("Herdr restart and numeric pane ID reuse never list, focus, or close the unrelated pane", async (context) => {
  const { s, host, start } = await setup(context);
  const thread = start("restart");
  const before = (await attach(s, thread.id)).view;
  const config = { root: s.root, project: slug, frontendId: frontend, settings: { socket: host.socket } };
  await host.stop();
  // Offline listing exposes the durable binding without an actionable pane address.
  const list = () => s.background(["view", "list", slug, thread.id, "--frontend", frontend, "--json"]).then(parse<ViewRef[]>);
  assert.equal((await list())[0].viewId, before.viewId);
  assert.equal((await list())[0].locator.pane, undefined);
  await host.start();
  const unrelated = host.unrelated(thread.cwd);
  assert.equal(unrelated.pane_id, before.locator.pane);
  // Even a restored terminal title/ID cannot vouch for a replacement server.
  unrelated.terminal_title = "TP view " + before.viewId;
  unrelated.terminal_id = before.locator.terminal;
  assert.deepEqual((await herdrAdapter.listViews(config, [before.target])).views, []);
  assert.deepEqual(await list(), []);
  const focus = await s.background(["thread", "focus", slug, thread.id, "--frontend", frontend]);
  assert.equal(focus.status, 1);
  assert.match(focus.stderr, /No live Herdr view/);
  assert.deepEqual(host.focused, []);
  const after = (await attach(s, thread.id)).view;
  assert.equal(after.reused, false);
  assert.notEqual(after.viewId, before.viewId);
  assert.notEqual(after.locator.pane, unrelated.pane_id);
  // A delayed close captured before restart has no authority over the new record.
  await herdrAdapter.closeView(before, { withAttachments: true });
  assert.deepEqual(host.closed, []);
  assert.equal((await closedView(s, thread.id))[0].viewId, after.viewId);
  assert.deepEqual([...host.panes.values()], [unrelated]);
  assert.deepEqual(host.closed, [after.locator.pane]);
  assert.deepEqual(await list(), []);
});

test("Herdr close fails safely if the socket is replaced during the pane identity check", async (context) => {
  const { s, host, start } = await setup(context);
  const before = (await attach(s, start("socket-switch").id)).view;
  const other = join(s.temp, "other");
  mkdirSync(other);
  const replacement = await mockHerdr(context, { temp: other, tools: other });
  const unrelated = replacement.unrelated(s.temp, before.locator.pane);
  host.beforeRequest = ({ method }) => {
    if (method === "pane.list") renameSync(replacement.socket, host.socket);
  };
  const result = await s.background(["view", "close", slug, before.target.owner.kind === "thread" ? before.target.owner.id : "coordinator",
    "--frontend", frontend, "--json"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /server changed/);
  assert.deepEqual(host.closed, []);
  assert.deepEqual(replacement.closed, []);
  assert.deepEqual([...replacement.panes.values()], [unrelated]);
  assert.ok(existsSync(recordPath(s, before.target.launchId, before.endpointKey)));
});

test("Herdr recovers lost receipts, retains ambiguous intents and can explicitly clear them", async (context) => {
  const { s, host, start } = await setup(context);
  const thread = start("lost"), launch = thread.launch!.id;
  await eventually(() => snapshot(s, thread.id).state === "idle");
  const endpoint = await herdrAdapter.probe({ root: s.root, frontendId: frontend, settings: { socket: host.socket } });
  assert.ok(endpoint.available);
  const file = recordPath(s, launch, endpoint.endpointKey);
  host.create = async (pane) => {
    assert.deepEqual(readJson<{ bindingId: string; state: string }>(file)?.state, "creating");
    assert.equal(readJson<{ bindingId: string }>(file)?.bindingId, pane.env!.TP_HERDR_BINDING);
    host.panes.set(pane.pane_id, pane);
    return { drop: true };
  };
  const first = (await attach(s, thread.id)).view;
  assert.equal(first.reused, false);
  assert.equal((await attach(s, thread.id)).view.viewId, first.viewId);
  host.panes.clear();
  host.create = async () => ({ skip: true });
  const pending = await s.background(["thread", "attach", slug, thread.id, "--frontend", frontend, "--json"]);
  assert.equal(pending.status, 1);
  assert.match(JSON.parse(pending.stdout).viewError, /creation is unconfirmed/);
  const attempt = readJson<{ bindingId: string }>(file)!;
  assert.notEqual(attempt.bindingId, first.viewId);
  const repeat = await s.background(["thread", "attach", slug, thread.id, "--frontend", frontend, "--json"]);
  assert.match(JSON.parse(repeat.stdout).viewError, /Previous Herdr view creation is unconfirmed/);
  assert.equal(host.calls.filter(({ method }) => method === "plugin.pane.open").length, 2);
  assert.equal((await closedView(s, thread.id))[0].viewId, attempt.bindingId);
  assert.equal(existsSync(file), false);
  const late = s.fail(["view", "tui", slug, thread.id, "--launch-id", launch, "--herdr-binding", attempt.bindingId], {
    env: { HERDR_SOCKET_PATH: host.socket },
  });
  assert.match(late.stderr, /no longer registered/);
});

test("an offline named Herdr session keeps only the selected frontend's compatible recorded bindings", async (context) => {
  const { s, host, start } = await setup(context);
  const otherDir = join(s.temp, "second");
  mkdirSync(otherDir);
  const other = await mockHerdr(context, { temp: otherDir, tools: otherDir });
  s.tp(["frontend", "add", frontend, "--adapter", "herdr", "--update", "--settings", '{"session":"fixture"}']);
  register(s, "other", { socket: other.socket });
  const thread = start("named");
  await eventually(() => snapshot(s, thread.id).state === "idle");
  const { view } = await attach(s, thread.id);
  const alternate = (await attach(s, thread.id, "other")).view;
  assert.equal(readJson<{ session?: string }>(recordPath(s, view.target.launchId, view.endpointKey))?.session, "fixture");
  await host.stop();

  const list = () => s.background(["view", "list", slug, thread.id, "--frontend", frontend, "--json"]);
  const offline = await list();
  const recorded = parse<ViewRef[]>(offline);
  assert.deepEqual(recorded.map(({ viewId, frontendId, endpointKey }) => [viewId, frontendId, endpointKey]),
    [[view.viewId, frontend, view.endpointKey]]);
  assert.deepEqual(recorded[0].locator, { socket: host.socket, state: "attached" });
  assert.match(offline.stderr, /No Herdr session named fixture/);
  const { viewErrors } = parse<{ viewErrors: { adapter: string; frontendId: string; message: string }[] }>(
    await s.background(["board", slug, "--frontend", frontend, "--json"]));
  assert.deepEqual(viewErrors.map(({ adapter, frontendId }) => [adapter, frontendId]), [["herdr", frontend]]);
  assert.match(viewErrors[0].message, /No Herdr session named fixture/);
  assert.ok(existsSync(recordPath(s, alternate.target.launchId, alternate.endpointKey)));

  s.tp(["frontend", "add", frontend, "--adapter", "herdr", "--update", "--settings", '{"session":"changed"}']);
  assert.deepEqual(parse<ViewRef[]>(await list()), []);
  const file = recordPath(s, view.target.launchId, view.endpointKey);
  const { session: _session, ...legacy } = readJson<Record<string, unknown>>(file)!;
  writeJson(file, legacy);
  const old = parse<ViewRef[]>(await list());
  assert.deepEqual(old.map(({ viewId }) => viewId), [view.viewId]);
});

test("Herdr rolls back misplaced panes using the exact receipt or a unique marker", async (context) => {
  const { s, host, start } = await setup(context, { workspace: "w2" });
  const thread = start("misplaced");
  await eventually(() => snapshot(s, thread.id).state === "idle");
  const unrelated = host.unrelated(thread.cwd);
  for (const drop of [false, true]) {
    host.calls.length = 0;
    host.create = async (pane) => {
      pane.workspace_id = "w1";
      host.panes.set(pane.pane_id, pane);
      return { drop };
    };
    const result = await s.background(["thread", "attach", slug, thread.id, "--frontend", frontend, "--json"]);
    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).viewError, /different workspace/);
    assert.equal(host.calls.filter(({ method }) => method === "pane.list").length, drop ? 3 : 2);
    assert.deepEqual([...host.panes.values()], [unrelated]);
  }
  assert.equal(host.closed.length, 2);
  assert.deepEqual(parse<ViewRef[]>(await s.background(["view", "list", slug, thread.id, "--frontend", frontend, "--json"])), []);
  assert.equal(snapshot(s, thread.id).state, "idle");
});

test("a Herdr dashboard started in an uninstalled session prints the installation command", async (context) => {
  const { s, host } = await setup(context);
  mkdirSync(host.config);
  const result = spawnSync(process.execPath, [join(base, "herdr-plugin", "index.ts"), "dashboard"], {
    env: { ...s.env, HERDR_SOCKET_PATH: host.socket, HERDR_PLUGIN_CONFIG_DIR: host.config }, encoding: "utf8", timeout: 10_000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Install TP Projects.*tp dashboard install --frontend ID/);
  assert.doesNotMatch(result.stderr, /ENOENT/);
});

test("a replaced launch only rolls back a pane proved to belong to this attach", async (context) => {
  const { s, host, start } = await setup(context);
  const lock = join(s.root, slug, ".state");
  for (const owned of [true, false]) {
    const thread = start(String(owned));
    await eventually(() => snapshot(s, thread.id).state === "idle");
    const unrelated = host.unrelated(thread.cwd);
    const { promise: creating, resolve: reachedHost } = Promise.withResolvers<string>();
    const { promise: release, resolve: releaseHost } = Promise.withResolvers<void>();
    host.create = async (pane) => {
      // Both the RPC handler and a competing restart can take the project lock.
      withLifecycleLock({ root: lock }, () => {}, ".project.lock");
      reachedHost(pane.pane_id);
      await release;
      if (owned) host.panes.set(pane.pane_id, pane);
      return { drop: true };
    };
    const pending = s.background(["thread", "attach", slug, thread.id, "--frontend", frontend, "--json"]);
    const createdId = await creating;
    try {
      const restarted = s.json<ThreadRecord>(["thread", "restart", slug, thread.id, "--fresh", "--frontend", "cli"]);
      assert.notEqual(restarted.launch!.id, thread.launch!.id);
    } finally { releaseHost(); }
    const result = await pending;
    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).viewError, /creation is unconfirmed/);
    assert.equal(host.panes.has(unrelated.pane_id), true);
    assert.equal(host.closed.includes(createdId), owned);
    if (owned) assert.match(JSON.parse(result.stdout).viewError, /no longer the current launch/);
  }
});

test("a manual Herdr pane close and reattach keep the blocked runner, grant, worktree and request", async (context) => {
  const { s, host, start } = await setup(context);
  const thread = start("manual-close", [], true);
  const blocked = await eventually(() => {
    const frame = snapshot(s, thread.id);
    return frame.state === "blocked" && frame.interactions.length && frame;
  });
  const show = () => s.json<ThreadRecord & { live: { pid: number }; grant_status: GrantStatus }>(["thread", "show", slug, thread.id, "--frontend", "cli"]);
  const before = show();
  const first = (await attach(s, thread.id)).view;
  const firstPane = host.panes.get(first.locator.pane)!;
  const tui = terminalProcess(context, process.execPath, [join(base, "herdr-plugin", "index.ts"), "view"], {
    ...s.env, ...firstPane.env, HERDR_SOCKET_PATH: host.socket, HERDR_PANE_ID: firstPane.pane_id,
  });
  await eventually(() => tui.output().includes(blocked.interactions[0].id));
  tui.send("/quit");
  await tui.closed;
  host.panes.delete(firstPane.pane_id);
  const next = (await attach(s, thread.id)).view;
  assert.notEqual(next.viewId, first.viewId);
  assert.deepEqual(snapshot(s, thread.id), blocked);
  const after = show();
  assert.equal(after.cwd, before.cwd);
  assert.ok(existsSync(after.cwd));
  assert.equal(after.live.pid, before.live.pid);
  assert.equal(after.grant_status.effective?.fingerprint, before.grant_status.effective?.fingerprint);
  assert.ok(after.grant_status.effective?.fingerprint);
  assert.equal((await closedView(s, thread.id))[0].viewId, next.viewId);
  assert.deepEqual(snapshot(s, thread.id), blocked);
  assert.ok(existsSync(after.cwd));
  process.kill(after.live.pid, 0);
});

test("Herdr dashboard install links once, enables its own existing plugin and operates through TP", async (context) => {
  const { s, host, start } = await setup(context);
  host.plugin = undefined;
  const install = () => s.background(["dashboard", "install", slug, "--frontend", frontend]);
  const installed = await install();
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stdout, /action menu/);
  assert.equal((await install()).status, 0);
  assert.equal(host.calls.filter(({ method }) => method === "plugin.link").length, 1);
  assert.ok(host.plugin);
  (host.plugin as { enabled: boolean }).enabled = false;
  assert.equal((await install()).status, 0);
  assert.equal(host.calls.filter(({ method }) => method === "plugin.enable").length, 1);
  const result = await herdrAdapter.probe({ root: s.root, frontendId: frontend, settings: { socket: host.socket } });
  assert.ok(result.available);
  const configuration = readJson<{ root: string; frontend: string; project?: string }>(join(host.config, `tp-${result.endpointKey}.json`))!;
  assert.deepEqual(configuration, { root: s.root, frontend, project: slug });
  assert.match(readText(host.cliLog), /plugin config-dir tp-dashboard/);
  const tp = commands(configuration);
  const thread = start("plugin-operations");
  await eventually(() => snapshot(s, thread.id).state === "idle");
  assert.equal((await tp.projects())[0].slug, slug);
  assert.equal((await tp.board(slug)).project.threads[0].id, thread.id);
  const noteText = "--help `literal` $(literal) 👩‍💻 وا\u200cژه";
  await tp.note(slug, thread.id, noteText);
  assert.equal((await tp.activity(slug, thread.id)).entries?.[0].text, noteText);
  await assert.rejects(() => tp.open("--help", thread.id), /Invalid TP project/);
  assert.throws(() => dataRoot(s.root + "/foo\u200d"), /Invalid TP data root/);
  await assert.rejects(() => tp.open(slug + "\u200c", thread.id), /Invalid TP project/);
  await assert.rejects(() => tp.prompt(slug, thread.id, "Bad\u202e text", thread.launch?.id), /without control characters/);
  assert.ok((await tp.open(slug, thread.id)).view);
  await tp.prompt(slug, thread.id, "ask structured");
  const asked = await eventually(() => snapshot(s, thread.id).interactions[0]);
  const expiredLaunch = randomUUID();
  await assert.rejects(() => tp.answer(slug, thread.id, asked.id, "json", expiredLaunch), /no longer current/);
  await assert.rejects(() => tp.prompt(slug, thread.id, "stale prompt", expiredLaunch), /no longer current/);
  assert.equal((await tp.answer(slug, thread.id, asked.id, "json")).id, asked.id);
  await eventually(() => snapshot(s, thread.id).state === "idle");
  await assert.rejects(() => tp.stop(slug, thread.id), /no active turn/);
  await tp.prompt(slug, thread.id, "wait for interrupt");
  await eventually(() => snapshot(s, thread.id).turn);
  assert.equal((await tp.stop(slug, thread.id)).state, "interrupt requested");
  await eventually(() => snapshot(s, thread.id).state === "idle");
  s.tp(["report", "--thread", `${slug}/${thread.id}`, "--percent", "100", "--activity", "Done"]);
  s.tp(["ticker", "tick", slug]);
  const items = await tp.inbox(slug);
  const [item] = items.filter(({ kind }) => kind === "thread-completion");
  assert.ok(item && (await tp.done(slug, item.id)).count === 1);
  assert.ok(!(await tp.inbox(slug)).some(({ id }) => id === item.id));
  await closedView(s, thread.id);
  assert.ok(Project.open(s.root, slug).writable);
  assert.ok(readFileSync(join(thread.thread_dir, "report.md"), "utf8"));
});

test("Herdr sidebar install is opt-in, backs up the selected session config and is idempotent", async (context) => {
  const { s, host } = await setup(context, { session: "fixture" });
  register(s, "named", { session: "fixture" });
  const path = join(s.temp, "config.toml"), backup = path + ".tp-backup";
  const original = '[ui.sidebar.agents]\nrow_gap = 1\nrows = [["agent", "state_text"]]\n\n[keys]\nprefix = "ctrl+a"\n';
  writeFileSync(path, original, { mode: 0o640 });
  const install = (configured: boolean, extra: Record<string, string | undefined> = {}) => s.background([
    "dashboard", "install", slug, "--frontend", "named", ...(configured ? ["--configure-sidebar"] : []),
  ], { env: { HERDR_CONFIG_PATH: undefined, ...extra } });
  const plain = await install(false);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /--configure-sidebar to enable bold project headings/);
  assert.equal(readText(path), original);
  assert.equal(existsSync(backup), false);
  assert.equal(host.calls.some(({ method }) => method === "server.reload_config"), false);

  const rejected = await install(true, { TP_TEST_HERDR_CONFIG_REJECT: "1" });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /config check/);
  assert.equal(readText(path), original);
  assert.equal(existsSync(backup), false);

  const configured = await install(true);
  assert.equal(configured.status, 0, configured.stderr);
  assert.match(configured.stdout, /Herdr reloaded its config/);
  assert.equal(readText(backup), original);
  const edited = readText(path);
  assert.ok(edited.includes('[keys]\nprefix = "ctrl+a"\n'));
  assert.ok(edited.includes(HEAD_MARK) && edited.includes(HOME_MARK));
  assert.match(edited, /token = "\$tp_sub", dim = true/);
  assert.equal(host.calls.filter(({ method }) => method === "server.reload_config").length, 1);

  host.reload = { status: "failed", diagnostics: ["reload fixture failure"] };
  const repeated = await install(true);
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.match(repeated.stdout, /already configured.*reload failed.*reload fixture failure/);
  assert.equal(readText(path), edited);
  assert.equal(readText(backup), original);

  const linked = join(s.temp, "linked.toml");
  symlinkSync(path, linked);
  const unsafe = await install(true, { HERDR_CONFIG_PATH: linked });
  assert.equal(unsafe.status, 1);
  assert.match(unsafe.stderr, /regular file without links/);
  assert.equal(readText(path), edited);
  assert.equal(existsSync(linked + ".tp-backup"), false);
  assert.match(s.fail(["dashboard", "install", "--frontend", "cli", "--configure-sidebar"]).stderr, /requires a Herdr frontend/);
});
