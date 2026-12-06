// #3: project and frontend registration, compatible settings round trips and read-only views without Tern.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseToml, readJson, splitFront, writeJson } from "../orchestrator/lib.mjs";
import { write as writeInbox } from "../orchestrator/inbox.mjs";
import { Project } from "../orchestrator/project.mjs";
import { dirIdentity } from "../orchestrator/working-copy.mjs";

const base = fileURLToPath(new URL("..", import.meta.url));
const command = join(base, "bin", "tp.mjs");
// Remove every PATH entry that provides tern so the CLI runs as on a host without Tern.
const PATH = process.env.PATH.split(delimiter).filter((dir) => dir && !existsSync(join(dir, "tern"))).join(delimiter);
const env = { ...process.env, PATH, TP_TERN: undefined, TERN_DAEMON_SOCKET: undefined, TERN_CONFIG_DIR: undefined, TERN_PANE: undefined };
for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];

function fixture(context) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "tp-reg-")));
  context.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "projects");
  const exec = (args, input) => spawnSync(process.execPath, [command, "--root", root, ...args], { env, input, encoding: "utf8", timeout: 30_000 });
  const tp = (...args) => {
    const result = exec(args);
    assert.equal(result.status, 0, `tp ${args.join(" ")}\n${result.stdout}${result.stderr}`);
    return result.stdout.trim();
  };
  const fail = (...args) => {
    const result = exec(args);
    assert.notEqual(result.status, 0, `tp ${args.join(" ")} should fail\n${result.stdout}`);
    return result.stderr.trim();
  };
  const repo = (name) => {
    const path = join(temp, name);
    mkdirSync(path);
    assert.equal(spawnSync("git", ["init", "-q", path]).status, 0);
    return realpathSync(path);
  };
  return { temp, root, tp, fail, repo, exec };
}

const front = (file) => JSON.parse(JSON.stringify(parseToml(splitFront(readFileSync(file, "utf8")).front)));
const snapshotDir = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort()
  .map((file) => [file, readFileSync(file, "utf8")]));

function addThread(project, { title, repo, percent, next }) {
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
  const repos = { alpha: repo("repo-alpha"), beta: repo("repo-beta") };
  for (const [slug, path] of Object.entries(repos)) tp("new", slug, "--repo", path);
  for (const slug of Object.keys(repos)) {
    const state = readJson(join(root, slug, ".state", "project.json"));
    assert.equal(state.owner, "tern-projects");
    assert.equal(state.schemaVersion, 2);
    for (const key of ["backend", "socket", "tern_config"]) assert.equal(Object.hasOwn(state, key), false, key);
    // Registration alone starts no coordinator, Worker or window.
    assert.equal(existsSync(join(root, slug, ".state", "coordinator.json")), false);
    assert.equal(existsSync(join(root, slug, ".state", "panes")), false);
  }
  assert.deepEqual(JSON.parse(tp("list", "--json")).map(({ slug }) => slug), ["alpha", "beta"]);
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
  for (const [slug, project, other] of [["alpha", alpha, "beta"], ["beta", beta, "alpha"]]) {
    const board = JSON.parse(tp("board", slug, "--json"));
    assert.equal(board.slug, slug);
    assert.deepEqual(board.settings.repos.map(({ path }) => path), [repos[slug]]);
    assert.deepEqual(board.threads.map(({ id, title, progress, next }) => [id, title, progress.percent, next]),
      [["t-0001", `${slug[0].toUpperCase()}${slug.slice(1)} task`, slug === "alpha" ? 40 : 70, [`${slug} next`]]]);
    assert.deepEqual(board.inbox.map(({ summary }) => summary), [`${slug} inbox item`]);
    assert.deepEqual(board.settings.workflows ?? [], slug === "alpha" ? [{ id: "alpha-check", repo: "alpha" }] : []);
    const shown = JSON.parse(tp("thread", "show", slug, "t-0001", "--json"));
    assert.equal(shown.title, board.threads[0].title);
    assert.equal(shown.repo, repos[slug]);
    assert.ok(!JSON.stringify(board).includes(`${other} next`));
    assert.equal(project.read().settings.goal, slug === "alpha" ? "Alpha goal" : "");
  }
  const dashboard = JSON.parse(tp("dashboard", "--json"));
  assert.deepEqual(dashboard.projects.map(({ slug, threads }) => [slug, threads.map(({ id, title }) => `${id} ${title}`)]),
    [["alpha", ["t-0001 Alpha task"]], ["beta", ["t-0001 Beta task"]]]);
  // Viewing the board and dashboard is read-only and consumes no Inbox state.
  assert.deepEqual({ alpha: snapshotDir(alpha.dir), beta: snapshotDir(beta.dir) }, before);
  // context keeps its existing read semantics.
  tp("context", "alpha", "--json");
  assert.deepEqual(readJson(alpha.path(".state", "inbox-seen.json")).length, 1);
  assert.equal(existsSync(beta.path(".state", "inbox-seen.json")), false);
});

test("frontends register, enable and report availability independently of Tern", (context) => {
  const { root, tp, fail } = fixture(context);
  tp("new", "sample");
  const listed = () => Object.fromEntries(JSON.parse(tp("frontend", "list", "--json")).map((entry) => [entry.id, entry]));
  let frontends = listed();
  assert.deepEqual(Object.keys(frontends), ["cli", "tern"]);
  assert.equal(frontends.cli.available, true);
  assert.equal(frontends.cli.default, true);
  assert.ok(frontends.cli.operations.includes("board"));
  assert.equal(frontends.tern.enabled, true);
  assert.equal(frontends.tern.available, false);
  assert.match(frontends.tern.reason, /tern/i);

  writeJson(join(root, "config.json"), { profiles: { fixture: { provider: "claude" } }, defaults: { thread_profile: "fixture" } });
  tp("frontend", "add", "tern", "--adapter", "tern");
  tp("frontend", "add", "tern", "--adapter", "tern");
  assert.match(fail("frontend", "add", "tern", "--adapter", "cli"), /--update/);
  tp("frontend", "add", "tern", "--adapter", "cli", "--update");
  assert.equal(listed().tern.adapter, "cli");
  tp("frontend", "add", "tern", "--adapter", "tern", "--update");
  assert.match(fail("frontend", "add", "shell", "--adapter", "/bin/sh -c id"), /adapter/);
  assert.match(fail("frontend", "add", "Bad Id", "--adapter", "cli"), /frontend ID/);

  tp("frontend", "disable", "tern");
  frontends = listed();
  assert.equal(frontends.tern.enabled, false);
  assert.match(frontends.tern.reason, /disabled/);
  assert.equal(frontends.cli.available, true);
  assert.match(fail("dashboard", "install"), /disabled/);
  tp("frontend", "enable", "tern");
  assert.equal(listed().tern.enabled, true);
  const config = readJson(join(root, "config.json"));
  assert.deepEqual(config.profiles, { fixture: { provider: "claude" } });
  assert.equal(config.defaults.thread_profile, "fixture");

  // Broken configuration of one frontend only affects that frontend; it cannot add host commands.
  writeJson(join(root, "config.json"), { ...config, frontends: { ...config.frontends, tern: { adapter: "tern", enabled: true, command: "/bin/sh" } } });
  frontends = listed();
  assert.equal(frontends.tern.available, false);
  assert.match(frontends.tern.reason, /command/);
  assert.equal(frontends.cli.available, true);
  tp("frontend", "disable", "cli");
  assert.deepEqual(JSON.parse(tp("list", "--json")).map(({ slug }) => slug), ["sample"]);
  tp("set", "sample", "goal", "Still managed");
  JSON.parse(tp("board", "sample", "--json"));

  const doctor = spawnSync(process.execPath, [command, "--root", root, "doctor"], { env, encoding: "utf8", timeout: 30_000 });
  assert.match(doctor.stdout, /^## Core$/m);
  assert.match(doctor.stdout, /^## Worker$/m);
  assert.match(doctor.stdout, /^## Frontends$/m);
  assert.match(doctor.stdout, /^tern · unavailable · /m);
  assert.doesNotMatch(doctor.stderr, /executable not found: tern/);
});

test("legacy projects round-trip ordinary settings without losing data", (context) => {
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
  const state = `${JSON.stringify({ backend: "tern", status: "active", created: "2025-01-01T00:00:00.000Z", socket: "/tmp/old.sock", tern_config: "/tmp/old-config", extra: { keep: true } }, null, 2)}\n`;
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
  assert.equal(splitFront(readFileSync(join(dir, "PROJECT.md"), "utf8")).body, body);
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

  assert.deepEqual(JSON.parse(tp("list", "--json")).map(({ slug }) => slug), ["mine"]);
  assert.deepEqual(JSON.parse(tp("dashboard", "--json")).projects.map(({ slug }) => slug), ["mine"]);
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
    writeFileSync(stateFile, `${JSON.stringify({ ...readJson(stateFile), schemaVersion: version, layout: { next: true } }, null, 2)}\n`);
    writeFileSync(projectFile, readFileSync(projectFile, "utf8").replace("+++\n", '+++\nnew_setting = "v"\n'));
    const before = [readFileSync(stateFile), readFileSync(projectFile)];
    for (const args of [["set", slug, "goal", "overwrite"], ["pause", slug], ["archive", slug]]) {
      assert.match(fail(...args), new RegExp(`schemaVersion ${version}.*upgrade`));
    }
    assert.deepEqual([readFileSync(stateFile), readFileSync(projectFile)], before);
    assert.ok(JSON.parse(tp("list", "--json")).some((project) => project.slug === slug));
  }
});

test("project registration and read-only snapshot modules do not depend on Tern or project names", () => {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, spec] of readFileSync(file, "utf8").matchAll(/^(?:import|export)[^"'\n]*from\s+["'](\.[^"']+)["']/gm)) {
      visit(join(dirname(file), spec));
    }
  };
  const modules = ["project.mjs", "config.mjs", "snapshot.mjs", "thread-records.mjs"].map((name) => join(base, "orchestrator", name));
  for (const file of modules) visit(file);
  assert.deepEqual([...seen].filter((file) => /tern\.mjs$/.test(file)), []);
  for (const file of seen) assert.doesNotMatch(readFileSync(file, "utf8"), /chipos/i, file);
});
