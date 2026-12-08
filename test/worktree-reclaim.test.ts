// #13: ordinary records lock per project, cross-project references and final worktree removal
// share the data-root lock (root before project), and cleanup keeps a worktree until every
// registered project has dropped it, the launch has ended and archival is complete.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { host, quote, readJson, writeJson } from "../orchestrator/lib.ts";
import { lifecycleStdio, withLifecycleLock } from "../orchestrator/lifecycle-lock.ts";
import { Project, SCHEMA_VERSION, set } from "../orchestrator/project.ts";
import * as runs from "../orchestrator/runs.ts";
import * as threads from "../orchestrator/threads.ts";
import * as worktree from "../orchestrator/working-copy.ts";
import { prefillSubmodules } from "../orchestrator/working-copy/submodules.ts";
import { commitGitlinks, fixtureGit, moduleContents, moduleFile, modulePath, moduleURL, submoduleRepo } from "./fixtures/submodules.ts";
import type { ChildProcess } from "node:child_process";
import type { TestContext } from "node:test";
import type { CleanupOutcome, LaunchRecord, ThreadRecord, WorkingCopyRecord } from "../orchestrator/types.ts";

interface CliExtra { cli?: string; env?: Record<string, string | undefined>; input?: string }
interface CliResult { status: number | null; stdout: string; stderr: string; finished: number }
// A started worktree thread: it has a managed worktree and a launch.
type Started = ThreadRecord & { working_copy: WorkingCopyRecord & { identity: NonNullable<WorkingCopyRecord["identity"]> }; launch: LaunchRecord };

const base = fileURLToPath(new URL("..", import.meta.url));
const command = join(base, "bin", "tp.ts");
const holder = fileURLToPath(new URL("fixtures/hold-lock.ts", import.meta.url));
const hostPath = process.env.PATH!.split(delimiter).filter((dir) => dir && !existsSync(join(dir, "tern"))).join(delimiter);

// Final removal inspects every host mount. A Safehouse worker cannot stat some of them, so
// there removal stops at that inspection, after every reference, process and retention check.
const mountsReadable = spawnSync("mount", { encoding: "utf8" }).stdout.split("\n").every((line) => {
  const mount = /^.+? on (\/.*?) \(/.exec(line)?.[1];
  try { if (mount) lstatSync(mount); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "EPERM"; }
});
function assertReclaimed(outcome: CleanupOutcome, path: string, preview = false) {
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

function fixture(context: TestContext) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "tp-reclaim-")));
  const root = join(temp, "projects"), tools = join(temp, "tools");
  mkdirSync(tools);
  writeFileSync(join(tools, "safehouse"), "#!/bin/sh\nwhile [ \"$#\" -gt 0 ] && [ \"$1\" != -- ]; do shift; done\nshift\nexec \"$@\"\n", { mode: 0o755 });
  writeFileSync(join(tools, "codex"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  writeFileSync(join(tools, "codex-acp"), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fileURLToPath(new URL("fixtures/acp.ts", import.meta.url)))} codex\n`, { mode: 0o755 });
  // Never reach a Tern the host may be running: Tern commands fail, in children and in this process.
  writeFileSync(join(tools, "tern-down"), "#!/bin/sh\necho 'Tern is unavailable in this fixture' >&2\nexit 1\n", { mode: 0o755 });
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${tools}${delimiter}${hostPath}`, TP_CODEX: join(tools, "codex"), TP_CODEX_ACP: join(tools, "codex-acp") };
  const isolated = ["TP_TERN", "TERN_DAEMON_SOCKET", "TERN_CONFIG_DIR", "TERN_PANE", "TERN_WINDOW_KEY", "TP_FAULT_POINT"];
  for (const key of isolated) delete env[key];
  env.TP_TERN = join(tools, "tern-down");
  const saved = Object.fromEntries(isolated.map((key) => [key, process.env[key]]));
  for (const key of isolated) delete process.env[key];
  process.env.TP_TERN = env.TP_TERN;
  context.after(() => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  const children = new Set<ChildProcess>();
  context.after(() => {
    for (const child of children) child.kill("SIGKILL");
    rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  });
  const exec = (args: string[], extra: CliExtra = {}) => spawnSync(process.execPath, [extra.cli ?? command, "--root", root, ...args],
    { env: { ...env, ...extra.env }, input: extra.input, encoding: "utf8", timeout: 60_000 });
  const tp = (args: string[], extra?: CliExtra) => {
    const result = exec(args, extra);
    assert.equal(result.status, 0, `tp ${args.join(" ")}\n${result.stdout}${result.stderr}`);
    return result.stdout.trim();
  };
  // A concurrent CLI process. `finished` is when it exited.
  const background = (args: string[], cli = command) => new Promise<CliResult>((resolve) => {
    const child = spawn(process.execPath, [cli, "--root", root, ...args], { env });
    children.add(child);
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => { children.delete(child); resolve({ status, stdout, stderr, finished: Date.now() }); });
  });
  // Holds a lock in another process; resolves once held. `released()` is when it let go.
  let holds = 0;
  const hold = async (mode: string, slug: string | undefined, ms: number) => {
    const ready = join(temp, `hold-${++holds}`);
    const child = spawn(process.execPath, [holder, mode, root, slug ?? "", ready, String(ms)], { env, stdio: "inherit" });
    children.add(child);
    const done = new Promise<number | null>((resolve) => child.on("close", (status) => { children.delete(child); resolve(status); }));
    for (const until = Date.now() + 10_000; !existsSync(ready); await sleep(20)) assert.ok(Date.now() < until, "lock holder did not start");
    return { done, released: () => Number(readFileSync(`${ready}.released`, "utf8")), isReleased: () => existsSync(`${ready}.released`) };
  };
  const repo = (name: string) => {
    const path = join(temp, name);
    mkdirSync(path);
    const git = (...args: string[]) => assert.equal(spawnSync("git", ["-C", path, ...args]).status, 0, args.join(" "));
    git("init", "-q", "-b", "main");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
    return realpathSync(path);
  };
  // A resolved, archived thread that owns a verified TP worktree of `source`.
  const managed = (slug: string, id: string, source: string, changes: Partial<ThreadRecord> = {}) => {
    const project = Project.open(root, slug);
    const planned = worktree.plan({ id, repo: source, branch: `tp-${slug}-${id}` }, worktree.gitBaseline(host, source, "HEAD"));
    assert.ok(worktree.create(host, planned).ok);
    const copy: WorkingCopyRecord = { ...planned, phase: "ready", identity: worktree.recover(host, planned) };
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

const edit = (project: Project, id: string, change: Partial<ThreadRecord>) => {
  const file = project.path("threads", `${id}.json`);
  writeJson(file, { ...readJson<ThreadRecord>(file), ...change });
};

test("thread start checks out a registered submodule's exact pin offline and resolve reclaims it", (context) => {
  const { root, temp, tp, repo } = fixture(context);
  const source = repo("superproject"), registered = join(temp, "submodule-source");
  const pin = submoduleRepo(registered, "ssh://git@EXAMPLE.INVALID/org/sub/");
  commitGitlinks(source, pin);
  tp(["new", "alpha", "--repo", source, "--repo", registered]);
  const { id } = JSON.parse(tp(["thread", "start", "alpha", "--title", "Submodule", "--repo", source, "--task-file", "-", "--json"], { input: "Task." }));
  const { working_copy: copy } = threads.load(Project.open(root, "alpha"), id) as Started;
  const checkout = join(copy.path, modulePath);
  assert.deepEqual(readdirSync(checkout).sort(), [".git", moduleFile]);
  assert.equal(readFileSync(join(checkout, moduleFile), "utf8"), moduleContents);
  assert.equal(fixtureGit(checkout, "rev-parse", "HEAD"), pin);
  assert.equal(fixtureGit(checkout, "config", "--local", "remote.origin.url"), moduleURL);
  const gitDir = fixtureGit(checkout, "rev-parse", "--absolute-git-dir");
  assert.equal(gitDir, join(checkout, ".git"));
  assert.equal(existsSync(join(gitDir, "objects/info/alternates")), false);
  assert.equal(existsSync(join(gitDir, "FETCH_HEAD")), false);
  assert.equal(fixtureGit(copy.path, "status", "--porcelain"), "");

  const resolved = JSON.parse(tp(["thread", "resolve", "alpha", id, "--json"]));
  assertReclaimed(resolved.cleanup, copy.path);
  if (mountsReadable) {
    assert.equal(existsSync(copy.identity!.git_dir), false);
    assert.ok(!fixtureGit(source, "worktree", "list", "--porcelain").includes(`worktree ${copy.path}\n`));
  }
});

test("submodule prefilling skips unregistered, missing, ambiguous and unsafe entries", (context) => {
  const { root, temp, tp, repo } = fixture(context);
  const source = repo("superproject"), duplicate = join(temp, "duplicate"), available = join(temp, "available");
  const pin = submoduleRepo(available);
  cpSync(available, duplicate, { recursive: true });
  fixtureGit(duplicate, "remote", "set-url", "origin", "git@example.invalid:org/sub/");
  const behind = repo("behind");
  const missingURL = "https://example.invalid/org/behind.git";
  fixtureGit(behind, "remote", "add", "origin", missingURL);
  const otherProject = join(temp, "other-project-submodule");
  const unregisteredURL = "https://example.invalid/org/other.git";
  cpSync(available, otherProject, { recursive: true });
  fixtureGit(otherProject, "remote", "set-url", "origin", unregisteredURL);
  tp(["new", "beta", "--repo", otherProject]);

  const absolute = join(temp, "local-submodule"), absoluteURL = join(temp, "declared origin.git");
  cpSync(available, absolute, { recursive: true });
  fixtureGit(absolute, "remote", "set-url", "origin", absoluteURL);
  const ssh = join(temp, "ssh-submodule"), scpURL = "git@example.invalid:org/ssh.git/";
  cpSync(available, ssh, { recursive: true });
  fixtureGit(ssh, "remote", "set-url", "origin", "ssh://git@Example.Invalid:22/org/ssh");
  const outside = join(temp, "outside");
  mkdirSync(join(outside, "empty"), { recursive: true });
  symlinkSync(outside, join(source, "redirect"));
  fixtureGit(source, "add", "redirect");
  commitGitlinks(source, pin, [
    { name: "other", path: "vendor/other", url: unregisteredURL },
    { name: "behind", path: "vendor/behind", url: missingURL },
    { name: "ambiguous", path: "vendor/ambiguous", url: moduleURL },
    { name: "exact", path: "vendor/exact", url: absoluteURL },
    { name: "different", path: "vendor/different", url: absoluteURL + "/" },
    { name: "ssh", path: "vendor/[ssh]", url: scpURL },
    { name: "escape", path: "../outside/empty", gitlink: null, url: absoluteURL },
    { name: "absolute-path", path: join(outside, "empty"), gitlink: null, url: absoluteURL },
    { name: "symlink", path: "redirect/empty", gitlink: null, url: absoluteURL },
  ]);
  tp(["new", "alpha", ...[source, available, duplicate, behind, absolute, ssh].flatMap(path => ["--repo", path])]);
  const { id } = JSON.parse(tp(["thread", "start", "alpha", "--title", "Submodule boundaries", "--repo", source, "--task-file", "-", "--json"], { input: "Task." }));
  const { cwd } = threads.load(Project.open(root, "alpha"), id);
  for (const path of ["other", "behind", "ambiguous", "different"]) {
    assert.deepEqual(readdirSync(join(cwd, "vendor", path)), [], path);
  }
  for (const [path, url] of [["exact", absoluteURL], ["[ssh]", scpURL]]) {
    const checkout = join(cwd, "vendor", path);
    assert.equal(fixtureGit(checkout, "rev-parse", "HEAD"), pin);
    assert.equal(fixtureGit(checkout, "config", "--local", "remote.origin.url"), url);
  }
  assert.ok(lstatSync(join(cwd, "redirect")).isSymbolicLink());
  assert.deepEqual(readdirSync(join(outside, "empty")), []);
  assert.equal(fixtureGit(cwd, "status", "--porcelain"), "");
  assertReclaimed(JSON.parse(tp(["thread", "resolve", "alpha", id, "--json"])).cleanup, cwd);
});

test("submodule prefilling does not follow a symlinked .gitmodules file or gitlink ancestor", (context) => {
  const { temp, tp, repo, managed } = fixture(context);
  const source = repo("superproject"), registered = join(temp, "submodule-source");
  commitGitlinks(source, submoduleRepo(registered));
  tp(["new", "alpha", "--repo", source, "--repo", registered]);
  const { copy } = managed("alpha", "t-0001", source);
  const modules = join(copy.path, ".gitmodules");
  const config = join(temp, "submodule-settings");

  // Native Git already rejects a committed .gitmodules symlink during checkout. Change
  // the fixture after checkout to exercise the prefill guard with a valid pinned gitlink.
  renameSync(modules, config);
  symlinkSync(config, modules);
  prefillSubmodules(copy.path, copy.identity!.git_dir, [{ path: registered }]);
  assert.deepEqual(readdirSync(join(copy.path, modulePath)), []);
  rmSync(modules);
  renameSync(config, modules);

  const outside = join(temp, "outside"), parent = join(copy.path, "vendor");
  renameSync(parent, outside);
  symlinkSync(outside, parent);
  prefillSubmodules(copy.path, copy.identity!.git_dir, [{ path: registered }]);
  assert.deepEqual(readdirSync(join(outside, "pinned module")), []);
});

test("thread cleanup respects a Git worktree lock and reclaims a previously initialized submodule after unlock", (context) => {
  const { temp, tp, repo, managed } = fixture(context);
  const source = repo("superproject"), registered = join(temp, "submodule-source");
  const pin = submoduleRepo(registered);
  commitGitlinks(source, pin);
  tp(["new", "alpha", "--repo", source]);
  const { copy } = managed("alpha", "t-0001", source);
  const checkout = join(copy.path, modulePath);
  cpSync(registered, checkout, { recursive: true });
  fixtureGit(checkout, "checkout", "--quiet", "--detach", pin);
  fixtureGit(copy.path, "submodule", "absorbgitdirs");

  const nativeRemove = (...flags: string[]) => spawnSync("git", ["-C", source, "worktree", "remove", ...flags, "--", copy.path], {
    encoding: "utf8", env: { ...process.env, LC_ALL: "C" },
  });
  const native = nativeRemove();
  assert.notEqual(native.status, 0);
  assert.match(native.stderr, /working trees containing submodules cannot be moved or removed/);
  fixtureGit(source, "worktree", "lock", "--", copy.path);
  const locked = nativeRemove("--force");
  assert.notEqual(locked.status, 0);
  assert.match(locked.stderr, /cannot remove a locked working tree/);
  assert.match(JSON.parse(tp(["thread", "cleanup", "alpha", "t-0001"])).blocked, /locked/);
  assert.equal(readFileSync(join(checkout, moduleFile), "utf8"), moduleContents);
  fixtureGit(source, "worktree", "unlock", "--", copy.path);
  assertReclaimed(JSON.parse(tp(["thread", "cleanup", "alpha", "t-0001"])), copy.path);
  if (mountsReadable) assert.equal(existsSync(copy.identity!.git_dir), false);
});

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
  const board = (slug: string) => JSON.parse(tp(["board", slug, "--json"])).settings;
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
  assert.deepEqual(JSON.parse(tp(["board", "beta", "--json"])).settings.repos.map(({ path }: { path: string }) => path), [source]);
});

test("A8: a root marked for legacy writers keeps the serialized root-lock protocol", async (context) => {
  const { root, tp, background, hold } = fixture(context);
  for (const slug of ["alpha", "beta"]) tp(["new", slug]);
  // Turning the protocol on waits for a new-protocol writer still inside its project lock.
  const inFlight = await hold("project", "alpha", 3000);
  const on = await background(["legacy-writers", "on"]);
  await inFlight.done;
  assert.equal(on.status, 0, on.stderr);
  assert.ok(on.finished >= inFlight.released(), "tp legacy-writers on did not drain the in-flight project lock");
  assert.ok(existsSync(join(root, ".legacy-writers")));
  // A new TP holding alpha's records, and an older TP that only knows the root lock.
  for (const [mode, slug] of [["project", "alpha"], ["root", undefined]] as [string, string | undefined][]) {
    const other = await hold(mode, slug, 3000);
    const write = await background(["set", "beta", "goal", `after ${mode}`]);
    await other.done;
    assert.equal(write.status, 0, write.stderr);
    assert.ok(write.finished >= other.released(), `beta did not wait for the ${mode} holder under the legacy protocol`);
  }
  tp(["legacy-writers", "off"]);
  assert.equal(existsSync(join(root, ".legacy-writers")), false);
  const alpha = await hold("project", "alpha", 3000);
  const write = await background(["set", "beta", "goal", "parallel again"]);
  await alpha.done;
  assert.equal(write.status, 0, write.stderr);
  assert.ok(write.finished < alpha.released());
});

test("A8: a writer that checked before the legacy marker appeared joins the root protocol once it holds its project lock", async (context) => {
  const { root, tp, background, hold } = fixture(context);
  tp(["new", "beta"]);
  const project = await hold("project", "beta", 2500);
  const write = background(["set", "beta", "goal", "late"]);
  await sleep(800);
  // The marker appears while the writer waits for beta's lock, and an older TP takes the root lock.
  writeFileSync(join(root, ".legacy-writers"), "");
  const older = await hold("root", undefined, 4000);
  const [result] = await Promise.all([write, project.done, older.done]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.finished >= older.released(), "the writer kept the project-only protocol after the marker appeared");
  assert.equal(JSON.parse(tp(["board", "beta", "--json"])).settings.goal, "late");
});

test("A8: with an unmodified older TP CLI writing the root, worktrees are kept until the legacy protocol is off", async (context) => {
  const { temp, root, tp, background, hold, repo, managed } = fixture(context);
  // The last TP that only knows the root lock, as released before this change.
  const older = join(temp, "tp-a713f9a");
  mkdirSync(older);
  const exported = spawnSync("sh", ["-c", 'git -C "$1" archive a713f9aabc625ea5b0ce371879b12eadb91c3ddd | tar -x -C "$2"', "sh", base, older]);
  if (exported.status !== 0) return context.skip("baseline commit a713f9a is not available in this clone");
  symlinkSync(join(base, "node_modules"), join(older, "node_modules"));
  const oldCli = join(older, "bin", "tp.mjs");
  const source = repo("alpha-repo");
  for (const slug of ["alpha", "gamma"]) tp(["new", slug]);
  const { project: alpha, copy } = managed("alpha", "t-0001", source);
  const identity = JSON.parse(JSON.stringify(copy));
  tp(["legacy-writers", "on"]);

  // The older `tp new --repo` takes no lock at all; it races the final removal and the worktree stays.
  const [registered, removal] = await Promise.all([
    background(["new", "beta", "--repo", copy.path], oldCli),
    background(["thread", "cleanup", "alpha", "t-0001"]),
  ]);
  assert.equal(registered.status, 0, registered.stderr);
  assert.match(JSON.parse(removal.stdout).blocked, /^legacy writers protocol is on/);
  assert.match(threads.cleanup(alpha, "t-0001", true).blocked!, /^legacy writers protocol is on/);
  assert.ok(existsSync(copy.path));
  assert.deepEqual(threads.load(alpha, "t-0001").working_copy, identity);
  assert.match(readFileSync(join(root, "beta", "PROJECT.md"), "utf8"), new RegExp(copy.path));

  // An older `tp set` waits for a new writer holding gamma's records under the legacy protocol.
  const newWriter = await hold("project", "gamma", 3000);
  const oldWrite = await background(["set", "gamma", "goal", "old writer"], oldCli);
  await newWriter.done;
  assert.equal(oldWrite.status, 0, oldWrite.stderr);
  assert.ok(oldWrite.finished >= newWriter.released(), "the older CLI wrote while a new writer held gamma's records");

  // After upgrading, the protocol is turned off and the reference the older CLI recorded is honored.
  tp(["legacy-writers", "off"]);
  assert.match(JSON.parse(tp(["thread", "cleanup", "alpha", "t-0001"])).blocked, /dependency uses this worktree/);
  tp(["set", "beta", "repos.remove", copy.path]);
  assertReclaimed(JSON.parse(tp(["thread", "cleanup", "alpha", "t-0001"])), copy.path);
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
  assert.equal(alpha.lock(() => lifecycleStdio()!.length, { root: true }), 5);
  assert.equal(alpha.lock(() => lifecycleStdio()!.length), 4);

  // A newer project format is refused before any lock file is created.
  tp(["new", "future"]);
  const future = Project.open(root, "future");
  writeJson(future.path(".state", "project.json"), { ...readJson<object>(future.path(".state", "project.json")), schemaVersion: SCHEMA_VERSION + 1 });
  assert.throws(() => set(future, "goal", "overwrite"), /upgrade TP/);
  assert.equal(existsSync(future.path(".state", ".project.lock")), false);
});

test("A8: preview and cleanup keep the worktree with an accurate reason until every condition is cleared", (context) => {
  const { root, tp, repo, managed } = fixture(context);
  const source = repo("alpha-repo");
  for (const slug of ["alpha", "beta", "gamma"]) tp(["new", slug]);
  const { project: alpha, copy, threadDir } = managed("alpha", "t-0001", source);
  const beta = Project.open(root, "beta"), gamma = Project.open(root, "gamma");
  const attempt = () => {
    try { return threads.cleanup(alpha, "t-0001"); } catch (error) { return { blocked: (error as Error).message } as CleanupOutcome; }
  };
  const identity = JSON.parse(JSON.stringify(copy));
  const retained = (pattern: RegExp) => {
    for (const outcome of [threads.cleanup(alpha, "t-0001", true), attempt()]) {
      assert.match(outcome.blocked ?? JSON.stringify(outcome), pattern);
      assert.notEqual(outcome.gone, true);
    }
    assert.ok(existsSync(copy.path));
    assert.deepEqual(threads.load(alpha, "t-0001").working_copy, identity);
  };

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
  // A registered project whose PROJECT.md went missing still has an open thread in the worktree.
  writeJson(beta.path("threads", "t-0002.json"), { id: "t-0002", title: "Beta", status: "open", kind: "checkout", cwd: copy.path, launch: null });
  const settings = readFileSync(beta.path("PROJECT.md"));
  rmSync(beta.path("PROJECT.md"));
  retained(/^project beta is registered but its PROJECT\.md is missing/);
  writeFileSync(beta.path("PROJECT.md"), settings);
  retained(/dependency uses this worktree/);
  rmSync(beta.path("threads", "t-0002.json"));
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
  assert.match(threads.cleanup(alpha, "t-0001", true).blocked!, /resolve the thread before cleanup/);
  assert.throws(() => threads.cleanup(alpha, "t-0001"), /resolve the thread before cleanup/);
  edit(alpha, "t-0001", { status: "resolved", launch: { id: "tern-launch", ui: "acp", confirmed: true } });
  retained(/may still be running \(unknown: .*Tern/);
  tp(["frontend", "disable", "tern"]);
  retained(/may still be running \(unknown: no Tern frontend is enabled\)/);
  // The runner's liveness lock cannot be checked although its last record says it ended.
  const broken = runs.runPath(alpha, "broken-run");
  mkdirSync(join(broken, ".agent.lock"), { recursive: true });
  writeJson(join(broken, "launch.json"), { id: "broken-run" });
  writeJson(join(broken, "runtime.json"), { state: "exited", ended: true });
  edit(alpha, "t-0001", { launch: { id: "broken-run", ui: "run", confirmed: true } });
  assert.deepEqual([runs.live(alpha, { id: "broken-run", ui: "run", confirmed: true }).state, runs.live(alpha, { id: "broken-run", ui: "run", confirmed: true }).ended], ["uncertain", false]);
  retained(/may still be running \(uncertain: runner liveness could not be checked/);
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
    const repos = JSON.parse(tp(["board", "beta", "--json"])).settings.repos.map(({ path }: { path: string }) => path);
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

test("A8: a failed attempt and retries across the legacy protocol keep the worktree identity and retention list", (context) => {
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
  // The retention is withdrawn while an older TP shares the root: the retry keeps the worktree.
  rmSync(keep);
  tp(["legacy-writers", "on"]);
  const legacy = JSON.parse(tp(["thread", "cleanup", "alpha", "t-0001"]));
  assert.match(legacy.blocked, /^legacy writers protocol is on/);
  assert.deepEqual(threads.load(alpha, "t-0001").working_copy, identity);
  assert.ok(existsSync(copy.path));
  // Once every TP is upgraded, the next retry removes it and the identity record survives.
  tp(["legacy-writers", "off"]);
  assertReclaimed(JSON.parse(tp(["thread", "cleanup", "alpha", "t-0001"])), copy.path);
  assert.deepEqual(threads.load(alpha, "t-0001").working_copy, identity);
});

test("#4 S-1: an intent that never started is reclaimed after resolve and is never started later", (context) => {
  const { root, tp, exec, repo } = fixture(context);
  const source = repo("gamma-repo");
  tp(["new", "gamma", "--repo", source]);
  const startArgs = ["thread", "start", "gamma", "--title", "Crash", "--repo", source, "--task-file", "-", "--request-id", "crash", "--json"];
  const crashed = exec(startArgs, { input: "Task.", env: { TP_FAULT_POINT: "after-intent" } });
  assert.equal(crashed.status, 86, crashed.stderr);
  const gamma = Project.open(root, "gamma");
  const { launch, working_copy: copy } = threads.load(gamma, "t-0001") as Started;
  assert.equal(existsSync(runs.runPath(gamma, launch.id, "started")), false);

  const resolved = JSON.parse(tp(["thread", "resolve", "gamma", "t-0001", "--json"]));
  assert.ok(existsSync(runs.runPath(gamma, launch.id, "shutdown.json")));
  assert.deepEqual(runs.live(gamma, launch), { state: "exited", ended: true });
  assertReclaimed(resolved.cleanup, copy.path);
  // A later recovery attempt finds the intent closed and starts nothing.
  assert.equal(runs.ensure(gamma, launch, 300).state, "exited");
  assert.equal(existsSync(runs.runPath(gamma, launch.id, "started")), false);
  assert.equal(existsSync(runs.runPath(gamma, launch.id, "runner.log")), false);
  // Replaying the original request returns the resolved thread as recorded.
  const record = readFileSync(gamma.path("threads", "t-0001.json"), "utf8");
  const replayed = JSON.parse(tp(startArgs, { input: "Task." }));
  assert.deepEqual([replayed.id, replayed.status, replayed.launch.id], ["t-0001", "resolved", launch.id]);
  assert.equal(readFileSync(gamma.path("threads", "t-0001.json"), "utf8"), record);
  assert.deepEqual(readdirSync(gamma.path(".state", "runs")), [launch.id]);
});

// #15 (review of #13 r2 S1/O1).
test("#15 S1: a nested project write after tp legacy-writers on keeps the project lock it holds instead of failing on lock order", (context) => {
  const { root, tp } = fixture(context);
  tp(["new", "alpha"]);
  const alpha = Project.open(root, "alpha");
  const settings = alpha.lock(() => {
    // The marker lands while this writer is inside its project lock (the drain window).
    writeFileSync(join(root, ".legacy-writers"), "");
    return set(alpha, "goal", "nested");
  });
  assert.equal(settings.goal, "nested");
  assert.equal(JSON.parse(tp(["board", "alpha", "--json"])).settings.goal, "nested");
});

test("#15 O1: tp legacy-writers on creates a data root that does not exist yet", (context) => {
  const { temp, env } = fixture(context);
  const root = join(temp, "fresh", "projects");
  const result = spawnSync(process.execPath, [command, "--root", root, "legacy-writers", "on"], { env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(join(root, ".legacy-writers")));
});

test("resolve archives a thread whose managed worktree is gone but whose thread_dir is intact, and nothing looser", (context) => {
  const { tp, exec, repo, managed } = fixture(context);
  const source = repo("alpha-repo");
  tp(["new", "alpha"]);
  const prune = (path: string) => {
    rmSync(path, { recursive: true });
    assert.equal(spawnSync("git", ["-C", source, "worktree", "prune"]).status, 0);
  };
  const deferred = (id: string) => {
    const made = managed("alpha", id, source, { status: "deferred", archived_at: undefined });
    writeFileSync(join(made.threadDir, "report.md"), "## Report\n\nKept.\n");
    writeFileSync(join(made.threadDir, "library", "note.md"), "note\n");
    return made;
  };
  const refused = (project: Project, id: string, pattern: RegExp) => {
    const result = exec(["thread", "resolve", "alpha", id]);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, pattern);
    const record = threads.load(project, id);
    assert.deepEqual([record.status, record.archived_at], ["deferred", undefined]);
  };

  const { project: alpha, copy } = deferred("t-0001");
  prune(copy.path);
  tp(["thread", "resolve", "alpha", "t-0001"]);
  const record = threads.load(alpha, "t-0001");
  assert.equal(record.status, "resolved");
  assert.ok(record.archived_at);
  assert.equal(record.cleanup!.gone, true);
  assert.equal(readFileSync(alpha.path("threads", "t-0001.md"), "utf8"), "## Report\n\nKept.\n");
  assert.equal(readFileSync(alpha.path("library", "Work", "t-0001", "note.md"), "utf8"), "note\n");

  // Something else now sits at the worktree path.
  const replaced = deferred("t-0002");
  prune(replaced.copy.path);
  mkdirSync(replaced.copy.path);
  context.after(() => rmSync(replaced.copy.path, { recursive: true, force: true }));
  writeFileSync(join(replaced.copy.path, "mine"), "keep");
  refused(alpha, "t-0002", /worktree/);
  assert.equal(readFileSync(join(replaced.copy.path, "mine"), "utf8"), "keep");
  rmSync(replaced.copy.path, { recursive: true });
  symlinkSync(join(replaced.threadDir, "nowhere"), replaced.copy.path);
  refused(alpha, "t-0002", /worktree/);

  // The worktree is gone and thread_dir or its content is unsafe.
  const unsafe = deferred("t-0003");
  prune(unsafe.copy.path);
  symlinkSync(join(unsafe.threadDir, "report.md"), join(unsafe.threadDir, "library", "link"));
  refused(alpha, "t-0003", /symlink/);
  const moved = `${unsafe.threadDir}-moved`;
  renameSync(unsafe.threadDir, moved);
  refused(alpha, "t-0003", /missing or replaced/);
  symlinkSync(moved, unsafe.threadDir);
  refused(alpha, "t-0003", /missing or replaced/);

  // A legacy record kept its metadata inside the worktree: nothing is left to archive.
  const legacy = deferred("t-0004");
  edit(alpha, "t-0004", { thread_dir: join(legacy.copy.path, ".paseo-project", "t-0004") });
  prune(legacy.copy.path);
  refused(alpha, "t-0004", /missing or replaced/);
});

test("resolve closes the launch of an open thread whose worktree is already gone", (context) => {
  const { root, tp, exec, repo } = fixture(context);
  const source = repo("gamma-repo");
  tp(["new", "gamma", "--repo", source]);
  const crashed = exec(["thread", "start", "gamma", "--title", "Gone", "--repo", source, "--task-file", "-"], { input: "Task.", env: { TP_FAULT_POINT: "after-intent" } });
  assert.equal(crashed.status, 86, crashed.stderr);
  const gamma = Project.open(root, "gamma");
  const { launch, working_copy: copy } = threads.load(gamma, "t-0001") as Started;
  rmSync(copy.path, { recursive: true });
  assert.equal(spawnSync("git", ["-C", source, "worktree", "prune"]).status, 0);
  const resolved = JSON.parse(tp(["thread", "resolve", "gamma", "t-0001", "--json"]));
  assert.deepEqual([resolved.status, resolved.cleanup.gone], ["resolved", true]);
  assert.deepEqual(runs.live(gamma, launch), { state: "exited", ended: true });
});
