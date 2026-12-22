import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { readJson, writeJson } from "../orchestrator/lib.ts";
import { withLifecycleLock } from "../orchestrator/lifecycle-lock.ts";
import { Project } from "../orchestrator/project.ts";
import * as threads from "../orchestrator/threads.ts";
import type { CleanupOutcome, ThreadRecord } from "../orchestrator/types.ts";
import { eventually, fixture } from "./fixtures/runs.ts";

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
const id = "t-0001";
const scratch = (project: Project, thread = id) => project.agentPath("scratch", "threads", thread);
const put = (path: string, content = "test data") => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
};

function projectFixture(context: TestContext, withRepo = false) {
  const f = fixture(context);
  const source = withRepo ? f.repo("source") : undefined;
  f.tp(["new", "alpha", ...(source ? ["--repo", source] : [])]);
  return { ...f, source, project: Project.open(f.root, "alpha") };
}

function record(project: Project, thread: string, change: Partial<ThreadRecord> = {}) {
  const path = project.path("threads", `${thread}.json`);
  const metadata = project.agentPath("threads", thread);
  mkdirSync(metadata, { recursive: true });
  writeJson(path, {
    id: thread, title: thread, status: "resolved", kind: "tab", cwd: scratch(project, thread), thread_dir: metadata,
    working_copy: null, launch: null, archived_at: "2020-01-01T00:00:00Z", ...readJson<ThreadRecord>(path), ...change,
  });
}

function releaseWorkspace(project: Project, workspace: string) {
  const path = project.path("PROJECT.md");
  const text = readFileSync(path, "utf8");
  const end = text.indexOf("\n+++", 3);
  writeFileSync(path, text.slice(0, end) + `

[[resources]]
id = "release-instance"
kind = "colima-release"
instance = "release"
workspace = ${JSON.stringify(workspace)}

[[workflows]]
id = "pack"
capability = "release-packaging"
repo = "source"
inputs = ["release-instance"]
` + text.slice(end));
}

test("resolve reclaims both the managed worktree and scratch, and preserves reports and Library", (context) => {
  const { project, tp, json, source } = projectFixture(context, true);
  const started = json<ThreadRecord>(["thread", "start", "alpha", "--repo", source!, "--title", "Worktree", "--task-file", "-"], { input: "task" });
  const report = put(join(started.thread_dir, "report.md"), "Shipped");
  const library = put(join(started.thread_dir, "library", "evidence.txt"), "Evidence");
  put(join(scratch(project), "cache", "build"));
  tp(["thread", "resolve", "alpha", id]);
  const result = threads.load(project, id);
  assert.equal(result.cleanup?.gone, true, JSON.stringify(result.cleanup));
  assert.equal(result.cleanup?.scratch?.gone, true);
  assert.equal(existsSync(started.cwd), false);
  assert.equal(existsSync(scratch(project)), false);
  for (const path of [report, project.path("threads", `${id}.md`)]) assert.equal(readFileSync(path, "utf8"), "Shipped");
  for (const path of [library, project.path("library", "Work", id, "evidence.txt")]) assert.equal(readFileSync(path, "utf8"), "Evidence");
});

test("resolve reclaims a tab's read-only scratch without changing outside symlinks or hard links", (context) => {
  const { project, json, temp } = projectFixture(context);
  const started = json<ThreadRecord>(["thread", "start", "alpha", "--kind", "tab", "--title", "Research", "--task-file", "-"], { input: "task" });
  assert.equal(started.working_copy, null);
  const outside = put(join(temp, "outside", "evidence"));
  chmodSync(outside, 0o444);
  const module = put(join(scratch(project), "modcache", "mod"));
  symlinkSync(dirname(outside), join(dirname(module), "external"));
  linkSync(outside, join(dirname(module), "shared"));
  chmodSync(module, 0o444);
  chmodSync(dirname(module), 0o555);
  chmodSync(scratch(project), 0o555);
  context.after(() => {
    for (const dir of [scratch(project), dirname(module)]) if (existsSync(dir)) chmodSync(dir, 0o755);
  });
  const result = json<ThreadRecord>(["thread", "resolve", "alpha", id]);
  assert.equal(result.cleanup?.scratch?.gone, true, JSON.stringify(result.cleanup ?? {}));
  assert.equal(existsSync(scratch(project)), false);
  assert.equal(readFileSync(outside, "utf8"), "test data");
  assert.equal(lstatSync(outside).mode & 0o777, 0o444);
});

test("the keep override only bypasses the retention declaration", (context) => {
  const { project, json, source, tp } = projectFixture(context, true);
  const started = json<ThreadRecord>(["thread", "start", "alpha", "--repo", source!, "--title", "Kept", "--task-file", "-"], { input: "task" });
  const hold = join(started.thread_dir, "cleanup.json");
  writeJson(hold, { keep: [{ path: ".", why: "evidence" }] });
  put(join(scratch(project), "evidence"));
  tp(["thread", "resolve", "alpha", id]);
  for (const flags of [[], ["--dry-run"]]) {
    const kept = json<CleanupOutcome>(["thread", "cleanup", "alpha", id, ...flags]);
    assert.match(kept.blocked!, /retention.*cleanup\.json/);
    assert.match(kept.scratch?.blocked ?? "", /retention.*cleanup\.json/);
    assert.ok(existsSync(started.cwd));
    assert.ok(existsSync(scratch(project)));
  }
  const preview = json<CleanupOutcome>(["thread", "cleanup", "alpha", id, "--ignore-keep", "--dry-run"]);
  assert.equal(preview.gone, false);
  assert.equal(preview.scratch?.gone, false);
  const gc = (flags: string[]) => json<GcReport>(["gc", "alpha", "--dry-run", ...flags]);
  assert.match(gc([]).categories.worktree.items[0].reason ?? "", /retention.*cleanup\.json/);
  const worktree = gc(["--ignore-keep"]).categories.worktree.items[0];
  assert.equal(worktree.status, "would-remove");
  assert.ok(worktree.bytes! > 0);
  assert.ok(existsSync(started.cwd));
  assert.ok(existsSync(scratch(project)));
  const cleaned = json<CleanupOutcome>(["thread", "cleanup", "alpha", id, "--ignore-keep"]);
  assert.equal(cleaned.gone, true, JSON.stringify(cleaned));
  assert.equal(cleaned.scratch?.gone, true);
  assert.ok(existsSync(hold));
});

test("archival, exit proof, the legacy marker and active path references protect scratch", (context) => {
  const { project, json, tp, root } = projectFixture(context);
  put(join(scratch(project), "private", "evidence"));
  const attempt = (reason: RegExp) => {
    for (const flags of [[], ["--dry-run"]]) {
      const result = json<CleanupOutcome>(["thread", "cleanup", "alpha", id, "--ignore-keep", ...flags]);
      assert.match(result.scratch?.blocked ?? "", reason);
      assert.ok(existsSync(scratch(project)));
    }
  };
  record(project, id, { archived_at: undefined });
  attempt(/archival is unconfirmed/);
  record(project, id, { archived_at: "2020-01-01T00:00:00Z", launch: { id: randomUUID(), ui: "run", confirmed: true } });
  attempt(/Agent may still be running.*uncertain/);
  record(project, id, { launch: null });
  tp(["legacy-writers", "on"]);
  attempt(/legacy writers protocol is on/);
  tp(["legacy-writers", "off"]);
  tp(["new", "beta"]);
  const beta = Project.open(root, "beta");
  const reference = join(scratch(project), "private");
  record(beta, "t-0002", { status: "deferred", dependencies: [reference] });
  attempt(/dependency/);
  record(beta, "t-0002", { status: "open", dependencies: [], cwd: reference });
  attempt(/dependency/);
  record(beta, "t-0002", { cwd: scratch(beta, "t-0002"), working_copy: { path: reference } as ThreadRecord["working_copy"] });
  attempt(/dependency/);
  record(beta, "t-0002", { status: "resolved" });
  assert.equal(json<CleanupOutcome>(["thread", "cleanup", "alpha", id]).scratch?.gone, true);
});

test("release cleanup works without Git, rejects symlink roots and children, and leaves unrelated names and formal archives", (context) => {
  const { project, json, temp } = projectFixture(context, true);
  const workspace = join(temp, ".tp-release-work"), outside = join(temp, "outside");
  const aliased = join(temp, "workspace-alias");
  const keep = [put(join(outside, "proof")), put(join(workspace, "release-v1.0.0", "proof")),
    put(join(workspace, "gateway-v1.0.0", "proof")), put(join(workspace, "t-00010-pack", "proof")),
    put(join(project.agentPath("threads", id), "library", "proof"))];
  const first = put(join(workspace, id, "proof"));
  const second = put(join(workspace, `${id}-pack`, "proof"));
  mkdirSync(dirname(scratch(project)), { recursive: true });
  symlinkSync(outside, scratch(project));
  symlinkSync(outside, join(workspace, `${id}-unsafe`));
  symlinkSync(workspace, aliased);
  record(project, id);
  releaseWorkspace(project, aliased);
  let outcome = json<CleanupOutcome>(["thread", "cleanup", "alpha", id]);
  assert.match(outcome.scratch?.blocked ?? "", /symbolic|canonical/);
  assert.match(outcome.release_work?.blocked ?? "", /symbolic|canonical/);
  assert.ok(existsSync(first));
  assert.ok(existsSync(second));

  // The launch still names the original workspace even though the workflow declaration changed.
  const launchId = randomUUID();
  record(project, id, { launch: { id: launchId, ui: "run", confirmed: true } });
  writeJson(put(project.path(".state", "runs", launchId, "launch.json")), { id: launchId, releaseWorkspace: workspace });
  writeJson(project.path(".state", "runs", launchId, "runtime.json"), { state: "exited", ended: true });
  outcome = json<CleanupOutcome>(["thread", "cleanup", "alpha", id]);
  assert.equal(outcome.retained, true);
  assert.deepEqual(outcome.release_work?.removed?.sort(), [dirname(first), dirname(second)].sort());
  assert.ok(lstatSync(scratch(project)).isSymbolicLink());
  assert.ok(lstatSync(join(workspace, `${id}-unsafe`)).isSymbolicLink());
  assert.ok(existsSync(workspace));
  for (const path of keep) assert.equal(readFileSync(path, "utf8"), "test data");
});

test("a shared workspace with an ambiguous thread ID and a workspace pointing at formal archives are kept", (context) => {
  const { project, json, root, tp, temp } = projectFixture(context, true);
  const workspace = join(temp, ".tp-release-work");
  const ambiguous = put(join(workspace, `${id}-pack`, "proof"));
  releaseWorkspace(project, workspace);
  record(project, id);
  tp(["new", "beta"]);
  const beta = Project.open(root, "beta");
  releaseWorkspace(beta, workspace);
  record(beta, id, { status: "open" });
  const outcome = () => json<CleanupOutcome>(["thread", "cleanup", "alpha", id, "--ignore-keep"]);
  assert.match(outcome().release_work?.blocked ?? "", /shared by alpha\/t-0001 and beta\/t-0001/);
  record(beta, id, { status: "resolved" });
  assert.match(outcome().release_work?.blocked ?? "", /shared by/);
  assert.equal(readFileSync(ambiguous, "utf8"), "test data");

  const report = put(project.agentPath("threads", id, "report.md"));
  renameSync(project.path("PROJECT.md"), project.path("original.md"));
  writeFileSync(project.path("PROJECT.md"), '+++\nname = "alpha"\n+++\n');
  releaseWorkspace(project, project.agentPath("threads"));
  assert.match(outcome().release_work?.blocked ?? "", /dependency|unsafe release workspace/);
  assert.equal(readFileSync(report, "utf8"), "test data");
});

test("ticker retries scratch cleanup after the Git worktree was already recorded as gone", (context) => {
  const { project, tp } = projectFixture(context);
  record(project, id, { cleanup: { gone: true, repository: "recorded identity" } });
  put(join(scratch(project), "leftover"));
  tp(["ticker", "tick", "alpha"]);
  const outcome = threads.load(project, id).cleanup;
  assert.equal(outcome?.gone, true);
  assert.equal(outcome?.repository, "recorded identity");
  assert.equal(outcome?.scratch?.gone, true);
  assert.equal(existsSync(scratch(project)), false);
});

test("an internal mount blocks both preview and removal, with sibling scratch still eligible", (context) => {
  const { project, json, tools } = projectFixture(context);
  const mount = join(scratch(project), "mounted");
  const kept = put(join(mount, "evidence"));
  const orphan = put(join(scratch(project, "t-0012"), "temp"));
  record(project, id);
  const command = process.platform === "linux" ? "findmnt" : "mount";
  const listing = process.platform === "linux" ? `/\n${mount}\n` : `/dev/fixture on / (local)\n/dev/fixture on ${mount} (local)\n`;
  writeFileSync(join(tools, command), `#!/bin/sh\ncat <<'MOUNTS'\n${listing}MOUNTS\n`, { mode: 0o755 });
  for (const flags of [["--dry-run"], []]) {
    const result = json<CleanupOutcome>(["thread", "cleanup", "alpha", id, "--ignore-keep", ...flags]);
    assert.match(result.scratch?.blocked ?? "", /mount/);
    assert.equal(readFileSync(kept, "utf8"), "test data");
  }
  json(["gc", "alpha"]);
  assert.equal(existsSync(orphan), false);
  assert.ok(existsSync(kept));
});

interface GcItem { path: string; status: string; bytes?: number; reason?: string }
interface GcReport { categories: Record<string, { items: GcItem[] }> }

const tree = (root: string): string[] => readdirSync(root).sort().flatMap((name) => {
  const path = join(root, name), stat = lstatSync(path);
  return [`${path} ${stat.mode} ${stat.size} ${stat.mtimeMs} ${stat.ctimeMs}`, ...(stat.isDirectory() ? tree(path) : [])];
});

test("gc previews without writing lock files, and reclaims resolved and orphaned resources with run retention", (context) => {
  const { project, json, tp, temp } = projectFixture(context, true);
  const workspace = join(temp, ".tp-release-work");
  releaseWorkspace(project, workspace);
  record(project, id);
  record(project, "t-0002", { status: "open" });
  record(project, "t-0003", { status: "deferred" });
  record(project, "t-0004", { status: "starting" });
  record(project, "t-0005", { dependencies: [], status: "open", cwd: join(scratch(project, "t-0006"), "claimed") });
  const retained = [put(join(scratch(project, "t-0002"), "open")), put(join(scratch(project, "t-0003"), "deferred")),
    put(join(scratch(project, "t-0004"), "starting")), put(join(scratch(project, "t-0006"), "claimed", "proof")),
    put(join(workspace, "t-0002-pack", "keep")), put(join(workspace, "release-v1.0.0", "keep"))];
  put(join(scratch(project), "tracked"));
  const orphan = scratch(project, "t-0009");
  put(join(orphan, "blob"), "x".repeat(8192));
  const release = join(workspace, `${id}-release`);
  put(join(release, "build"));
  const old = new Date("2020-01-01");
  const run = (binding: Record<string, string>, ended: boolean, age: Date) => {
    const launch = randomUUID(), path = project.path(".state", "runs", launch);
    put(join(path, "started"), "12345");
    put(join(path, ".agent.lock"), "");
    writeJson(join(path, "launch.json"), { id: launch, executor: "run", binding });
    writeJson(join(path, "runtime.json"), { state: ended ? "exited" : "starting", ended });
    for (const name of [...readdirSync(path), "."]) utimesSync(join(path, name), age, age);
    return { launch, path };
  };
  const oldRun = run({ thread: id }, true, old);
  const coordinator = run({ coordinator: "alpha" }, true, old);
  const active = run({ thread: "t-0002" }, true, old);
  const deferred = run({ thread: "t-0003" }, true, old);
  const uncertain = run({ thread: id }, false, old);
  const recent = run({ thread: id }, true, new Date());
  const views = (adapter: string, launch = oldRun.launch) => project.path(".state", "views", adapter, launch);
  const endpoint = "f00df00df00df00d";
  for (const adapter of ["tern", "paseo", "herdr"]) put(join(views(adapter), endpoint, "view.json"));
  const oldTernKey = join(views("tern"), "abcdabcdabcdabcd");
  put(join(oldTernKey, ".view.lock"));
  put(join(oldTernKey, "tern", "settings.json"));
  const currentView = put(join(views("tern", active.launch), endpoint, "view.json"));
  const recentView = put(join(views("paseo", recent.launch), endpoint, "view.json"));
  const outside = put(join(temp, "outside-views", "proof"));
  symlinkSync(dirname(outside), join(views("tern"), endpoint, "outside"));
  project.setCoordinator({ launch: { id: coordinator.launch, ui: "run", confirmed: true } });
  for (const path of [project.root + "/.working-copy.lock", project.path(".state", ".project.lock")]) rmSync(path, { force: true });
  const before = tree(temp);
  const preview = json<GcReport>(["gc", "alpha", "--dry-run"]);
  assert.deepEqual(tree(temp), before);
  for (const [kind, path] of [["scratch", scratch(project)], ["release_work", release], ["orphan_scratch", orphan], ["runs", oldRun.path],
    ...["tern", "paseo", "herdr"].map((adapter) => ["views", views(adapter)])]) {
    const item = preview.categories[kind].items.find((entry) => entry.path === path);
    assert.equal(item?.status, "would-remove", JSON.stringify(item));
    assert.ok(item.bytes! > 0);
  }
  assert.equal(preview.categories.orphan_scratch.items.find((entry) => entry.path === scratch(project, "t-0006"))?.status, "blocked");
  const symlinkRoot = views("extra");
  mkdirSync(dirname(symlinkRoot));
  symlinkSync(dirname(outside), symlinkRoot);
  const blocked = withLifecycleLock({ root: join(views("herdr"), endpoint) }, () => json<GcReport>(["gc", "alpha"]), ".view.lock");
  assert.equal(blocked.categories.runs.items.find((entry) => entry.path === oldRun.path)?.status, "blocked");
  assert.equal(blocked.categories.views.items.find((entry) => entry.path === views("herdr"))?.status, "blocked");
  assert.match(blocked.categories.views.items.find((entry) => entry.path === symlinkRoot)?.reason ?? "", /symbolic links/);
  assert.ok(existsSync(oldRun.path));
  assert.ok(existsSync(outside));
  rmSync(symlinkRoot);
  const applied = json<GcReport>(["gc", "alpha"]);
  assert.equal(applied.categories.runs.items.find((entry) => entry.path === oldRun.path)?.status, "removed");
  assert.equal(applied.categories.views.items.find((entry) => entry.path === views("herdr"))?.status, "removed");
  for (const path of [scratch(project), release, orphan, oldRun.path, views("herdr"), views("paseo"), views("tern")]) assert.equal(existsSync(path), false, path);
  for (const path of [...retained, coordinator.path, active.path, deferred.path, uncertain.path, recent.path, currentView, recentView, outside]) assert.ok(existsSync(path), path);
  assert.match(tp(["gc", "alpha", "--dry-run"]), /orphan_scratch.*0/);
});

test("gc safely reclaims orphan views after older GC removed their run", (context) => {
  const { project, json, temp } = projectFixture(context);
  const runs = project.path(".state", "runs"), adapter = project.path(".state", "views", "tern");
  const endpoint = "f00df00df00df00d";
  const [orphan, current, locked, linked, unknown, retained] = Array.from({ length: 6 }, () => randomUUID());
  const binding = (id: string) => put(join(adapter, id, endpoint, "view.json"));
  for (const id of [orphan, current, locked, retained]) binding(id);
  project.setCoordinator({ launch: { id: current, ui: "run", confirmed: true } });
  put(join(runs, retained, "launch.json"));
  const sentinel = put(join(temp, "external", "proof"));
  mkdirSync(join(adapter, linked));
  symlinkSync(dirname(sentinel), join(adapter, linked, endpoint));
  put(join(adapter, unknown, "manual-directory", "proof"));
  const lockDir = join(adapter, locked, endpoint);
  const before = tree(temp);
  const inspect = (report: GcReport, id: string) => report.categories.views.items.find(({ path }) => path === join(adapter, id));
  const preview = json<GcReport>(["gc", "alpha", "--dry-run"]);
  assert.deepEqual(tree(temp), before);
  assert.equal(inspect(preview, orphan)?.status, "would-remove");
  assert.match(inspect(preview, current)?.reason ?? "", /still references this launch/);
  assert.match(inspect(preview, linked)?.reason ?? "", /symbolic links/);
  assert.match(inspect(preview, unknown)?.reason ?? "", /invalid endpoint directory/);
  assert.equal(inspect(preview, retained), undefined);

  const applied = withLifecycleLock({ root: lockDir }, () => json<GcReport>(["gc", "alpha"]), ".view.lock");
  assert.equal(inspect(applied, orphan)?.status, "removed");
  assert.equal(inspect(applied, locked)?.status, "blocked");
  assert.equal(inspect(json<GcReport>(["gc", "alpha"]), locked)?.status, "removed");
  for (const id of [orphan, locked]) assert.equal(existsSync(join(adapter, id)), false);
  for (const id of [current, retained, linked, unknown]) assert.ok(existsSync(join(adapter, id)));
  assert.equal(readFileSync(sentinel, "utf8"), "test data");
});

test("an older release launch with an exit record remains protected while it holds its lock", async (context) => {
  const { project, json, temp } = projectFixture(context);
  record(project, id);
  const workspace = join(temp, "former-workspace");
  const packaging = put(join(workspace, `${id}-older-launch`, "package"));
  const launch = randomUUID(), run = project.path(".state", "runs", launch);
  writeJson(put(join(run, "launch.json")), { id: launch, executor: "run", binding: { thread: id }, releaseWorkspace: workspace });
  writeJson(join(run, "runtime.json"), { state: "exited", ended: true });
  put(join(run, "started"), "12345");
  const lock = put(join(run, ".agent.lock"), "");
  const ready = join(temp, "locked");
  const child = spawn("/usr/bin/perl", ["-MFcntl=:flock", "-e",
    'open my $lock, "<", $ARGV[0] or die $!; flock($lock, LOCK_EX) or die $!; open my $ready, ">", $ARGV[1] or die $!; close $ready; sleep 30;', lock, ready]);
  const stopped = once(child, "exit");
  context.after(() => child.kill());
  await eventually(() => existsSync(ready));
  const old = new Date("2020-01-01");
  for (const name of [...readdirSync(run), "."]) utimesSync(join(run, name), old, old);
  const pending = json<GcReport>(["gc", "alpha", "--ignore-keep"]);
  assert.match(pending.categories.release_work.items[0].reason ?? "", /Agent may still be running/);
  assert.match(pending.categories.runs.items[0].reason ?? "", /holds the launch lock/);
  assert.ok(existsSync(packaging));
  assert.ok(existsSync(run));
  child.kill();
  await stopped;
  const collected = json<GcReport>(["gc", "alpha"]);
  assert.equal(collected.categories.release_work.items[0].status, "removed");
  assert.equal(collected.categories.runs.items[0].status, "removed");
  assert.ok(existsSync(workspace));
  assert.equal(existsSync(packaging), false);
});

test("orphan GC refuses a replaced thread index", (context) => {
  const { project, fail, temp } = projectFixture(context);
  record(project, id, { status: "open" });
  const active = put(join(scratch(project), "active"));
  const elsewhere = join(temp, "empty-index");
  mkdirSync(elsewhere);
  renameSync(project.path("threads"), project.path("saved-index"));
  symlinkSync(elsewhere, project.path("threads"));
  assert.match(fail(["gc", "alpha"]).stderr, /directory is missing or replaced/);
  assert.equal(readFileSync(active, "utf8"), "test data");
});

test("gc removes resolved tp-* remote branches while protecting open PRs, open threads, retention and non-tp branches", (context) => {
  const { project, json, temp } = projectFixture(context);
  const origin = join(temp, "origin.git"), repo = join(temp, "repo");
  mkdirSync(origin);
  git(origin, ["init", "--bare", "--initial-branch=main"]);
  mkdirSync(repo);
  git(repo, ["init", "--initial-branch=main"]);
  git(repo, ["config", "user.name", "Test"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["remote", "add", "origin", origin]);
  put(join(repo, "README.md"), "base\n");
  git(repo, ["add", "README.md"]);
  git(repo, ["commit", "-m", "init"]);
  git(repo, ["push", "-u", "origin", "main"]);

  const branches = [
    "tp-alpha-t-0011-merged",
    "tp-alpha-t-0012-open-pr",
    "tp-alpha-t-0013-retained",
    "tp-alpha-t-0014-active",
    "manual-feature",
  ];
  for (const name of branches) git(repo, ["push", "origin", `HEAD:refs/heads/${name}`]);

  record(project, "t-0011", { status: "resolved", repo, branch: "tp-alpha-t-0011-merged", pr_state: "MERGED" });
  record(project, "t-0012", { status: "resolved", repo, branch: "tp-alpha-t-0012-open-pr", pr_state: "OPEN" });
  record(project, "t-0013", { status: "resolved", repo, branch: "tp-alpha-t-0013-retained", pr_state: "CLOSED" });
  writeJson(put(join(project.path("agent", "threads", "t-0013", "cleanup.json"))), { keep: ["branch"] });
  record(project, "t-0014", { status: "open", repo, branch: "tp-alpha-t-0014-active" });
  record(project, "t-0015", { status: "resolved", repo, branch: "manual-feature", pr_state: "MERGED" });

  type RemoteGcReport = GcReport & { categories: { remote_branches: GcReport["categories"]["views"] } };
  const heads = () => new Set(
    git(origin, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]).split(/\r?\n/).filter(Boolean),
  );
  const item = (report: RemoteGcReport, branch: string) =>
    report.categories.remote_branches.items.find((entry) => entry.path === `${repo}:${branch}`);

  const preview = json<RemoteGcReport>(["gc", "alpha", "--dry-run"]);
  assert.equal(item(preview, "tp-alpha-t-0011-merged")?.status, "would-remove");
  assert.equal(item(preview, "tp-alpha-t-0012-open-pr")?.status, "blocked");
  assert.equal(item(preview, "tp-alpha-t-0013-retained")?.status, "blocked");
  assert.equal(item(preview, "tp-alpha-t-0014-active"), undefined);
  assert.equal(item(preview, "manual-feature"), undefined);
  assert.ok(heads().has("tp-alpha-t-0011-merged"));

  const applied = json<RemoteGcReport>(["gc", "alpha"]);
  assert.equal(item(applied, "tp-alpha-t-0011-merged")?.status, "removed");
  assert.equal(item(applied, "tp-alpha-t-0012-open-pr")?.status, "blocked");
  assert.equal(item(applied, "tp-alpha-t-0013-retained")?.status, "blocked");
  assert.equal(heads().has("tp-alpha-t-0011-merged"), false);
  for (const kept of ["main", "tp-alpha-t-0012-open-pr", "tp-alpha-t-0013-retained", "tp-alpha-t-0014-active", "manual-feature"]) {
    assert.ok(heads().has(kept), kept);
  }

  const forced = json<RemoteGcReport>(["gc", "alpha", "--ignore-keep"]);
  assert.equal(item(forced, "tp-alpha-t-0013-retained")?.status, "removed");
  assert.equal(heads().has("tp-alpha-t-0013-retained"), false);
  assert.ok(heads().has("tp-alpha-t-0012-open-pr"));
  assert.ok(heads().has("tp-alpha-t-0014-active"));
  assert.ok(heads().has("manual-feature"));
});
