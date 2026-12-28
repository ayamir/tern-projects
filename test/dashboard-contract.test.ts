import assert from "node:assert/strict";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { board } from "../src/frontends/presentation.ts";
import { SNAPSHOT_VERSION } from "../src/frontends/snapshot.ts";
import { quote, writeJson } from "../src/core/lib.ts";
import { fixture, eventually, startArgs } from "./fixtures/runs.ts";
import { snapshot as dashboard, type DashboardProject } from "../src/frontends/dashboard.ts";
import type { ThreadRecord } from "../src/core/types.ts";

test("dashboard v1 dates each thread by its progress, state, report and creation times, not by record writes", async (context) => {
  const run = fixture(context), slug = "updated-contract";
  run.tp(["init", slug]);
  const at = (hour: number) => `2026-12-20T0${hour}:00:00.000Z`;
  const row = (id: string, times: object) => ({ id, title: id, status: "open", group: "working", live: { state: "idle" }, ...times });
  const progress = (hour: number) => ({ progress: { percent: 1, activity: "x", at: at(hour) } });
  const rows = [
    row("t-0001", { created: at(1), updated: at(2), last_state_change: at(3), last_report_change: at(4), ...progress(5) }),
    row("t-0002", { created: at(1), updated: at(2), last_state_change: at(3), last_report_change: at(6), ...progress(5) }),
    row("t-0003", { created: at(1), updated: at(2), last_state_change: at(7) }),
    // Every save bumps `updated`, ticker bookkeeping included, so on its own it moves nothing.
    row("t-0004", { created: at(1), updated: at(8) }),
    row("t-0005", { created: at(9) }),
    row("t-0006", { updated: "", last_state_change: "not a time" }),
  ];
  const { project } = await dashboard(run.root, slug, async (current) => ({ ...await board(current), threads: rows as never }));
  assert.deepEqual(project!.threads.map(({ updated }) => updated), [at(5), at(6), at(7), at(1), at(9), undefined]);
});

test("board, context, thread show, attach and dashboard keep their CLI JSON paths", async (context) => {
  const s = fixture(context), slug = "billing", repo = s.repo("billing");
  s.tp(["init", slug, "--repo", repo]);
  const thread = s.json<ThreadRecord>([...startArgs(slug, repo, "contract"), "--role", "reviewer"], { input: "Fixture task." });
  const show = () => s.json(["thread", "show", slug, thread.id, "--frontend", "cli"]);
  await eventually(() => show().live.state === "idle");
  s.tp(["thread", "prompt", slug, thread.id, "--text", "ask structured"]);
  const pending = await eventually(() => show().live.interactions?.[0]);
  const board = s.json(["board", slug, "--frontend", "cli"]);
  const full = s.json(["context", slug, "--frontend", "cli"]);
  for (const payload of [board, full]) {
    for (const field of ["snapshotVersion", "settings", "status", "slug", "coordinator", "threads", "inbox", "activity", "profiles", "paths", "tasks", "memory", "routines", "instructions", "command"]) {
      assert.ok(Object.hasOwn(payload, field), field);
    }
    assert.equal(payload.snapshotVersion, SNAPSHOT_VERSION);
    assert.equal(payload.threads[0].live.interactions[0].id, pending.id);
  }
  const attached = s.json(["thread", "attach", slug, thread.id, "--frontend", "cli"]);
  assert.equal(attached.thread.live.interactions[0].id, pending.id);
  assert.equal(attached.report, show().report);
  const projected = s.json<{ project: DashboardProject }>(["dashboard", slug]);
  assert.equal(projected.project.threads[0].interactions[0].id, pending.id);
  assert.equal(projected.project.threads[0].role, "reviewer");
  const index = s.json<{ projects: DashboardProject[]; snapshotVersion: number; updated: string }>(["dashboard"]);
  assert.deepEqual(index.projects, [projected.project]);
  assert.equal(index.snapshotVersion, SNAPSHOT_VERSION);
  assert.equal(typeof index.updated, "string");
});

test("dashboard v1 projects the ordered pending gates and project WIP limit", (context) => {
  const run = fixture(context), slug = "gate-contract";
  run.tp(["init", slug]);
  const show = () => run.json<{ project: DashboardProject }>(["dashboard", slug]).project;
  const empty = show();
  assert.deepEqual(empty.pendingGates, []);
  assert.equal(empty.wipLimit, 3);
  const add = (title: string) => run.json(["gate", "add", slug, "--kind", "dispatch", "--title", title, "--summary", "本轮工作范围。"]);
  const first = add("核对工作项"), next = add("确认派工"), last = add("安排验收");
  run.tp(["gate", "resolve", slug, next.id, "--action", "defer"]);
  run.tp(["set", slug, "max_pending_gates", "1"]);
  const project = show();
  assert.deepEqual(project.pendingGates, [first, last]);
  assert.equal(project.wipLimit, 1);
  assert.deepEqual(run.json<{ projects: DashboardProject[] }>(["dashboard"]).projects, [project]);
});

test("dashboard v1 keeps dispatcher status optional and preserves it", async (context) => {
  const run = fixture(context), slug = "dispatcher-contract";
  run.tp(["init", slug]);
  const snapshot = () => run.json<{ project: DashboardProject }>(["dashboard", slug]);
  assert.equal(snapshot().project.dispatcher, undefined);
  run.tp(["dispatcher", "start", slug]);
  await eventually(() => run.json(["dispatcher", "status", slug]).state === "idle");
  const raw = snapshot();
  const expected = { enabled: true, profile: "codex", state: "idle" };
  assert.deepEqual(raw.project.dispatcher, expected);
  assert.equal(raw.project.coordinator?.state, "unstarted");
  run.tp(["dispatcher", "stop", slug]);
  assert.deepEqual(snapshot().project.dispatcher, { enabled: false, profile: "codex", state: "exited" });
});

test("dashboard v1 carries optional claims and structured Gate data", (context) => {
  const run = fixture(context), slug = "claims-contract", repo = run.repo("source");
  run.tp(["init", slug, "--repo", repo]);
  const snapshot = () => run.json<{ project: DashboardProject }>(["dashboard", slug]);
  assert.equal(snapshot().project.claims, undefined);
  const claim = run.json(["claim", slug, "--repo", "source", "--branch", "manual/test", "--note", "手工验收"]);
  const gate = run.json(["gate", "add", slug, "--kind", "merge", "--title", "合并交接", "--behavior", "新增交接命令",
    "--architecture", "复用收件箱", "--risks", "无"]);
  const { project } = snapshot();
  assert.deepEqual(project.claims, [claim]);
  assert.deepEqual(project.pendingGates, [{ ...gate, summaryDerived: true }]);
  run.tp(["unclaim", slug, claim.id]);
  assert.equal(snapshot().project.claims, undefined);
});

test("dashboard probes a shared canonical endpoint once and keeps project-specific Tern overrides", (context) => {
  const s = fixture(context), log = join(s.temp, "tern-calls.txt");
  const shared = join(s.temp, "shared.sock"), alias = join(s.temp, "alias.sock"), dedicated = join(s.temp, "dedicated.sock");
  writeFileSync(shared, "");
  symlinkSync(shared, alias);
  writeFileSync(join(s.tools, "tern"), `#!/bin/sh
printf '%s:%s\\n' "$1" "$TERN_DAEMON_SOCKET" >> ${quote(log)}
case "$1" in
  --version) printf '%s\\n' 'tern 0.9.54 (fixture)';;
  inspect) printf '%s\\n' '{"panes":[],"sessions":[]}';;
  *) exit 1;;
esac
`, { mode: 0o755 });
  for (const slug of ["alpha", "beta", "gamma", "delta"]) s.tp(["init", slug]);
  s.tp(["frontend", "add", "tern", "--adapter", "tern", "--update", "--settings", JSON.stringify({ socket: shared })]);
  writeJson(join(s.root, "gamma", ".state", "tern.json"), { socket: alias });
  writeJson(join(s.root, "delta", ".state", "tern.json"), { socket: dedicated });

  writeFileSync(log, "");
  const { projects } = s.json<{ projects: DashboardProject[] }>(["dashboard"]);
  const statuses = new Map(projects.map(({ slug, frontends }) => [slug, frontends.find(({ id }) => id === "tern")!]));
  assert.deepEqual(statuses.get("alpha"), statuses.get("beta"));
  assert.deepEqual(statuses.get("alpha"), statuses.get("gamma"));
  assert.notEqual(statuses.get("alpha")?.endpointKey, statuses.get("delta")?.endpointKey);
  assert.ok([...statuses.values()].every(({ available }) => available));
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["--version:", `inspect:${shared}`, "--version:", `inspect:${dedicated}`]);
  s.tp(["dashboard", "beta", "--json"]);
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").slice(-2), ["--version:", `inspect:${shared}`]);
});

test("help documents the public frontend commands and README always gives board a project slug", (context) => {
  const s = fixture(context);
  const help = s.tp(["help"]);
  for (const command of [
    "tp skill", "tp list [--all] [--json]", "tp dashboard install [<slug>] [--frontend ID]",
    "tp view list <slug> [<id>|coordinator] [--frontend ID] [--launch-id ID] [--json]",
    "tp view close <slug> <id|coordinator> [--frontend ID] [--launch-id ID] [--json]",
    "tp coordinator attach <slug> [--frontend ID] [--launch-id ID] [--json]",
    "tp coordinator restart <slug> [--profile NAME] [--fresh] [--frontend ID] [--json]",
    "tp set <slug> frontend ID|default",
    "tp gc <slug> [--dry-run] [--ignore-keep] [--json]",
    "tp thread restart <slug> <id> [--profile NAME] [--role worker|reviewer|researcher|triager] [--fresh] [--quiet | --no-quiet] [--revoke] [--frontend ID] [--json]",
    "tp gate list <slug> [--all] [--json]",
    "tp thread prompt <slug> <id> (--text TEXT | --text-file FILE) [--launch-id ID] [--request-id ID] [--json]",
    "tp routine approve <slug> <name>",
  ]) assert.ok(help.split("\n").includes(command), command);
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.doesNotMatch(readme, /\btp[ \t]+board[ \t]*(?=--|[`。；，]|$)/m);
});
