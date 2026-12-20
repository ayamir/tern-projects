import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { readJson, writeJson } from "../orchestrator/lib.ts";
import { Project } from "../orchestrator/project.ts";
import * as runs from "../orchestrator/runs.ts";
import * as threads from "../orchestrator/threads.ts";
import * as worktree from "../orchestrator/working-copy.ts";
import type { CleanupOutcome, LaunchConfig, ThreadRecord } from "../orchestrator/types.ts";
import { eventually, fixture } from "./fixtures/runs.ts";
import { mockHerdr } from "./fixtures/herdr.ts";

const put = (path: string, content = "test data"): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
};

const scratchDir = (project: Project, id: string): string => project.agentPath("scratch", "threads", id);

const driftDev = (id: string, delta = 2n): string => {
  const parts = id.split(":");
  const current = BigInt(parts[0]);
  const shifted = current > delta ? current - delta : current + delta;
  return [String(shifted), ...parts.slice(1)].join(":");
};

function editThread(project: Project, id: string, change: Partial<ThreadRecord>): ThreadRecord {
  const path = project.path("threads", `${id}.json`);
  const next = { ...readJson<ThreadRecord>(path)!, ...change };
  writeJson(path, next);
  return next;
}

async function startedWorktreeThread(context: TestContext) {
  const f = fixture(context);
  const source = f.repo("source");
  f.tp(["new", "alpha", "--repo", source]);
  const project = Project.open(f.root, "alpha");
  const started = f.json<ThreadRecord>(["thread", "start", "alpha", "--repo", source, "--title", "Recovery", "--task-file", "-"], { input: "task" });
  await eventually(() => runs.live(project, started.launch).state === "idle");
  return { ...f, source, project, started: threads.load(project, started.id) };
}

test("Probe A: APFS reboot dev drift on thread.directory, working_copy.identity and launch.json still allows sync, progress, verifyLaunch and resolve reclamation", async (context) => {
  const { project, tp, background, started } = await startedWorktreeThread(context);
  const id = started.id;
  const copy = started.working_copy!;
  const identity = copy.identity!;
  const report = put(join(started.thread_dir, "report.md"), "## Report\n\nSurvived reboot.\n");
  const library = put(join(started.thread_dir, "library", "evidence.txt"), "reboot-evidence\n");
  const scratchFile = put(join(scratchDir(project, id), "cache", "artifact.bin"), "24gb-standin");

  // Simulate macOS reboot where APFS volume dev changed (e.g. 16777232 -> 16777234) while ino and birthtimeNs stayed intact.
  const driftedDir = driftDev(started.directory);
  assert.notEqual(driftedDir, started.directory);
  const driftedCopy = {
    ...copy,
    identity: {
      ...identity,
      directory: driftDev(identity.directory),
      registration: driftDev(identity.registration),
    },
  };
  editThread(project, id, { directory: driftedDir, working_copy: driftedCopy });

  // Non-resolving paths (progress + sync) must accept the same inode + birthtimeNs across APFS dev drift.
  tp(["report", "--thread", `alpha/${id}`, "--percent", "100", "--activity", "Done after reboot"]);
  const synced = threads.sync(project, threads.load(project, id));
  assert.ok(synced.report_hash);

  // verifyLaunch and Herdr view attachment must also accept APFS dev drift when ino, birthtimeNs and workingCopy match.
  const launchFile = runs.runPath(project, started.launch!.id, "launch.json");
  const launchConfig = readJson<LaunchConfig>(launchFile)!;
  writeJson(launchFile, { ...launchConfig, identity: driftedDir, workingCopy: driftedCopy });
  const herdr = await mockHerdr(context, { temp: dirname(project.root), tools: join(dirname(project.root), "tools") });
  const registerResult = await background(["frontend", "add", "herdr-dev", "--adapter", "herdr", "--settings", JSON.stringify({ socket: herdr.socket })]);
  assert.equal(registerResult.status, 0, registerResult.stdout + registerResult.stderr);
  const attachResult = await background(["thread", "attach", "alpha", id, "--frontend", "herdr-dev", "--json"]);
  assert.equal(attachResult.status, 0, attachResult.stdout + attachResult.stderr);
  const attached = JSON.parse(attachResult.stdout) as { view?: { viewId: string }; viewError?: string };
  assert.equal(attached.viewError, undefined);
  assert.ok(attached.view?.viewId);
  const previousCwd = process.cwd();
  process.chdir(started.cwd);
  try {
    worktree.verifyLaunch({
      cwd: started.cwd,
      identity: driftedDir,
      workingCopy: driftedCopy,
      brief: launchConfig.brief,
      additionalDirectories: launchConfig.additionalDirectories,
    });
  } finally {
    process.chdir(previousCwd);
  }

  // Full resolve must archive report & library, close attached Herdr view, remove the clean managed worktree and reclaim scratch.
  const resolveResult = await background(["thread", "resolve", "alpha", id, "--json"]);
  assert.equal(resolveResult.status, 0, resolveResult.stdout + resolveResult.stderr);
  const resolved = JSON.parse(resolveResult.stdout) as ThreadRecord;
  assert.equal(resolved.status, "resolved");
  assert.ok(resolved.archived_at);
  assert.equal(resolved.cleanup?.gone, true, JSON.stringify(resolved.cleanup));
  assert.equal(resolved.cleanup?.scratch?.gone, true, JSON.stringify(resolved.cleanup));
  assert.equal(existsSync(started.cwd), false);
  assert.equal(existsSync(identity.git_dir), false);
  assert.equal(existsSync(dirname(scratchFile)), false);
  assert.equal(existsSync(scratchDir(project, id)), false);
  assert.equal(readFileSync(report, "utf8"), "## Report\n\nSurvived reboot.\n");
  assert.equal(readFileSync(project.path("threads", `${id}.md`), "utf8"), "## Report\n\nSurvived reboot.\n");
  assert.equal(readFileSync(library, "utf8"), "reboot-evidence\n");
  assert.equal(readFileSync(project.path("library", "Work", id, "evidence.txt"), "utf8"), "reboot-evidence\n");
});

test("Probe B: replaced or recreated directories (changed ino or birthtimeNs, or symlink replacement) are rejected across same or different dev", async (context) => {
  const { project, temp, json, fail, started } = await startedWorktreeThread(context);
  const id = started.id;
  put(join(started.thread_dir, "report.md"), "## Report\n\nBefore replacement.\n");
  put(join(started.thread_dir, "library", "note.txt"), "note\n");
  put(join(scratchDir(project, id), "temp.bin"), "scratch");

  // 1. Even if working_copy still verifies and dev + ino match, a changed birthtimeNs (inode reuse) is rejected.
  const [dev, ino, birth] = started.directory.split(":");
  for (const forgedDev of [dev, String(BigInt(dev) + 2n)]) {
    editThread(project, id, { directory: `${forgedDev}:${ino}:${BigInt(birth) + 1n}` });
    assert.throws(() => threads.sync(project, threads.load(project, id)), /thread directory changed/);
    assert.match(fail(["report", "--thread", `alpha/${id}`, "--percent", "50", "--activity", "Tampered"]).stderr, /thread directory changed/);
  }
  editThread(project, id, { directory: started.directory });

  // 2. Same path deleted and recreated as a brand-new directory (new ino/birthtimeNs): verify & cleanup must refuse to delete it.
  rmSync(started.cwd, { recursive: true, force: true });
  mkdirSync(started.cwd);
  const bystander = put(join(started.cwd, "bystander.txt"), "do not delete");
  for (const recordedDir of [started.directory, driftDev(started.directory)]) {
    editThread(project, id, { directory: recordedDir });
    assert.throws(() => threads.sync(project, threads.load(project, id)), /worktree identity|thread directory changed/);
  }

  const resolved = json<ThreadRecord>(["thread", "resolve", "alpha", id]);
  assert.equal(resolved.status, "resolved");
  assert.notEqual(resolved.cleanup?.gone, true);
  assert.match(resolved.cleanup?.blocked ?? "", /worktree identity/);
  assert.equal(readFileSync(bystander, "utf8"), "do not delete");
  assert.equal(resolved.cleanup?.scratch?.gone, true);

  // 3. Symlink replacement on a tab thread's cwd is also rejected even if pointing at a real directory.
  const tab = json<ThreadRecord>(["thread", "start", "alpha", "--kind", "tab", "--title", "Tab", "--task-file", "-"], { input: "task" });
  await eventually(() => runs.live(project, tab.launch).state === "idle");
  runs.close(project, tab.launch);
  const moved = join(temp, "tab-moved");
  rmSync(tab.cwd, { recursive: true, force: true });
  mkdirSync(moved, { recursive: true });
  symlinkSync(moved, tab.cwd);
  assert.throws(() => threads.sync(project, threads.load(project, tab.id)), /directory is missing or replaced/);
});

test("Probe C: orphaned worktree (missing .git/worktrees registration or reinitialized main repo) resolves, archives from project thread_dir, reclaims scratch and keeps the worktree blocked", async (context) => {
  const { project, source, json, fail, started } = await startedWorktreeThread(context);
  const id = started.id;
  const gitDir = started.working_copy!.identity!.git_dir;
  put(join(started.thread_dir, "report.md"), "## Report\n\nOrphaned worktree report.\n");
  put(join(started.thread_dir, "library", "finding.md"), "important finding\n");
  put(join(scratchDir(project, id), "heavy", "dump.bin"), "x".repeat(4096));
  const localWork = put(join(started.cwd, "uncommitted.txt"), "preserve-me");

  // Case C1: .git/worktrees/<name> registration removed while the worktree directory remains on disk.
  rmSync(gitDir, { recursive: true, force: true });
  assert.equal(existsSync(gitDir), false);
  assert.equal(existsSync(started.cwd), true);

  const resolved = json<ThreadRecord>(["thread", "resolve", "alpha", id]);
  assert.equal(resolved.status, "resolved");
  assert.ok(resolved.archived_at);
  assert.equal(readFileSync(project.path("threads", `${id}.md`), "utf8"), "## Report\n\nOrphaned worktree report.\n");
  assert.equal(readFileSync(project.path("library", "Work", id, "finding.md"), "utf8"), "important finding\n");
  assert.equal(resolved.cleanup?.scratch?.gone, true, JSON.stringify(resolved.cleanup));
  assert.equal(existsSync(scratchDir(project, id)), false);
  assert.notEqual(resolved.cleanup?.gone, true);
  assert.match(resolved.cleanup?.blocked ?? "", /worktree identity could not be verified/);
  assert.equal(existsSync(started.cwd), true);
  assert.equal(readFileSync(localWork, "utf8"), "preserve-me");

  // Case C2: Main repository deleted and re-initialized while second worktree directory remains on disk.
  const second = json<ThreadRecord>(["thread", "start", "alpha", "--repo", source, "--title", "Reinit", "--task-file", "-"], { input: "task" });
  await eventually(() => runs.live(project, second.launch).state === "idle");
  put(join(second.thread_dir, "report.md"), "## Report\n\nRepo reinitialized.\n");
  put(join(second.thread_dir, "library", "trace.txt"), "trace-data\n");
  put(join(scratchDir(project, second.id), "cache.bin"), "scratch-2");
  const secondLocal = put(join(second.cwd, "local.txt"), "still-here");

  rmSync(join(source, ".git"), { recursive: true, force: true });
  assert.equal(spawnSync("git", ["-C", source, "init", "-q", "-b", "main"]).status, 0);
  assert.equal(spawnSync("git", ["-C", source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "reinit"]).status, 0);

  const resolvedSecond = json<ThreadRecord>(["thread", "resolve", "alpha", second.id]);
  assert.equal(resolvedSecond.status, "resolved");
  assert.ok(resolvedSecond.archived_at);
  assert.equal(readFileSync(project.path("threads", `${second.id}.md`), "utf8"), "## Report\n\nRepo reinitialized.\n");
  assert.equal(readFileSync(project.path("library", "Work", second.id, "trace.txt"), "utf8"), "trace-data\n");
  assert.equal(resolvedSecond.cleanup?.scratch?.gone, true, JSON.stringify(resolvedSecond.cleanup));
  assert.equal(existsSync(scratchDir(project, second.id)), false);
  assert.notEqual(resolvedSecond.cleanup?.gone, true);
  assert.ok(resolvedSecond.cleanup?.blocked, JSON.stringify(resolvedSecond.cleanup));
  assert.equal(readFileSync(secondLocal, "utf8"), "still-here");

  // Case C3: Legacy thread_dir inside thread.cwd (.paseo-project) MUST still be refused when worktree cannot be verified.
  const third = json<ThreadRecord>(["thread", "start", "alpha", "--repo", source, "--title", "LegacyLayout", "--task-file", "-"], { input: "task" });
  await eventually(() => runs.live(project, third.launch).state === "idle");
  runs.close(project, third.launch);
  const legacyMeta = join(third.cwd, ".paseo-project", third.id);
  put(join(legacyMeta, "report.md"), "## Report\n\nUntrusted.\n");
  mkdirSync(join(legacyMeta, "library"), { recursive: true });
  editThread(project, third.id, { thread_dir: legacyMeta });
  rmSync(third.working_copy!.identity!.git_dir, { recursive: true, force: true });

  const legacyAttempt = fail(["thread", "resolve", "alpha", third.id]);
  assert.match(legacyAttempt.stderr, /worktree identity could not be verified/);
  assert.equal(threads.load(project, third.id).status, "open");
  assert.equal(existsSync(project.path("threads", `${third.id}.md`)), false);
});

test("Probe D: orphaned worktree never bypasses launch close ordering or assertAgentExited cleanup gates", async (context) => {
  const { project, temp, json, fail, started } = await startedWorktreeThread(context);
  runs.close(project, started.launch);
  const id = started.id;
  const gitDir = started.working_copy!.identity!.git_dir;
  const scratchFile = put(join(scratchDir(project, id), "active-scratch.bin"), "active-data");
  put(join(started.thread_dir, "report.md"), "## Report\n\nInitial.\n");
  put(join(started.thread_dir, "library", "item.txt"), "item\n");
  rmSync(gitDir, { recursive: true, force: true });

  // D1: Unconfirmed/uncertain launch (missing launch.json) blocks markResolved before final archive, status="resolved", or scratch cleanup.
  const missingLaunchId = randomUUID();
  editThread(project, id, { launch: { id: missingLaunchId, ui: "run", confirmed: true } });
  assert.match(fail(["thread", "resolve", "alpha", id]).stderr, /cannot close an unconfirmed launch/);
  const afterBlockedResolve = threads.load(project, id);
  assert.equal(afterBlockedResolve.status, "open");
  assert.equal(afterBlockedResolve.archived_at, undefined);
  assert.equal(existsSync(project.path("library", "Work", id)), false);
  assert.equal(readFileSync(scratchFile, "utf8"), "active-data");

  // D2: Active runner that writes its final report & library on shutdown before releasing .agent.lock is closed BEFORE final archival & cleanup.
  const activeRunId = randomUUID();
  const activeRunDir = runs.runPath(project, activeRunId);
  mkdirSync(join(activeRunDir, "queue"), { recursive: true });
  writeJson(join(activeRunDir, "launch.json"), { id: activeRunId, executor: "run", binding: { thread: id } });
  writeJson(join(activeRunDir, "runtime.json"), { state: "working", ended: false });
  const ready = join(temp, "runner-locked");
  const lockFile = put(join(activeRunDir, ".agent.lock"), "");
  const holder = spawn("/usr/bin/perl", ["-MFcntl=:flock", "-MTime::HiRes=usleep", "-e", `
    my ($lock, $runDir, $threadDir, $ready) = @ARGV;
    open my $fh, "<", $lock or die $!;
    flock($fh, LOCK_EX) or die $!;
    open my $rf, ">", $ready or die $!; print $rf $$; close $rf;
    for (my $i = 0; $i < 400 && !-e "$runDir/shutdown.json"; $i++) { usleep(25000); }
    if (-e "$runDir/shutdown.json") {
      usleep(80000);
      open my $rep, ">", "$threadDir/report.md" or die $!; print $rep "## Report\\n\\nFlushed on shutdown.\\n"; close $rep;
      open my $lib, ">", "$threadDir/library/flushed.txt" or die $!; print $lib "flushed-before-exit\\n"; close $lib;
      open my $rt, ">", "$runDir/runtime.json" or die $!; print $rt "{\\"state\\":\\"exited\\",\\"ended\\":true}"; close $rt;
    }
  `, lockFile, activeRunDir, started.thread_dir, ready]);
  const holderExited = once(holder, "exit");
  context.after(() => holder.kill("SIGKILL"));
  await eventually(() => existsSync(ready));
  put(join(activeRunDir, "started"), String(holder.pid));
  editThread(project, id, { launch: { id: activeRunId, ui: "run", confirmed: true, pid: holder.pid } });

  const resolved = json<ThreadRecord>(["thread", "resolve", "alpha", id]);
  await holderExited;
  assert.equal(resolved.status, "resolved");
  assert.equal(readFileSync(project.path("threads", `${id}.md`), "utf8"), "## Report\n\nFlushed on shutdown.\n");
  assert.equal(readFileSync(project.path("library", "Work", id, "flushed.txt"), "utf8"), "flushed-before-exit\n");
  assert.equal(resolved.cleanup?.scratch?.gone, true);
  assert.match(resolved.cleanup?.blocked ?? "", /worktree identity could not be verified/);
  assert.equal(existsSync(started.cwd), true);

  // D3: assertAgentExited gate in cleanup() refuses scratch & worktree reclamation if .agent.lock is still held on an already-resolved thread.
  const lockedScratch = put(join(scratchDir(project, id), "still-running.bin"), "keep-while-locked");
  const holdReady = join(temp, "cleanup-hold-ready");
  const holdChild = spawn("/usr/bin/perl", ["-MFcntl=:flock", "-e",
    'open my $fh, "<", $ARGV[0] or die $!; flock($fh, LOCK_EX) or die $!; open my $r, ">", $ARGV[1] or die $!; close $r; sleep 30;',
    lockFile, holdReady]);
  const holdStopped = once(holdChild, "exit");
  context.after(() => holdChild.kill("SIGKILL"));
  await eventually(() => existsSync(holdReady));

  const blockedCleanup = json<CleanupOutcome>(["thread", "cleanup", "alpha", id]);
  assert.match(blockedCleanup.blocked ?? "", /Agent may still be running/);
  assert.match(blockedCleanup.scratch?.blocked ?? "", /Agent may still be running/);
  assert.equal(readFileSync(lockedScratch, "utf8"), "keep-while-locked");
  assert.equal(existsSync(started.cwd), true);

  holdChild.kill("SIGKILL");
  await holdStopped;
  const afterExitCleanup = json<CleanupOutcome>(["thread", "cleanup", "alpha", id]);
  assert.equal(afterExitCleanup.scratch?.gone, true);
  assert.match(afterExitCleanup.blocked ?? "", /worktree identity could not be verified/);
  assert.equal(existsSync(started.cwd), true);
});

test("Probe E: non-resolving paths (sync, progress, restart/prepare, ticker) still reject an orphaned worktree", async (context) => {
  const { project, tp, fail, started } = await startedWorktreeThread(context);
  const id = started.id;
  put(join(started.thread_dir, "report.md"), "## Report\n\nDraft.\n");
  rmSync(started.working_copy!.identity!.git_dir, { recursive: true, force: true });

  // 1. Normal sync (resolving = false) rejects.
  assert.throws(() => threads.sync(project, threads.load(project, id)), /worktree identity could not be verified/);

  // 2. tp report (threads.progress) rejects.
  assert.match(fail(["report", "--thread", `alpha/${id}`, "--percent", "50", "--activity", "Halfway"]).stderr,
    /worktree identity could not be verified/);

  // 3. ticker tick on an open thread records sync_error and leaves the thread open.
  tp(["ticker", "tick", "alpha"]);
  const afterTick = threads.load(project, id);
  assert.equal(afterTick.status, "open");
  assert.match(afterTick.sync_error ?? "", /worktree identity could not be verified/);

  // 4. tp thread restart --fresh (reopenLaunch -> prepare -> verify) rejects.
  assert.match(fail(["thread", "restart", "alpha", id, "--fresh"]).stderr,
    /worktree identity could not be verified/);
});
