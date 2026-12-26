// scripts/migrate-v1.ts: a v1 project directory becomes a v2 project, and the source stays as it was.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkGovernance } from "../src/core/doctor.ts";
import { readJson, sha256, writeJson } from "../src/core/lib.ts";
import { Project } from "../src/core/project.ts";
import * as threads from "../src/core/thread.ts";
import { board } from "../src/frontends/snapshot.ts";
import { mapPath, rewriteText, splitProjectFile } from "../scripts/migrate-v1.ts";

const script = fileURLToPath(new URL("../scripts/migrate-v1.ts", import.meta.url));
const places = { source: "/old/projects/demo", target: "/new/demo" };

test("v1 paths map to the v2 layout", () => {
  for (const [from, to] of [
    ["PROJECT.md", "INSTRUCTIONS.md"], ["TASKS.md", "TASKS.md"], ["MEMORY.md", "memory/MEMORY.md"],
    ["agent/records/TASKS.md", "TASKS.md"], ["agent/records/MEMORY.md", "memory/MEMORY.md"], ["agent/records/memory/rules.md", "memory/rules.md"],
    ["agent/records/queue.md", "memory/records/queue.md"], ["agent/threads/t-0001/report.md", "threads/t-0001/report.md"],
    ["agent/scratch/threads/t-0001/x", ".state/scratch/t-0001/x"], ["agent/scratch/coordinator/x", ".state/scratch/coordinator/x"],
    ["library/Work/t-0001/a/b.txt", "threads/t-0001/library/a/b.txt"], ["library/t-0001/b.txt", "threads/t-0001/library/b.txt"],
    ["scripts/run.sh", "scripts/run.sh"], ["telemetry/x.jsonl", null], ["../outside", null],
  ] as const) assert.equal(mapPath(from), to, from);
});

test("documents follow the new layout; other links and prose stay", () => {
  const rewrite = (text: string) => rewriteText(text, "agent/records/memory/rules.md", "memory/rules.md", places);
  for (const [from, to] of [
    ["[r](../../threads/t-0001/report.md#next)", "[r](../threads/t-0001/report.md#next)"],
    ["[s](../../../scratch/briefs/a.md) [t](../TASKS.md) [n](facts.md)", "[s](../scratch/briefs/a.md) [t](../TASKS.md) [n](facts.md)"],
    ["[web](https://example.invalid/agent/records/) [abs](/etc/hosts)", "[web](https://example.invalid/agent/records/) [abs](/etc/hosts)"],
    ["读 `/old/projects/demo/agent/records/memory/rules.md`。", "读 `/new/demo/memory/rules.md`。"],
    ["tp --root '/old/projects' board demo; /old/projects/demo-two/x", "tp --root '/new' board demo; /old/projects/demo-two/x"],
    ["见 agent/threads/t-0002/brief.md，或 PROJECT.md", "见 threads/t-0002/brief.md，或 INSTRUCTIONS.md"],
    ['cat "$PROJ/agent/records/TASKS.md" src/agent/records/x', 'cat "$PROJ/TASKS.md" src/agent/records/x'],
  ]) assert.equal(rewrite(from), to);
});

test("PROJECT.md splits into settings and instructions and names what it drops", () => {
  const { settings, instructions, dropped } = splitProjectFile(`+++
name = "Demo"
thread_profile = "claude"
governance_tasks_bytes = 99
sandbox_mode = true

[[repos]]
id = "app"
path = "/src/app"
binding = "gateway"

[[resources]]
id = "one"
+++

# Rules
`);
  assert.deepEqual([settings.name, settings.thread_profile, settings.tasks_max_bytes], ["Demo", "claude", 99]);
  assert.deepEqual(JSON.parse(JSON.stringify(settings.repos)), [{ id: "app", path: "/src/app" }]);
  assert.equal(instructions, "# Rules\n");
  assert.deepEqual(dropped, ["sandbox_mode = true", "[[repos]] /src/app · binding", "[[resources]] × 1"]);
});

const digests = (dir: string) => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).map((path) => [path, sha256(readFileSync(path))]));

test("a v1 project migrates with verified copies, readable records and an untouched source", (context) => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "tp-migrate-")));
  context.after(() => rmSync(temp, { recursive: true, force: true }));
  const v1 = join(temp, "v1"), source = join(v1, "demo"), root = join(temp, "v2");
  const put = (path: string, text: string) => { mkdirSync(dirname(join(source, path)), { recursive: true }); writeFileSync(join(source, path), text); };
  put("PROJECT.md", '+++\nname = "Demo"\nthread_profile = "worker"\nretired = true\n+++\n\n先读 [规则](agent/records/memory/rules.md)。\n');
  put("agent/records/TASKS.md", "# Tasks\n\n- [ ] Check · t-0002\n");
  put("agent/records/MEMORY.md", "[规则](memory/rules.md) [证据](../scratch/coordinator/proof.md)\n");
  put("agent/records/memory/rules.md", "[报告](../../threads/t-0001/report.md)\n");
  put("agent/records/queue.md", "Queue\n");
  put("agent/scratch/coordinator/proof.md", "Proof\n");
  put("agent/scratch/coordinator/unused.md", "Unused\n");
  put("agent/threads/t-0001/report.md", "See agent/threads/t-0001.\n");
  put("agent/threads/t-0001/library/same.txt", "same");
  put("agent/threads/t-0001/library/changed.txt", "new");
  put("agent/threads/t-0002/report.md", "Working\n");
  put("library/Work/t-0001/same.txt", "same");
  put("library/Work/t-0001/changed.txt", "old");
  put("library/Work/t-0001/only.txt", "archived");
  put("scripts/run.sh", 'cat "$P/agent/records/TASKS.md"\n');
  put("scratch/note.txt", "note");
  put("telemetry/x.jsonl", "{}");
  chmodSync(join(source, "scripts/run.sh"), 0o755);
  symlinkSync("Work/t-0001", join(source, "library/t-0001"));
  symlinkSync("../agent/records/memory/rules.md", join(source, "scratch/rules.md"));
  mkdirSync(join(source, "uploads/nested"), { recursive: true });
  symlinkSync("../../agent/records/memory/rules.md", join(source, "uploads/nested/rules.md"));
  symlinkSync("only.txt", join(source, "agent/threads/t-0001/library/linked.txt"));
  put("library/Work/t-0001/linked.txt", "archived");
  symlinkSync("../agent/scratch/coordinator/unused.md", join(source, "scratch/dangling.md"));
  put(".state/project.json", JSON.stringify({ owner: "tern-projects", schemaVersion: 2, status: "active", created: "2026-01-01T00:00:00.000Z" }));
  put(".state/runs/run-2/runtime.json", '{"session":"s"}');
  put(".state/runs/run-1/runtime.json", "{}");
  const thread = (id: string, status: string, launch: string, cwd: string) => put(`threads/${id}.json`, JSON.stringify({
    id, title: id, status, kind: "tab", profile: "worker", cwd, directory: "1:2:3", thread_dir: join(source, "agent/threads", id), sandbox: true, launch: { id: launch } }));
  thread("t-0001", "resolved", "run-1", "/elsewhere/tree");
  thread("t-0002", "open", "run-2", join(source, "agent/scratch/threads/t-0002"));
  put("threads/t-0001.md", "See agent/threads/t-0001.\n");
  writeJson(join(v1, "config.json"), { profiles: { worker: { provider: "claude" } }, defaults: { frontend: "gone" }, frontends: { cli: { adapter: "cli" }, gone: { adapter: "retired" } } });

  const before = digests(v1);
  const run = () => spawnSync(process.execPath, [script, source, "--root", root], { encoding: "utf8" });
  const done = run();
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /retired = true/);
  assert.deepEqual(digests(v1), before);

  const project = Project.open(root, "demo"), text = (path: string) => readFileSync(project.path(path), "utf8");
  assert.equal(project.status, "archived");
  assert.equal(text("INSTRUCTIONS.md"), "先读 [规则](memory/rules.md)。\n");
  assert.equal(text("memory/MEMORY.md"), "[规则](rules.md) [证据](../.state/scratch/coordinator/proof.md)\n");
  assert.equal(text(".state/scratch/coordinator/proof.md"), "Proof\n");
  assert.equal(existsSync(project.path(".state/scratch/coordinator/unused.md")), false);
  assert.equal(text("memory/rules.md"), "[报告](../threads/t-0001/report.md)\n");
  assert.equal(readlinkSync(project.path("scratch/rules.md")), "../memory/rules.md");
  assert.equal(text("scripts/run.sh"), 'cat "$P/TASKS.md"\n');
  assert.equal(statSync(project.path("scripts/run.sh")).mode & 0o777, 0o755);
  // Reports are evidence with recorded hashes: they keep their bytes.
  assert.equal(text("threads/t-0001/report.md"), "See agent/threads/t-0001.\n");
  assert.deepEqual(["same.txt", "changed.txt", "changed.txt.v1-archive", "only.txt"].map((name) => text(`threads/t-0001/library/${name}`)), ["same", "new", "old", "archived"]);
  const [closed, open] = threads.list(project);
  assert.deepEqual([closed.launch, closed.thread_dir, Object.hasOwn(closed, "sandbox")], [null, project.path("threads", "t-0001"), false]);
  assert.deepEqual([open.launch?.id, open.cwd, open.directory], ["run-2", project.path(".state", "scratch", "t-0002"), ""]);
  assert.equal(existsSync(project.path(".state/runs/run-2/runtime.json")), true);
  assert.equal(existsSync(project.path(".state/runs/run-1")), false);
  assert.deepEqual(readJson(join(root, "config.json")), { profiles: { worker: { provider: "claude" } }, defaults: {}, frontends: { cli: { adapter: "cli" } } });
  assert.deepEqual(checkGovernance(project), []);
  assert.equal(board(project).threads.length, 2);
  const report = text("migration-report.md");
  for (const part of ["不一致 0 个", "retired = true", "`telemetry`", "t-0002 · open"]) assert.ok(report.includes(part), part);

  // Links in a directory with no files of its own, and one the walk meets before the file it names.
  assert.equal(readlinkSync(project.path("uploads/nested/rules.md")), "../../memory/rules.md");
  assert.equal(text("uploads/nested/rules.md"), text("memory/rules.md"));
  assert.equal(text("threads/t-0001/library/linked.txt"), "archived");
  assert.equal(lstatSync(project.path("threads/t-0001/library/linked.txt")).isFile(), true);
  assert.match(report, /agent\/threads\/t-0001\/library\/linked\.txt` · .*同名文件/);
  assert.equal(readlinkSync(project.path("scratch/dangling.md")), "../.state/scratch/coordinator/unused.md");

  const again = run();
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already exists/);
});

test("a v1 project that keeps its records in its own directory migrates them too", (context) => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "tp-migrate-")));
  context.after(() => rmSync(temp, { recursive: true, force: true }));
  const source = join(temp, "v1", "demo"), root = join(temp, "v2");
  mkdirSync(join(source, "memory"), { recursive: true });
  for (const [path, text] of Object.entries({
    "PROJECT.md": '+++\nname = "Demo"\n+++\n\n# Rules\n', "TASKS.md": "# Tasks\n\n见 [规则](memory/rules.md)\n",
    "MEMORY.md": "[规则](memory/rules.md)\n", "queue.md": "Queue\n", "memory/rules.md": "[任务](../TASKS.md)\n",
  })) writeFileSync(join(source, path), text);
  const done = spawnSync(process.execPath, [script, source, "--root", root], { encoding: "utf8" });
  assert.equal(done.status, 0, done.stderr);
  const project = Project.open(root, "demo"), text = (path: string) => readFileSync(project.path(path), "utf8");
  assert.deepEqual(["TASKS.md", "memory/MEMORY.md", "memory/rules.md", "memory/records/queue.md"].map(text),
    ["# Tasks\n\n见 [规则](memory/rules.md)\n", "[规则](rules.md)\n", "[任务](../TASKS.md)\n", "Queue\n"]);
  assert.deepEqual(checkGovernance(project), []);
  assert.equal(board(project).threads.length, 0);

  // Nothing but PROJECT.md is required.
  const bare = join(temp, "v1", "bare");
  mkdirSync(bare);
  writeFileSync(join(bare, "PROJECT.md"), '+++\nname = "Bare"\n+++\n');
  assert.equal(spawnSync(process.execPath, [script, bare, "--root", root]).status, 0);
});
