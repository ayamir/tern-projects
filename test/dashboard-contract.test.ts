import assert from "node:assert/strict";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { dashboardLines, quotaLines } from "../herdr-plugin/index.ts";
import { board as paseoBoard, dashboard, quota } from "../paseo-plugin/shared/dashboard.ts";
import { SNAPSHOT_VERSION } from "../orchestrator/snapshot.ts";
import { quote, writeJson } from "../orchestrator/lib.ts";
import example from "./fixtures/dashboard/v1.json" with { type: "json" };
import { fixture, eventually, startArgs } from "./fixtures/runs.ts";
import type { DashboardProject } from "../orchestrator/dashboard.ts";
import type { ThreadRecord } from "../orchestrator/types.ts";

test("versioned dashboard examples retain the same data through Paseo RPC and Herdr presentation", () => {
  for (const exampleBoard of [example.coexisting, example.oneOffline]) {
    assert.equal(exampleBoard.snapshotVersion, SNAPSHOT_VERSION);
    assert.deepEqual(dashboard.parse(exampleBoard), exampleBoard);
    const boardResponse = { ...exampleBoard.project, localFrontend: "paseo" };
    assert.deepEqual(paseoBoard.parse(boardResponse), boardResponse);
    const printed = dashboardLines(exampleBoard).join("\n");
    assert.match(printed, /Billing · (active|paused)/);
    assert.match(printed, /t-0001 · Audit invoices · reviewer · waiting-on-you · blocked/);
    assert.match(printed, /t-0002 · Track tax rules · researcher · deferred/);
    assert.match(printed, /t-0003 · Draft the checklist · worker · resolved/);
    assert.match(printed, /Approval .*Read invoice records/);
    assert.match(printed, /Question .*Choose an output format/);
    assert.match(printed, /Review the rounding policy/);
    assert.match(printed, /Review is ready/);
    assert.match(printed, /paseo · terminal · terminal-3/);
    assert.match(printed, /paseo · native-chat · agent-4/);
    assert.match(printed, /herdr · terminal · pane-1/);
    if (exampleBoard.project.status === "paused") {
      assert.match(printed, /tern \(aaaaaaaaaaaaaaaa\) · tern inspect failed/);
      assert.equal(printed.match(/tern inspect failed/g)?.length, 2, "one view diagnostic and one frontend status");
      assert.match(printed, /Native ACP is gated/);
      assert.doesNotMatch(printed, /tern · native-chat · 21/);
    }
  }
  assert.equal(example.quota.snapshotVersion, SNAPSHOT_VERSION);
  assert.deepEqual(quota.parse(example.quota), example.quota);
  assert.match(quotaLines(example.quota).join("\n"), /5 hours · 64% left · resets .*[\s\S]*Weekly · Unlimited[\s\S]*claude · unavailable/);
  const future = { ...example.coexisting, snapshotVersion: SNAPSHOT_VERSION + 1 };
  assert.equal(dashboard.safeParse(future).success, false);
  assert.throws(() => dashboardLines(future), /Unsupported TP snapshot version/);
  const { snapshotVersion: _version, ...legacy } = example.coexisting;
  assert.deepEqual(dashboard.parse(legacy).project, example.coexisting.project);
  assert.deepEqual(dashboardLines(legacy), dashboardLines(example.coexisting));
});

test("board, context, thread show, attach and dashboard keep their CLI JSON paths", async (context) => {
  const s = fixture(context), slug = "billing", repo = s.repo("billing");
  s.tp(["new", slug, "--repo", repo]);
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
  const projected = dashboard.parse(s.json(["dashboard", slug]));
  assert.equal(projected.project.threads[0].interactions[0].id, pending.id);
  assert.equal(projected.project.threads[0].role, "reviewer");
  const index = s.json<{ projects: DashboardProject[]; snapshotVersion: number; updated: string }>(["dashboard"]);
  assert.deepEqual(index.projects, [projected.project]);
  assert.equal(index.snapshotVersion, SNAPSHOT_VERSION);
  assert.equal(typeof index.updated, "string");
});

test("dashboard v1 projects the ordered pending gates and project WIP limit through the shared contract", (context) => {
  const run = fixture(context), slug = "gate-contract";
  run.tp(["new", slug]);
  const show = () => dashboard.parse(run.json(["dashboard", slug])).project;
  const empty = show();
  assert.deepEqual(empty.pendingGates, []);
  assert.equal(empty.wipLimit, 3);
  const add = (title: string) => run.json(["gate", "add", slug, "--kind", "dispatch", "--title", title, "--summary", "本轮工作范围。"]);
  const first = add("核对工作项"), next = add("确认派工"), last = add("安排验收");
  run.tp(["gate", "resolve", slug, next.id, "--action", "defer"]);
  run.tp(["set", slug, "governance_max_pending_gates", "1"]);
  const project = show();
  assert.deepEqual(project.pendingGates, [first, last]);
  assert.equal(project.wipLimit, 1);
  assert.deepEqual(paseoBoard.parse({ ...project, localFrontend: "paseo" }).pendingGates, [first, last]);
  assert.deepEqual(run.json<{ projects: DashboardProject[] }>(["dashboard"]).projects, [project]);
});

test("dashboard v1 keeps dispatcher status optional and preserves it through the shared contract", async (context) => {
  const run = fixture(context), slug = "dispatcher-contract";
  run.tp(["new", slug]);
  const snapshot = () => run.json<{ project: DashboardProject }>(["dashboard", slug]);
  assert.equal(snapshot().project.dispatcher, undefined);
  run.tp(["dispatcher", "start", slug]);
  await eventually(() => run.json(["dispatcher", "status", slug]).state === "idle");
  const raw = snapshot();
  const expected = { enabled: true, profile: "codex", state: "idle" };
  assert.deepEqual(raw.project.dispatcher, expected);
  assert.deepEqual(dashboard.parse(raw).project.dispatcher, expected);
  assert.deepEqual(paseoBoard.parse({ ...raw.project, localFrontend: "paseo" }).dispatcher, expected);
  assert.equal(raw.project.coordinator?.state, "unstarted");
  run.tp(["dispatcher", "stop", slug]);
  assert.deepEqual(snapshot().project.dispatcher, { enabled: false, profile: "codex", state: "exited" });
});

test("dashboard v1 carries optional claims and structured Gate data through the shared contract", (context) => {
  const run = fixture(context), slug = "claims-contract", repo = run.repo("source");
  run.tp(["new", slug, "--repo", repo]);
  const snapshot = () => run.json<{ project: DashboardProject }>(["dashboard", slug]);
  assert.equal(dashboard.parse(snapshot()).project.claims, undefined);
  const claim = run.json(["claim", slug, "--repo", "source", "--branch", "manual/test", "--note", "手工验收"]);
  const gate = run.json(["gate", "add", slug, "--kind", "merge", "--title", "合并交接", "--behavior", "新增交接命令",
    "--architecture", "复用收件箱", "--risks", "无"]);
  const raw = snapshot();
  for (const parsed of [dashboard.parse(raw).project, paseoBoard.parse({ ...raw.project, localFrontend: "paseo" })]) {
    assert.deepEqual(parsed.claims, [claim]);
    assert.deepEqual(parsed.pendingGates, [{ ...gate, summaryDerived: true }]);
  }
  run.tp(["unclaim", slug, claim.id]);
  assert.equal(dashboard.parse(snapshot()).project.claims, undefined);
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
  for (const slug of ["alpha", "beta", "gamma", "delta"]) s.tp(["new", slug]);
  s.tp(["frontend", "add", "tern", "--adapter", "tern", "--update", "--settings", JSON.stringify({ socket: shared })]);
  writeJson(join(s.root, "gamma", ".state", "tern.json"), { socket: alias });
  writeJson(join(s.root, "delta", ".state", "tern.json"), { socket: dedicated });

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
    "tp skill", "tp list [--all] [--json]", "tp dashboard install [<slug>] [--frontend ID] [--configure-sidebar]",
    "tp view list <slug> [<id>|coordinator] [--frontend ID] [--launch-id ID] [--json]",
    "tp view close <slug> <id|coordinator> [--frontend ID] [--launch-id ID] [--json]",
    "tp view tui <slug> <id|coordinator> [--cursor CURSOR] [--launch-id ID]",
    "tp view native <slug> <id|coordinator> --frontend ID [--launch-id ID] [--json]",
    "tp coordinator attach <slug> [--frontend ID] [--launch-id ID] [--json]",
    "tp coordinator restart <slug> [--profile NAME] [--fresh] [--frontend ID] [--json]",
    "tp set <slug> frontend ID|default",
    "tp gc <slug> [--dry-run] [--ignore-keep] [--json]",
    "tp thread restart <slug> <id> [--profile NAME] [--role worker|reviewer|researcher|triager] [--fresh] [--lark] [--browser] [--unsandboxed | --sandboxed] [--quiet | --no-quiet] [--revoke] [--frontend ID] [--json]",
    "tp gate list <slug> [--all] [--json]",
    "tp thread prompt <slug> <id> (--text TEXT | --text-file FILE) [--launch-id ID] [--request-id ID] [--json]",
    "tp routine approve <slug> <name>",
  ]) assert.ok(help.split("\n").includes(command), command);
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.doesNotMatch(readme, /\btp[ \t]+board[ \t]*(?=--|[`。；，]|$)/m);
});
