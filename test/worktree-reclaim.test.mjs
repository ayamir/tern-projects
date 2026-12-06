// #13: ordinary records lock per project, cross-project references and final worktree removal
// share the data-root lock (root before project), and cleanup keeps a worktree until every
// registered project has dropped it, the launch has ended and archival is complete.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { host, quote, readJson, writeJson } from "../orchestrator/lib.mjs";
import { lifecycleStdio, withLifecycleLock } from "../orchestrator/lifecycle-lock.mjs";
import { Project } from "../orchestrator/project.mjs";
import * as runs from "../orchestrator/runs.mjs";
import * as threads from "../orchestrator/threads.mjs";
import * as worktree from "../orchestrator/working-copy.mjs";

const base = fileURLToPath(new URL("..", import.meta.url));
const command = join(base, "bin", "tp.mjs");
const holder = fileURLToPath(new URL("fixtures/hold-lock.mjs", import.meta.url));
const hostPath = process.env.PATH.split(delimiter).filter((dir) => dir && !existsSync(join(dir, "tern"))).join(delimiter);

// Final removal inspects every host mount. A Safehouse worker cannot stat some of them, so
// there removal stops at that inspection, after every reference, process and retention check.
const mountsReadable = spawnSync("mount", { encoding: "utf8" }).stdout.split("\n").every((line) => {
  const mount = /^.+? on (\/.*?) \(/.exec(line)?.[1];
  try { if (mount) lstatSync(mount); return true; } catch (error) { return error.code !== "EPERM"; }
});
function assertReclaimed(outcome, path, preview = false) {
  if (!mountsReadable) {
    assert.match(outcome.blocked ?? "", /^EPERM: operation not permitted, lstat '\/Volumes\//, JSON.stringify(outcome));
    assert.ok(existsSync(path));
  } else if (preview) {
    assert.deepEqual([outcome.gone, outcome.blocked], [false, undefined]);
    assert.ok(existsSync(path));
  } else {
    assert.equal(outcome.gone, true, JSON.stringify(outcome));
    assert.equal(existsSync(path), false);
  }
}

function fixture(context) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "tp-reclaim-")));
  const root = join(temp, "projects"), tools = join(temp, "tools");
  mkdirSync(tools);
  writeFileSync(join(tools, "safehouse"), "#!/bin/sh\nwhile [ \"$#\" -gt 0 ] && [ \"$1\" != -- ]; do shift; done\nshift\nexec \"$@\"\n", { mode: 0o755 });
  writeFileSync(join(tools, "codex"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  writeFileSync(join(tools, "codex-acp"), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fileURLToPath(new URL("fixtures/acp.mjs", import.meta.url)))} codex\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${tools}${delimiter}${hostPath}`, TP_CODEX: join(tools, "codex"), TP_CODEX_ACP: join(tools, "codex-acp") };
  for (const key of ["TP_TERN", "TERN_DAEMON_SOCKET", "TERN_CONFIG_DIR", "TERN_PANE", "TERN_WINDOW_KEY", "TP_FAULT_POINT"]) delete env[key];
  const children = new Set();
  context.after(() => {
    for (const child of children) child.kill("SIGKILL");
    rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  });
  const exec = (args, extra = {}) => spawnSync(process.execPath, [command, "--root", root, ...args],
    { env: { ...env, ...extra.env }, input: extra.input, encoding: "utf8", timeout: 60_000 });
  const tp = (args, extra) => {
    const result = exec(args, extra);
    assert.equal(result.status, 0, `tp ${args.join(" ")}\n${result.stdout}${result.stderr}`);
    return result.stdout.trim();
  };
  // A concurrent CLI process. `finished` is when it exited.
  const background = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [command, "--root", root, ...args], { env });
    children.add(child);
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => { children.delete(child); resolve({ status, stdout, stderr, finished: Date.now() }); });
  });
  // Holds a lock in another process; resolves once held. `released()` is when it let go.
  let holds = 0;
  const hold = async (mode, slug, ms) => {
    const ready = join(temp, `hold-${++holds}`);
    const child = spawn(process.execPath, [holder, mode, root, slug ?? "", ready, String(ms)], { env, stdio: "inherit" });
    children.add(child);
    const done = new Promise((resolve) => child.on("close", (status) => { children.delete(child); resolve(status); }));
    for (const until = Date.now() + 10_000; !existsSync(ready); await sleep(20)) assert.ok(Date.now() < until, "lock holder did not start");
    return { done, released: () => Number(readFileSync(`${ready}.released`, "utf8")), isReleased: () => existsSync(`${ready}.released`) };
  };
  const repo = (name) => {
    const path = join(temp, name);
    mkdirSync(path);
    const git = (...args) => assert.equal(spawnSync("git", ["-C", path, ...args]).status, 0, args.join(" "));
    git("init", "-q", "-b", "main");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
    return realpathSync(path);
  };
  // A resolved, archived thread that owns a verified TP worktree of `source`.
  const managed = (slug, id, source, changes = {}) => {
    const project = Project.open(root, slug);
    const planned = worktree.plan({ id, repo: source, branch: `tp-${slug}-${id}` }, worktree.gitBaseline(host, source, "HEAD"));
    assert.ok(worktree.create(host, planned).ok);
    const copy = { ...planned, phase: "ready", identity: worktree.recover(host, planned) };
    worktree.unlockCreation(host, copy);
    const threadDir = join(temp, `${slug}-${id}-meta`);
    mkdirSync(join(threadDir, "library"), { recursive: true });
    writeJson(project.path("threads", `${id}.json`), {
      id, title: "Reclaim", status: "resolved", kind: "worktree", repo: source, cwd: copy.path, thread_dir: threadDir,
      directory: worktree.dirIdentity(copy.path), working_copy: copy, launch: null, archived_at: new Date().toISOString(), ...changes,
    });
    return { project, copy, threadDir };
  };
  return { temp, root, env, tp, exec, background, hold, repo, managed };
}

const edit = (project, id, change) => {
  const file = project.path("threads", `${id}.json`);
  writeJson(file, { ...readJson(file), ...change });
};

test("A8: an unrelated project writes ordinary records while another project holds its lock", async (context) => {
  const { root, tp, background, hold } = fixture(context);
  for (const slug of ["alpha", "beta"]) tp(["new", slug]);
  const alpha = await hold("project", "alpha", 6000);
  // Several real processes write beta while alpha is locked, and one more waits for alpha.
  const [waiting, ...unrelated] = await Promise.all([
    background(["set", "alpha", "goal", "alpha goal"]),
    background(["set", "beta", "goal", "beta goal"]),
    background(["set", "beta", "name", "Beta"]),
    background(["set", "beta", "max_parallel_threads", "3"]),
  ]);
  await alpha.done;
  for (const result of unrelated) {
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.finished < alpha.released(), "an unrelated project's write waited for alpha's lock");
  }
  // The same project still serializes: alpha's writer waited for the holder, then succeeded.
  assert.equal(waiting.status, 0, waiting.stderr);
  assert.ok(waiting.finished >= alpha.released());
  const board = (slug) => JSON.parse(tp(["board", slug, "--json"])).settings;
  assert.deepEqual([board("alpha").goal, board("beta").goal, board("beta").name, board("beta").max_parallel_threads], ["alpha goal", "beta goal", "Beta", 3]);
});

test("A8: an in-flight root operation blocks cross-project references but not ordinary writes", async (context) => {
  const { root, tp, background, hold, repo } = fixture(context);
  for (const slug of ["alpha", "beta"]) tp(["new", slug]);
  const source = repo("shared");
  const cleanupInFlight = await hold("root", undefined, 4000);
  const [ordinary, reference] = await Promise.all([
    background(["set", "beta", "goal", "keep going"]),
    background(["set", "beta", "repos.add", source]),
  ]);
  await cleanupInFlight.done;
  assert.equal(ordinary.status, 0, ordinary.stderr);
  assert.ok(ordinary.finished < cleanupInFlight.released(), "an ordinary write waited for the root lock");
  assert.equal(reference.status, 0, reference.stderr);
  assert.ok(reference.finished >= cleanupInFlight.released(), "repository registration did not wait for the root lock");
  assert.deepEqual(JSON.parse(tp(["board", "beta", "--json"])).settings.repos.map(({ path }) => path), [source]);
});

test("A8: a root marked for legacy writers keeps the serialized root-lock protocol", async (context) => {
  const { root, tp, background, hold } = fixture(context);
  for (const slug of ["alpha", "beta"]) tp(["new", slug]);
  writeFileSync(join(root, ".legacy-writers"), "older TP still writes this root\n");
  // A new TP holding alpha's records, and an older TP that only knows the root lock.
  for (const [mode, slug] of [["project", "alpha"], ["root", undefined]]) {
    const other = await hold(mode, slug, 3000);
    const write = await background(["set", "beta", "goal", `after ${mode}`]);
    await other.done;
    assert.equal(write.status, 0, write.stderr);
    assert.ok(write.finished >= other.released(), `beta did not wait for the ${mode} holder under the legacy protocol`);
  }
  rmSync(join(root, ".legacy-writers"));
  const alpha = await hold("project", "alpha", 3000);
  const write = await background(["set", "beta", "goal", "parallel again"]);
  await alpha.done;
  assert.equal(write.status, 0, write.stderr);
  assert.ok(write.finished < alpha.released());
});

test("locks are taken root before project; the reverse order is refused instead of risking a deadlock", (context) => {
  const { root, tp } = fixture(context);
  for (const slug of ["alpha", "beta"]) tp(["new", slug]);
  const alpha = Project.open(root, "alpha"), beta = Project.open(root, "beta");
  assert.equal(alpha.lock(() => alpha.lock(() => alpha.lock(() => "nested", { root: true })), { root: true }), "nested");
  assert.throws(() => alpha.lock(() => alpha.lock(() => {}, { root: true })), /lock order/);
  assert.throws(() => alpha.lock(() => beta.lock(() => {})), /lock order/);
  assert.throws(() => alpha.lock(() => withLifecycleLock({ root }, () => {})), /lock order/);
  // A Git child started during final removal inherits both locks, so they outlive a crashed TP.
  assert.equal(alpha.lock(() => lifecycleStdio().length, { root: true }), 5);
  assert.equal(alpha.lock(() => lifecycleStdio().length), 4);
});

test("A8: preview and cleanup keep the worktree with an accurate reason until every condition is cleared", (context) => {
  const { root, tp, repo, managed } = fixture(context);
  const source = repo("alpha-repo");
  for (const slug of ["alpha", "beta", "gamma"]) tp(["new", slug]);
  const { project: alpha, copy, threadDir } = managed("alpha", "t-0001", source);
  const beta = Project.open(root, "beta"), gamma = Project.open(root, "gamma");
  const attempt = () => {
    try { return threads.cleanup(alpha, "t-0001"); } catch (error) { return { blocked: error.message }; }
  };
  const retained = (pattern) => {
    for (const outcome of [threads.cleanup(alpha, "t-0001", true), attempt()]) {
      assert.match(outcome.blocked ?? JSON.stringify(outcome), pattern);
      assert.notEqual(outcome.gone, true);
    }
    assert.ok(existsSync(copy.path));
  };
  const identity = JSON.parse(JSON.stringify(copy));

  // An active project registered the worktree as its repository.
  tp(["set", "beta", "repos.add", copy.path]);
  retained(new RegExp(`dependency uses this worktree: ${copy.path}`));
  tp(["set", "beta", "repos.remove", copy.path]);

  // An archived project still has an open thread working in it.
  writeJson(gamma.path("threads", "t-0001.json"), { id: "t-0001", title: "Gamma", status: "open", kind: "checkout", cwd: copy.path, launch: null });
  tp(["archive", "gamma"]);
  retained(/dependency uses this worktree/);
  edit(gamma, "t-0001", { status: "resolved" });

  // A registered project whose records cannot be read.
  const state = readFileSync(gamma.path(".state", "project.json"));
  writeFileSync(gamma.path(".state", "project.json"), "{");
  retained(/gamma.*project\.json/);
  writeFileSync(gamma.path(".state", "project.json"), state);
  writeFileSync(beta.path("threads", "t-0009.json"), "{");
  retained(/project beta has records that cannot be read/);
  rmSync(beta.path("threads", "t-0009.json"));

  // Retention list, unfinished archival, open thread and an Agent not confirmed to have exited.
  writeJson(join(threadDir, "cleanup.json"), { keep: [{ path: ".", why: "evidence" }] });
  retained(/requested retention in cleanup\.json/);
  rmSync(join(threadDir, "cleanup.json"));
  edit(alpha, "t-0001", { archived_at: undefined });
  retained(/archival is unconfirmed/);
  edit(alpha, "t-0001", { archived_at: new Date().toISOString(), status: "open" });
  assert.match(threads.cleanup(alpha, "t-0001", true).blocked, /resolve the thread before cleanup/);
  assert.throws(() => threads.cleanup(alpha, "t-0001"), /resolve the thread before cleanup/);
  edit(alpha, "t-0001", { status: "resolved", launch: { id: "tern-launch", ui: "acp", confirmed: true } });
  retained(/may still be running \(unknown: .*Tern/);
  edit(alpha, "t-0001", { launch: { id: "lost-run", ui: "run", confirmed: true } });
  retained(/may still be running \(uncertain: the launch record is missing\)/);
  edit(alpha, "t-0001", { launch: null });

  // Every reference released: the preview and the removal agree, and the identity record survives.
  assertReclaimed(threads.cleanup(alpha, "t-0001", true), copy.path, true);
  assertReclaimed(threads.cleanup(alpha, "t-0001"), copy.path);
  assert.deepEqual(threads.load(alpha, "t-0001").working_copy, identity);
});

test("A8: registering a reference and the final removal race to one consistent result", async (context) => {
  const { root, tp, background, repo, managed } = fixture(context);
  const source = repo("alpha-repo");
  for (const slug of ["alpha", "beta"]) tp(["new", slug]);
  for (const [index, cleanupFirst] of [true, false, true, false].entries()) {
    const id = `t-000${index + 1}`;
    const { copy } = managed("alpha", id, source);
    const cleanup = () => background(["thread", "cleanup", "alpha", id]);
    const register = () => background(["set", "beta", "repos.add", copy.path]);
    const [removed, registered] = cleanupFirst ? await Promise.all([cleanup(), register()]) : (await Promise.all([register(), cleanup()])).reverse();
    assert.equal(removed.status, 0, removed.stderr);
    const repos = JSON.parse(tp(["board", "beta", "--json"])).settings.repos.map(({ path }) => path);
    const outcome = JSON.parse(removed.stdout);
    // Never both: a recorded reference to a directory that was removed.
    assert.ok(!(repos.includes(copy.path) && !existsSync(copy.path)));
    if (outcome.gone) {
      // Removal won: registration found no worktree and recorded nothing.
      assert.notEqual(registered.status, 0);
      assert.equal(existsSync(copy.path), false);
      assert.ok(!repos.includes(copy.path));
      continue;
    }
    // Registration won (or removal stopped at mount inspection first): the directory stays.
    assert.equal(registered.status, 0, registered.stderr);
    assert.ok(existsSync(copy.path));
    assert.ok(repos.includes(copy.path));
    assert.match(outcome.blocked, mountsReadable ? /dependency uses this worktree/ : /dependency uses this worktree|^EPERM/);
    assert.match(JSON.parse(tp(["thread", "cleanup", "alpha", id])).blocked, /dependency uses this worktree/);
    tp(["set", "beta", "repos.remove", copy.path]);
    assertReclaimed(JSON.parse(tp(["thread", "cleanup", "alpha", id])), copy.path);
  }
});

test("A8: a failed attempt and a retry under the legacy protocol keep the worktree identity and retention list", (context) => {
  const { root, tp, repo, managed } = fixture(context);
  const source = repo("alpha-repo");
  tp(["new", "alpha"]);
  const { project: alpha, copy, threadDir } = managed("alpha", "t-0001", source);
  const keep = join(threadDir, "cleanup.json");
  writeFileSync(keep, '{"keep":[{"path":".","why":"review"}]}\n');
  const blocked = JSON.parse(tp(["thread", "cleanup", "alpha", "t-0001"]));
  assert.match(blocked.blocked, /requested retention/);
  const record = threads.load(alpha, "t-0001"), identity = JSON.parse(JSON.stringify(copy));
  assert.deepEqual(record.working_copy, identity);
  assert.deepEqual(record.cleanup, blocked);
  assert.equal(readFileSync(keep, "utf8"), '{"keep":[{"path":".","why":"review"}]}\n');
  // The retention is withdrawn and an older TP shares the root: the retry still removes safely.
  rmSync(keep);
  writeFileSync(join(root, ".legacy-writers"), "");
  assertReclaimed(JSON.parse(tp(["thread", "cleanup", "alpha", "t-0001"])), copy.path);
  assert.deepEqual(threads.load(alpha, "t-0001").working_copy, identity);
});

test("#4 S-1: an intent that never started is reclaimed after resolve and is never started later", (context) => {
  const { root, tp, exec, repo } = fixture(context);
  const source = repo("gamma-repo");
  tp(["new", "gamma", "--repo", source]);
  const crashed = exec(["thread", "start", "gamma", "--title", "Crash", "--repo", source, "--task-file", "-", "--request-id", "crash", "--json"],
    { input: "Task.", env: { TP_FAULT_POINT: "after-intent" } });
  assert.equal(crashed.status, 86, crashed.stderr);
  const gamma = Project.open(root, "gamma");
  const { launch, working_copy: copy } = threads.load(gamma, "t-0001");
  assert.equal(existsSync(runs.runPath(gamma, launch.id, "started")), false);

  const resolved = JSON.parse(tp(["thread", "resolve", "gamma", "t-0001", "--json"]));
  assert.ok(existsSync(runs.runPath(gamma, launch.id, "shutdown.json")));
  assert.deepEqual(runs.live(gamma, launch), { state: "exited", ended: true });
  assertReclaimed(resolved.cleanup, copy.path);
  // A later recovery attempt finds the intent closed and starts nothing.
  assert.equal(runs.ensure(gamma, launch, 300).state, "exited");
  assert.equal(existsSync(runs.runPath(gamma, launch.id, "started")), false);
  assert.equal(existsSync(runs.runPath(gamma, launch.id, "runner.log")), false);
});
