// #3: project and frontend registration, compatible settings round trips and read-only views without Tern.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { board as displayBoard } from "../src/frontends/presentation.ts";
import { cliAdapter } from "../src/frontends/cli.ts";
import { createRegistry } from "../src/frontends/registry.ts";
import { host, parseToml, readJson, splitFront, writeJson } from "../src/core/lib.ts";
import { write as writeInbox } from "../src/core/inbox.ts";
import { Project, type ProjectState } from "../src/core/project.ts";
import * as worktree from "../src/core/worktree.ts";
import { dirIdentity } from "../src/core/worktree.ts";
import * as threads from "../src/runtime/threads.ts";
import * as snapshot from "../src/frontends/snapshot.ts";
import type { DashboardProject } from "../src/frontends/dashboard.ts";
import type { FrontendListing, RootConfig } from "../src/frontends/registry.ts";
import type { FrontendAdapter } from "../src/frontends/types.ts";
import type { Board } from "../src/frontends/snapshot.ts";
import type { ThreadRecord } from "../src/core/types.ts";

type Listed = { slug: string; name: string; status: string };

const base = fileURLToPath(new URL("..", import.meta.url));
const command = join(base, "src", "cli", "tp.ts");
// Remove every PATH entry that provides tern so the CLI runs as on a host without Tern.
const PATH = process.env.PATH!.split(delimiter).filter((dir) => dir && !existsSync(join(dir, "tern"))).join(delimiter);
const env: NodeJS.ProcessEnv = { ...process.env, PATH, TP_TERN: undefined, TERN_DAEMON_SOCKET: undefined, TERN_CONFIG_DIR: undefined, TERN_PANE: undefined };
for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];

function fixture(context: TestContext) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "tp-reg-")));
  context.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "projects");
  const exec = (args: string[], input?: string) => spawnSync(process.execPath, [command, "--root", root, ...args], { env, input, encoding: "utf8", timeout: 30_000 });
  const tp = (...args: string[]) => {
    const result = exec(args);
    assert.equal(result.status, 0, `tp ${args.join(" ")}\n${result.stdout}${result.stderr}`);
    return result.stdout.trim();
  };
  const fail = (...args: string[]) => {
    const result = exec(args);
    assert.notEqual(result.status, 0, `tp ${args.join(" ")} should fail\n${result.stdout}`);
    return result.stderr.trim();
  };
  const repo = (name: string) => {
    const path = join(temp, name);
    mkdirSync(path);
    assert.equal(spawnSync("git", ["init", "-q", path]).status, 0);
    return realpathSync(path);
  };
  return { temp, root, tp, fail, repo, exec };
}

const front = (file: string): Record<string, unknown> => JSON.parse(JSON.stringify(parseToml(splitFront(readFileSync(file, "utf8"))!.front)));
const snapshotDir = (dir: string) => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort()
  .map((file) => [file, readFileSync(file, "utf8")]));

function addThread(project: Project, { title, repo, percent, next }: { title: string; repo?: string; percent: number; next: string }) {
  const cwd = project.agentPath("scratch", "threads", "t-0001");
  const threadDir = join(cwd, ".paseo-project", `${project.slug}-t-0001`);
  mkdirSync(threadDir, { recursive: true });
  writeJson(join(threadDir, "progress.json"), { percent, activity: `${title} progress`, at: new Date().toISOString() });
  writeJson(project.path("threads", "t-0001.json"), {
    id: "t-0001", title, profile: "codex", status: "open", kind: "tab", repo, cwd, thread_dir: threadDir, directory: dirIdentity(cwd), launch: null,
  });
  writeFileSync(project.path("threads", "t-0001.md"), `## Report\n\n${title} report.\n\n## Next\n\n- ${next}\n`);
}

test("two projects with the same t-0001 stay isolated and need no Tern", (context) => {
  const { root, tp, repo } = fixture(context);
  const repos: Record<string, string> = { alpha: repo("repo-alpha"), beta: repo("repo-beta") };
  for (const [slug, path] of Object.entries(repos)) tp("new", slug, "--repo", path);
  for (const slug of Object.keys(repos)) {
    const state = readJson<ProjectState>(join(root, slug, ".state", "project.json"))!;
    assert.equal(state.owner, "tern-projects");
    assert.equal(state.schemaVersion, 2);
    for (const key of ["backend", "socket", "tern_config"]) assert.equal(Object.hasOwn(state, key), false, key);
    // Registration alone starts no coordinator, Worker or window.
    assert.equal(existsSync(join(root, slug, ".state", "coordinator.json")), false);
    assert.equal(existsSync(join(root, slug, ".state", "panes")), false);
  }
  assert.deepEqual((JSON.parse(tp("list", "--json")) as Listed[]).map(({ slug }) => slug), ["alpha", "beta"]);
  tp("set", "alpha", "goal", "Alpha goal");
  tp("set", "beta", "max_parallel_threads", "3");

  const alpha = Project.open(root, "alpha"), beta = Project.open(root, "beta");
  const file = alpha.path("PROJECT.md");
  writeFileSync(file, readFileSync(file, "utf8").replace("\n+++\n", '\n\n[[workflows]]\nid = "alpha-check"\nrepo = "alpha"\n+++\n'));
  tp("set", "alpha", "name", "Alpha");
  addThread(alpha, { title: "Alpha task", repo: repos.alpha, percent: 40, next: "alpha next" });
  addThread(beta, { title: "Beta task", repo: repos.beta, percent: 70, next: "beta next" });
  writeInbox(alpha, "routine", "alpha-routine", "due", "alpha inbox item");
  writeInbox(beta, "routine", "beta-routine", "due", "beta inbox item");

  const before = { alpha: snapshotDir(alpha.dir), beta: snapshotDir(beta.dir) };
  for (const [slug, project, other] of [["alpha", alpha, "beta"], ["beta", beta, "alpha"]] as [string, Project, string][]) {
    const board = JSON.parse(tp("board", slug, "--json")) as Board;
    assert.equal(board.slug, slug);
    assert.deepEqual(board.settings.repos.map(({ path }) => path), [repos[slug]]);
    assert.deepEqual(board.threads.map(({ id, title, progress, next }) => [id, title, progress!.percent, next]),
      [["t-0001", `${slug[0].toUpperCase()}${slug.slice(1)} task`, slug === "alpha" ? 40 : 70, [`${slug} next`]]]);
    assert.deepEqual(board.inbox.map(({ summary }) => summary), [`${slug} inbox item`]);
    assert.deepEqual(board.settings.workflows ?? [], slug === "alpha" ? [{ id: "alpha-check", repo: "alpha" }] : []);
    const shown = JSON.parse(tp("thread", "show", slug, "t-0001", "--json")) as ThreadRecord;
    assert.equal(shown.title, board.threads[0].title);
    assert.equal(shown.repo, repos[slug]);
    assert.ok(!JSON.stringify(board).includes(`${other} next`));
    assert.equal(project.read().settings.goal, slug === "alpha" ? "Alpha goal" : "");
  }
  const dashboard = JSON.parse(tp("dashboard", "--json")) as { projects: DashboardProject[] };
  assert.deepEqual(dashboard.projects.map(({ slug, threads }) => [slug, threads.map(({ id, title }) => `${id} ${title}`)]),
    [["alpha", ["t-0001 Alpha task"]], ["beta", ["t-0001 Beta task"]]]);
  // Viewing the board and dashboard is read-only and consumes no Inbox state.
  assert.deepEqual({ alpha: snapshotDir(alpha.dir), beta: snapshotDir(beta.dir) }, before);
  // context keeps its existing read semantics.
  tp("context", "alpha", "--json");
  assert.deepEqual(readJson<string[]>(alpha.path(".state", "inbox-seen.json"))!.length, 1);
  assert.equal(existsSync(beta.path(".state", "inbox-seen.json")), false);
});

test("frontends register, enable and report availability independently of Tern", (context) => {
  const { root, tp, fail } = fixture(context);
  tp("new", "sample");
  const listed = () => Object.fromEntries((JSON.parse(tp("frontend", "list", "--json")) as FrontendListing[]).map((entry) => [entry.id, entry]));
  let frontends = listed();
  assert.deepEqual(Object.keys(frontends), ["cli", "tern"]);
  assert.equal(frontends.cli.available, true);
  assert.equal(frontends.cli.default, true);
  assert.ok(frontends.cli.operations.includes("board"));
  assert.equal(frontends.tern.enabled, true);
  assert.equal(frontends.tern.available, false);
  assert.match(frontends.tern.reason!, /tern/i);

  writeJson(join(root, "config.json"), { profiles: { fixture: { provider: "claude" } }, defaults: { thread_profile: "fixture" } });
  tp("frontend", "add", "tern", "--adapter", "tern");
  tp("frontend", "add", "tern", "--adapter", "tern");
  assert.match(fail("frontend", "add", "tern", "--adapter", "cli"), /--update/);
  tp("frontend", "add", "tern", "--adapter", "cli", "--update");
  assert.equal(listed().tern.adapter, "cli");
  tp("frontend", "add", "tern", "--adapter", "tern", "--update");
  assert.match(fail("frontend", "add", "shell", "--adapter", "/bin/sh -c id"), /adapter/);
  assert.match(fail("frontend", "add", "Bad Id", "--adapter", "cli"), /frontend ID/);
  assert.match(fail("frontend", "add", "bad", "--adapter", "tern", "--settings", '{"socket":"ws://user:password@localhost:8080"}'), /socket must be an absolute path/);
  assert.match(fail("frontend", "add", "bad", "--adapter", "tern", "--settings", '{"command":"/bin/sh"}'), /setting command is not supported/);

  tp("frontend", "disable", "tern");
  frontends = listed();
  assert.equal(frontends.tern.enabled, false);
  assert.match(frontends.tern.reason!, /disabled/);
  assert.equal(frontends.cli.available, true);
  assert.match(fail("dashboard", "install"), /disabled/);
  tp("frontend", "enable", "tern");
  assert.equal(listed().tern.enabled, true);
  const config = readJson<RootConfig & { profiles?: unknown; defaults: { thread_profile?: string }; frontends?: Record<string, unknown> }>(join(root, "config.json"))!;
  assert.deepEqual(config.profiles, { fixture: { provider: "claude" } });
  assert.equal(config.defaults.thread_profile, "fixture");

  // Broken configuration of one frontend only affects that frontend; it cannot add host commands.
  writeJson(join(root, "config.json"), { ...config, frontends: { ...config.frontends, tern: { adapter: "tern", enabled: true, command: "/bin/sh" } } });
  frontends = listed();
  assert.equal(frontends.tern.available, false);
  assert.match(frontends.tern.reason!, /command/);
  assert.equal(frontends.cli.available, true);
  tp("frontend", "disable", "cli");
  assert.deepEqual((JSON.parse(tp("list", "--json")) as Listed[]).map(({ slug }) => slug), ["sample"]);
  tp("set", "sample", "goal", "Still managed");
  JSON.parse(tp("board", "sample", "--json"));

  const doctor = spawnSync(process.execPath, [command, "--root", root, "doctor"], { env, encoding: "utf8", timeout: 30_000 });
  assert.match(doctor.stdout, /^## Core$/m);
  assert.match(doctor.stdout, /^## Worker$/m);
  assert.match(doctor.stdout, /^## Frontends$/m);
  assert.match(doctor.stdout, /^tern · unavailable · /m);
  assert.doesNotMatch(doctor.stderr, /executable not found: tern/);
});

test("the registry accepts adapter-specific settings and uses the capabilities of the selected endpoint", async (context) => {
  const { root } = fixture(context);
  const local = {
    id: "local",
    operations: ["board", "snapshot"],
    settings(raw) {
      for (const key of Object.keys(raw)) if (key !== "url" && key !== "session") throw new Error(`unknown setting ${key}`);
      if (typeof raw.url !== "string" || typeof raw.session !== "string" || !/^[a-z0-9-]+$/.test(raw.session)) throw new Error("expected a local URL and session name");
      const url = new URL(raw.url);
      if (url.protocol !== "ws:" || url.hostname !== "localhost" || url.username || url.password) throw new Error("expected a local URL without credentials");
      return { url: url.href, session: raw.session };
    },
    probe({ settings, project }) {
      if (project !== "demo") return { available: false, reason: "wrong project" };
      return { available: true, endpointKey: settings.session, operations: ["board"] };
    },
  } satisfies FrontendAdapter<{ url: string; session: string }>;
  const registry = createRegistry([cliAdapter, local]);
  const url = "ws://localhost:4321", session = "workspace";
  registry.register(root, "work", "local", { settings: { url, session } });
  assert.deepEqual(registry.configured(root, "work").context.settings, { url: `${url}/`, session });
  assert.deepEqual((await registry.list(root, "demo")).find(({ id }) => id === "work")?.operations, ["board"]);
  await assert.rejects(registry.select(root, "work", { project: "demo", operation: "snapshot" }), /does not support snapshot/);
  await assert.rejects(registry.select(root, "work"), /wrong project/);
  assert.throws(() => registry.register(root, "bad", "local", { settings: { url: "ws://user:pass@localhost", session } }), /without credentials/);
  assert.throws(() => registry.register(root, "bad", "local", { settings: { url, session, executable: "/bin/sh" } }), /unknown setting executable/);
});

test("hand-written settings round-trip without losing data", (context) => {
  const { root, tp, repo } = fixture(context);
  const first = repo("ide"), second = repo("ide-moved");
  const dir = join(root, "legacy");
  mkdirSync(join(dir, ".state"), { recursive: true });
  for (const sub of ["threads", "inbox/done", "library"]) mkdirSync(join(dir, sub), { recursive: true });
  const body = "\n# Instructions\n\n  Keep   this  spacing.\n\n\n";
  writeFileSync(join(dir, "PROJECT.md"), `+++
name = "Legacy"
goal = "Old goal"
coordinator_profile = "codex"
thread_profile = "codex"
custom_flag = true
future_list = ["a", "b"]

[[repos]]
id = "ide"
path = "${first}"
binding = "gateway"

[[resources]]
id = "gateway-objects"
kind = "git-objects-read"
repo = "gateway"

[[workflows]]
id = "ide-check"
repo = "ide"
inputs = ["gateway-objects"]
+++
${body}`);
  const state = `${JSON.stringify({ owner: "tern-projects", schemaVersion: 2, status: "active", created: "2025-01-01T00:00:00.000Z", socket: "/tmp/old.sock", tern_config: "/tmp/old-config", extra: { keep: true } }, null, 2)}\n`;
  writeFileSync(join(dir, ".state", "project.json"), state);
  assert.deepEqual(JSON.parse(tp("list", "--json")), [{ slug: "legacy", name: "Legacy", status: "active" }]);
  const original = front(join(dir, "PROJECT.md"));

  tp("set", "legacy", "goal", "New goal");
  tp("set", "legacy", "repos.replace", first, second);
  const saved = front(join(dir, "PROJECT.md"));
  assert.equal(saved.goal, "New goal");
  assert.equal(saved.custom_flag, true);
  assert.deepEqual(saved.future_list, ["a", "b"]);
  assert.deepEqual(saved.repos, [{ id: "ide", path: second, binding: "gateway" }]);
  assert.deepEqual(saved.resources, original.resources);
  assert.deepEqual(saved.workflows, original.workflows);
  assert.equal(splitFront(readFileSync(join(dir, "PROJECT.md"), "utf8"))!.body, body);
  assert.equal(readFileSync(join(dir, ".state", "project.json"), "utf8"), state);

  tp("pause", "legacy");
  assert.deepEqual(readJson(join(dir, ".state", "project.json")), { ...JSON.parse(state), status: "paused" });
});

test("foreign directories are never adopted as projects", (context) => {
  const { root, tp, fail } = fixture(context);
  tp("new", "mine");
  const foreign = join(root, "foreign");
  mkdirSync(foreign);
  writeFileSync(join(foreign, "PROJECT.md"), '+++\nname = "Lookalike"\n+++\n\nNot a TP project.\n');
  const other = join(root, "other");
  mkdirSync(join(other, ".state"), { recursive: true });
  writeFileSync(join(other, "PROJECT.md"), '+++\nname = "Other tool"\n+++\n');
  writeJson(join(other, ".state", "project.json"), { owner: "another-tool", schemaVersion: 2 });
  const broken = join(root, "broken");
  mkdirSync(join(broken, ".state"), { recursive: true });
  writeFileSync(join(broken, "PROJECT.md"), '+++\nname = "Broken"\n+++\n');
  writeFileSync(join(broken, ".state", "project.json"), "{not json");

  assert.deepEqual((JSON.parse(tp("list", "--json")) as Listed[]).map(({ slug }) => slug), ["mine"]);
  assert.deepEqual((JSON.parse(tp("dashboard", "--json")) as { projects: DashboardProject[] }).projects.map(({ slug }) => slug), ["mine"]);
  for (const slug of ["foreign", "other", "broken"]) {
    assert.match(fail("board", slug, "--json"), /not a registered TP project/);
    assert.match(fail("set", slug, "goal", "adopt"), /not a registered TP project/);
  }
  assert.equal(readFileSync(join(foreign, "PROJECT.md"), "utf8"), '+++\nname = "Lookalike"\n+++\n\nNot a TP project.\n');
  assert.equal(existsSync(join(foreign, ".state")), false);
});

test("compatible writers keep newer project formats byte-for-byte", (context) => {
  const { root, tp, fail } = fixture(context);
  for (const version of [3, 99]) {
    const slug = `future-${version}`;
    tp("new", slug);
    const stateFile = join(root, slug, ".state", "project.json"), projectFile = join(root, slug, "PROJECT.md");
    writeFileSync(stateFile, `${JSON.stringify({ ...readJson<ProjectState>(stateFile), schemaVersion: version, layout: { next: true } }, null, 2)}\n`);
    writeFileSync(projectFile, readFileSync(projectFile, "utf8").replace("+++\n", '+++\nnew_setting = "v"\n'));
    const before = [readFileSync(stateFile), readFileSync(projectFile)];
    for (const args of [["set", slug, "goal", "overwrite"], ["pause", slug], ["archive", slug]]) {
      assert.match(fail(...args), new RegExp(`schemaVersion ${version}.*upgrade`));
    }
    assert.deepEqual([readFileSync(stateFile), readFileSync(projectFile)], before);
    assert.ok((JSON.parse(tp("list", "--json")) as Listed[]).some((project) => project.slug === slug));
  }
});

// A stand-in Tern that logs every call and answers inspect only on the expected socket.
function ternStub(temp: string, socket: string) {
  const log = join(temp, "tern-calls.log"), program = join(temp, "tern-stub");
  writeFileSync(program, `#!/bin/sh
printf '%s socket=%s config=%s\\n' "$*" "$TERN_DAEMON_SOCKET" "$TERN_CONFIG_DIR" >> ${JSON.stringify(log)}
case "$1" in
  --version) echo 'tern fixture 1.0' ;;
  inspect) [ "$TERN_DAEMON_SOCKET" = ${JSON.stringify(socket)} ] || { echo 'no daemon on this socket' >&2; exit 1; }; echo '{"panes":[],"sessions":[]}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  return { program, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []) };
}

test("M1: tp report refuses newer project formats and still works for current ones", (context) => {
  const { root, tp, fail } = fixture(context);
  for (const slug of ["current", "future"]) {
    tp("new", slug);
    addThread(Project.open(root, slug), { title: `${slug} task`, percent: 10, next: "next" });
  }
  tp("report", "--thread", "current/t-0001", "--percent", "50", "--activity", "Halfway");
  assert.equal(readJson<{ percent: number }>(join(Project.open(root, "current").agentPath("scratch", "threads", "t-0001"), ".paseo-project", "current-t-0001", "progress.json"))!.percent, 50);

  const future = Project.open(root, "future");
  const progressFile = join(future.agentPath("scratch", "threads", "t-0001"), ".paseo-project", "future-t-0001", "progress.json");
  writeFileSync(progressFile, `${JSON.stringify({ percent: 10, activity: "v3", at: "2026-01-01T00:00:00.000Z", phase: { next: true } })}\n`);
  const stateFile = future.path(".state", "project.json");
  writeJson(stateFile, { ...readJson<ProjectState>(stateFile), schemaVersion: 3 });
  const before = readFileSync(progressFile);
  assert.match(fail("report", "--thread", "future/t-0001", "--percent", "90", "--activity", "Overwrite"), /schemaVersion 3.*upgrade/);
  assert.deepEqual(readFileSync(progressFile), before);
});

test("M2: worktree cleanup keeps references from registered projects whose record is unreadable", (context) => {
  const { temp, root, tp, repo } = fixture(context);
  const source = repo("source");
  const git = (...args: string[]) => assert.equal(spawnSync("git", ["-C", source, ...args], { encoding: "utf8" }).status, 0, args.join(" "));
  git("-c", "user.name=F", "-c", "user.email=f@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
  tp("new", "alpha", "--repo", source);
  tp("new", "beta");
  const alpha = Project.open(root, "alpha"), beta = Project.open(root, "beta");
  const planned = worktree.plan({ id: "t-0001", repo: source, branch: "tp-alpha-t-0001" }, worktree.gitBaseline(host, source, "HEAD"));
  assert.ok(worktree.create(host, planned).ok);
  const copy = { ...planned, phase: "ready" as const, identity: worktree.recover(host, planned) };
  worktree.unlockCreation(host, copy);
  const threadDir = join(temp, "alpha-meta");
  mkdirSync(threadDir);
  writeJson(alpha.path("threads", "t-0001.json"), {
    id: "t-0001", title: "Alpha", status: "resolved", kind: "worktree", repo: source, cwd: copy.path, thread_dir: threadDir,
    directory: dirIdentity(copy.path), working_copy: copy, launch: null, archived_at: new Date().toISOString(),
  });
  // Archived project beta still uses alpha's worktree.
  writeJson(beta.path("threads", "t-0001.json"), { id: "t-0001", title: "Beta", status: "open", kind: "checkout", cwd: copy.path, launch: null });
  tp("archive", "beta");
  // Full disposal also inspects host mounts; a sandbox that cannot lstat /Volumes reports that instead.
  assert.match(threads.cleanup(alpha, "t-0001", true).blocked ?? "", /dependency uses this worktree|EPERM: operation not permitted, lstat '\/Volumes/);

  writeFileSync(beta.path(".state", "project.json"), '{"owner": "tern-pro');
  const blocked = threads.cleanup(alpha, "t-0001", true).blocked ?? "";
  assert.match(blocked, /beta/);
  assert.match(blocked, /project\.json/);
  writeFileSync(beta.path(".state", "project.json"), "");
  assert.match(threads.cleanup(alpha, "t-0001", true).blocked ?? "", /beta/);
  assert.ok(existsSync(copy.path));
  // Display entry points still hide the unreadable directory.
  assert.deepEqual((JSON.parse(tp("list", "--json", "--all")) as Listed[]).map(({ slug }) => slug), ["alpha"]);
});

test("M3: board, dashboard and doctor use the registered Tern adapter and its connection", async (context) => {
  const { temp, root, tp, exec } = fixture(context);
  const socket = join(temp, "frontend.sock");
  const stub = ternStub(temp, socket);
  tp("new", "alpha");
  writeJson(join(root, "config.json"), { frontends: { tern: { adapter: "tern", enabled: true, socket } } });
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [command, "--root", root, ...args], { env: { ...env, TP_TERN: stub.program }, encoding: "utf8", timeout: 30_000 });
    return { ...result, json: (): unknown => JSON.parse(result.stdout) };
  };
  const tern = (run("frontend", "list", "--json").json() as FrontendListing[]).find(({ id }) => id === "tern")!;
  assert.equal(tern.available, true, tern.reason);
  const board = run("board", "alpha", "--json").json() as Board & { ternError?: string };
  assert.equal(board.ternError, undefined);
  assert.equal(board.coordinator.state, "unstarted");
  assert.equal((run("dashboard", "alpha", "--json").json() as { project: DashboardProject }).project.warning, undefined);
  const doctor = run("doctor", "alpha");
  assert.match(doctor.stdout, /^0 Tern panes visible$/m, doctor.stderr);
  assert.doesNotMatch(doctor.stdout, /^tern · missing/m);

  // Each field is resolved independently, including in the project-scoped probe.
  const project = Project.open(root, "alpha"), ownConfig = join(temp, "own-config");
  writeJson(project.path(".state", "tern.json"), { socket, tern_config: ownConfig });
  writeJson(join(root, "config.json"), { frontends: { tern: { adapter: "tern", socket: join(temp, "unused.sock"), config_dir: join(temp, "unused-config") } } });
  assert.match(run("doctor", "alpha").stdout, /^0 Tern panes visible$/m);
  assert.equal(stub.calls().at(-1), `inspect --json socket=${socket} config=${ownConfig}`);

  // Re-binding the tern ID to the CLI adapter stops all Tern observation.
  assert.equal(run("frontend", "add", "tern", "--adapter", "cli", "--update").status, 0);
  const calls = stub.calls().length;
  const plain = run("board", "alpha", "--json").json() as Board;
  assert.equal(Object.hasOwn(plain, "ternError"), false);
  assert.equal(Object.hasOwn(await displayBoard(Project.open(root, "alpha")), "ternError"), false);
  run("dashboard", "alpha", "--json").json();
  assert.equal(stub.calls().length, calls);
  assert.equal(exec(["dashboard", "install"]).status, 1);
});

test("S1: setting writes keep comments, layout and multi-line arrays with comments", (context) => {
  const { root, tp, repo } = fixture(context);
  const first = repo("one"), second = repo("two"), third = repo("three");
  tp("new", "notes", "--repo", first);
  const file = join(root, "notes", "PROJECT.md");
  const original = `+++
# Project settings, edited by hand.
name = "Notes"
goal = "Old goal" # keep this note

thread_profiles = [ # allowed workers
  "codex", # main
  "claude",
]
custom = 'literal' # extension

[[repos]]
id = "main" # stable ID
path = "${first}" # checkout

# Trailing comment block.
+++

Body text.
`;
  writeFileSync(file, original);
  tp("set", "notes", "goal", "New goal");
  let expected = original.replace('goal = "Old goal" # keep this note', 'goal = "New goal" # keep this note');
  assert.equal(readFileSync(file, "utf8"), expected);
  tp("set", "notes", "repos.replace", first, second);
  expected = expected.replace(`path = "${first}" # checkout`, `path = "${second}" # checkout`);
  assert.equal(readFileSync(file, "utf8"), expected);
  tp("set", "notes", "repos.add", third);
  const added = front(file);
  assert.deepEqual(added.repos, [{ id: "main", path: second }, { path: third }]);
  assert.deepEqual(added.thread_profiles, ["codex", "claude"]);
  assert.ok(readFileSync(file, "utf8").includes("# Trailing comment block."));
  tp("set", "notes", "repos.remove", third);
  assert.equal(readFileSync(file, "utf8"), expected);
  tp("set", "notes", "max_parallel_threads", "4");
  assert.equal(readFileSync(file, "utf8"), expected.replace("custom = 'literal' # extension\n", "custom = 'literal' # extension\nmax_parallel_threads = 4\n"));
});

test("S2: read-only board observation creates no files", (context) => {
  const { temp, root, tp } = fixture(context);
  const stub = ternStub(temp, ""); // Tern's default endpoint
  tp("new", "alpha");
  const alpha = Project.open(root, "alpha");
  addThread(alpha, { title: "Gone pane", percent: 30, next: "next" });
  writeJson(alpha.path("threads", "t-0001.json"), { ...readJson<ThreadRecord>(alpha.path("threads", "t-0001.json")), launch: { id: "l1", confirmed: true, block: 7 } });
  mkdirSync(alpha.path(".state", "runs", "l1"), { recursive: true });
  writeJson(alpha.path(".state", "runs", "l1", "launch.json"), { id: "l1" });
  writeJson(alpha.path(".state", "runs", "l1", "runtime.json"), { state: "exited", ended: true });
  writeFileSync(alpha.path(".state", "runs", "l1", "started"), "1");
  const before = snapshotDir(alpha.dir);
  const result = spawnSync(process.execPath, [command, "--root", root, "board", "alpha", "--json"], { env: { ...env, TP_TERN: stub.program }, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal((JSON.parse(result.stdout) as Board).threads[0].live.state, "exited");
  assert.deepEqual(snapshotDir(alpha.dir), before);
});

test("S3: the public snapshot carries its format version and keeps legacy fields", (context) => {
  const { root, tp } = fixture(context);
  tp("new", "alpha");
  const board = JSON.parse(tp("board", "alpha", "--json")) as Board;
  assert.equal(board.snapshotVersion, 1);
  for (const key of ["slug", "settings", "instructions", "profiles", "status", "command", "coordinator", "threads", "activity", "paths", "tasks", "memory", "inbox", "routines"]) {
    assert.ok(Object.hasOwn(board, key), key);
  }
  assert.equal(snapshot.board(Project.open(root, "alpha")).snapshotVersion, 1);
});

test("O1: adapter and frontend names never resolve to prototype properties", (context) => {
  const { root, tp, fail } = fixture(context);
  for (const adapter of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.match(fail("frontend", "add", "odd", "--adapter", adapter), /not installed/);
  }
  assert.match(fail("frontend", "enable", "constructor"), /not registered/);
  assert.match(fail("frontend", "disable", "toString"), /not registered/);
  // Raw JSON: an object literal would turn "__proto__" into a prototype instead of a key.
  writeFileSync(join(root, "config.json"), '{"frontends": {"tern": {"adapter": "tern", "enabled": false}, "constructor": {"adapter": "constructor"}, "valueof": {"adapter": "valueOf"}, "__proto__": {"adapter": "cli"}}}');
  const listed: Record<string, FrontendListing> = Object.create(null);
  for (const entry of JSON.parse(tp("frontend", "list", "--json")) as FrontendListing[]) listed[entry.id] = entry;
  assert.equal(listed.cli.available, true);
  assert.equal(listed.tern.enabled, false);
  for (const id of ["constructor", "valueof", "__proto__"]) {
    assert.equal(listed[id].available, false, id);
    assert.deepEqual(listed[id].operations, [], id);
  }
});
