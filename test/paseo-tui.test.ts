import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { endpointKey } from "../orchestrator/frontends/paseo-host.ts";
import { PASEO_RANGE, paseoDescriptor } from "../orchestrator/frontends/paseo-settings.ts";
import { write as inboxWrite } from "../orchestrator/inbox.ts";
import { readJson, readText, writeAtomic, writeJson } from "../orchestrator/lib.ts";
import { Project } from "../orchestrator/project.ts";
import { commands } from "../paseo-plugin/server/commands.ts";
import type { ViewRef } from "../orchestrator/frontends/contract.ts";
import type { TerminalSnapshot } from "../orchestrator/frontends/terminal-view.ts";
import type { FrontendListing } from "../orchestrator/frontends.ts";
import type { ThreadRow } from "../orchestrator/thread-records.ts";
import type { GrantStatus } from "../orchestrator/threads.ts";
import type { CoordinatorRecord, ThreadRecord } from "../orchestrator/types.ts";
import { mockPaseo, terminalProcess } from "./fixtures/paseo.ts";
import { base, eventually, fixture, startArgs, type BackgroundResult } from "./fixtures/runs.ts";
import type { Installation } from "../paseo-plugin/server/commands.ts";
import type { Terminal } from "./fixtures/paseo.ts";

const tp = join(base, "bin", "tp.ts");
type Fixture = ReturnType<typeof fixture>;
type Receipt = ViewRef & { reused: boolean };
type Attached = { thread: ThreadRow; view: Receipt; viewError?: string };
type Shown = ThreadRow & { grant_status: GrantStatus };
const slug = "paseo-case";
const attach = (id: string, frontend = "paseo") => ["thread", "attach", slug, id, "--frontend", frontend, "--json"];
const snapshot = (s: Fixture, id: string): TerminalSnapshot => s.json(["view", "snapshot", slug, id]);
const waitState = (s: Fixture, id: string, state: string) => eventually(() => {
  const frame = snapshot(s, id);
  return frame.state === state && frame;
});
const register = (s: Fixture, name: string, settings: object) =>
  s.tp(["frontend", "add", name, "--adapter", "paseo", "--settings", JSON.stringify(settings)]);
const parse = <T>(result: BackgroundResult): T => {
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return JSON.parse(result.stdout);
};
const live = (s: Fixture, id: string): Shown => s.json(["thread", "show", slug, id, "--frontend", "cli"]);
const launchId = (thread: ThreadRecord): string => {
  assert.equal(thread.launch?.ui, "run");
  return thread.launch.id;
};

test("Paseo settings are offline and its loopback aliases and negotiated capabilities agree", async (context) => {
  const s = fixture(context), host = await mockPaseo(context);
  assert.deepEqual(paseoDescriptor.settings({ url: "https://[::1]:443/ws/", workspace: "workspace-1", machine: "paseo.1" }),
    { url: "wss://[::1]/ws", workspace: "workspace-1", machine: "paseo.1" });
  for (const value of ["http://user:pass@localhost:6767", "ws://@localhost", "http://localHOST.evil.invalid", "http://0.0.0.0",
    "http://127.0.0.1:0", "http://localhost:65536", "http://localhost/usr/bin/sh", "ws://localhost/?password=yes",
    "file:///tmp/paseo", "/bin/sh", "http://localhost#x", "http://localhost\n", "http://localhost:bad"]) {
    assert.throws(() => paseoDescriptor.settings({ url: value }), /URL/);
  }
  for (const settings of [{ path: "/bin/sh" }, { exec: "/bin/sh" }, { command: "node" }, { workspace: "/bin/sh" }, { machine: "host\n" },
    { url: host.url, server_url: "ws://localhost:6780" }]) {
    assert.throws(() => paseoDescriptor.settings(settings), /setting|identifier|disagree/);
  }
  register(s, "paseo", { url: host.url });
  register(s, "alias", { server_url: "http://LOCALHOST:" + host.address.split(":")[1] + "/" });
  register(s, "wrong-machine", { url: host.url, machine: "other" });
  assert.deepEqual(host.calls, [], "registration must never probe the host");
  const list = () => s.background(["frontend", "list", "--json"]).then(parse<FrontendListing[]>);
  for (const version of ["0.13.2", "0.16.2"]) {
    host.version = version;
    const [first, alias, mismatch] = (await list()).filter((item) => item.adapter === "paseo");
    assert.equal(first.version, version);
    assert.deepEqual(first.settings, alias.settings);
    assert.equal(first.available, true);
    assert.ok(first.operations.includes("terminal-view"));
    assert.ok(first.operations.includes("install-plugin"));
    assert.ok(!first.operations.includes("focus") && !first.operations.includes("native-chat"));
    assert.match(mismatch.reason ?? "", /does not match.*machine/);
  }
  assert.equal(readJson<{ requirements: { paseo: string } }>(join(base, "paseo-plugin", "paseo-plugin.json"))?.requirements.paseo, PASEO_RANGE);
  host.pluginsEnabled = false;
  const disabled = (await list()).find(({ id }) => id === "paseo")!;
  assert.ok(disabled.operations.includes("install-plugin"));
  assert.ok(!disabled.operations.includes("dashboard"));
  host.pluginsEnabled = true;
  host.permissions = ["workspace.read"];
  assert.deepEqual((await list()).find(({ id }) => id === "paseo")?.operations, ["list-views"]);
  for (const version of ["0.13.1", "0.16.2-beta.1", "0.17.0"]) {
    host.version = version;
    const failed = (await list()).find(({ id }) => id === "paseo")!;
    assert.equal(failed.available, false);
    assert.equal(failed.reason, "Paseo " + PASEO_RANGE + " is required (daemon version " + version + ")");
  }
  host.version = "0.13.2";
  const doctor = await s.background(["doctor"]);
  assert.match(doctor.stdout, /paseo · available · adapter paseo 0\.13\.2/);
  await host.disconnected();
  assert.match((await list()).find(({ id }) => id === "paseo")?.reason ?? "", /not reachable/);
});

test("Paseo aliases attach once, project boards show the terminal, and install and close dispatch to the registered daemon", async (context) => {
  const s = fixture(context), host = await mockPaseo(context);
  host.version = "0.16.2";
  host.inventoryExtras.push({ id: "unrelated", name: "An older terminal without a workspace or cwd" });
  s.env.PASEO_HOME = join(s.temp, "paseo-home");
  const source = s.repo("repo");
  s.tp(["new", slug, "--repo", source]);
  host.workspaces.set("workspace-1", source);
  register(s, "paseo", { url: host.url, workspace: "workspace-1" });
  register(s, "alias", { server_url: "http://localhost:" + host.address.split(":")[1], workspace: "workspace-1" });
  const thread = s.json<ThreadRecord>(startArgs(slug, source, "attach"), { input: "Fixture task." });
  await waitState(s, thread.id, "idle");

  const attached = await Promise.all(["paseo", "alias", "paseo", "alias"].map(async (name) => parse<Attached>(await s.background(attach(thread.id, name)))));
  assert.equal(attached.filter(({ view }) => !view.reused).length, 1);
  const view = attached[0].view;
  assert.deepEqual([...new Set(attached.map(({ view }) => view.endpointKey))], [view.endpointKey]);
  assert.deepEqual([...new Set(attached.map(({ view }) => view.viewId))], [view.viewId]);
  assert.equal(host.calls.filter((call) => call === "create_terminal_request").length, 1);
  const terminal = host.terminals.get(view.viewId)!;
  assert.equal(terminal.command, process.execPath);
  assert.deepEqual(terminal.args, [tp, "--root", s.root, "view", "tui", slug, thread.id, "--launch-id", launchId(thread)]);
  assert.equal(terminal.cwd, source);
  assert.equal(terminal.workspaceId, "workspace-1");
  assert.ok(existsSync(join(s.root, slug, ".state", "views", "paseo", launchId(thread), view.endpointKey, "view.json")));

  for (const name of ["board", "context"]) {
    const result = parse<{ threads: { id: string; live: { views: ViewRef[] } }[] }>(await s.background([name, slug, "--json"]));
    assert.equal(result.threads[0].live.views[0].viewId, view.viewId);
  }
  const numberOfCalls = host.calls.length;
  const recorded = s.json<ViewRef[]>(["view", "list", slug, thread.id, "--frontend", "paseo"]);
  assert.equal(recorded[0].viewId, view.viewId);
  assert.equal(host.calls.length, numberOfCalls, "recorded listing works without a host call");
  const focus = await s.background(["thread", "focus", slug, thread.id, "--frontend", "paseo"]);
  assert.match(focus.stderr, /does not support focus/);
  for (let i = 0; i < 2; i++) {
    const installed = await s.background(["dashboard", "install", slug, "--frontend", "alias"]);
    assert.equal(installed.status, 0, installed.stderr);
    assert.match(installed.stdout, /Open TP Projects in the Paseo sidebar/);
  }
  assert.equal(host.calls.filter((call) => call === "plugin.directory.install.request").length, 1);
  assert.equal(host.calls.filter((call) => call === "plugin.reload.request").length, 1);
  const installed = host.installed!;
  const installation = readJson<Installation>(join(installed.path, "server", "installation.json"))!;
  assert.deepEqual(installation, { tp, root: s.root, node: process.execPath, project: slug, frontend: "alias" });
  assert.deepEqual(readJson(join(installed.path, "paseo-plugin.json")), readJson(join(base, "paseo-plugin", "paseo-plugin.json")));
  const plugin = commands(installation);
  const address = { project: slug, owner: thread.id, launchId: launchId(thread) };
  assert.deepEqual(await plugin.projects(), [{ name: "Paseo Case", slug, status: "active" }]);
  assert.equal((await plugin.snapshot(address) as TerminalSnapshot).launchId, address.launchId);
  assert.equal((await plugin.terminal(address) as Attached).view.viewId, view.viewId);
  const item = inboxWrite(Project.open(s.root, slug), "thread-state", thread.id, "fixture", "An Inbox item");
  await plugin.note(slug, thread.id, "Verified from the board");
  const { project: board } = await plugin.board(slug) as { project: { activity: { latest?: { text: string } }[]; inbox: { id: string }[] } };
  assert.equal(board.activity[0].latest?.text, "Verified from the board");
  assert.ok(board.inbox.some(({ id }) => id === item));
  assert.deepEqual(await plugin.done(slug, item), { count: 1 });

  const [closed] = parse<ViewRef[]>(await s.background(["view", "close", slug, thread.id, "--frontend", "alias", "--json"]));
  assert.equal(closed.viewId, view.viewId);
  assert.deepEqual(host.killed, [view.viewId]);
  assert.deepEqual(s.json(["view", "list", slug, thread.id]), []);
  assert.equal(live(s, thread.id).launch?.id, address.launchId);
});

test("Paseo reconciles lost create receipts and waits for an ambiguous late create before retrying", async (context) => {
  const s = fixture(context), host = await mockPaseo(context);
  const paseoHome = s.env.PASEO_HOME = join(s.temp, "paseo-home");
  mkdirSync(paseoHome);
  const publishDaemonPid = () => writeJson(join(paseoHome, "paseo.pid"), {
    listen: host.address, serverId: host.serverId, pid: host.instance, startedAt: new Date().toISOString(),
  });
  publishDaemonPid();
  const source = s.repo("repo");
  s.tp(["new", slug, "--repo", source]);
  register(s, "paseo", { url: host.url });
  const one = s.json<ThreadRecord>(startArgs(slug, source, "lost"), { input: "Fixture task." });
  await waitState(s, one.id, "idle");
  host.beforeCreate = async (terminal, peer) => { peer.terminate(); return terminal; };
  const first = parse<Attached>(await s.background(attach(one.id)));
  assert.equal(first.view.reused, false);
  assert.equal(parse<Attached>(await s.background(attach(one.id))).view.viewId, first.view.viewId);

  const two = s.json<ThreadRecord>(startArgs(slug, source, "late"), { input: "Fixture task." });
  await waitState(s, two.id, "idle");
  const gate = Promise.withResolvers<void>();
  host.beforeCreate = async (terminal, peer) => {
    peer.terminate();
    await gate.promise;
    return terminal;
  };
  try {
    const result = await s.background(attach(two.id));
    assert.equal(result.status, 1);
    assert.match((JSON.parse(result.stdout) as Attached).viewError ?? "", /creation was unconfirmed/);
    const retry = await s.background(attach(two.id));
    assert.equal(retry.status, 1);
    assert.match((JSON.parse(retry.stdout) as Attached).viewError ?? "", /Previous Paseo create is still unconfirmed/);
    assert.equal(host.calls.filter((call) => call === "create_terminal_request").length, 2);
  } finally { gate.resolve(); }
  await eventually(() => host.terminals.size === 2);
  assert.equal(parse<Attached>(await s.background(attach(two.id))).view.reused, true);
  assert.equal(host.calls.filter((call) => call === "create_terminal_request").length, 2);

  const three = s.json<ThreadRecord>(startArgs(slug, source, "unconfirmed"), { input: "Fixture task." });
  await waitState(s, three.id, "idle");
  host.beforeCreate = async (_terminal, peer) => {
    peer.terminate();
    return new Promise<never>(() => {});
  };
  assert.equal((await s.background(attach(three.id))).status, 1);
  await host.disconnected();
  await host.start();
  publishDaemonPid();
  host.beforeCreate = async (terminal) => terminal;
  assert.equal(parse<Attached>(await s.background(attach(three.id))).view.reused, false);
  assert.equal(host.terminals.size, 1);
});

test("a replaced launch rolls back only the Paseo terminal that this attach created", async (context) => {
  const s = fixture(context), host = await mockPaseo(context);
  const source = s.repo("repo");
  s.tp(["new", slug, "--repo", source]);
  register(s, "paseo", { url: host.url });
  for (const foreign of [false, true]) {
    const thread = s.json<ThreadRecord>(startArgs(slug, source, "stale-" + foreign), { input: "Fixture task." });
    await waitState(s, thread.id, "idle");
    const received = Promise.withResolvers<Terminal>(), gate = Promise.withResolvers<void>();
    host.beforeCreate = async (terminal, peer) => {
      const item = foreign ? { ...terminal, name: terminal.name.slice(0, -36) + randomUUID() } : terminal;
      received.resolve(item);
      await gate.promise;
      if (foreign) peer.terminate();
      return item;
    };
    const attaching = s.background(attach(thread.id));
    const terminal = await received.promise;
    const restarting = s.background(["thread", "restart", slug, thread.id, "--fresh", "--frontend", "cli", "--json"]);
    try {
      // Recording the new launch while create has no reply proves attach released project.lock.
      await eventually(() => live(s, thread.id).launch?.id !== launchId(thread));
    } finally { gate.resolve(); }
    parse<ThreadRecord>(await restarting);
    const result = await attaching;
    assert.equal(result.status, 1);
    assert.match((JSON.parse(result.stdout) as Attached).viewError ?? "", /no longer the current launch/);
    assert.equal(host.terminals.has(terminal.id), foreign);
    assert.equal(host.killed.includes(terminal.id), !foreign);
    assert.deepEqual(s.json(["view", "list", slug, thread.id]), []);
  }
});

test("restart reconciles pending Paseo terminal creation and an old launch can close a later receipt", async (context) => {
  const s = fixture(context), host = await mockPaseo(context), source = s.repo("repo");
  s.tp(["new", slug, "--repo", source]);
  register(s, "paseo", { url: host.url });
  for (const late of [false, true]) {
    const thread = s.json<ThreadRecord>(startArgs(slug, source, `pending-${late}`), { input: "Fixture task." });
    await waitState(s, thread.id, "idle");
    const received = Promise.withResolvers<Terminal>(), gate = Promise.withResolvers<void>();
    host.beforeCreate = async (terminal, peer) => {
      received.resolve(terminal);
      peer.terminate();
      await gate.promise;
      return terminal;
    };
    const attaching = s.background(attach(thread.id));
    const terminal = await received.promise;
    const oldLaunch = launchId(thread);
    const pending = join(s.root, slug, ".state", "views", "paseo", oldLaunch, endpointKey(host.url), "creation.json");
    try {
      assert.equal((await attaching).status, 1);
      assert.ok(existsSync(pending));
      if (!late) {
        gate.resolve();
        await eventually(() => host.terminals.has(terminal.id));
      }
      parse<ThreadRecord>(await s.background(["thread", "restart", slug, thread.id, "--fresh", "--frontend", "cli", "--json"]));
      if (late) {
        assert.ok(existsSync(pending));
        gate.resolve();
        await eventually(() => host.terminals.has(terminal.id));
        parse(await s.background(["view", "close", slug, thread.id, "--frontend", "paseo", "--launch-id", oldLaunch, "--json"]));
      }
      assert.ok(!existsSync(pending) && !host.terminals.has(terminal.id));
      assert.ok(host.killed.includes(terminal.id));
    } finally { gate.resolve(); }
  }
});

test("unconfirmed Paseo creation without a PID receipt can be closed or expire", async (context) => {
  const s = fixture(context), host = await mockPaseo(context);
  s.env.PASEO_HOME = join(s.temp, "empty-paseo-home");
  const source = s.repo("repo");
  s.tp(["new", slug, "--repo", source]);
  register(s, "paseo", { url: host.url });
  const thread = s.json<ThreadRecord>(startArgs(slug, source, "no-pid"), { input: "Fixture task." });
  await waitState(s, thread.id, "idle");
  const dir = join(s.root, slug, ".state", "views", "paseo", launchId(thread), endpointKey(host.url));
  const creation = join(dir, "creation.json");
  const close = (explicit: boolean) => s.background(["view", "close", slug, thread.id, ...(explicit ? ["--frontend", "paseo"] : []), "--json"]);
  const attachNormally = async () => {
    host.beforeCreate = async (terminal) => terminal;
    const receipt = parse<Attached>(await s.background(attach(thread.id)));
    assert.equal(receipt.view.reused, false);
    assert.equal(existsSync(creation), false);
    parse<ViewRef[]>(await close(true));
  };
  const lostBeforeCreate = async () => {
    host.beforeCreate = async (_terminal, peer) => {
      peer.terminate();
      return new Promise<never>(() => {});
    };
    const first = await s.background(attach(thread.id));
    assert.equal(first.status, 1);
    assert.match(first.stdout, /view close paseo-case t-0001 --frontend paseo/);
    assert.equal(existsSync(join(dir, "view.json")), false);
    return readJson<{ name: string; serverId: string; instance?: string; createdAt?: number }>(creation)!;
  };
  const attempt = await lostBeforeCreate();
  assert.equal(attempt.instance, undefined);
  assert.equal(typeof attempt.createdAt, "number");
  await host.disconnected();
  await host.start();
  assert.match((await s.background(attach(thread.id))).stdout, /Previous Paseo create is still unconfirmed.*view close/);
  const [closed] = parse<ViewRef[]>(await close(true));
  assert.equal(closed.locator.name, attempt.name);
  assert.deepEqual(host.killed, []);
  await attachNormally();

  // Earlier releases recorded only the attempt name and daemon ID.
  const earlier = await lostBeforeCreate();
  writeJson(creation, { name: earlier.name, serverId: earlier.serverId });
  const [legacy] = parse<ViewRef[]>(await close(false));
  assert.equal(legacy.locator.name, earlier.name);
  assert.equal(existsSync(creation), false);
  for (const legacy of [false, true]) {
    const { name, serverId } = await lostBeforeCreate();
    const aged = Date.now() - 61_000;
    writeJson(creation, { name, serverId, ...(legacy ? {} : { createdAt: aged }) });
    if (legacy) utimesSync(creation, new Date(aged), new Date(aged));
    await attachNormally();
  }

  const complete = Promise.withResolvers<void>();
  host.beforeCreate = async (terminal, peer) => {
    peer.terminate();
    await complete.promise;
    return terminal;
  };
  try {
    assert.equal((await s.background(attach(thread.id))).status, 1);
    assert.equal(host.terminals.size, 0);
  } finally { complete.resolve(); }
  await eventually(() => host.terminals.size === 1);
  const [late] = host.terminals.values();
  const other = { ...late, id: randomUUID(), name: late.name.slice(0, -36) + randomUUID() };
  host.terminals.set(other.id, other);
  parse<ViewRef[]>(await close(true));
  assert.deepEqual([...host.terminals.keys()], [other.id]);
  assert.equal(host.killed.at(-1), late.id);
  assert.equal(existsSync(creation), false);
});

test("Paseo rejects a mismatched workspace and clears stale bindings without touching a replacement daemon's terminal", async (context) => {
  const s = fixture(context), host = await mockPaseo(context);
  const source = s.repo("repo");
  s.tp(["new", slug, "--repo", source]);
  host.workspaces.set("expected", source);
  register(s, "paseo", { url: host.url, workspace: "expected", machine: host.serverId });
  const thread = s.json<ThreadRecord>(startArgs(slug, source, "workspace"), { input: "Fixture task." });
  await waitState(s, thread.id, "idle");
  const close = () => s.background(["view", "close", slug, thread.id, "--frontend", "paseo", "--json"]).then(parse<ViewRef[]>);
  host.beforeCreate = async (terminal) => ({ ...terminal, workspaceId: "different" });
  for (let i = 0; i < 2; i++) {
    const result = await s.background(attach(thread.id));
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Paseo returned a different terminal/);
    assert.deepEqual(s.json(["view", "list", slug, thread.id]), []);
  }
  assert.equal(host.calls.filter((call) => call === "create_terminal_request").length, 1);
  const [wrong] = host.terminals.keys();
  await close();
  assert.deepEqual(host.killed, [wrong]);
  host.beforeCreate = async (terminal) => terminal;
  const { view } = parse<Attached>(await s.background(attach(thread.id)));
  host.serverId = "replacement-paseo";
  assert.equal((await close())[0].viewId, view.viewId);
  assert.ok(host.terminals.has(view.viewId));
  assert.deepEqual(host.killed, [wrong]);
  assert.deepEqual(s.json(["view", "list", slug, thread.id]), []);
});

test("Paseo disconnect and restart leave the runner, Safehouse grant, worktree and occupied slot intact", async (context) => {
  const s = fixture(context), host = await mockPaseo(context);
  const source = s.repo("repo");
  s.tp(["new", slug, "--repo", source]);
  s.tp(["set", slug, "max_parallel_threads", "1"]);
  register(s, "paseo", { url: host.url });
  const options = { input: "Fixture task.", env: { TP_CODEX_ACP: join(s.tools, "acp-wait") } };
  const thread = s.json<ThreadRecord>(startArgs(slug, source, "blocked"), options);
  const blocked = await waitState(s, thread.id, "blocked"), [request] = blocked.interactions;
  const describe = () => {
    const row = live(s, thread.id);
    return { id: row.launch?.id, pid: row.live.pid, grant: row.grant_status.effective?.fingerprint, cwd: row.cwd };
  };
  const before = describe();
  assert.ok(before.pid && before.grant && existsSync(before.cwd));
  const limited = () => {
    assert.match(s.fail(startArgs(slug, source, "extra"), options).stderr, /parallel thread limit reached/);
    assert.deepEqual(s.runDirs(slug), [before.id]);
  };
  limited();
  const attached = parse<Attached>(await s.background(attach(thread.id)));
  const first = host.terminals.get(attached.view.viewId)!;
  const runningView = terminalProcess(context, first.command, first.args, s.env);
  await eventually(() => runningView.output().includes(request.id));
  await host.disconnected();
  runningView.child.kill("SIGHUP");
  await runningView.closed;
  assert.deepEqual(describe(), before);
  assert.equal(snapshot(s, thread.id).interactions[0].id, request.id);
  limited();
  const offline = parse<{ viewErrors: { adapter: string; message: string }[]; threads: { live: { pid: number } }[] }>(
    await s.background(["board", slug, "--json"]));
  assert.equal(offline.threads[0].live.pid, before.pid);
  assert.equal(offline.viewErrors[0].adapter, "paseo");
  assert.match(offline.viewErrors[0].message, /not reachable/);

  await host.start();
  // Even a recycled terminal ID cannot give a stale binding authority over an unrelated terminal.
  host.terminals.set(first.id, { ...first, name: "Unrelated terminal" });
  const stale = parse<ViewRef[]>(await s.background(["view", "close", slug, thread.id, "--frontend", "paseo", "--json"]));
  assert.equal(stale[0].viewId, first.id);
  assert.deepEqual(host.killed, []);
  const reattached = parse<Attached>(await s.background(attach(thread.id)));
  assert.equal(reattached.view.reused, false);
  assert.notEqual(reattached.view.viewId, first.id);
  assert.deepEqual(describe(), before);
  limited();
  const second = host.terminals.get(reattached.view.viewId)!;
  const newView = terminalProcess(context, second.command, second.args, s.env);
  await eventually(() => newView.output().includes(request.id));
  newView.send("/answer " + request.id + " allow");
  await waitState(s, thread.id, "idle");
  await eventually(() => /Interaction (decided|answered)/.test(newView.output()));
  assert.deepEqual(describe(), before);
});

test("the shared TUI renders the first snapshot, replays ordered events and resets stale cursors and replaced launches", { timeout: 45_000 }, async (context) => {
  const s = fixture(context);
  const source = s.repo("repo");
  s.tp(["new", slug, "--repo", source]);
  const thread = s.json<ThreadRecord>(startArgs(slug, source, "tui"), { input: "Fixture task." });
  const id = thread.id, first = launchId(thread);
  await waitState(s, id, "idle");
  const openTui = (...args: string[]) => terminalProcess(context, process.execPath,
    [tp, "--root", s.root, "view", "tui", slug, id, ...args], s.env);
  const initial = openTui();
  await eventually(() => initial.output().includes("Fixture done"));
  assert.match(initial.output(), new RegExp(slug + "/" + id + ".*idle.*" + first));
  assert.match(initial.output(), /Approved in fixture/);
  initial.send("/cursor");
  const cursor = await eventually(() => /^Cursor (\S+)/m.exec(initial.output())?.[1]);
  initial.send("/quit");
  assert.equal((await initial.closed)[0], 0);

  const prompt = (text: string, idempotency: string) => {
    s.tp(["thread", "prompt", slug, id, "--text", text, "--launch-id", first, "--request-id", idempotency]);
  };
  prompt("missed while away one", "one");
  await waitState(s, id, "idle");
  prompt("missed while away two", "two");
  await waitState(s, id, "idle");
  const resumed = openTui("--cursor", cursor);
  await eventually(() => resumed.output().includes("missed while away two"));
  assert.match(resumed.output(), /You: missed while away one[\s\S]*You: missed while away two/);
  assert.doesNotMatch(resumed.output(), /You: Read /);
  resumed.send("/quit");
  assert.equal((await resumed.closed)[0], 0);

  const events = join(s.root, slug, ".state", "runs", first, "events.jsonl");
  const retained = readFileSync(events, "utf8").trimEnd().split("\n").slice(-3);
  assert.ok(JSON.parse(retained[0]).seq > Number(cursor.split(":")[1]) + 1);
  writeAtomic(events, retained.join("\n") + "\n");
  const reset = openTui("--cursor", cursor);
  await eventually(() => reset.output().includes("Cursor is stale. Replaying retained events."));
  assert.match(reset.output(), /Approved in fixture/);
  assert.doesNotMatch(reset.output(), /You: missed while away one/);

  const pinned = openTui("--launch-id", first);
  await eventually(() => pinned.output().includes(first));
  const restarted = s.json<ThreadRecord>(["thread", "restart", slug, id, "--fresh", "--frontend", "cli"]);
  const next = launchId(restarted);
  assert.notEqual(first, next);
  await eventually(() => reset.output().includes("Launch changed. Replaying the current launch.") && reset.output().includes(next));
  await eventually(() => pinned.output().includes("This view is read-only.") && pinned.output().includes(next));
  pinned.send("stale pinned message");
  await eventually(() => pinned.output().split("This view is read-only.").length === 3);
  assert.doesNotMatch(pinned.output(), /Prompt queued|Launch changed\. Replaying/);
  await waitState(s, id, "idle");
  assert.match(s.fail(["thread", "prompt", slug, id, "--text", "stale message", "--launch-id", first, "--request-id", "stale"]).stderr,
    /no longer current/);
  assert.equal(s.json(["thread", "delivery", slug, id, "--request-id", "stale"]), null);
  reset.send("wait for interrupt");
  const current = await eventually(() => {
    const frame = snapshot(s, id);
    return frame.state === "working" && frame.turn && frame;
  });
  assert.match(s.fail(["thread", "stop", slug, id, "--launch-id", first]).stderr, /no longer current/);
  assert.equal(snapshot(s, id).turn, current.turn);
  await eventually(() => reset.output().includes("You: wait for interrupt"));
  assert.doesNotMatch(pinned.output(), /You: wait for interrupt/);
  reset.send("/stop");
  await waitState(s, id, "idle");
  await eventually(() => reset.output().includes("Interrupt requested"));

  reset.send("ask structured");
  const asked = await waitState(s, id, "blocked");
  const [question] = asked.interactions;
  assert.match(s.fail(["interaction", "answer", slug, question.id, "--text", "json", "--launch-id", first]).stderr, /no longer current/);
  await eventually(() => reset.output().includes(question.id));
  reset.send("/answer " + question.id + " json");
  await eventually(() => reset.output().includes("Format json"));
  assert.equal(snapshot(s, id).launchId, next);
});

test("the shared TUI preserves message chunks and their whitespace across separate polls", async (context) => {
  const s = fixture(context);
  const source = s.repo("repo");
  s.tp(["new", slug, "--repo", source]);
  const thread = s.json<ThreadRecord>(startArgs(slug, source, "chunks"), { input: "Fixture task." });
  await waitState(s, thread.id, "idle");
  const app = terminalProcess(context, process.execPath, [tp, "--root", s.root, "view", "tui", slug, thread.id], s.env);
  await eventually(() => app.output().includes("Fixture done"));
  const events = join(s.root, slug, ".state", "runs", launchId(thread), "events.jsonl");
  let { seq } = JSON.parse(readFileSync(events, "utf8").trimEnd().split("\n").at(-1)!) as { seq: number };
  const update = (change: object) => appendFileSync(events, JSON.stringify({
    seq: ++seq, direction: "in", at: new Date().toISOString(),
    message: { method: "session/update", params: { update: change } },
  }) + "\n");
  const chunk = (text: string) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  chunk("\nStream ");
  await eventually(() => app.output().endsWith("\nStream "));
  const title = "Read\x1b]0;fake-title\x07\nSCRIPT LINE ONE\nSCRIPT LINE TWO";
  const toolCallId = "retained-only";
  update({ sessionUpdate: "tool_call_update", toolCallId, title, rawInput: { command: "printf PRIVATE_COMMAND" } });
  await eventually(() => app.output().endsWith("Tool: Read…\n"));
  for (let count = 0; count < 4; count++) update({ sessionUpdate: "tool_call_update", toolCallId, title, rawOutput: { lines: count } });
  update({ sessionUpdate: "tool_call_update", toolCallId, title, status: "in_progress" });
  chunk("New stream ");
  await eventually(() => app.output().endsWith("New stream "));
  update({ sessionUpdate: "tool_call_update", toolCallId, title, status: "completed", rawOutput: {
    summary: "saved\x1bPdiscard\x1b\\\u202e\nRESULT DETAIL", stdout: "PRIVATE_STDOUT", stderr: "PRIVATE_STDERR",
  }, content: [{ type: "diff", path: "private.txt", oldText: "PRIVATE_OLD", newText: "PRIVATE_NEW" }] });
  update({ sessionUpdate: "tool_call_update", toolCallId, title, status: "completed", rawOutput: { summary: "duplicate completion" } });
  update({ sessionUpdate: "tool_call_update", toolCallId, title });
  update({ sessionUpdate: "agent_thought_chunk", content: { text: "a hidden thought" } });
  chunk(" keeps\u001b ");
  await eventually(() => app.output().endsWith("\nNew stream  keeps "));
  chunk("both spaces.");
  await eventually(() => app.output().endsWith("\nNew stream  keeps both spaces."));
  update({ sessionUpdate: "tool_call", title: "Boundary" });
  await eventually(() => /New stream  keeps both spaces\.\nTool: Read… · completed[^\n]* · saved…\nTool: Boundary\n$/.test(app.output()));
  assert.equal(app.output().match(/^Tool: Read.*$/gm)?.length, 2);
  update({ sessionUpdate: "tool_call_update", toolCallId: "orphan-failure", title: "Orphan\nSCRIPT LINE THREE", status: "failed" });
  update({ sessionUpdate: "tool_call_update", toolCallId: "orphan-failure", rawOutput: "ignored failure detail" });
  update({ sessionUpdate: "plan", entries: [{ content: "Finish", status: "completed" }] });
  await eventually(() => app.output().endsWith("Plan: [completed] Finish\n"));
  assert.deepEqual(app.output().match(/^Tool: Orphan.*$/gm), ["Tool: Orphan… · failed"]);
  writeFileSync(join(thread.thread_dir, "report.md"), "Live report\x1b]0;bogus\x07 👩‍💻");
  await eventually(() => app.output().includes("Live report 👩‍💻"));
  assert.doesNotMatch(app.output(), /[\x1b\x90\x9b\x9d\u202e▸▾]|fake-title|discard|hidden thought|bogus|SCRIPT LINE|RESULT DETAIL|duplicate completion|ignored failure detail|PRIVATE_|Ctrl\+[OT]|Mouse wheel/);
  const beforeHelp = app.output().length;
  app.send("/help");
  await eventually(() => app.output().length > beforeHelp);
  assert.equal(app.output().slice(beforeHelp), "Type a prompt or use /stop, /answer ID VALUE, /decline ID, /cursor, /refresh, /help or /quit.\n");
  app.send("/quit");
  assert.equal((await app.closed)[0], 0);
});

test("coordinator attach and TUI never open a runner or hand a legacy pane over", async (context) => {
  const s = fixture(context), host = await mockPaseo(context);
  s.tp(["new", slug]);
  register(s, "paseo", { url: host.url });
  assert.equal(parse<{ state: string }>(await s.background(["coordinator", "attach", slug, "--frontend", "paseo", "--json"])).state, "unstarted");
  assert.deepEqual(s.runDirs(slug), []);
  const record = join(s.root, slug, ".state", "coordinator.json");
  assert.equal(existsSync(record), false);
  const unstarted = terminalProcess(context, process.execPath, [tp, "--root", s.root, "view", "tui", slug, "coordinator"], s.env);
  await eventually(() => unstarted.output().includes("unstarted · launch none"));
  unstarted.send("/quit");
  await unstarted.closed;
  const legacy: CoordinatorRecord = { launch: { id: "c4df246", ui: "tern", block: 42, confirmed: true }, profile: "codex" };
  writeJson(record, legacy);
  const ternLog = join(s.temp, "tern-calls");
  const tern = join(s.tools, "tern");
  writeFileSync(tern, "#!/bin/sh\nprintf 'called\\n' >> '" + ternLog + "'\nexit 1\n", { mode: 0o700 });
  s.env.TP_TERN = tern;
  assert.equal(s.json<{ state: string }>(["coordinator", "attach", slug, "--frontend", "cli"]).state, "legacy");
  const view = terminalProcess(context, process.execPath, [tp, "--root", s.root, "view", "tui", slug, "coordinator"], s.env);
  await eventually(() => view.output().includes("This launch is running in a legacy pane."));
  view.send("do not start");
  await eventually(() => view.output().includes("Wait for an attached TP launch"));
  assert.deepEqual(readJson(record), legacy);
  assert.deepEqual(s.runDirs(slug), []);
  assert.equal(host.terminals.size, 0);
  assert.equal(existsSync(ternLog), false);
});

test("independent CLI launches, offline ticker and cleanup make zero calls to either installed host", async (context) => {
  const s = fixture(context), host = await mockPaseo(context);
  const source = s.repo("repo");
  const tern = join(s.tools, "tern"), log = join(s.temp, "tern-calls");
  writeFileSync(tern, "#!/bin/sh\nprintf 'called\\n' >> '" + log + "'\nexit 1\n", { mode: 0o700 });
  s.env.TP_TERN = tern;
  s.tp(["new", slug, "--repo", source]);
  register(s, "paseo", { url: host.url });
  s.tp(["frontend", "add", "tern", "--adapter", "tern"]);
  s.tp(["set", slug, "pr_checks", "false"]);
  s.tp(["open", slug, "--frontend", "cli", "--no-ticker"]);
  const thread = s.json<ThreadRecord>(startArgs(slug, source, "plain"), { input: "Fixture task." });
  await waitState(s, thread.id, "idle");
  s.tp(["thread", "prompt", slug, thread.id, "--text", "CLI-only follow-up", "--launch-id", launchId(thread)]);
  await waitState(s, thread.id, "idle");
  s.tp(["board", slug]);
  s.tp(["ticker", "tick", slug]);
  s.tp(["thread", "resolve", slug, thread.id]);
  s.tp(["gc", slug, "--dry-run"]);
  // Let the HTTP server deliver any connection the fixture's synchronous commands could have made.
  await sleep(50);
  assert.deepEqual(host.calls, []);
  assert.equal(host.connections, 0);
  assert.equal(readText(log), "");
});
