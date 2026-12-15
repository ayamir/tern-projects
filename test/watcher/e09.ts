import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as inbox from "../../orchestrator/inbox.ts";
import { create, Project, set } from "../../orchestrator/project.ts";
import { withLifecycleLock } from "../../orchestrator/lifecycle-lock.ts";
import { evaluate, type Snapshot, type WatchState } from "../../orchestrator/watcher/daemon.ts";
import { scanInbox } from "../../orchestrator/watcher/inbox.ts";
import { diagnoseNotifications, notify, notifyDecision, type Notice, type NotifyOptions } from "../../orchestrator/watcher/notify/index.ts";
import { REPO, sha256 } from "../../orchestrator/lib.ts";

const slug = "sample", secret = "synthetic-private-value";
const menu = join(REPO, "docs/watcher/swiftbar.sh");

function temp(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-e09-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("菜单只查本项目状态，区分暂停、过期和待核数量未知，拒绝可执行内容", t => {
  const root = temp(t);
  writeFileSync(join(root, "tp"), `#!/bin/sh
[ "$*" = "watcher status --project sample --json" ] || exit 2
printf '%s\\n' "$SAMPLE"
`, { mode: 0o700 });
  function show(data: object, project = slug) {
    const env = { PATH: root + ":" + process.env.PATH, TP_ROOT: root, SLUG: project,
      SAMPLE: JSON.stringify({ project, message: secret + " | bash=bad", ...data }) };
    const result = spawnSync("bash", [menu], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /[|]|bash=|synthetic-private-value/);
    return result.stdout;
  }
  const healthy = { status: "healthy", inbox: { unseen: 2, oldest_unseen: Date.now() - 18 * 60_000 } };
  assert.match(show(healthy), /^待核 2 项，最久 18 分钟\n---\n.*tp watcher status --project sample/);
  assert.match(show({ status: "healthy" }), /监护运行中.*待核数量暂不可用/);
  assert.match(show({ status: "healthy", pending: 0 }), /待核 0 项/);
  assert.match(show({ ...healthy, status: "paused" }), /^监护已暂停/);
  assert.match(show({ ...healthy, status: "stale" }), /^监护数据已过期/);
  assert.match(show({ ...healthy, heartbeat_at: new Date(Date.now() - 121_000).toISOString() }), /^监护数据已过期/);
  assert.match(show({ status: "not_running" }), /^监护未运行/);
  assert.match(show(healthy, "bad | bash=bad"), /项目名/);
});

test("macOS 模板通过语法检查，临时根单轮运行后只读查询不改旧进程文件", t => {
  const syntax = spawnSync("bash", ["-n", menu]);
  assert.equal(syntax.status, 0, syntax.stderr.toString());
  const file = join(REPO, "docs/watcher/launchagent.plist");
  const lint = spawnSync("plutil", ["-lint", file]);
  assert.equal(lint.status, 0, lint.stdout.toString());

  const root = temp(t), pid = join(root, ".ticker.swiftbar-pid");
  create(root, slug);
  writeFileSync(pid, "12345\n");
  const before = statSync(pid);
  const parsed = spawnSync("plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" });
  const args: string[] = JSON.parse(parsed.stdout).ProgramArguments;
  const [tp, flag, ...daemon] = args.map(arg => arg.replace("/absolute/path/to/tern-projects", REPO)
    .replace("/absolute/path/to/projects", root));
  assert.deepEqual([tp, flag], [join(REPO, "bin/tp"), "--node"]);
  const scan = spawnSync(process.execPath, [...daemon, "--once"], { timeout: 15000 });
  assert.equal(scan.status, 0, scan.stderr.toString());
  writeFileSync(join(root, "tp"), `#!/bin/sh
exec "${process.execPath}" "${REPO}/bin/tp.ts" --root "$TP_ROOT" "$@"
`, { mode: 0o700 });
  const run = spawnSync("bash", [menu], { encoding: "utf8", env: { ...process.env,
    PATH: root + ":" + process.env.PATH, SLUG: slug, TP_ROOT: root } });
  assert.match(run.stdout, /^(监护运行中|待核 0 项)/);
  assert.equal(readFileSync(pid, "utf8"), "12345\n");
  assert.equal(statSync(pid).mtimeMs, before.mtimeMs);
});

const minute = 60_000, start = Date.parse("2030-01-01T00:00:00Z");
const bridge = { project: slug };
const at = (minutes: number) => () => start + minutes * minute;

function notice(id: number, changes: Partial<Notice> = {}): Notice {
  return { project: slug, alert_key: sha256("alert" + id), subject_id: sha256("object" + id),
    rule: "W02", severity: "warning", transition: "open", episode: 1, duration_ms: 18 * minute, ...changes };
}

test("默认仅在本机标记，不接受其他项目的授权，监护消息不进入提醒或扫描", async t => {
  const root = temp(t), project = create(root, slug);
  const pid = join(root, ".ticker.swiftbar-pid");
  writeFileSync(pid, "12345\n");
  const first = inbox.write(project, "routine", "day", "due", "请查看");
  const second = inbox.write(project, "thread-completion", "t-0001", "completed", "已完成");
  const previous = inbox.pendingNudges(project);
  let requests = 0;
  const record = () => { requests++; };
  for (const name of ["undici:request:create", "http.client.request.start"]) {
    const events = channel(name);
    events.subscribe(record);
    t.after(() => { events.unsubscribe(record); });
  }
  assert.equal(diagnoseNotifications(project).queued, 0);
  assert.equal(existsSync(join(root, ".watcher")), false);
  await notify(project, [notice(1)]);
  await notify(project, [notice(2)], { inbox: { project: "different" } });
  assert.equal(diagnoseNotifications(project).suppressed, 2);
  assert.deepEqual(inbox.unhandled(project).map(i => i.id), [first, second]);
  const many = Array.from({ length: 100 }, (_, i) => notice(i + 3, { highPriority: i === 99 }));
  const sent = await notify(project, many, { inbox: bridge, now: at(1) });
  assert.equal(sent.delivered, 1);
  const items = inbox.unhandled(project);
  assert.deepEqual(items.map(i => i.id).slice(0, 2), [first, second]);
  assert.equal(items.length, 3);
  const item = items[2];
  assert.deepEqual([item.kind, item.event, item.silent, item.body], ["watcher", "needs attention", true, ""]);
  assert.match(item.summary, /^请优先核对.*100 项/);
  assert.deepEqual(inbox.pendingNudges(project), previous);
  assert.equal(scanInbox(project, start).events.length, 2);
  assert.equal(inbox.done(project, [item.id]), 1);
  await notify(Project.open(root, slug), many, { inbox: bridge, now: at(70) });
  assert.deepEqual(inbox.unhandled(project).map(i => i.id), [first, second]);
  assert.equal(readFileSync(pid, "utf8"), "12345\n");
  assert.equal(requests, 0);
  assert.equal(existsSync(project.path(".state", "runs")), false);
  assert.equal(statSync(join(root, ".watcher", slug)).mode & 0o777, 0o700);
  assert.equal(statSync(join(root, ".watcher", slug, "notifications.json")).mode & 0o777, 0o600);
});

test("收件箱按滚动 15 分钟和小时限频，跨重启合并，复发使用新编号", async t => {
  const project = create(temp(t), slug);
  const send = (m: number, ...input: Notice[]) => notify(project, input, { inbox: bridge, now: at(m) });
  await send(0, notice(1));
  await send(14, notice(2));
  assert.equal((await send(15 - 1 / minute, notice(3))).queued, 1);
  assert.equal(inbox.unhandled(project).length, 1);
  await send(15);
  assert.match(inbox.unhandled(project)[1].summary, /2 项/);
  await send(30, notice(1, { episode: 2 }));
  await send(45, notice(4));
  assert.equal(inbox.unhandled(project).length, 3);
  await send(60);
  assert.equal(inbox.unhandled(project).length, 4);
  assert.ok(diagnoseNotifications(project).cooldown > 0);
});

test("不向卡住的协调者回投，尊重旧写入者和 nudge 设置，桥故障不影响扫描", async t => {
  const root = temp(t), project = create(root, slug);
  const send = (id: number, rule = "W02") => notify(project, [notice(id, { rule })], { inbox: bridge, now: at(id * 20) });
  await send(1, "W01");
  await send(2, "W09");
  set(project, "nudge", "false");
  await send(3);
  set(project, "nudge", "true");
  writeFileSync(join(root, ".legacy-writers"), "");
  await send(4);
  rmSync(join(root, ".legacy-writers"));
  assert.equal(inbox.unhandled(project).length, 0);
  rmSync(project.path("inbox", "done"), { recursive: true });
  assert.equal((await send(5)).failed, 1);
  assert.equal(inbox.unhandled(project).length, 0);
  mkdirSync(project.path("inbox", "done"));
  assert.equal((await send(6)).delivered, 1);
});

const urgent = (id: number, changes: Partial<Notice> = {}) => notice(id, { severity: "critical", ...changes });
const recovered = (id: number, episode = 1) => notice(id, { episode, severity: "info", transition: "recover" });

async function fixture(t: TestContext) {
  const root = temp(t), project = create(root, slug);
  const bodies: string[] = [], atSend: number[] = [];
  const replies: { status?: number; body?: string; hang?: boolean; redirect?: boolean; beforeReply?: () => void }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    bodies.push(body);
    atSend.push(diagnoseNotifications(project).uncertain);
    const reply = replies.shift();
    reply?.beforeReply?.();
    if (reply?.hang) return;
    if (reply?.redirect) res.setHeader("Location", "/elsewhere");
    res.statusCode = reply?.status ?? 200;
    res.end(reply?.body ?? '{"code":0}');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const url = `http://127.0.0.1:${addr.port}/hook/${secret}`;
  mkdirSync(project.path("config"));
  const file = project.path("config", "lark-webhook.url");
  writeFileSync(file, url + "\n", { mode: 0o600 });
  const lark = { project: slug, group: "team", webhooks: new Map([["team", file]]) };
  const send = (m: number, notices: Notice[], options: NotifyOptions = {}) =>
    notify(project, notices, { lark, now: at(m), ...options });
  return { root, project, file, lark, bodies, atSend, replies, send };
}

test("飞书需绑定已授权的项目和群，先落盘再交付，卡片和所有输出无地址或原文", async t => {
  const { root, project, file, lark, bodies, atSend, send } = await fixture(t);
  await notify(project, [urgent(1)]);
  await send(0, [urgent(2)], { lark: { ...lark, project: "other" } });
  await send(0, [urgent(3)], { lark: { ...lark, group: "other" } });
  await send(0, [urgent(4, { project: "other" }), notice(5), urgent(6, { rule: secret })]);
  assert.equal(bodies.length, 0);
  const unsafe = { ...urgent(7), title: secret, url: readFileSync(file, "utf8"), detail: secret };
  const stats = await send(1, [unsafe]);
  assert.equal(stats.delivered, 1);
  assert.deepEqual(atSend, [1]);
  assert.equal(JSON.parse(bodies[0]).msg_type, "interactive");
  for (const text of [slug, "W02", "紧急", "18 分钟", "核对"]) assert.ok(bodies[0].includes(text));
  assert.ok(!bodies[0].includes(unsafe.subject_id));
  await notify(Project.open(root, slug), [unsafe], { lark, now: at(90) });
  assert.equal(bodies.length, 1);
  assert.deepEqual(inbox.unhandled(project), []);
  const out = readdirSync(root, { recursive: true, encoding: "utf8" }).map(name => join(root, name))
    .filter(path => path !== file && statSync(path).isFile()).map(path => readFileSync(path, "utf8"));
  assert.doesNotMatch(JSON.stringify([bodies, stats, ...out]), /synthetic-private-value|127\.0\.0\.1|lark-webhook/);
});

test("私有状态目录、文件或根限频记录不可写、被替换或损坏时禁止交付", async t => {
  const { root, project, send, bodies } = await fixture(t);
  const base = join(root, ".watcher"), dir = join(base, slug), path = join(dir, "notifications.json");
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o700 });
  symlinkSync(outside, base);
  assert.equal((await send(0, [urgent(1), notice(2)], { inbox: bridge })).available, false);
  assert.deepEqual(readdirSync(outside), []);
  rmSync(base);
  await send(1, []);
  chmodSync(dir, 0o500);
  assert.equal((await send(2, [urgent(3)])).available, false);
  chmodSync(dir, 0o700);
  chmodSync(path, 0o400);
  assert.equal((await send(3, [urgent(4)])).available, false);
  rmSync(path);
  symlinkSync(project.path("PROJECT.md"), path);
  assert.equal((await send(4, [urgent(5)])).available, false);
  rmSync(path);
  writeFileSync(path, "{}", { mode: 0o600 });
  assert.equal((await send(5, [urgent(6)])).available, false);
  rmSync(path);
  symlinkSync(project.path("PROJECT.md"), join(base, "notify-rate.json"));
  assert.equal((await send(6, [urgent(7)])).available, false);
  assert.equal(bodies.length, 0);
  assert.deepEqual(inbox.unhandled(project), []);
});

test("飞书每项目十分钟两张，溢出合成一张，重启后按边界排空", async t => {
  const { root, send, bodies, lark } = await fixture(t);
  await send(0, [urgent(1)]);
  await send(1, [urgent(2)]);
  await send(2, [urgent(3)]);
  const waiting = await send(10 - 1 / minute, [urgent(4), urgent(5)]);
  assert.equal(waiting.queued, 1);
  assert.equal(bodies.length, 2);
  await notify(Project.open(root, slug), [], { lark, now: at(10) });
  assert.equal(bodies.length, 3);
  assert.match(bodies[2], /3 项/);
});

test("根限频跨项目共享，一小时内最多十张，过期后投递积压", async t => {
  const { root, project, bodies, lark } = await fixture(t);
  const projects = [project, ...Array.from({ length: 5 }, (_, i) => create(root, "project-" + i))];
  for (const p of projects) {
    for (const id of [1, 2]) {
      await notify(p, [urgent(id, { project: p.slug })], { now: at(0), lark: { ...lark, project: p.slug } });
    }
  }
  const p = projects[5], grant = { ...lark, project: p.slug };
  await notify(p, [], { lark: grant, now: at(60 - 1 / minute) });
  assert.equal(bodies.length, 10);
  assert.equal(diagnoseNotifications(p).queued, 1);
  await notify(p, [], { lark: grant, now: at(60) });
  assert.equal(bodies.length, 11);
  assert.match(bodies[10], /2 项/);
});

test("明确拒收按一分钟、五分钟两次重试，上限后停止，恢复不补发", async t => {
  const { send, replies, bodies, project } = await fixture(t);
  replies.push({ body: '{"code":19004}' }, { status: 429, body: "busy" }, { body: '{"StatusCode":1}' });
  await send(0, [urgent(1)]);
  await send(1 - 1 / minute, []);
  assert.equal(bodies.length, 1);
  await send(1, []);
  await send(6 - 1 / minute, []);
  assert.equal(bodies.length, 2);
  await send(6, []);
  await send(90, [urgent(1)]);
  await send(91, [recovered(1)]);
  assert.equal(bodies.length, 3);
  assert.deepEqual(new Set(bodies).size, 1);
  assert.equal(diagnoseNotifications(project).failed, 1);
  assert.equal(diagnoseNotifications(project).queued, 0);
});

test("只有已送达同一群的紧急告警才跟发一次恢复，等待重试时恢复会取消旧卡", async t => {
  const { send, replies, bodies, lark, file } = await fixture(t);
  replies.push({ body: '{"StatusCode":0}' });
  await send(0, [urgent(1), notice(2)], { inbox: bridge });
  await send(1, [recovered(1), recovered(2), recovered(3)]);
  await send(2, [recovered(1)]);
  assert.equal(bodies.length, 2);
  assert.match(bodies[1], /恢复/);
  assert.doesNotMatch(bodies[1], /[23] 项/);
  replies.push({ body: '{"code":1}' });
  await send(20, [urgent(4)]);
  await send(21, [recovered(4)]);
  await send(22, [urgent(1, { episode: 2 })]);
  assert.equal(bodies.length, 4);
  const result = await send(35, [recovered(1, 2)], {
    lark: { ...lark, group: "another", webhooks: new Map([["another", file]]) },
  });
  assert.equal(result.recovered, 5);
  assert.equal(bodies.length, 4);
});

test("超时五秒或回执不明记为未知，不跟随跳转，重启和恢复均不盲重放", { timeout: 15_000 }, async t => {
  const { send, replies, bodies, project } = await fixture(t);
  replies.push({ hang: true }, { body: secret }, { status: 307, redirect: true });
  const before = performance.now();
  const sending = send(0, [urgent(1)]);
  assert.equal((await send(0, [urgent(1)])).uncertain, 1);
  await sending;
  const elapsed = performance.now() - before;
  assert.ok(elapsed >= 4900 && elapsed < 9000);
  await send(1, [urgent(2)]);
  await send(12, [urgent(3)]);
  await send(80, [urgent(1), urgent(2), urgent(3)]);
  await send(81, [recovered(1), recovered(2), recovered(3)]);
  assert.equal(bodies.length, 3);
  assert.equal(diagnoseNotifications(project).uncertain, 3);
});

test("暂停、归档、静音、维护窗和撤销授权抑制新旧两条通道，本机仍有记录", async t => {
  const { project, root, send, replies, bodies } = await fixture(t);
  const both = { inbox: bridge };
  const batch = (i: number) => [notice(2 * i), urgent(2 * i + 1)];
  await send(0, batch(1), { ...both, maintenance: true });
  set(project, "mute", "true");
  await send(1, batch(2), both);
  set(project, "mute", "false");
  project.setState({ status: "paused" });
  await send(2, batch(3), both);
  project.setState({ status: "archived" });
  await send(3, batch(4), both);
  assert.equal(diagnoseNotifications(project).suppressed, 8);
  assert.equal(inbox.unhandled(project).length + bodies.length, 0);
  project.setState({ status: "active" });
  replies.push({ body: '{"code":2}' });
  await send(4, batch(5), both);
  await send(4.5, [notice(12)], both);
  assert.equal(diagnoseNotifications(project).queued, 2);
  await notify(Project.open(root, slug), [], { now: at(5) });
  await send(30, [], both);
  assert.equal(bodies.length, 1);
  assert.equal(inbox.unhandled(project).length, 1);
  assert.equal(diagnoseNotifications(project).queued, 0);
});

test("E06 同因的协调者停滞和百项积压只出一张最高级卡，未到期的警告不回投", async t => {
  const { project, bodies, lark } = await fixture(t);
  const snapshot: Snapshot = { project: slug, active: 1, unseen: [], ticker: null,
    coordinator: { launch: "one", turn: "two", state: "working", progress: 1, transport: 1, pending: 0, completed: 0 } };
  let previous: WatchState | undefined;
  for (let m = 0; m <= 27; m++) {
    if (m === 14) snapshot.unseen = Array(100).fill(start);
    const decision = evaluate(previous, snapshot, at(m)());
    previous = decision.next;
    await notifyDecision(project, snapshot, decision, { inbox: bridge, lark, now: at(m) });
  }
  assert.equal(inbox.unhandled(project).length, 0);
  assert.equal(bodies.length, 1);
  assert.match(bodies[0], /101 项/);
  assert.match(bodies[0], /16 分钟/);
});

test("已有未处理项和已处理项均按同一批稳定键去重，换阶段才可再次写入", async t => {
  const root = temp(t), project = create(root, slug);
  const file = join(root, ".watcher", slug, "notifications.json");
  const input = [notice(1), notice(2)];
  const send = (data: Notice[]) => notify(project, data, { inbox: bridge, now: at(0) });
  await send(input);
  const original = inbox.unhandled(project);
  rmSync(file);
  await send(input.toReversed());
  assert.deepEqual(inbox.unhandled(project), original);
  inbox.done(project, [original[0].id]);
  rmSync(file);
  await send(input);
  assert.deepEqual(inbox.unhandled(project), []);
  await notify(project, input.map(n => ({ ...n, transition: "escalate" })), { inbox: bridge, now: at(15) });
  assert.equal(inbox.unhandled(project).length, 1);
});

test("项目锁被占用时立即退出静默桥，飞书仍独立交付", async t => {
  const { project, send, bodies } = await fixture(t);
  const release = Promise.withResolvers<void>();
  const held = withLifecycleLock({ root: project.path(".state") }, () => release.promise, ".project.lock");
  try {
    const before = performance.now();
    const result = await send(0, [notice(1), urgent(2)], { inbox: bridge });
    assert.ok(performance.now() - before < 3000);
    assert.deepEqual([result.failed, result.delivered, bodies.length], [1, 1, 1]);
    assert.deepEqual(inbox.unhandled(project), []);
  } finally { release.resolve(); await held; }
});

test("服务持续拒收也不放开限频，超过 100 批的积压提前合并，授权撤回即止", async t => {
  const { replies, send, project, bodies } = await fixture(t);
  for (let id = 0; id < 103; id++) {
    replies.push({ body: '{"code":1}' });
    const stats = await send(0, [urgent(id)]);
    assert.ok(stats.queued <= 100);
  }
  assert.equal(bodies.length, 2);
  // Two retry timers and one combined overflow batch.
  assert.equal(diagnoseNotifications(project).queued, 3);
  assert.equal((await notify(project, [], { now: at(2) })).queued, 0);
  await send(30, []);
  assert.equal(bodies.length, 2);
});

test("同一群名的本地引用换址后，不向新地址转发旧恢复或重试", async t => {
  const { send, bodies, replies, file } = await fixture(t);
  await send(0, [urgent(1)]);
  replies.push({ body: '{"code":2}' });
  await send(1, [urgent(2)]);
  writeFileSync(file, readFileSync(file, "utf8").trim() + "-rotated");
  await send(15, [recovered(1)]);
  await send(16, []);
  assert.equal(bodies.length, 2);
  await send(17, [urgent(3)]);
  assert.equal(bodies.length, 3);
});

test("发出后无法写回回执，重启仍按未知送达处理", async t => {
  const { send, project, root, replies, bodies } = await fixture(t);
  const path = join(root, ".watcher", slug, "notifications.json");
  replies.push({ beforeReply: () => chmodSync(path, 0o400) });
  assert.equal((await send(0, [urgent(1)])).available, false);
  chmodSync(path, 0o600);
  assert.equal(diagnoseNotifications(Project.open(root, slug)).uncertain, 1);
  await send(61, [urgent(1)]);
  await send(62, [recovered(1)]);
  assert.equal(bodies.length, 1);
});
