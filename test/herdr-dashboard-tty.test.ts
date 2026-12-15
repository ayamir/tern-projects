import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { runDashboard } from "../herdr-plugin/dashboard.ts";
import { commands } from "../herdr-plugin/commands.ts";
import { projectRows } from "../herdr-plugin/dashboard-format.ts";
import { focusedProject } from "../herdr-plugin/index.ts";
import type { DashboardProject } from "../orchestrator/dashboard.ts";
import { herdrEndpointKey, hostAt } from "../orchestrator/frontends/herdr-host.ts";
import { projectWorkspace } from "../orchestrator/frontends/herdr-workspaces.ts";
import { displayWidth } from "../orchestrator/frontends/tui-format.ts";
import type { TerminalSnapshot } from "../orchestrator/frontends/terminal-view.ts";
import type { Interaction } from "../orchestrator/interactions.ts";
import { readText, writeJson } from "../orchestrator/lib.ts";
import { Project } from "../orchestrator/project.ts";
import type { ThreadRecord } from "../orchestrator/types.ts";
import { mockHerdr } from "./fixtures/herdr.ts";
import { terminalProcess } from "./fixtures/paseo.ts";
import { base, eventually, fixture, startArgs } from "./fixtures/runs.ts";
import { settleTTY, terminalIO } from "./fixtures/tui.ts";

type TP = Parameters<typeof runDashboard>[0];
const launchId = "a".repeat(8) + "-1111-4111-9111-" + "a".repeat(12);
const permission: Interaction = {
  id: "permission", kind: "permission", state: "pending", method: "session/request_permission", at: "", params: {},
  title: "Run fixture", options: [{ name: "Allow once", optionId: "allow", kind: "allow_once" }, { name: "Deny", optionId: "deny", kind: "reject_once" }],
};

function dashboardFixture() {
  const threads: DashboardProject["threads"] = Array.from({ length: 14 }, (_, index) => ({
    id: "t-" + String(index + 1).padStart(4, "0"), title: "修复中文 👩‍💻 " + (index + 1),
    state: index === 0 ? "blocked" : "working", group: "working", role: "worker", progress: { percent: 42, activity: "正在验证" },
    research: undefined, views: [], interactions: index === 0 ? [permission] : [], pr: { url: "https://github.com/example/fixture/pull/1", state: "OPEN" },
  }));
  const board: DashboardProject = {
    slug: "first", name: "中文项目 🌿", status: "active", threads, resolvedThreads: [],
    viewErrors: [], frontends: [], coordinator: { state: "idle", profile: "fixture", views: [], interactions: [] },
    activity: [], inbox: [{ id: "item-1", summary: "验证收件箱", body: "处理中" }],
  };
  const calls: unknown[][] = [];
  const snapshot = (owner: string): TerminalSnapshot => ({
    project: "first", owner, title: "", state: "blocked", launchId, turn: "turn", interactions: [permission],
  });
  let refreshes = 0;
  const tp: TP = {
    async board(project) { refreshes++; return { project: project === "first" ? board : { ...board, name: "Project Two", slug: "second" } }; },
    async projects() { return [board, { name: "Project Two", slug: "second", status: "active" }].map(({ slug, name, status }) => ({ slug, name, status: status! })); },
    async quota() { return { sources: [{ id: "fixture-quota", subscriptions: [] }] }; },
    async snapshot(project, owner) { return { ...snapshot(owner), project }; },
    async activity(_project, id) { const row = threads.find((thread) => thread.id === id)!; return { ...row, count: 0, status: "open", pinned: false }; },
    async open(...args) { calls.push(["open", ...args]); return { view: { viewId: "focused" } }; },
    async prompt(...args) { calls.push(["prompt", ...args]); return { state: "queued" }; },
    async stop(...args) { calls.push(["stop", ...args]); return { state: "interrupt requested" }; },
    async done(...args) { calls.push(["done", ...args]); return { count: 1 }; },
    async note(...args) { calls.push(["note", ...args]); return tp.activity(args[0], args[1]); },
    async answer(...args) { calls.push(["answer", ...args]); return { ...permission, state: "decided" }; },
  };
  return { board, tp, calls, refreshes: () => refreshes };
}

const selected = (screen: string) => /▸ ([^│]+)/.exec(screen)?.[1].trim() ?? "";
async function send(io: ReturnType<typeof terminalIO>, text: string) {
  io.send(text);
  await settleTTY();
}

test("Quota rows show compact local resets without opening details", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 15, 0, 30).getTime() });
  const cases = [
    { name: "same day", resetsAt: new Date(2026, 11, 15, 1, 5).toISOString(), reset: "01:05" },
    { name: "next day", resetsAt: new Date(2026, 11, 20, 6, 59).toISOString(), reset: "12-20 06:59" },
    { name: "next year", resetsAt: new Date(2027, 0, 1, 6, 59).toISOString(), reset: "2027-01-01 06:59" },
    { name: "no reset" },
    { name: "invalid reset", resetsAt: "not-a-date" },
  ];
  const quota = { updated: "", sources: [{ id: "claude", subscriptions: [{
    provider: "claude", name: "Claude", windows: cases.map(({ name, resetsAt }) => ({ name, remaining: 64, resetsAt })),
  }] }] };
  const rows = projectRows(undefined, "Quota", quota);
  for (const [index, { reset, resetsAt }] of cases.entries()) {
    assert.equal(rows[index].summary.map(({ text }) => text).join(""),
      "Claude · " + cases[index].name + " · 64% left" + (reset ? " · Resets " + reset : ""));
    assert.deepEqual(rows[index].detail, ["claude", ...(resetsAt ? ["Resets " + resetsAt] : [])]);
  }
  const io = terminalIO(100, 16);
  const fixture = dashboardFixture();
  fixture.tp.quota = async () => quota;
  const done = runDashboard(fixture.tp, "first", io);
  context.after(async () => { io.send("\x03"); await done; });
  await settleTTY();
  await send(io, "4");
  assert.match(io.screen(), /same day · 64% left · Resets 01:05/);
  assert.match(io.screen(), /next day · 64% left · Resets 12-20 06:59/);
  assert.match(io.screen(), /next year · 64% left · Resets 2027-01-01 06:59/);
  await send(io, "\r");
  assert.ok(io.screen().includes("Resets " + cases[0].resetsAt));
  await send(io, "q");
  await done;
});

test("dashboard pages, switches tabs and projects, preserves the selected ID on refresh and restores the terminal on q", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const io = terminalIO(84, 15);
  const fixture = dashboardFixture();
  const done = runDashboard(fixture.tp, "first", io);
  context.after(async () => { io.send("\x03"); await done; });
  await settleTTY();
  assert.match(io.writes[0], /\x1b\[\?1049h\x1b\[\?25l/);
  assert.match(io.screen(), /中文项目 🌿.*active/);
  assert.equal(displayWidth(io.screen().split("│").slice(1, 2)[0]) + 2, 84);
  assert.match(selected(io.screen()), /^coordinator/);
  assert.match(io.screen(), /t-0001.*\[blocked\].*! 1 pending.*42%.*PR #1 open.*修复中文 👩‍💻/);
  await send(io, "\x1b[6~");
  assert.match(selected(io.screen()), /^t-0006/);
  assert.doesNotMatch(io.screen(), /t-0001/);
  await send(io, "\x1b[5~");
  assert.match(selected(io.screen()), /^coordinator/);
  await send(io, "\x1b[6~");
  fixture.board.threads.unshift({ ...fixture.board.threads[0], id: "t-0100" });
  context.mock.timers.tick(1999);
  assert.equal(fixture.refreshes(), 1);
  context.mock.timers.tick(1);
  await settleTTY();
  assert.equal(fixture.refreshes(), 2);
  assert.match(selected(io.screen()), /^t-0006/);

  await send(io, "\t");
  assert.match(io.screen(), /n Note/);
  await send(io, "\x1b[Z");
  assert.match(io.screen(), /Enter Open/);
  await send(io, "3");
  assert.match(io.screen(), /验证收件箱.*d Mark read/);
  await send(io, "4");
  assert.match(io.screen(), /Quota/);
  await send(io, "5");
  assert.match(io.screen(), /No registered frontends/);
  await send(io, "p");
  assert.match(io.screen(), /Switch project.*Project Two/);
  await send(io, "j\r");
  assert.match(io.screen(), /Project Two.*active/);
  io.resize(65, 18);
  assert.match(io.writes.at(-1)!, /\x1b\[\?2026h.*\x1b\[2J/);
  assert.equal(displayWidth(io.screen().split("│").slice(1, 2)[0]) + 2, 65);
  await send(io, "q");
  await done;
  assert.deepEqual(io.modes, [true, false]);
  assert.match(io.writes.at(-1)!, /\x1b\[\?1049l\x1b\[\?25h$/);
  const count = fixture.refreshes();
  context.mock.timers.tick(2_000);
  assert.equal(fixture.refreshes(), count);
});

test("dashboard pauses refresh in dialogs and dispatches approval, stop, prompt, note and Inbox actions", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const io = terminalIO();
  const fixture = dashboardFixture();
  const done = runDashboard(fixture.tp, "first", io);
  context.after(async () => { io.send("\x03"); await done; });
  await settleTTY();
  await send(io, "\x1b[B" + "a");
  assert.match(io.screen(), /Approval · t-0001.*1\. Allow once.*2\. Deny/);
  const before = fixture.refreshes();
  context.mock.timers.tick(4_000);
  await settleTTY();
  assert.equal(fixture.refreshes(), before);
  await send(io, "j\r");
  await send(io, "s");
  await send(io, "n");
  await send(io, "输入Ａ👍\x1b[200~\n确认\x1b[201~");
  assert.match(io.screen(), /Prompt · t-0001.*输入Ａ👍 确认/);
  await send(io, "\r");
  await send(io, "2n");
  await send(io, "记录中文\r");
  await send(io, "3d");
  assert.deepEqual(fixture.calls, [
    ["answer", "first", "t-0001", "permission", { option: "deny" }, launchId],
    ["stop", "first", "t-0001"],
    ["prompt", "first", "t-0001", "输入Ａ👍 确认", launchId],
    ["note", "first", "t-0001", "记录中文"],
    ["done", "first", "item-1"],
  ]);
  await send(io, "1?");
  assert.match(io.screen(), /Keyboard shortcuts/);
  io.send("\x1b");
  await sleep(550);
  assert.doesNotMatch(io.screen(), /Keyboard shortcuts/);
  assert.deepEqual(io.modes, [true]);
  await send(io, "\r");
  await done;
  assert.deepEqual(fixture.calls.at(-1), ["open", "first", "t-0001"]);
  assert.deepEqual(io.modes, [true, false]);
});

test("Escape closes the dashboard at the top level and a pasted command cannot close it", async () => {
  const io = terminalIO();
  const fixture = dashboardFixture();
  const done = runDashboard(fixture.tp, "first", io);
  await settleTTY();
  await send(io, "\x1b[200~q\x1b[201~");
  assert.deepEqual(io.modes, [true]);
  io.send("\x1b");
  await done;
  assert.deepEqual(io.modes, [true, false]);
  assert.match(io.writes.at(-1)!, /\x1b\[\?1049l/);
});

test("the dashboard prompt dialog delivers pasted ZWJ emoji to the existing launch", async (context) => {
  const s = fixture(context), repo = s.repo("repo"), slug = "joiners";
  s.tp(["new", slug, "--repo", repo]);
  const thread = s.json<ThreadRecord>(startArgs(slug, repo, "emoji"), { input: "Fixture task." });
  assert.ok(thread.launch);
  const tp = commands({ root: s.root, frontend: "cli" });
  const dir = join(s.root, slug, ".state", "runs", thread.launch.id);
  await eventually(() => s.json<TerminalSnapshot>(["view", "snapshot", slug, thread.id]).state === "idle");
  const io = terminalIO();
  const done = runDashboard(tp, slug, io);
  context.after(async () => { io.send("\x03"); await done; });
  await eventually(() => io.screen().includes(thread.id));
  await send(io, "\x1b[Bn");
  await eventually(() => io.screen().includes("Prompt · " + thread.id));
  const text = "提交 👩‍💻 وا\u200cژه";
  await send(io, "\x1b[200~" + text + "\x1b[201~");
  assert.match(io.screen(), /提交 👩‍💻 وا\u200cژه/);
  await send(io, "\r");
  await eventually(() => readText(join(dir, "events.jsonl")).split("\n").some((line) => line.includes(JSON.stringify(text))));
  await eventually(() => io.screen().includes("Prompt "));
  await send(io, "q");
  await done;
});

test("the dashboard uses action context, popup context and session focus in order within its installed root", async (context) => {
  const s = fixture(context), host = await mockHerdr(context, s), connection = hostAt(host.socket);
  s.tp(["new", "first"]);
  s.tp(["new", "second"]);
  const elsewhere = join(s.temp, "other-root");
  s.tp(["--root", elsewhere, "new", "outside"]);
  const first = await projectWorkspace(Project.open(s.root, "first"), connection);
  const second = await projectWorkspace(Project.open(s.root, "second"), connection);
  const outside = await projectWorkspace(Project.open(elsewhere, "outside"), connection);
  const contextJson = (workspace_id: string) => JSON.stringify({ workspace_id, cwd: elsewhere, tp_project: "outside" });
  host.focusedWorkspace = first;
  const action = terminalProcess(context, process.execPath, [join(base, "herdr-plugin", "index.ts"), "open"], {
    ...s.env, HERDR_SOCKET_PATH: host.socket, HERDR_PLUGIN_CONTEXT_JSON: contextJson(second),
  });
  assert.deepEqual(await action.closed, [0, null], action.output());
  const open = host.calls.at(-1)!;
  assert.equal(open.method, "plugin.pane.open");
  assert.equal(open.params.entrypoint, "dashboard");
  assert.deepEqual(open.params.env, { TP_HERDR_TRIGGER_WORKSPACE: second });
  assert.equal(open.params.workspace_id, undefined);

  const snapshots = () => host.calls.filter(({ method }) => method === "session.snapshot").length;
  const examples = [
    { env: { ...open.params.env, HERDR_PLUGIN_CONTEXT_JSON: contextJson(first) }, focus: first, selected: second, snapshot: 0 },
    { env: { TP_HERDR_TRIGGER_WORKSPACE: "../w1", HERDR_PLUGIN_CONTEXT_JSON: contextJson(second) }, focus: first, selected: second, snapshot: 0 },
    { env: { HERDR_PLUGIN_CONTEXT_JSON: '{"workspace_id":true}' }, focus: second, selected: second, snapshot: 1 },
    { env: { ...open.params.env, TP_HERDR_TRIGGER_WORKSPACE: outside, HERDR_PLUGIN_CONTEXT_JSON: contextJson(second) }, focus: second, selected: first, snapshot: 0 },
  ];
  for (const example of examples) {
    host.focusedWorkspace = example.focus;
    const before = snapshots();
    const io = terminalIO();
    const { tp } = dashboardFixture();
    const suggestion = focusedProject(s.root, host.socket, example.env);
    const done = runDashboard(tp, undefined, io, suggestion);
    context.after(async () => { io.send("\x03"); await done; });
    if (example.selected === second) await eventually(() => io.screen().includes("Project Two"));
    else await eventually(() => /中文项目.*Workspace is unlinked/.test(io.screen()));
    assert.equal(snapshots() - before, example.snapshot);
    host.focusedWorkspace = example.selected === second ? first : second;
    await send(io, "r");
    assert.equal(/Project Two/.test(io.screen()), example.selected === second);
    assert.equal(snapshots() - before, example.snapshot, "the popup resolves its opening workspace once");
    await send(io, "q");
    await done;
  }

  const fixed = terminalIO(), { tp } = dashboardFixture();
  const fixedDone = runDashboard(tp, "first", fixed, focusedProject(s.root, host.socket, open.params.env));
  context.after(async () => { fixed.send("\x03"); await fixedDone; });
  await settleTTY();
  assert.match(fixed.screen(), /中文项目/);
  assert.doesNotMatch(fixed.screen(), /Project Two/);
  await send(fixed, "q");
  await fixedDone;
});

test("a manual project choice resets selection and invalidates older results even after switching back", async (context) => {
  const io = terminalIO();
  const { tp, board } = dashboardFixture();
  const opening = Promise.withResolvers<string>();
  const stale = Promise.withResolvers<Awaited<ReturnType<TP["board"]>>>();
  const read = tp.board;
  let holdFirst = false;
  tp.board = (project) => holdFirst && project === "first" ? stale.promise : read(project);
  const done = runDashboard(tp, undefined, io, opening.promise);
  context.after(async () => { io.send("\x03"); await done; });
  await settleTTY();
  await send(io, "\x1b[B");
  assert.match(selected(io.screen()), /^t-0001/);
  holdFirst = true;
  await send(io, "r");
  await send(io, "p");
  await send(io, "j\r");
  assert.match(io.screen(), /Project Two/);
  assert.match(selected(io.screen()), /^coordinator/);
  holdFirst = false;
  await send(io, "p");
  await send(io, "k\r");
  assert.match(io.screen(), /中文项目/);
  stale.resolve({ project: { ...board, name: "Stale project" } });
  opening.resolve("second");
  await settleTTY();
  assert.match(io.screen(), /中文项目/);
  assert.doesNotMatch(io.screen(), /Stale project|Project Two/);
  assert.match(selected(io.screen()), /^coordinator/);
  await send(io, "q");
  await done;
});

test("an unlinked workspace notice clears on input to show the board warning", async (context) => {
  const io = terminalIO(), { tp, board } = dashboardFixture();
  board.warning = "Coordinator backend offline.";
  const done = runDashboard({ ...tp, projects: async () => [{ slug: board.slug, name: board.name, status: "active" }] },
    undefined, io, Promise.resolve(undefined));
  context.after(async () => { io.send("\x03"); await done; });
  await eventually(() => io.screen().includes("Workspace is unlinked."));
  await send(io, "r");
  await eventually(() => io.screen().includes(board.warning!));
  assert.doesNotMatch(io.screen(), /Workspace is unlinked/);
  await send(io, "q");
  await done;
});

test("dashboard lookup errors keep the project picker available and are distinct from an unlinked workspace", async (context) => {
  const s = fixture(context), host = await mockHerdr(context, s);
  s.tp(["new", "first"]);
  s.tp(["new", "second"]);
  const id = await projectWorkspace(Project.open(s.root, "second"), hostAt(host.socket));
  const env = { TP_HERDR_TRIGGER_WORKSPACE: id };
  const key = herdrEndpointKey(host.socket);
  writeFileSync(join(s.root, "second", ".state", "herdr-workspaces", key + ".json"), '{"version":');
  for (const online of [true, false]) {
    host.online = online;
    const io = terminalIO(), { tp, board } = dashboardFixture();
    board.warning = "A frontend is offline.";
    const done = runDashboard(tp, undefined, io, focusedProject(s.root, host.socket, env));
    context.after(async () => { io.send("\x03"); await done; });
    await eventually(() => /Workspace (?:lookup failed|is unlinked)/.test(io.screen()));
    assert.match(io.screen(), online ? /Workspace lookup failed.*second/ : /Workspace lookup failed.*Herdr connection lost/);
    assert.doesNotMatch(io.screen(), /Workspace is unlinked|Project Two/);
    await send(io, "p");
    assert.match(io.screen(), /Switch project/);
    await send(io, "q");
    await done;
  }

  mkdirSync(host.config, { recursive: true });
  writeJson(join(host.config, "tp-" + key + ".json"), { root: s.root, frontend: "herdr-test" });
  const lineMode = terminalProcess(context, process.execPath, [join(base, "herdr-plugin", "index.ts"), "dashboard"], {
    ...s.env, ...env, HERDR_SOCKET_PATH: host.socket, HERDR_PLUGIN_CONFIG_DIR: host.config,
  });
  await eventually(() => lineMode.output().includes("TP> "));
  assert.match(lineMode.output(), /Workspace lookup failed.*Herdr connection lost/);
  assert.doesNotMatch(lineMode.output(), /Workspace is unlinked/);
  lineMode.send("quit");
  assert.deepEqual(await lineMode.closed, [0, null]);
});

test("delayed workspace selection waits through approval, input, help and in-flight writes", async (context) => {
  for (const mode of ["approval", "prompt", "help"] as const) {
    const io = terminalIO();
    const { tp, calls } = dashboardFixture();
    const opening = Promise.withResolvers<string>();
    const finish = Promise.withResolvers<void>();
    const answer = tp.answer, prompt = tp.prompt;
    tp.answer = async (...args) => {
      const result = await answer(...args);
      await finish.promise;
      return result;
    };
    tp.prompt = async (...args) => {
      const result = await prompt(...args);
      await finish.promise;
      return result;
    };
    const done = runDashboard(tp, undefined, io, opening.promise);
    context.after(async () => { finish.resolve(); io.send("\x03"); await done; });
    await settleTTY();
    await send(io, "\x1b[B" + ({ approval: "a", prompt: "n", help: "?" }[mode]));
    assert.match(io.screen(), { approval: /Approval · t-0001/, prompt: /Prompt · t-0001/, help: /Keyboard shortcuts/ }[mode]);
    opening.resolve("second");
    await settleTTY();
    assert.doesNotMatch(io.screen(), /Project Two/);
    if (mode === "help") await send(io, "\x1b");
    else {
      await send(io, mode === "approval" ? "j\r" : "reply\r");
      await eventually(() => calls.length);
      assert.deepEqual(calls, [mode === "approval"
        ? ["answer", "first", "t-0001", "permission", { option: "deny" }, launchId]
        : ["prompt", "first", "t-0001", "reply", launchId]]);
      await send(io, "p");
      assert.match(io.screen(), /中文项目/);
      assert.doesNotMatch(io.screen(), /Switch project|Project Two/);
      finish.resolve();
    }
    await eventually(() => io.screen().includes("Project Two"));
    assert.match(selected(io.screen()), /^coordinator/);
    await send(io, "q");
    await done;
  }
});
