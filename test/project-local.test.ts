import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { ProjectSettings } from "../src/core/settings.ts";
import type { ThreadRecord } from "../src/core/types.ts";
import { fixture } from "./fixtures/runs.ts";

const slug = "demo";
const git = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

test("local settings override individual keys and the entire repo list without writing them back to shared settings", t => {
  const s = fixture(t), sharedRepo = s.repo("shared"), localRepo = s.repo("local"), movedRepo = s.repo("moved");
  s.tp(["init", slug]);
  s.tp(["frontend", "add", "desk", "--adapter", "cli"]);
  const sharedFile = join(s.root, slug, "project.toml"), localFile = join(s.root, slug, "project.local.toml");
  const shared = `schema_version = 2
name = "Team"
goal = "Ship"
frontend = "cli"
worktree_root = "/shared/trees"

[profiles]
coordinator = "codex"
default_thread = "codex"

[workflow]
max_parallel_threads = 4
nudge = true

[[repos]]
id = "shared"
path = ${JSON.stringify(sharedRepo)}
default_branch = "main"
`;
  const local = `frontend = "desk"
worktree_root = ${JSON.stringify(join(s.temp, "trees"))}

[profiles]
default_thread = "claude"
allowed_threads = ["claude"]

[workflow]
nudge = false
branch_owner = "alice_7"

[notify]
command = ["echo", "fixture"]

[[repos]]
id = "app"
path = ${JSON.stringify(localRepo)}
default_branch = "local-base"
`;
  writeFileSync(sharedFile, shared);
  const context = () => s.json<{ settings: ProjectSettings }>(["context", slug]).settings;
  assert.deepEqual(context().repos, [{ id: "shared", path: sharedRepo, default_branch: "main" }]);
  writeFileSync(localFile, local);
  const settings = context();
  assert.deepEqual(settings.repos, [{ id: "app", path: localRepo, default_branch: "local-base" }]);
  assert.equal(settings.name, "Team");
  assert.equal(settings.frontend, "desk");
  assert.equal(settings.worktree_root, join(s.temp, "trees"));
  assert.equal(settings.coordinator_profile, "codex");
  assert.equal(settings.thread_profile, "claude");
  assert.deepEqual(settings.thread_profiles, ["claude"]);
  assert.equal(settings.max_parallel_threads, 4);
  assert.equal(settings.nudge, false);
  assert.equal(settings.branch_owner, "alice_7");
  assert.deepEqual(settings.notify_command, ["echo", "fixture"]);
  assert.deepEqual(s.json(["dashboard", slug]).project.repos, settings.repos);
  const brief = s.tp(["context", slug, "--brief"]);
  assert.ok(brief.includes(localRepo) && !brief.includes(sharedRepo), brief);

  assert.equal(s.json<ProjectSettings>(["set", slug, "branch_owner", "bob-5"]).branch_owner, "bob-5");
  assert.equal(readFileSync(localFile, "utf8"), local.replace("alice_7", "bob-5"));
  assert.deepEqual(s.json<ProjectSettings>(["set", slug, "repos.replace", localRepo, movedRepo]).repos,
    [{ id: "app", path: movedRepo, default_branch: "local-base" }]);
  assert.deepEqual(s.json<ProjectSettings>(["set", slug, "repos.remove", movedRepo]).repos, []);
  assert.match(readFileSync(localFile, "utf8"), /^repos = \[\]$/m);
  assert.deepEqual(s.json<ProjectSettings>(["set", slug, "repos.add", localRepo]).repos, [{ path: localRepo }]);
  assert.equal(readFileSync(sharedFile, "utf8"), shared);
  const localAfter = readFileSync(localFile, "utf8");
  s.tp(["set", slug, "goal", "Release"]);
  assert.equal(readFileSync(localFile, "utf8"), localAfter);
  assert.equal(readFileSync(sharedFile, "utf8"), shared.replace('goal = "Ship"', 'goal = "Release"'));
});

test("tp set branch_owner creates a local override without changing shared settings", t => {
  const s = fixture(t);
  s.tp(["init", slug]);
  const sharedFile = join(s.root, slug, "project.toml"), localFile = join(s.root, slug, "project.local.toml");
  const shared = readFileSync(sharedFile, "utf8");
  assert.match(s.fail(["set", slug, "branch_owner", "Alice"]).stderr, /invalid project setting branch_owner/);
  assert.equal(existsSync(localFile), false);
  assert.equal(s.json<ProjectSettings>(["set", slug, "branch_owner", "alice_7"]).branch_owner, "alice_7");
  assert.equal(readFileSync(sharedFile, "utf8"), shared);
  assert.equal(readFileSync(localFile, "utf8"), '[workflow]\nbranch_owner = "alice_7"\n');
});

test("repos can live entirely in project.local.toml and branch owners apply to titled and Chinese-only worktrees", t => {
  const s = fixture(t), repo = s.repo("source"), worktreeRoot = join(s.temp, "trees");
  mkdirSync(worktreeRoot);
  git(repo, "branch", "worktree-base");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "advance main");
  s.tp(["init", slug]);
  const sharedFile = join(s.root, slug, "project.toml"), localFile = join(s.root, slug, "project.local.toml");
  const shared = readFileSync(sharedFile, "utf8").replace("[workflow]\n", '[workflow]\nbranch_owner = "shared-team"\n');
  writeFileSync(sharedFile, shared);
  assert.doesNotMatch(shared, /\[\[repos\]\]/);
  const local = `worktree_root = ${JSON.stringify(worktreeRoot)}

[workflow]
nudge = false # local choice

[[repos]]
path = ${JSON.stringify(repo)}
default_branch = "worktree-base"
`;
  writeFileSync(localFile, local);
  const owner = (value: string) => s.json<ProjectSettings>(["set", slug, "branch_owner", value]).branch_owner;
  assert.equal(s.json<{ settings: ProjectSettings }>(["context", slug]).settings.branch_owner, "shared-team");
  assert.equal(owner("alice_7"), "alice_7");
  assert.equal(readFileSync(localFile, "utf8"), local.replace("# local choice\n", '# local choice\nbranch_owner = "alice_7"\n'));
  assert.equal(readFileSync(sharedFile, "utf8"), shared);
  const start = (title: string) => s.json<ThreadRecord>(["thread", "start", slug, "--repo", repo, "--title", title, "--task-file", "-"], { input: "task" });
  for (const [title, expected] of [["中文标题", "tp-alice_7-demo-t-0001"], ["Write Docs", "tp-alice_7-demo-t-0002-write-docs"]]) {
    const thread = start(title);
    assert.equal(thread.branch, expected);
    assert.equal(git(thread.cwd, "branch", "--show-current"), expected);
    assert.equal(dirname(thread.cwd), worktreeRoot);
    assert.equal(thread.base, git(repo, "rev-parse", "worktree-base"));
    const resolved = s.json<ThreadRecord>(["thread", "resolve", slug, thread.id]);
    assert.equal(resolved.cleanup?.gone, true);
    assert.equal(existsSync(thread.cwd), false);
    assert.equal(git(repo, "branch", "--list", expected), expected);
  }
  writeFileSync(localFile, local);
  assert.equal(owner(""), "");
  assert.equal(readFileSync(localFile, "utf8"), local.replace("# local choice\n", '# local choice\nbranch_owner = ""\n'));
  assert.equal(start("No Owner").branch, "tp-demo-t-0003-no-owner");
  assert.equal(readFileSync(sharedFile, "utf8"), shared);
});

test("tp doctor and config reads report invalid local settings with their filename", t => {
  const s = fixture(t);
  writeFileSync(join(s.tools, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  s.tp(["init", slug]);
  const localFile = join(s.root, slug, "project.local.toml");
  for (const [toml, detail] of [
    ["[workflow\n", /invalid setting on line 1/],
    ['[workflow]\nbranch_owner = "Alice"\n', /workflow\.branch_owner/],
    ['[workflow]\nbranch_owenr = "alice"\n', /workflow\.branch_owenr/],
  ] as const) {
    writeFileSync(localFile, toml);
    const doctor = s.fail(["doctor", slug]);
    assert.match(doctor.stdout, /B1 · 无法读取项目配置 · project\.local\.toml · /);
    assert.match(doctor.stdout, detail);
    assert.match(s.fail(["context", slug, "--brief"]).stderr, /project\.local\.toml/);
  }
  writeFileSync(localFile, '[[repos]]\npath = "./missing-repository"\n');
  assert.match(s.tp(["doctor", slug]), /B1 · 登记的仓库目录不存在 · project\.local\.toml/);
  writeFileSync(localFile, '# Local settings\n');
  assert.match(s.tp(["doctor", slug]), /治理告警 · 0 条/);
});
