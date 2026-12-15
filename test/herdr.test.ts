import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { commands, viewCommand } from "../herdr-plugin/commands.ts";
import { herdrAdapter } from "../orchestrator/frontends/herdr.ts";
import { herdrDescriptor } from "../orchestrator/frontends/herdr-settings.ts";
import { readJson, readText, writeJson } from "../orchestrator/lib.ts";
import { withLifecycleLock } from "../orchestrator/lifecycle-lock.ts";
import { Project } from "../orchestrator/project.ts";
import type { ViewRef } from "../orchestrator/frontends/contract.ts";
import type { TerminalSnapshot } from "../orchestrator/frontends/terminal-view.ts";
import type { FrontendListing } from "../orchestrator/frontends.ts";
import type { ThreadRecord } from "../orchestrator/types.ts";
import type { GrantStatus } from "../orchestrator/threads.ts";
import { mockHerdr } from "./fixtures/herdr.ts";
import { terminalProcess } from "./fixtures/paseo.ts";
import { base, eventually, fixture, startArgs, type BackgroundResult } from "./fixtures/runs.ts";

const slug = "herdr-case", frontend = "herdr-test";
type Fixture = ReturnType<typeof fixture>;
type Receipt = ViewRef & { reused: boolean };
type Attached = { view: Receipt; viewError?: string };
const parse = <T>(result: BackgroundResult): T => {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout) as T;
};
const register = (s: Fixture, id: string, settings: object) =>
  s.tp(["frontend", "add", id, "--adapter", "herdr", "--settings", JSON.stringify(settings)]);
const attach = (s: Fixture, id: string, alias = frontend) =>
  s.background(["thread", "attach", slug, id, "--frontend", alias, "--json"]).then(parse<Attached>);
const snapshot = (s: Fixture, id: string): TerminalSnapshot => s.json(["view", "snapshot", slug, id]);
const recordPath = (s: Fixture, launchId: string, key: string) => join(s.root, slug, ".state", "views", "herdr", launchId, key, "view.json");
const closedView = (s: Fixture, id: string) =>
  s.background(["view", "close", slug, id, "--frontend", frontend, "--json"]).then(parse<ViewRef[]>);

async function setup(context: TestContext, settings: { workspace?: string } = {}) {
  const s = fixture(context), host = await mockHerdr(context, s);
  const source = s.repo("source");
  s.tp(["new", slug, "--repo", source]);
  register(s, frontend, { socket: host.socket, ...settings });
  const start = (request: string, extra: string[] = [], waiting = false) => s.json<ThreadRecord>([...startArgs(slug, source, request), ...extra], {
    input: "Fixture task.", ...(waiting && { env: { TP_CODEX_ACP: join(s.tools, "acp-wait") } }),
  });
  return { s, host, start };
}

test("Herdr settings validate offline, and the probe reports only the operations of the selected 0.9.5 server", async (context) => {
  const s = fixture(context), host = await mockHerdr(context, s);
  for (const settings of [
    { path: "/bin/sh" }, { command: "/bin/sh" }, { exec: "/bin/sh" }, { token: "secret" }, { unknown: true },
    { socket: "herdr.sock" }, { socket: "ssh://user:pass@localhost" }, { socket: "/tmp/user@socket" },
    { socket: "/tmp/herdr.sock?auth=secret" }, { socket: "/tmp/herdr.sock\n" }, { socket: "/tmp/\0herdr.sock" },
    { session: "--version" }, { session: "name\n" }, { session: "user:password" }, { workspace: "/bin/sh" }, { workspace: false },
  ]) {
    assert.throws(() => herdrDescriptor.settings(settings), /Herdr/);
    assert.match(s.fail(["frontend", "add", "bad", "--adapter", "herdr", "--settings", JSON.stringify(settings)]).stderr, /Herdr/);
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
    assert.deepEqual(viewCommand(pane.env!).slice(1), ["--root", s.root, "view", "tui", slug,
      view.target.owner.kind === "thread" && view.target.owner.id, "--launch-id", view.target.launchId, "--herdr-binding", view.viewId]);
    assert.equal(pane.workspace_id, "w2");
    assert.equal(readJson<{ bindingId: string }>(file)?.bindingId, view.viewId);
  }
  const list = await s.background(["view", "list", slug, "--frontend", "socket-alias", "--json"]).then(parse<ViewRef[]>);
  assert.deepEqual(list.map(({ viewId }) => viewId), [first.viewId, second.viewId]);
  assert.equal((await closedView(s, a.id))[0].viewId, first.viewId);
  assert.deepEqual([...host.panes.keys()], [second.locator.pane]);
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

test("Herdr rolls back a confirmed pane in the wrong workspace without polling for a match", async (context) => {
  const { s, host, start } = await setup(context, { workspace: "w2" });
  const thread = start("misplaced");
  await eventually(() => snapshot(s, thread.id).state === "idle");
  const unrelated = host.unrelated(thread.cwd);
  host.create = async (pane) => {
    pane.workspace_id = "w1";
    host.panes.set(pane.pane_id, pane);
    return {};
  };
  const result = await s.background(["thread", "attach", slug, thread.id, "--frontend", frontend, "--json"]);
  assert.equal(result.status, 1);
  assert.match(JSON.parse(result.stdout).viewError, /different workspace/);
  assert.equal(host.calls.filter(({ method }) => method === "pane.list").length, 2, "probe and receipt verification only");
  assert.equal(host.closed.length, 1);
  assert.deepEqual([...host.panes.values()], [unrelated]);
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
    ...s.env, ...firstPane.env, HERDR_SOCKET_PATH: host.socket,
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
  const noteText = "--help `literal` $(literal)";
  await tp.note(slug, thread.id, noteText);
  assert.equal((await tp.activity(slug, thread.id)).entries?.[0].text, noteText);
  await assert.rejects(() => tp.open("--help", thread.id), /Invalid TP project/);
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
