// #12: with no frontend running, the ticker advances completion reminders, PR follow-up,
// routines, reports and the Library from run records and receipts alone.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { quote, readJson, readText, sha256, writeJson } from "../orchestrator/lib.ts";
import { Project, type ProjectState } from "../orchestrator/project.ts";
import type { ActivityRecord } from "../orchestrator/activity.ts";
import type { FrontendListing } from "../orchestrator/frontends.ts";
import type { TernView } from "../orchestrator/frontends/tern-host.ts";
import type { InboxItem } from "../orchestrator/inbox.ts";
import type { Interaction } from "../orchestrator/interactions.ts";
import type { Delivery, PromptRecord } from "../orchestrator/prompt-queue.ts";
import type { QuotaSnapshot } from "../orchestrator/quota.ts";
import type { Board } from "../orchestrator/snapshot.ts";
import type { ThreadRow } from "../orchestrator/thread-records.ts";
import type { PendingRoutine, TickerState } from "../orchestrator/ticker.ts";
import type { ThreadRecord } from "../orchestrator/types.ts";
import { approveRoutine } from "../orchestrator/ticker.ts";
import { mockHerdr } from "./fixtures/herdr.ts";
import { mockPaseo } from "./fixtures/paseo.ts";
import { base, eventually, fixture, startArgs } from "./fixtures/runs.ts";

type Run = ReturnType<typeof fixture>;
type Inbox = InboxItem[];
type Routines = { pending: PendingRoutine[] };

const records = (location: string) => ["queue", "claimed", "sent"].flatMap((folder) => existsSync(join(location, folder))
  ? readdirSync(join(location, folder)).map((file) => ({ folder, ...readJson<PromptRecord>(join(location, folder, file))! })) : []);

async function idleThread(run: Run, slug: string, source: string, requestId = "first") {
  const thread = run.json<ThreadRecord>(startArgs(slug, source, requestId), { input: "Fixture task." });
  return eventually(() => {
    const row = run.json<ThreadRow & { report?: string }>(["thread", "show", slug, thread.id]);
    return row.live.state === "idle" && /Approved in fixture/.test(row.report ?? "") && row;
  });
}

function recordTernCalls(run: Run) {
  const log = join(run.temp, "tern-calls"), program = join(run.tools, "tern");
  const layout = join(run.temp, "tern-inventory.json"), offline = join(run.temp, "tern-offline");
  writeFileSync(log, "");
  writeFileSync(program, `#!${process.execPath}
const fs = require("node:fs");
const file = ${JSON.stringify(layout)};
const [command, ...args] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, "tern " + process.argv.slice(2).join(" ") + "\\n");
if (fs.existsSync(${JSON.stringify(offline)}) || !fs.existsSync(file)) process.exit(1);
const view = JSON.parse(fs.readFileSync(file, "utf8"));
if (command === "inspect") console.log(JSON.stringify(view));
else if (command === "close") {
  const block = Number(args[0]);
  view.panes = view.panes.filter(({ pane }) => pane !== block);
  for (const session of view.sessions) {
    for (const tab of session.tabs) tab.blocks = tab.blocks.filter(({ id }) => id !== block);
    session.tabs = session.tabs.filter(({ blocks }) => blocks.length);
  }
  fs.writeFileSync(file, JSON.stringify(view));
} else process.exit(1);
`, { mode: 0o755 });
  run.env.TP_TERN = program;
  return {
    calls: () => readFileSync(log, "utf8").trimEnd().split("\n").filter(Boolean),
    offline: (down: boolean) => down ? writeFileSync(offline, "") : rmSync(offline, { force: true }),
    setInventory: (view: TernView) => writeJson(layout, view),
    inventory: () => readJson<TernView>(layout)!,
  };
}

test("a CLI-only project runs the full lifecycle with zero calls to a present Tern executable", async (context) => {
  const run = fixture(context);
  const { root, temp, tp, json, repo, env } = run;
  const { calls } = recordTernCalls(run);
  mkdirSync(root);
  writeJson(join(root, "config.json"), { defaults: { frontend: "cli" }, frontends: { cli: { adapter: "cli" } } });

  const source = repo("cli-repo");
  tp(["new", "cli-only", "--repo", source]);
  assert.deepEqual(json<FrontendListing[]>(["frontend", "list"]).map(({ id }) => id), ["cli"]);
  const opened = json<{ coordinator: { launchId: string } }>(["open", "cli-only", "--no-ticker"]);
  await eventually(() => json<Board>(["board", "cli-only"]).coordinator.state === "idle");
  const thread = await idleThread(run, "cli-only", source);
  assert.equal(thread.launch?.ui, "run");
  const commands = (action: string, ...args: string[]) => ["thread", action, "cli-only", thread.id, ...args];
  json<Delivery>(commands("prompt", "--request-id", "format", "--text", "ask structured"));
  const request = await eventually(() => {
    const { live } = json<ThreadRow>(commands("show"));
    return live.state === "blocked" && (live.interactions as Interaction[] | undefined)?.[0];
  });
  tp(["ticker", "tick", "cli-only"]);
  const items = () => json<Inbox>(["inbox", "list", "cli-only"]);
  assert.deepEqual(items().filter(({ event }) => event === "waiting on you").map(({ summary }) => summary), [`${thread.id} ${thread.title}: blocked`]);
  json<Interaction>(["interaction", "answer", "cli-only", request.id, "--text", "yaml"]);
  await eventually(() => json<Interaction>(["interaction", "show", "cli-only", request.id]).state === "answered");
  await eventually(() => json<Delivery>(commands("delivery", "--request-id", "format")).completed);

  // A real quota result from a local fixture and no use of the test account's credentials.
  env.CLAUDE_CONFIG_DIR = temp;
  const quotaClient = join(temp, "quota-client");
  const usage = { status: "SUCCESS", command: { data: { groups: [{ buckets: [{ window: "weekly", remaining_fraction: 0.8 }] }] } } };
  writeFileSync(quotaClient, `#!/bin/sh\nprintf '%s\\n' ${quote(JSON.stringify(usage))}\n`, { mode: 0o755 });
  env.TP_ANTIGRAVITY = quotaClient;
  const quota = json<QuotaSnapshot>(["quota"]);
  assert.equal(quota.sources.find(({ id }) => id === "antigravity")?.subscriptions[0]?.windows[0]?.remaining, 80);

  const coordinatorRun = join(root, "cli-only", ".state", "runs", opened.coordinator.launchId);
  const delivered = (text: string) => records(coordinatorRun).some((record) => record.folder === "sent" && record.completed && record.text.includes(text));
  await eventually(() => delivered(`${thread.id} waiting on you`));
  tp(["report", "--thread", `cli-only/${thread.id}`, "--percent", "100", "--activity", "Done"]);
  await eventually(() => {
    tp(["ticker", "tick", "cli-only"]);
    return delivered(`${thread.id} completed`);
  });
  assert.equal(items().filter(({ kind }) => kind === "outage").length, 0);
  assert.match(readFileSync(join(root, "cli-only", "threads", `${thread.id}.md`), "utf8"), /Approved in fixture/);

  // Require the explicit cleanup command to reclaim the worktree after resolve archives it.
  const retention = join(thread.thread_dir, "cleanup.json");
  writeJson(retention, { keep: [{ path: ".", why: "test explicit cleanup" }] });
  const resolved = json<ThreadRecord>(commands("resolve"));
  assert.equal(resolved.status, "resolved");
  assert.match(resolved.cleanup?.blocked ?? "", /thread requested retention/);
  assert.ok(existsSync(thread.cwd));
  rmSync(retention);
  assert.equal(json<ThreadRecord["cleanup"]>(commands("cleanup"))?.gone, true);
  assert.equal(existsSync(thread.cwd), false);
  assert.equal(readFileSync(join(root, "cli-only", "library", "Work", thread.id, "result.txt"), "utf8"), "fixture output\n");
  tp(["archive", "cli-only"]);
  assert.deepEqual(calls(), [], "the Tern executable was never invoked");
});

test("#12: offline, progress 100 and a report give one confirmed reminder; refreshes and ticks repeat nothing; ack and resolve archive", async (context) => {
  const run = fixture(context);
  const { root, tp, json, repo } = run;
  const source = repo("alpha-repo");
  tp(["new", "alpha", "--repo", source]);
  const opened = json(["open", "alpha", "--frontend", "cli", "--no-ticker"]);
  await eventually(() => json(["board", "alpha"]).coordinator.state === "idle");
  const thread = await idleThread(run, "alpha", source);
  tp(["report", "--thread", `alpha/${thread.id}`, "--percent", "100", "--activity", "Done"]);

  const coordinatorRun = join(root, "alpha", ".state", "runs", opened.coordinator.launchId);
  const nudges = () => records(coordinatorRun).filter(({ key }) => key?.startsWith("inbox:"));
  const completions = () => json<Inbox>(["inbox", "list", "alpha"]).filter(({ kind }) => kind === "thread-completion");
  tp(["ticker", "tick", "alpha"]);
  assert.deepEqual(completions().map(({ subject }) => subject), [thread.id]);
  const [nudge] = await eventually(() => {
    const sent = nudges();
    return sent.length === 1 && sent[0].folder === "sent" && sent[0].completed && sent;
  });
  assert.equal(nudge.text.split("\n")[0], `[tp inbox] ${thread.id} completed`);
  // The CLI-only root has no Tern to be unreachable.
  assert.deepEqual(json<Inbox>(["inbox", "list", "alpha"]).filter(({ kind }) => kind === "outage"), []);

  for (let round = 0; round < 3; round++) {
    tp(["ticker", "tick", "alpha"]);
    json(["board", "alpha"]);
    json(["context", "alpha"]);
  }
  assert.equal(nudges().length, 1, "a confirmed reminder is never sent again");
  assert.equal(completions().length, 1);
  // Reopening a frontend shows the same coordinator and the same results.
  assert.equal(json(["open", "alpha", "--frontend", "cli", "--no-ticker"]).coordinator.launchId, opened.coordinator.launchId);
  assert.deepEqual(json<{ inbox: Inbox }>(["context", "alpha"]).inbox.filter(({ kind }) => kind === "thread-completion").map(({ subject }) => subject), [thread.id]);

  tp(["thread", "ack", "alpha", thread.id]);
  tp(["ticker", "tick", "alpha"]);
  assert.equal(json(["thread", "show", "alpha", thread.id]).group, "idle");
  const resolved = json(["thread", "resolve", "alpha", thread.id]);
  assert.equal(resolved.status, "resolved");
  assert.equal(readFileSync(join(root, "alpha", "library", "Work", thread.id, "result.txt"), "utf8"), "fixture output\n");
  assert.match(readFileSync(join(root, "alpha", "threads", `${thread.id}.md`), "utf8"), /Approved in fixture/);
  tp(["ticker", "tick", "alpha"]);
  // Later reminders (such as a blocked worktree cleanup) are new events, never the completion again.
  assert.equal(nudges().filter(({ text }) => text.includes(`${thread.id} completed`)).length, 1);
  assert.equal(completions().length, 1);
});

test("#12: PR status, reports, quota and reclamation advance with Tern, Paseo and Herdr offline", async (context) => {
  const run = fixture(context);
  const { root, tp, json, repo, tools, temp } = run;
  const source = repo("pr-repo");
  assert.equal(spawnSync("git", ["-C", source, "remote", "add", "origin", "https://github.com/fixtures/example.git"]).status, 0);
  const state = join(temp, "gh.json"), down = join(temp, "gh-down");
  writeFileSync(join(tools, "gh"), `#!/bin/sh
case "$*" in
  'api user --jq .login') echo fixture ;;
  'pr view '*) if [ -f ${quote(down)} ]; then echo 'gh: fixture outage' >&2; exit 1; fi; cat ${quote(state)} ;;
  'pr list '*) echo '[]' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  tp(["new", "alpha", "--repo", source]);
  tp(["new", "beta", "--repo", source]);
  const thread = await idleThread(run, "alpha", source);
  const other = await idleThread(run, "beta", source, "other");
  const url = "https://github.com/fixtures/example/pull/1";
  const report = join(thread.thread_dir, "report.md");
  writeFileSync(report, `PR: ${url}\n\n${readFileSync(report, "utf8")}`);
  const pull = { state: "OPEN", reviewDecision: "REVIEW_REQUIRED", statusCheckRollup: [{ conclusion: "FAILURE", name: "CI" }],
    headRefName: thread.branch, headRefOid: thread.base, headRepository: { name: "example" }, headRepositoryOwner: { login: "fixtures" } };
  writeJson(state, pull);

  // GitHub is unavailable: alpha records it and keeps the thread open; beta goes on as usual.
  writeFileSync(down, "");
  tp(["ticker", "tick", "alpha"]);
  assert.equal(json<Inbox>(["inbox", "list", "alpha"]).filter(({ event }) => event === "PR status unavailable").length, 1);
  assert.equal(json(["thread", "show", "alpha", thread.id]).pr_unknown, true);
  tp(["report", "--thread", `beta/${other.id}`, "--percent", "100", "--activity", "Done"]);
  tp(["ticker", "tick", "beta"]);
  assert.deepEqual(json<Inbox>(["inbox", "list", "beta"]).filter(({ kind }) => kind === "thread-completion").map(({ subject }) => subject), [other.id]);
  assert.equal(json(["thread", "prompt", "alpha", thread.id, "--request-id", "basic", "--text", "Summary"]).key, "basic");

  rmSync(down);
  // The follow-up waits for the worker to finish the earlier prompt, as the running ticker would.
  const followup = await eventually(() => {
    tp(["ticker", "tick", "alpha"]);
    const found = json<Delivery[]>(["thread", "delivery", "alpha", thread.id]).find(({ key }) => /^pr:t-0001:\d+:pr-followup$/.test(key));
    return found?.completed && found;
  });
  assert.match(followup.text, /gh pr checks/);
  assert.equal(json(["thread", "show", "alpha", thread.id]).pr_unknown, false);
  assert.equal(json(["thread", "show", "alpha", thread.id]).pr_followups.length, 0);

  // Polling and merged-PR resolution must stay offline even with all three views recorded.
  const tern = recordTernCalls(run);
  const endpoint = { socket: "", configDir: "" };
  const project = Project.open(root, "alpha"), launchId = thread.launch!.id;
  const viewDir = project.path(".state", "views", "tern", launchId, sha256("\0").slice(0, 16));
  mkdirSync(viewDir, { recursive: true });
  // An older record without a tab ID uses the launch's saved title to verify the tab's split.
  writeJson(join(viewDir, "view.json"), { launchId, block: 42, frontend: "tern", endpoint });
  const inventory = {
    panes: [{ pane: 42, args: [`tp-launch-${launchId}`] }, { pane: 43 }, { pane: 44 }, { pane: 45 }],
    sessions: [{ name: "fixture", tabs: [
      { id: 420, name: thread.id, blocks: [{ id: 42 }, { id: 43 }, { id: 44, pip: { owner: 42 } }] },
      { id: 450, name: "other", blocks: [{ id: 45 }] },
    ] }],
  };
  tern.setInventory(inventory);
  const paseo = await mockPaseo(context), herdr = await mockHerdr(context, run);
  for (const [adapter, settings] of [["paseo", { url: paseo.url }], ["herdr", { socket: herdr.socket }]] as const) {
    tp(["frontend", "add", adapter, "--adapter", adapter, "--settings", JSON.stringify(settings)]);
    const attached = await run.background(["thread", "attach", "alpha", thread.id, "--frontend", adapter, "--json"]);
    assert.equal(attached.status, 0, attached.stdout + attached.stderr);
    assert.equal(JSON.parse(attached.stdout).view.adapter, adapter);
  }
  const connections = [paseo.connections, herdr.connections];
  paseo.online = herdr.online = false;
  tern.offline(true);
  assert.equal(readText(herdr.cliLog), "");
  const scratch = project.agentPath("scratch", "threads", thread.id);
  assert.ok(existsSync(thread.cwd) && existsSync(scratch));
  writeJson(state, { ...pull, state: "MERGED", statusCheckRollup: [] });
  tp(["report", "--thread", `alpha/${thread.id}`, "--percent", "100", "--activity", "Done"]);
  tp(["ticker", "tick", "alpha"]);
  const merged = json<ThreadRecord>(["thread", "show", "alpha", thread.id, "--frontend", "cli"]);
  assert.equal(merged.status, "resolved");
  assert.equal(merged.resolved_reason, "merged");
  assert.equal(merged.cleanup?.gone, true, JSON.stringify(merged.cleanup));
  assert.equal(merged.cleanup?.scratch?.gone, true);
  assert.equal(existsSync(thread.cwd), false);
  assert.equal(existsSync(scratch), false);
  tp(["gc", "alpha", "--dry-run", "--json"]);
  run.env.CLAUDE_CONFIG_DIR = temp;
  const quotaClient = join(temp, "offline-quota");
  const usage = { status: "SUCCESS", command: { data: { groups: [{ buckets: [{ window: "weekly", remaining_fraction: 0.8 }] }] } } };
  writeFileSync(quotaClient, `#!/bin/sh\nprintf '%s\\n' ${quote(JSON.stringify(usage))}\n`, { mode: 0o755 });
  run.env.TP_ANTIGRAVITY = quotaClient;
  const quota = json<QuotaSnapshot>(["quota"]);
  assert.equal(quota.sources.find(({ id }) => id === "antigravity")?.subscriptions[0]?.windows[0]?.remaining, 80);
  assert.match(readFileSync(join(root, "alpha", "threads", `${thread.id}.md`), "utf8"), /Approved in fixture/);
  assert.deepEqual(tern.calls(), []);
  assert.deepEqual([paseo.connections, herdr.connections], connections);
  assert.equal(readText(herdr.cliLog), "");
  assert.deepEqual(tern.inventory(), inventory);
  assert.equal(readFileSync(join(root, "alpha", "library", "Work", thread.id, "result.txt"), "utf8"), "fixture output\n");

  const resolve = ["thread", "resolve", "alpha", thread.id];
  paseo.online = herdr.online = true;
  tern.offline(false);
  const detached = await run.background([...resolve, "--json"]);
  assert.equal(detached.status, 0, detached.stdout + detached.stderr);
  assert.equal((JSON.parse(detached.stdout) as ThreadRecord).resolved_reason, "merged");
  assert.equal(paseo.terminals.size, 0);
  assert.equal(herdr.panes.size, 0);
  assert.deepEqual(tern.calls().filter((call) => call.startsWith("tern close ")), ["tern close 44", "tern close 43", "tern close 42"]);
  assert.deepEqual(tern.inventory().panes, [{ pane: 45 }]);
  assert.deepEqual(tern.inventory().sessions[0].tabs, [inventory.sessions[0].tabs[1]]);
  tp(resolve);
  assert.equal(tern.calls().filter((call) => call.startsWith("tern close ")).length, 3);
});

test("#12: offline defer, recheck and resolving again keep one reminder per report", async (context) => {
  const run = fixture(context);
  const { root, tp, json, repo } = run;
  const source = repo("gamma-repo");
  tp(["new", "gamma", "--repo", source]);
  const thread = await idleThread(run, "gamma", source);
  const completions = () => json<Inbox>(["inbox", "list", "gamma"]).filter(({ kind }) => kind === "thread-completion");
  tp(["thread", "defer", "gamma", thread.id, "--github", "https://github.com/fixtures/example/issues/1", "--base", thread.base, "--text", "Run the fixture"]);
  assert.equal(json(["thread", "show", "gamma", thread.id]).group, "deferred");
  tp(["ticker", "tick", "gamma"]);
  assert.deepEqual(completions(), []);

  const rechecked = json(["thread", "recheck", "gamma", thread.id, "--ref", thread.base]);
  assert.notEqual(rechecked.launch.id, thread.launch!.id);
  await eventually(() => json(["thread", "show", "gamma", thread.id]).live.state === "idle");
  writeFileSync(join(thread.thread_dir, "report.md"), `## Report\n\nStill reproducible at ${thread.base}.\n`);
  tp(["report", "--thread", `gamma/${thread.id}`, "--percent", "100", "--activity", "Done"]);
  tp(["ticker", "tick", "gamma"]);
  tp(["ticker", "tick", "gamma"]);
  assert.equal(completions().length, 1);

  assert.equal(json(["thread", "resolve", "gamma", thread.id]).status, "resolved");
  assert.match(readFileSync(join(root, "gamma", "threads", `${thread.id}.md`), "utf8"), /Still reproducible/);
  const history = json<ActivityRecord>(["activity", "show", "gamma", thread.id]);
  assert.ok(history.entries.some((entry) => entry.commit === thread.base && entry.text.includes("Still reproducible")));
  tp(["ticker", "tick", "gamma"]);
  assert.equal(completions().length, 1);
});

test("#12/#13 S2: routine commands run outside the project lock; an unrecorded result needs reconciliation and is never rerun", async (context) => {
  const run = fixture(context);
  const { root, tp, json, fail, background, temp } = run;
  tp(["new", "delta"]);
  const counter = join(temp, "runs.txt");
  const command = `printf x >> ${quote(counter)}; sleep 1; ${quote(join(base, "bin", "tp"))} --root ${quote(root)} set delta goal routine-ran`;
  writeFileSync(join(root, "delta", "routines", "sync.md"), `+++\nschedule = "every 1m"\ncommand = ${JSON.stringify(command)}\n+++\n\nCheck the sync.\n`);
  approveRoutine(Project.open(root, "delta"), "sync", command);
  const due = () => writeJson(join(root, "delta", ".state", "ticker.json"), { routines: { sync: { last_run: "2000-01-01T00:00:00.000Z" } } });
  const items = (event: string) => json<Inbox>(["inbox", "list", "delta"]).filter((item) => item.subject === "sync" && item.event === event);

  // The approved command calls back into this project's CLI.
  due();
  tp(["ticker", "tick", "delta"]);
  assert.equal(readFileSync(counter, "utf8"), "x");
  assert.equal(json(["board", "delta"]).settings.goal, "routine-ran");
  assert.deepEqual(items("output").map(({ summary }) => summary), ["sync: exit code 0"]);

  // Two tickers at once run it once.
  due();
  const both = await Promise.all([1, 2].map(() => background(["ticker", "tick", "delta"])));
  for (const { status, stderr } of both) assert.equal(status, 0, stderr);
  assert.equal(readFileSync(counter, "utf8"), "xx");
  assert.deepEqual(items("uncertain"), []);

  // The ticker exits after the command ran, before recording it: later ticks report it once and never rerun it.
  due();
  assert.equal(fail(["ticker", "tick", "delta"], { env: { TP_FAULT_POINT: "routine-before-record" } }).status, 86);
  assert.equal(readFileSync(counter, "utf8"), "xxx");
  for (let round = 0; round < 3; round++) tp(["ticker", "tick", "delta"]);
  assert.equal(readFileSync(counter, "utf8"), "xxx");
  const [uncertain] = items("uncertain");
  assert.equal(items("uncertain").length, 1);
  assert.match(uncertain.summary, /result was not recorded/);
  assert.ok(json<{ inbox: Inbox }>(["context", "delta"]).inbox.some(({ id }) => id === uncertain.id));
});

test("#5 S1: delivery queries leave a newer-format project unchanged and project the settlement in memory", async (context) => {
  const run = fixture(context);
  const { root, tp, json, fail, repo } = run;
  const source = repo("epsilon-repo");
  tp(["new", "epsilon", "--repo", source]);
  const thread = await idleThread(run, "epsilon", source);
  process.kill(thread.live.pid!, "SIGTERM");
  await eventually(() => json(["thread", "show", "epsilon", thread.id]).live.state === "exited");
  // A claim left behind by a runner that crashed.
  const location = join(root, "epsilon", ".state", "runs", thread.launch!.id);
  const claimed = join(location, "claimed", `${sha256("lost")}.json`);
  writeJson(claimed, { key: "lost", text: "Summary", fingerprint: sha256("Summary"), at: Date.now(), state: "delivering", claimed_at: new Date().toISOString() });
  const projectFile = join(root, "epsilon", ".state", "project.json");
  const registration = readJson<ProjectState>(projectFile);
  writeJson(projectFile, { ...registration, schemaVersion: 3 });
  const before = readFileSync(claimed, "utf8");

  const projected = json<Delivery>(["thread", "delivery", "epsilon", thread.id, "--request-id", "lost"]);
  assert.ok(["failed", "uncertain"].includes(projected.state), projected.state);
  assert.equal(json<Delivery[]>(["thread", "delivery", "epsilon", thread.id]).find(({ key }) => key === "lost")!.state, projected.state);
  assert.equal(readFileSync(claimed, "utf8"), before, "a read-only query wrote to a newer-format project");
  assert.equal(existsSync(join(location, "sent", `${sha256("lost")}.json`)), false);
  assert.match(fail(["thread", "prompt", "epsilon", thread.id, "--request-id", "lost", "--text", "Summary"]).stderr, /schemaVersion 3/);

  // A writable project records the same settlement.
  writeJson(projectFile, registration);
  assert.equal(json<Delivery>(["thread", "delivery", "epsilon", thread.id, "--request-id", "lost"]).state, projected.state);
  assert.equal(readJson<PromptRecord>(claimed)!.state, projected.state);
});

// Round 2 review (t-0221). Routines written and approved as a user would, then made due.
function routineTools(run: Run, slug: string) {
  const { root, json } = run;
  const add = (name: string, command: string, { enabled = true }: { enabled?: boolean } = {}) => {
    writeFileSync(join(root, slug, "routines", `${name}.md`),
      `+++\nschedule = "every 1m"\nenabled = ${enabled}\ncommand = ${JSON.stringify(command)}\n+++\n\nCheck ${name}.\n`);
    if (enabled) approveRoutine(Project.open(root, slug), name, command);
  };
  // Makes routines due while keeping any claim the ticker recorded.
  const schedule = (last_run: string, names: string[]) => {
    const file = join(root, slug, ".state", "ticker.json");
    const state = readJson<TickerState>(file, { routines: {} });
    for (const name of names) state.routines[name] = { ...state.routines[name], last_run };
    writeJson(file, state);
  };
  const due = (...names: string[]) => schedule("2000-01-01T00:00:00.000Z", names);
  const notDue = (...names: string[]) => schedule(new Date().toISOString(), names);
  const items = (name: string, event: string) => json<Inbox>(["inbox", "list", slug]).filter((item) => item.subject === name && item.event === event);
  const locks = (name: string) => readdirSync(join(root, slug, ".state")).filter((file) => file.startsWith(`routine-${name}`));
  return { add, due, notDue, items, locks };
}

for (const change of ["disabled", "removed"]) {
  test(`M1: a claim left by a crash is reported once after its routine is ${change}; routine list shows it`, async (context) => {
    const run = fixture(context);
    const { root, tp, json, fail, temp } = run;
    tp(["new", "zeta"]);
    const { add, due, items } = routineTools(run, "zeta");
    const counter = join(temp, "runs.txt");
    const command = `printf x >> ${quote(counter)}`;
    add("sync", command);
    due("sync");
    assert.equal(fail(["ticker", "tick", "zeta"], { env: { TP_FAULT_POINT: "routine-before-record" } }).status, 86);
    if (change === "disabled") add("sync", command, { enabled: false });
    else rmSync(join(root, "zeta", "routines", "sync.md"));
    for (let round = 0; round < 3; round++) tp(["ticker", "tick", "zeta"]);
    assert.equal(readFileSync(counter, "utf8"), "x");
    const reported = items("sync", "uncertain");
    assert.equal(reported.length, 1);
    // S2: routine list shows what still needs reconciliation, like the Inbox does.
    assert.deepEqual(json<Routines>(["routine", "list", "zeta"]).pending.map(({ name, state, item }) => [name, state, item]),
      [["sync", "uncertain", reported[0].id]]);
    tp(["inbox", "done", "zeta", reported[0].id]);
    assert.deepEqual(json<Routines>(["routine", "list", "zeta"]).pending, []);
  });
}

test("M3: a background child of a recorded command does not hold back the next run; a command outliving its ticker is neither uncertain nor rerun", async (context) => {
  const run = fixture(context);
  const { root, tp, env, temp } = run;
  tp(["new", "eta"]);
  const { add, due, notDue, items, locks } = routineTools(run, "eta");
  const counter = join(temp, "bg.txt"), pidFile = join(temp, "bg.pid");
  context.after(() => { try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch {} });
  add("bg", `printf x >> ${quote(counter)}; sleep 30 </dev/null >/dev/null 2>&1 & echo $! > ${quote(pidFile)}`);
  due("bg");
  tp(["ticker", "tick", "eta"]);
  assert.equal(items("bg", "output").length, 1);
  due("bg");
  tp(["ticker", "tick", "eta"]);
  assert.equal(readFileSync(counter, "utf8"), "xx", "the next run went ahead while the first run's child still lives");
  assert.deepEqual(locks("bg"), []);

  // The ticker dies while its command still runs: the claim stays running, then is reported once.
  const slow = join(temp, "slow.txt");
  add("slow", `printf x >> ${quote(slow)}; sleep 3`);
  due("slow");
  const ticker = spawn(process.execPath, [join(base, "bin", "tp.ts"), "--root", root, "ticker", "tick", "eta"], { env, stdio: "ignore" });
  await eventually(() => existsSync(slow));
  ticker.kill("SIGKILL");
  due("slow");
  tp(["ticker", "tick", "eta"]);
  assert.deepEqual(items("slow", "uncertain"), []);
  assert.deepEqual(run.json<Routines>(["routine", "list", "eta"]).pending.map(({ name, state }) => [name, state]), [["slow", "claimed"]]);
  // Its result is lost once the command ends; that claim is reported, not rerun (the next schedule may run).
  notDue("slow");
  await eventually(() => { tp(["ticker", "tick", "eta"]); return items("slow", "uncertain").length === 1; });
  assert.equal(readFileSync(slow, "utf8"), "x");
});

test("S1: a project that turns to a newer format mid-tick gets no routine lock file and runs nothing more", (context) => {
  const run = fixture(context);
  const { root, tp, exec, temp } = run;
  tp(["new", "theta"]);
  const { add, due, locks } = routineTools(run, "theta");
  const file = join(root, "theta", ".state", "project.json");
  add("a-bump", `${quote(process.execPath)} -e 'const f=process.argv[1],fs=require("fs");fs.writeFileSync(f,JSON.stringify({...JSON.parse(fs.readFileSync(f)),schemaVersion:3}))' ${quote(file)}`);
  const counter = join(temp, "later.txt");
  add("b-later", `printf x >> ${quote(counter)}`);
  due("a-bump", "b-later");
  exec(["ticker", "tick", "theta"]);
  assert.equal(readJson<ProjectState>(file)!.schemaVersion, 3);
  assert.equal(existsSync(counter), false);
  assert.deepEqual(locks("b-later"), []);
});

test("M2: with both sent/ and claimed/ on disk the delivery is accepted, in schemaVersion 2 and 3 alike", async (context) => {
  const run = fixture(context);
  const { root, tp, json, repo } = run;
  const source = repo("iota-repo");
  tp(["new", "iota", "--repo", source]);
  const thread = await idleThread(run, "iota", source);
  process.kill(thread.live.pid!, "SIGTERM");
  await eventually(() => json(["thread", "show", "iota", thread.id]).live.state === "exited");
  // A runner that died between writing sent/ and removing claimed/.
  const location = join(root, "iota", ".state", "runs", thread.launch!.id);
  const name = `${sha256("both")}.json`;
  const base = { key: "both", text: "Summary", fingerprint: sha256("Summary"), at: Date.now() };
  const accepted = { ...base, state: "accepted", accepted_at: "2026-01-01T00:00:00.000Z", completed: { at: "2026-01-01T00:00:01.000Z", stopReason: "end_turn" } };
  writeJson(join(location, "sent", name), accepted);
  writeJson(join(location, "claimed", name), { ...base, state: "delivering", claimed_at: "2026-01-01T00:00:00.000Z" });
  const files = () => ["sent", "claimed"].map((folder) => existsSync(join(location, folder, name)) && readFileSync(join(location, folder, name), "utf8"));
  const projectFile = join(root, "iota", ".state", "project.json");
  const registration = readJson<ProjectState>(projectFile);
  const check = () => {
    const one = json<Delivery>(["thread", "delivery", "iota", thread.id, "--request-id", "both"]);
    assert.deepEqual([one.state, one.accepted_at, one.completed?.stopReason], ["accepted", accepted.accepted_at, "end_turn"]);
    assert.deepEqual(json<Delivery[]>(["thread", "delivery", "iota", thread.id]).filter(({ key }) => key === "both").map(({ state }) => state), ["accepted"]);
  };
  writeJson(projectFile, { ...registration, schemaVersion: 3 });
  const before = files();
  check();
  assert.deepEqual(files(), before, "a read-only query wrote to a newer-format project");
  writeJson(projectFile, registration);
  check();
  assert.deepEqual(files(), [before[0], false], "reconciliation keeps sent/ and drops the stale claim");
});

// #15 (review of #12 r2 S2): every lost result of a routine stays listed until its own Inbox item is handled.
test("#15 S2: routine list shows each unhandled uncertain claim of a routine; handling one removes only that one", async (context) => {
  const run = fixture(context);
  const { tp, json, fail, temp } = run;
  tp(["new", "theta"]);
  const { add, due, notDue, items } = routineTools(run, "theta");
  add("sync", `printf x >> ${quote(join(temp, "sync.txt"))}`);
  for (let crash = 0; crash < 2; crash++) {
    due("sync");
    assert.equal(fail(["ticker", "tick", "theta"], { env: { TP_FAULT_POINT: "routine-before-record" } }).status, 86);
  }
  notDue("sync");
  tp(["ticker", "tick", "theta"]);
  const reported = items("sync", "uncertain").map(({ id }) => id).sort();
  assert.equal(reported.length, 2);
  const pending = () => json<Routines>(["routine", "list", "theta"]).pending.filter(({ state }) => state === "uncertain");
  assert.deepEqual(pending().map(({ name, item }) => [name, item]).sort(), reported.map((id) => ["sync", id]));
  assert.ok(pending().every(({ claimed_at }) => claimed_at));
  tp(["inbox", "done", "theta", reported[0]]);
  assert.deepEqual(pending().map(({ item }) => item), [reported[1]]);
});
