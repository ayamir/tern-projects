// #12: with no frontend running, the ticker advances completion reminders, PR follow-up,
// routines, reports and the Library from run records and receipts alone.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { quote, readJson, sha256, writeJson } from "../orchestrator/lib.mjs";
import { Project } from "../orchestrator/project.mjs";
import { approveRoutine } from "../orchestrator/ticker.mjs";
import { base, eventually, fixture, startArgs } from "./fixtures/runs.mjs";

const records = (location) => ["queue", "claimed", "sent"].flatMap((folder) => existsSync(join(location, folder))
  ? readdirSync(join(location, folder)).map((file) => ({ folder, ...readJson(join(location, folder, file)) })) : []);

async function idleThread(run, slug, source, requestId = "first") {
  const thread = run.json(startArgs(slug, source, requestId), { input: "Fixture task." });
  return eventually(() => {
    const row = run.json(["thread", "show", slug, thread.id]);
    return row.live.state === "idle" && /Approved in fixture/.test(row.report ?? "") && row;
  });
}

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
  const completions = () => json(["inbox", "list", "alpha"]).filter(({ kind }) => kind === "thread-completion");
  tp(["ticker", "tick", "alpha"]);
  assert.deepEqual(completions().map(({ subject }) => subject), [thread.id]);
  const [nudge] = await eventually(() => {
    const sent = nudges();
    return sent.length === 1 && sent[0].folder === "sent" && sent[0].completed && sent;
  });
  assert.equal(nudge.text.split("\n")[0], `[tp inbox] ${thread.id} completed`);
  // The CLI-only root has no Tern to be unreachable.
  assert.deepEqual(json(["inbox", "list", "alpha"]).filter(({ kind }) => kind === "outage"), []);

  for (let round = 0; round < 3; round++) {
    tp(["ticker", "tick", "alpha"]);
    json(["board", "alpha"]);
    json(["context", "alpha"]);
  }
  assert.equal(nudges().length, 1, "a confirmed reminder is never sent again");
  assert.equal(completions().length, 1);
  // Reopening a frontend shows the same coordinator and the same results.
  assert.equal(json(["open", "alpha", "--frontend", "cli", "--no-ticker"]).coordinator.launchId, opened.coordinator.launchId);
  assert.deepEqual(json(["context", "alpha"]).inbox.filter(({ kind }) => kind === "thread-completion").map(({ subject }) => subject), [thread.id]);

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

test("#12: offline PR follow-up reaches the worker and a merged PR resolves the thread; a gh outage leaves other projects working", async (context) => {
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
  assert.equal(json(["inbox", "list", "alpha"]).filter(({ event }) => event === "PR status unavailable").length, 1);
  assert.equal(json(["thread", "show", "alpha", thread.id]).pr_unknown, true);
  tp(["report", "--thread", `beta/${other.id}`, "--percent", "100", "--activity", "Done"]);
  tp(["ticker", "tick", "beta"]);
  assert.deepEqual(json(["inbox", "list", "beta"]).filter(({ kind }) => kind === "thread-completion").map(({ subject }) => subject), [other.id]);
  assert.equal(json(["thread", "prompt", "alpha", thread.id, "--request-id", "basic", "--text", "Summary"]).key, "basic");

  rmSync(down);
  // The follow-up waits for the worker to finish the earlier prompt, as the running ticker would.
  const followup = await eventually(() => {
    tp(["ticker", "tick", "alpha"]);
    const found = json(["thread", "delivery", "alpha", thread.id]).find(({ key }) => /^pr:t-0001:\d+:pr-followup$/.test(key));
    return found?.completed && found;
  });
  assert.match(followup.text, /gh pr checks/);
  assert.equal(json(["thread", "show", "alpha", thread.id]).pr_unknown, false);
  assert.equal(json(["thread", "show", "alpha", thread.id]).pr_followups.length, 0);

  writeJson(state, { ...pull, state: "MERGED", statusCheckRollup: [] });
  tp(["report", "--thread", `alpha/${thread.id}`, "--percent", "100", "--activity", "Done"]);
  tp(["ticker", "tick", "alpha"]);
  const merged = json(["thread", "show", "alpha", thread.id]);
  assert.equal(merged.status, "resolved");
  assert.equal(merged.resolved_reason, "merged");
  assert.equal(readFileSync(join(root, "alpha", "library", "Work", thread.id, "result.txt"), "utf8"), "fixture output\n");
});

test("#12: offline defer, recheck and resolving again keep one reminder per report", async (context) => {
  const run = fixture(context);
  const { root, tp, json, repo } = run;
  const source = repo("gamma-repo");
  tp(["new", "gamma", "--repo", source]);
  const thread = await idleThread(run, "gamma", source);
  const completions = () => json(["inbox", "list", "gamma"]).filter(({ kind }) => kind === "thread-completion");
  tp(["thread", "defer", "gamma", thread.id, "--github", "https://github.com/fixtures/example/issues/1", "--base", thread.base, "--text", "Run the fixture"]);
  assert.equal(json(["thread", "show", "gamma", thread.id]).group, "deferred");
  tp(["ticker", "tick", "gamma"]);
  assert.deepEqual(completions(), []);

  const rechecked = json(["thread", "recheck", "gamma", thread.id, "--ref", thread.base]);
  assert.notEqual(rechecked.launch.id, thread.launch.id);
  await eventually(() => json(["thread", "show", "gamma", thread.id]).live.state === "idle");
  writeFileSync(join(thread.thread_dir, "report.md"), `## Report\n\nStill reproducible at ${thread.base}.\n`);
  tp(["report", "--thread", `gamma/${thread.id}`, "--percent", "100", "--activity", "Done"]);
  tp(["ticker", "tick", "gamma"]);
  tp(["ticker", "tick", "gamma"]);
  assert.equal(completions().length, 1);

  assert.equal(json(["thread", "resolve", "gamma", thread.id]).status, "resolved");
  assert.match(readFileSync(join(root, "gamma", "threads", `${thread.id}.md`), "utf8"), /Still reproducible/);
  const history = json(["activity", "show", "gamma", thread.id]);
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
  const items = (event) => json(["inbox", "list", "delta"]).filter((item) => item.subject === "sync" && item.event === event);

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
  assert.ok(json(["context", "delta"]).inbox.some(({ id }) => id === uncertain.id));
});

test("#5 S1: delivery queries leave a newer-format project unchanged and project the settlement in memory", async (context) => {
  const run = fixture(context);
  const { root, tp, json, fail, repo } = run;
  const source = repo("epsilon-repo");
  tp(["new", "epsilon", "--repo", source]);
  const thread = await idleThread(run, "epsilon", source);
  process.kill(thread.live.pid, "SIGTERM");
  await eventually(() => json(["thread", "show", "epsilon", thread.id]).live.state === "exited");
  // A claim left behind by a runner that crashed.
  const location = join(root, "epsilon", ".state", "runs", thread.launch.id);
  const claimed = join(location, "claimed", `${sha256("lost")}.json`);
  writeJson(claimed, { key: "lost", text: "Summary", fingerprint: sha256("Summary"), at: Date.now(), state: "delivering", claimed_at: new Date().toISOString() });
  const projectFile = join(root, "epsilon", ".state", "project.json");
  const registration = readJson(projectFile);
  writeJson(projectFile, { ...registration, schemaVersion: 3 });
  const before = readFileSync(claimed, "utf8");

  const projected = json(["thread", "delivery", "epsilon", thread.id, "--request-id", "lost"]);
  assert.ok(["failed", "uncertain"].includes(projected.state), projected.state);
  assert.equal(json(["thread", "delivery", "epsilon", thread.id]).find(({ key }) => key === "lost").state, projected.state);
  assert.equal(readFileSync(claimed, "utf8"), before, "a read-only query wrote to a newer-format project");
  assert.equal(existsSync(join(location, "sent", `${sha256("lost")}.json`)), false);
  assert.match(fail(["thread", "prompt", "epsilon", thread.id, "--request-id", "lost", "--text", "Summary"]).stderr, /schemaVersion 3/);

  // A writable project records the same settlement.
  writeJson(projectFile, registration);
  assert.equal(json(["thread", "delivery", "epsilon", thread.id, "--request-id", "lost"]).state, projected.state);
  assert.equal(readJson(claimed).state, projected.state);
});
