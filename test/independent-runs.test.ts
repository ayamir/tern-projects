// #4: CLI dispatch without Tern. Each launch is owned by a detached local runner, so it outlives
// the CLI that started it; dispatch is idempotent per request ID and re-entrant at every fault point.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readJson, writeJson } from "../orchestrator/lib.ts";
import { withLifecycleLock } from "../orchestrator/lifecycle-lock.ts";
import { eventually, fixture, startArgs } from "./fixtures/runs.ts";
import type { RecoverResult } from "../orchestrator/coordinator.ts";
import type { FrontendListing } from "../orchestrator/frontends.ts";
import type { Grant, LaunchConfig, RuntimeRecord, ThreadRecord } from "../orchestrator/types.ts";

test("CLI opens a coordinator and dispatches a worker without Tern; a new CLI finds the same launch and report", async (context) => {
  const { root, tp, json, fail, repo, runDirs, sandboxLog } = fixture(context);
  const source = repo("alpha-repo");
  tp(["new", "alpha", "--repo", source]);
  const frontends = json<FrontendListing[]>(["frontend", "list"]);
  assert.equal(frontends.find(({ id }) => id === "tern")!.available, false);
  assert.equal(frontends.find(({ id }) => id === "cli")!.default, true);

  // An explicitly requested, unavailable Tern fails before any launch exists.
  const refused = fail(["open", "alpha", "--frontend", "tern", "--no-ticker"]);
  assert.match(refused.stderr, /frontend tern is unavailable: Tern executable not found/);
  assert.equal(existsSync(join(root, "alpha", ".state", "coordinator.json")), false);
  assert.deepEqual(runDirs("alpha"), []);
  assert.match(fail(startArgs("alpha", source, "tern-only").concat("--frontend", "tern"), { input: "Task." }).stderr, /frontend tern is unavailable/);
  assert.deepEqual(runDirs("alpha"), []);

  const opened = json(["open", "alpha", "--frontend", "cli", "--no-ticker"]);
  assert.equal(opened.frontend, "cli");
  assert.equal(opened.fallback, undefined);
  assert.match(opened.coordinator.launchId, /^[0-9a-f-]{36}$/);
  // Reopening reuses the running coordinator; an omitted frontend uses the new root's CLI default.
  await eventually(() => json(["board", "alpha"]).coordinator.state === "idle");
  assert.equal(json(["open", "alpha", "--no-ticker"]).coordinator.launchId, opened.coordinator.launchId);
  // A Tern preference that cannot be met falls back to the CLI and says why.
  const config = join(root, "config.json");
  writeJson(config, { ...readJson(config, {}), defaults: { frontend: "tern" } });
  const fallback = json(["open", "alpha", "--no-ticker"]);
  assert.equal(fallback.frontend, "cli");
  assert.equal(fallback.fallback.from, "tern");
  assert.match(fallback.fallback.reason, /Tern executable not found/);
  assert.equal(fallback.coordinator.launchId, opened.coordinator.launchId);
  writeJson(config, { ...readJson(config, {}), defaults: { frontend: "cli" } });

  // The dispatching CLI exits as soon as the launch is confirmed; the runner keeps working.
  const thread = json(startArgs("alpha", source, "first"), { input: "Fixture task." });
  assert.equal(thread.id, "t-0001");
  assert.equal(thread.launch.ui, "run");
  assert.equal(thread.launch.confirmed, true);
  const launchId = thread.launch.id;
  assert.deepEqual(runDirs("alpha").sort(), [launchId, opened.coordinator.launchId].sort());

  const shown = await eventually(() => {
    const row = json(["thread", "show", "alpha", "t-0001"]);
    return row.live.state === "idle" && /Approved in fixture/.test(row.report) && row;
  });
  assert.equal(shown.launch.id, launchId);
  assert.equal(shown.progress.percent, 90);
  const runner = shown.live.pid;
  assert.ok(runner > 0 && runner !== process.pid);
  assert.match(tp(["thread", "show", "alpha", "t-0001"]), /Approved in fixture/);
  const board = json(["board", "alpha"]);
  assert.equal(board.ternError, undefined);
  assert.equal(board.threads[0].live.state, "idle");
  assert.equal(board.threads[0].launch.id, launchId);
  assert.equal(json(["thread", "list", "alpha"])[0].live.state, "idle");
  const attached = json(["thread", "attach", "alpha", "t-0001", "--frontend", "cli"]);
  assert.equal(attached.frontend, "cli");
  assert.equal(attached.thread.launch.id, launchId);
  assert.equal(attached.thread.live.state, "idle");
  assert.match(attached.report, /Approved in fixture/);
  assert.match(fail(["thread", "attach", "alpha", "t-0001", "--frontend", "tern"]).stderr, /frontend tern is unavailable/);
  // Retrying the dispatch returns the original thread and launch; nothing new starts.
  assert.equal(json(startArgs("alpha", source, "first"), { input: "Fixture task." }).launch.id, launchId);
  assert.equal(runDirs("alpha").length, 2);

  // macOS Workers go through the existing Safehouse launcher.
  const sandboxed = readFileSync(sandboxLog, "utf8");
  assert.match(sandboxed, new RegExp(`--workdir=${thread.cwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} `));
  assert.match(sandboxed, /--append-profile=\S+\/sandbox\/worker\.sb/);
  // The runner keeps a transcript of the session next to its launch record.
  const events = readFileSync(join(root, "alpha", ".state", "runs", launchId, "events.jsonl"), "utf8");
  assert.match(events, /Fixture done/);
  const recovered = json<RecoverResult[]>(["recover", "alpha"]);
  assert.deepEqual(recovered.map(({ id, launchId: launch, outcome }) => [id, launch, outcome]), [
    ["coordinator", opened.coordinator.launchId, "running"], ["t-0001", launchId, "running"],
  ]);
  tp(["thread", "resolve", "alpha", "t-0001"]);
  await eventually(() => readJson<RuntimeRecord>(join(root, "alpha", ".state", "runs", launchId, "runtime.json"))?.ended);
  assert.equal(json(["thread", "show", "alpha", "t-0001"]).live.state, "resolved");
});

test("concurrent dispatches with one request ID share one thread, launch and slot; the cap counts unknown launches", async (context) => {
  const { root, tp, json, fail, background, repo, runDirs, threadFiles, tools } = fixture(context);
  const source = repo("beta-repo");
  tp(["new", "beta", "--repo", source]);
  const results = await Promise.all([1, 2].map(() => background(startArgs("beta", source, "same"), { input: "Shared task." })));
  for (const { status, stdout, stderr } of results) assert.equal(status, 0, stdout + stderr);
  const [first, second] = results.map(({ stdout }) => JSON.parse(stdout));
  assert.equal(first.id, second.id);
  assert.equal(first.launch.id, second.launch.id);
  assert.deepEqual(threadFiles("beta"), ["t-0001.json"]);
  assert.deepEqual(runDirs("beta"), [first.launch.id]);
  // Same request ID with different content is refused without a new thread or launch.
  assert.match(fail(startArgs("beta", source, "same", "Other title"), { input: "Shared task." }).stderr, /different inputs/);
  assert.deepEqual(threadFiles("beta"), ["t-0001.json"]);
  assert.deepEqual(runDirs("beta"), [first.launch.id]);

  // A worker waiting for the user holds one of the project's slots.
  tp(["set", "beta", "max_parallel_threads", "1"]);
  await eventually(() => json(["thread", "show", "beta", "t-0001"]).live.state === "idle");
  const waiting = json(startArgs("beta", source, "waiting", "Waiting work"), { input: "Wait.", env: { TP_CODEX_ACP: join(tools, "acp-wait") } });
  await eventually(() => json(["thread", "show", "beta", waiting.id]).live.state === "blocked");
  assert.match(fail(startArgs("beta", source, "third", "Third"), { input: "Third." }).stderr, /parallel thread limit/);

  // A launch whose runner state cannot be verified also keeps its slot.
  tp(["set", "beta", "max_parallel_threads", "2"]);
  const unknown = "00000000-0000-4000-8000-000000000000";
  const location = join(root, "beta", ".state", "runs", unknown);
  mkdirSync(location, { recursive: true });
  writeFileSync(join(location, "started"), "");
  writeJson(join(root, "beta", "threads", "t-0099.json"), {
    id: "t-0099", title: "Lost", status: "starting", kind: "tab", launch: { id: unknown, confirmed: false, ui: "run" },
  });
  assert.equal(json(["thread", "show", "beta", "t-0099"]).live.state, "uncertain");
  assert.match(fail(startArgs("beta", source, "third", "Third"), { input: "Third." }).stderr, /parallel thread limit/);
  assert.equal(runDirs("beta").length, 3);
});

for (const point of ["before-intent", "after-intent", "before-ack", "after-ack"]) {
  test(`a caller interrupted ${point} is re-entrant and never starts a second worker`, async (context) => {
    const { root, tp, json, fail, repo, runDirs, threadFiles } = fixture(context);
    const source = repo("gamma-repo");
    tp(["new", "gamma", "--repo", source]);
    const crashed = fail(startArgs("gamma", source, "crash"), { input: "Task.", env: { TP_FAULT_POINT: point } });
    assert.equal(crashed.status, 86, crashed.stderr);
    const before = runDirs("gamma");
    assert.equal(before.length, point === "before-intent" ? 0 : 1);
    const recorded = readJson<ThreadRecord>(join(root, "gamma", "threads", "t-0001.json"));
    assert.equal(Boolean(recorded?.launch), point !== "before-intent");
    if (point === "after-intent") {
      // The intent is on disk but no runner has started yet.
      assert.equal(existsSync(join(root, "gamma", ".state", "runs", before[0], "started")), false);
      assert.equal(json(["thread", "show", "gamma", "t-0001"]).live.state, "starting");
      const target = json<RecoverResult[]>(["recover", "gamma"]).find(({ id }) => id === "t-0001")!;
      assert.deepEqual([target.launchId, target.outcome], [before[0], "started"]);
    }
    if (point === "before-ack") {
      const target = json<RecoverResult[]>(["recover", "gamma"]).find(({ id }) => id === "t-0001")!;
      assert.deepEqual([target.launchId, target.outcome], [before[0], "confirmed"]);
    }
    const retried = json(startArgs("gamma", source, "crash"), { input: "Task." });
    assert.equal(retried.id, "t-0001");
    assert.equal(retried.launch.confirmed, true);
    if (before.length) assert.equal(retried.launch.id, before[0]);
    assert.deepEqual(threadFiles("gamma"), ["t-0001.json"]);
    assert.deepEqual(runDirs("gamma"), [retried.launch.id]);
    const shown = await eventually(() => {
      const row = json(["thread", "show", "gamma", "t-0001"]);
      return row.live.state === "idle" && row;
    });
    assert.equal(shown.launch.id, retried.launch.id);
    // One runner wrote one session: the original launch was confirmed, never duplicated.
    const prompts = readdirSync(shown.thread_dir).filter((name) => name.startsWith("fixture-acp-"));
    assert.equal(prompts.length, 1);
  });
}

test("a runner that vanished before its launch was confirmed needs reconciliation and keeps its slot", async (context) => {
  const { root, tp, json, fail, repo, runDirs } = fixture(context);
  const source = repo("delta-repo");
  tp(["new", "delta", "--repo", source]);
  tp(["set", "delta", "max_parallel_threads", "1"]);
  assert.equal(fail(startArgs("delta", source, "lost"), { input: "Task.", env: { TP_FAULT_POINT: "before-ack" } }).status, 86);
  const [launchId] = runDirs("delta");
  const location = join(root, "delta", ".state", "runs", launchId);
  const pid = await eventually(() => readJson<RuntimeRecord>(join(location, "runtime.json"))?.pid);
  process.kill(-pid, "SIGKILL");
  await eventually(() => json(["thread", "show", "delta", "t-0001"]).live.state === "uncertain");
  const recovered = fail(["recover", "delta", "--json"]);
  const target = (JSON.parse(recovered.stdout) as RecoverResult[]).find(({ id }) => id === "t-0001")!;
  assert.deepEqual([target.id, target.launchId, target.state, target.outcome], ["t-0001", launchId, "uncertain", "needs_reconcile"]);
  assert.match(target.reason!, /before its launch was confirmed/);
  assert.match(fail(startArgs("delta", source, "lost"), { input: "Task." }).stderr, /unconfirmed/);
  assert.match(fail(startArgs("delta", source, "next", "Next"), { input: "Next." }).stderr, /parallel thread limit/);
  assert.deepEqual(runDirs("delta"), [launchId]);
});

test("running workers hold no data-root lock, so two projects read and write in parallel", async (context) => {
  const { root, json, tp, background, repo, tools } = fixture(context);
  const sources: Record<string, string> = { one: repo("one-repo"), two: repo("two-repo") };
  for (const [slug, path] of Object.entries(sources)) tp(["new", slug, "--repo", path]);
  const waiting = { env: { TP_CODEX_ACP: join(tools, "acp-wait") } };
  const started = Object.keys(sources).map((slug) => json(startArgs(slug, sources[slug], "work"), { input: "Wait.", ...waiting }));
  for (const [index, slug] of Object.keys(sources).entries()) {
    await eventually(() => json(["thread", "show", slug, started[index].id]).live.state === "blocked");
  }
  // Both runners are alive and blocked; the root lock is still free.
  assert.equal(withLifecycleLock({ root }, () => "free"), "free");
  const writes = await Promise.all(Object.keys(sources).flatMap((slug) => [
    background(["set", slug, "goal", `${slug} goal`]), background(["board", slug, "--json"]),
  ]));
  for (const { status, stderr } of writes) assert.equal(status, 0, stderr);
  for (const slug of Object.keys(sources)) {
    const board = json(["board", slug]);
    assert.equal(board.settings.goal, `${slug} goal`);
    assert.equal(board.threads[0].live.state, "blocked");
  }
});

test("#9: an independent CLI launch records the normalized grant and its declared Colima instance", async (context) => {
  const { temp, root, tp, json, fail, repo, runDirs, sandboxLog, tools } = fixture(context);
  const source = repo("grant-repo");
  tp(["new", "grants", "--repo", source]);
  tp(["set", "grants", "lark", "true"]);
  // A newly registered project gets no Docker until it declares a controlled instance.
  assert.match(fail([...startArgs("grants", source, "docker-undeclared"), "--docker", "--frontend", "cli"], { input: "Task." }).stderr,
    /--docker requires a \[\[resources\]\] entry with kind = "colima-docker"/);
  assert.deepEqual(runDirs("grants"), []);

  const file = join(root, "grants", "PROJECT.md");
  writeFileSync(file, readFileSync(file, "utf8").replace(/\n\+\+\+\n/, '\n\n[[resources]]\nid = "builder"\nkind = "colima-docker"\ninstance = "team-a"\n+++\n'));
  // The host checks of the declared instance: its saved config and a live mount listing.
  const home = join(temp, "home");
  mkdirSync(join(home, ".colima", "team-a"), { recursive: true });
  writeFileSync(join(home, ".colima", "team-a", "colima.yaml"), "vmType: vz\nmounts: null\n");
  writeFileSync(join(tools, "colima"), "#!/bin/sh\necho ext4\n", { mode: 0o755 });
  const thread = json([...startArgs("grants", source, "docker-declared"), "--docker", "--frontend", "cli"], { input: "Task.", env: { HOME: home } });
  assert.equal(thread.launch.ui, "run");
  const location = join(root, "grants", ".state", "runs", thread.launch.id);
  const launch = readJson<LaunchConfig & { grant: Grant }>(join(location, "launch.json"))!;
  assert.deepEqual(Object.keys(launch.grant.capabilities).sort(), ["docker", "lark"]);
  assert.deepEqual(launch.grant.resources, [{ workflow: "docker", slot: "instance", id: "builder", kind: "colima-docker", instance: "team-a", access: "use" }]);
  assert.match(launch.grant.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(launch.dockerInstance, "team-a");
  assert.deepEqual(thread.grant, launch.grant);
  const shown = json(["thread", "show", "grants", thread.id]);
  assert.equal(shown.grant_status.effective.fingerprint, launch.grant.fingerprint);
  assert.deepEqual(shown.grant_status.changes, []);
  // Safehouse received the per-launch policy for that instance only.
  await eventually(() => existsSync(sandboxLog) && readFileSync(sandboxLog, "utf8").includes(`--append-profile=${join(location, "docker.sb")}`));
  assert.match(readFileSync(sandboxLog, "utf8"), /--append-profile=\S+\/sandbox\/lark\.sb/);
  assert.match(readFileSync(join(location, "docker.sb"), "utf8"), /"\/\.colima\/team-a\/docker\.sock"/);
});

// #15 (review of #7 r2 S1): restart checks an explicit frontend before it rebuilds anything, like open and thread start.
test("#15 S1: thread restart with an unavailable --frontend fails before any new launch exists", async (context) => {
  const { tp, json, fail, repo, runDirs } = fixture(context);
  const source = repo("restart-frontend-repo");
  tp(["new", "alpha", "--repo", source]);
  const thread = json(startArgs("alpha", source, "first"), { input: "Fixture task." });
  const idle = await eventually(() => { const row = json(["thread", "show", "alpha", thread.id]); return row.live.state === "idle" && row; });
  const before = runDirs("alpha");
  const refused = fail(["thread", "restart", "alpha", thread.id, "--fresh", "--frontend", "tern"]);
  assert.match(refused.stderr, /frontend tern is unavailable/);
  assert.deepEqual(runDirs("alpha"), before);
  const after = json(["thread", "show", "alpha", thread.id]);
  assert.deepEqual([after.launch.id, after.live.state, after.live.session], [idle.launch.id, "idle", idle.live.session]);
});
