import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { runDashboard } from "../herdr-plugin/dashboard.ts";
import type { DashboardProject } from "../orchestrator/dashboard.ts";
import { displayWidth } from "../orchestrator/frontends/tui-format.ts";
import type { TerminalSnapshot } from "../orchestrator/frontends/terminal-view.ts";
import type { Interaction } from "../orchestrator/interactions.ts";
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
    async snapshot(_project, owner) { return snapshot(owner); },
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
