// tp init, the project.toml settings that act at launch, and the notification command.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { checkGovernance } from "../src/core/doctor.ts";
import { defaultRoot } from "../src/core/config.ts";
import { readJson } from "../src/core/lib.ts";
import { Project, set } from "../src/core/project.ts";
import type { ThreadRecord } from "../src/core/types.ts";
import { notify, type Notification } from "../src/runtime/notify.ts";
import { fixture } from "./fixtures/runs.ts";

test("the root is --root, then TP_ROOT, then ~/tp-projects", (context) => {
  const s = fixture(context), saved = process.env.TP_ROOT;
  context.after(() => { if (saved === undefined) delete process.env.TP_ROOT; else process.env.TP_ROOT = saved; });
  delete process.env.TP_ROOT;
  assert.equal(defaultRoot(), join(homedir(), "tp-projects"));
  process.env.TP_ROOT = "/elsewhere";
  assert.equal(defaultRoot(), "/elsewhere");
  s.tp(["init", "demo"], { env: { TP_ROOT: "/elsewhere" } });
  assert.ok(existsSync(join(s.root, "demo", "project.toml")));
});

test("tp init scaffolds a project that passes doctor and is ready to use", (context) => {
  const s = fixture(context), repo = s.repo("app");
  assert.equal(s.tp(["init", "demo-app", "--goal", "Ship it", "--repo", repo]), join(s.root, "demo-app"));
  assert.deepEqual(readJson(join(s.root, "config.json")), {
    profiles: {}, defaults: { frontend: "cli", modes: { claude: "bypassPermissions", codex: "agent-full-access", antigravity: "full-access" } },
  });
  const project = Project.open(s.root, "demo-app");
  assert.deepEqual(readdirSync(project.dir).sort(), [".state", "AGENTS.md", "INSTRUCTIONS.md", "TASKS.md", "activity", "gates", "inbox", "memory", "project.toml", "routines", "scripts", "threads", "uploads"]);
  const { settings, instructions } = project.read();
  assert.deepEqual([settings.name, settings.goal, settings.repos[0].path], ["Demo App", "Ship it", repo]);
  assert.match(instructions, /^# 项目规则/);
  assert.deepEqual(checkGovernance(project), []);

  // A second project leaves the root's config.json alone.
  writeFileSync(join(s.root, "config.json"), '{"profiles":{"mine":{"provider":"codex"}}}');
  s.tp(["init", "second"]);
  assert.equal(readFileSync(join(s.root, "config.json"), "utf8"), '{"profiles":{"mine":{"provider":"codex"}}}');
});

test("worktrees start from the repository's default branch, under worktree_root", (context) => {
  const s = fixture(context), repo = s.repo("app"), trees = join(s.temp, "trees");
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", repo, "-c", "user.name=F", "-c", "user.email=f@example.invalid", ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const main = git("rev-parse", "HEAD"), branch = git("symbolic-ref", "--short", "HEAD");
  git("switch", "-qc", "side");
  git("commit", "-q", "--allow-empty", "-m", "side");
  s.tp(["init", "demo", "--repo", repo]);
  mkdirSync(trees);
  s.tp(["set", "demo", "worktree_root", trees]);
  const file = join(s.root, "demo", "project.toml");
  const start = (title: string, ...extra: string[]) => s.json<ThreadRecord>(["thread", "start", "demo", "--title", title, "--task-file", "-", "--repo", repo, "--frontend", "cli", ...extra], { input: title });
  assert.equal(start("Head").base, git("rev-parse", "side"));
  writeFileSync(file, readFileSync(file, "utf8").replace(`path = "${repo}"`, `path = "${repo}"\ndefault_branch = "${branch}"`));
  const thread = start("Default");
  assert.deepEqual([thread.base, dirname(thread.cwd)], [main, trees]);
  assert.equal(start("Explicit", "--base", "side").base, git("rev-parse", "side"));
});

test("the notify command gets each new gate and alert once, and retries a failure later", (context) => {
  const s = fixture(context);
  s.tp(["init", "demo"]);
  const project = Project.open(s.root, "demo"), file = project.path("project.toml"), out = project.path("scripts", "out.jsonl");
  const sent = (): Notification[] => existsSync(out) ? readFileSync(out, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  const gate = (title: string) => s.json<{ id: string }>(["gate", "add", "demo", "--kind", "decision", "--title", title, "--summary", "Choose"]);
  const first = gate("First");
  notify(project);
  assert.deepEqual(sent(), []);

  const original = readFileSync(file, "utf8");
  const command = (value: string[]) => writeFileSync(file, original.replace(/^# command = .*$/m, `command = ${JSON.stringify(value)}`));
  command(["sh", "-c", "cat >> scripts/out.jsonl"]);
  notify(project);
  notify(project);
  assert.deepEqual(sent().map(({ project, gates, alerts }) => [project, gates.map(({ id }) => id), alerts]), [["demo", [first.id], []]]);

  writeFileSync(project.path("TASKS.md"), "- [ ] Lost · t-9999\n");
  const second = gate("Second"), at = Date.now();
  command(["sh", "-c", "exit 3"]);
  assert.throws(() => notify(project, at), /notify command failed: exit 3/);
  command(["sh", "-c", "cat >> scripts/out.jsonl"]);
  notify(project, at + 60_000);
  assert.equal(sent().length, 1);
  notify(project, at + 301_000);
  assert.deepEqual([sent()[1].gates.map(({ id }) => id), sent()[1].alerts.map(({ rule, detail }) => [rule, detail])], [[second.id], [["B3", "t-9999"]]]);

  // A problem that was fixed and comes back is announced again.
  writeFileSync(project.path("TASKS.md"), "# Tasks\n");
  notify(project);
  writeFileSync(project.path("TASKS.md"), "- [ ] Lost · t-9999\n");
  notify(project);
  assert.equal(sent().length, 3);
  set(project, "mute", "true");
  gate("Third");
  notify(project);
  assert.equal(sent().length, 3);
});
