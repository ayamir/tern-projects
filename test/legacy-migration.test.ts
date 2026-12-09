// #14: preview and migrate legacy TP projects and their delivery history in an isolated data root.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { parseToml, readJson, splitFront, writeJson } from "../orchestrator/lib.ts";
import * as interactions from "../orchestrator/interactions.ts";
import { Project, create, registrationStatus } from "../orchestrator/project.ts";
import { queuePrompt } from "../orchestrator/prompt-queue.ts";
import { live as paneLive } from "../orchestrator/legacy/tern-pane.ts";
import * as threads from "../orchestrator/threads.ts";
import { resolveWorkerGrant } from "../orchestrator/worker-permissions.ts";
import type { MigrationOutcome, MigrationPreview } from "../orchestrator/migrate.ts";
import type { ProjectState } from "../orchestrator/project.ts";
import type { ThreadRecord } from "../orchestrator/types.ts";

// PROJECT.md front matter fields these tests read back.
interface Front {
  goal?: string;
  resources: { id: string }[];
  workflows: { id: string }[];
}
type Applied = { projects: ({ slug: string } & MigrationOutcome)[] };
type Receipt = [string, Record<string, unknown>];

const command = fileURLToPath(new URL("../bin/tp.ts", import.meta.url));
// Run as on a host without Tern: no tern on PATH and no Tern environment.
const PATH = process.env.PATH!.split(delimiter).filter((dir) => dir && !existsSync(join(dir, "tern"))).join(delimiter);
const env: NodeJS.ProcessEnv = { ...process.env, PATH };
for (const key of ["TP_TERN", "TERN_DAEMON_SOCKET", "TERN_CONFIG_DIR", "TERN_PANE", "TP_FAULT_POINT"]) delete env[key];

// ticker status checks the recorded pid with ps -p PID -o command=; some sandboxes refuse it.
const psWorks = spawnSync("ps", ["-p", String(process.pid), "-o", "command="]).status === 0;
const sha = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex");
const receipt = (key: string): string => `${sha(key)}.json`;
const front = (file: string): Front => JSON.parse(JSON.stringify(parseToml(splitFront(readFileSync(file, "utf8"))!.front)));

// Every file with its content and modification time, so a read-only command can be checked.
function tree(dir: string): Record<string, string> {
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort()
    .map((file) => [file, `${lstatSync(file).mtimeMs} ${sha(readFileSync(file))}`]));
}
const files = (dir: string): Record<string, string> => Object.fromEntries(Object.entries(tree(dir)).map(([file, value]) => [file, value.split(" ")[1]]));

function gitRepo(path: string): string {
  mkdirSync(path, { recursive: true });
  assert.equal(spawnSync("git", ["init", "-q", path]).status, 0);
  return realpathSync(path);
}

// A legacy (pre-schemaVersion 2) project written the way older TP releases left it.
function legacyProject(root: string, slug: string, frontMatter: string, state: Record<string, unknown> = {}): string {
  const dir = join(root, slug);
  for (const sub of [".state", "threads", "inbox/done", "library", "agent/threads"]) mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, "PROJECT.md"), `+++\n${frontMatter.trim()}\n+++\n\n# Instructions\n\n  Keep   this  body.\n`);
  writeJson(join(dir, ".state", "project.json"), { backend: "tern", status: "active", created: "2026-01-01T00:00:00.000Z", socket: "", tern_config: "", ...state });
  return dir;
}

function pane(dir: string, id: string, { runtime, queue = [], claimed = [], sent = [], extra = {} }: { runtime: unknown; queue?: Receipt[]; claimed?: Receipt[]; sent?: Receipt[]; extra?: Record<string, string> }): void {
  const location = join(dir, ".state", "panes", id);
  for (const folder of ["queue", "claimed", "sent"]) mkdirSync(join(location, folder), { recursive: true });
  writeJson(join(location, "launch.json"), { id, title: "legacy", cwd: dir, profile: "codex" });
  writeJson(join(location, "runtime.json"), runtime);
  const put = (folder: string, list: Receipt[]) => list.forEach(([key, record]) => writeJson(join(location, folder, receipt(key)), record));
  put("queue", queue);
  put("claimed", claimed);
  put("sent", sent);
  for (const [name, text] of Object.entries(extra)) writeFileSync(join(location, name), text);
}

function thread(dir: string, id: string, fields: Record<string, unknown>): void {
  const threadDir = join(dir, "agent", "threads", id);
  mkdirSync(join(threadDir, "library"), { recursive: true });
  writeJson(join(dir, "threads", `${id}.json`), {
    id, title: `${id} task`, status: "open", kind: "worktree", profile: "codex", thread_dir: threadDir, docker: false, ...fields,
  });
  writeFileSync(join(dir, "threads", `${id}.md`), `## Report\n\n${id} report.\n`);
}

// One isolated data root shaped like the real one: a ChipOS-style legacy project with IDE,
// release and Docker use, a legacy project with two Gateways of the same name, a plain legacy
// project, a current project, a foreign directory and a stray directory.
function fixture(t: TestContext) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "tp-migrate-")));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "projects");
  const src = join(temp, "src");
  const repos = Object.fromEntries(["chipos-gateway", "global_script", "ide-dsh", "harness-cordis-based", "ide-dsh-cli-tui", "target_mcp"]
    .map((name) => [name, gitRepo(join(src, name))]));
  mkdirSync(join(src, ".tp-release-work"));
  const chipos = legacyProject(root, "chipos", `
name = "Chipos"
# keep this comment
ide_test_runtime = true
release_packaging = true
browser = true
${Object.values(repos).map((path) => `\n[[repos]]\npath = "${path}"`).join("\n")}`, { socket: "/tmp/legacy-tern.sock" });
  thread(chipos, "t-0001", { repo: repos["ide-dsh"], cwd: join(temp, "wt-1"), branch: "tp-chipos-t-0001", launch: { id: "pane-1", confirmed: true, ui: "acp", block: 11 } });
  thread(chipos, "t-0002", {
    repo: repos.global_script, cwd: join(temp, "wt-2"), status: "resolved", pr: "https://github.com/example/repo/pull/7",
    launch: { id: "pane-2", confirmed: true, ui: "acp", block: 12 },
  });
  thread(chipos, "t-0003", { repo: repos.target_mcp, cwd: join(temp, "wt-3"), docker: true, launch: { id: "pane-3", confirmed: true, ui: "acp", block: 13 } });
  writeJson(join(chipos, ".state", "coordinator.json"), { launch: { id: "pane-c", confirmed: true, ui: "acp", block: 10 }, profile: "codex" });
  // An active pane waiting on an approval, with every delivery stage.
  pane(chipos, "pane-1", {
    runtime: { state: "blocked", ended: false, session: "s-1" },
    queue: [["q1", { text: "queued follow-up", at: 3, steer: true }]],
    claimed: [["c1", { text: "being delivered", at: 2, state: "delivering" }]],
    sent: [["launch", { text: "brief", at: 1 }], ["s1", { text: "done", at: 1, completed: { at: "x" } }]],
  });
  // An ended launch with an unknown file among its receipts.
  pane(chipos, "pane-2", { runtime: { state: "exited", ended: true }, sent: [["launch", { text: "brief", at: 1 }]] });
  writeFileSync(join(chipos, ".state", "panes", "pane-2", "sent", "notes.txt"), "not a receipt");
  pane(chipos, "pane-3", { runtime: { state: "idle", ended: false }, claimed: [["u1", { text: "maybe", at: 2, state: "uncertain", error: "runner gone" }]] });
  pane(chipos, "pane-c", { runtime: { state: "idle", ended: false }, sent: [["launch", { text: "coordinator brief", at: 1 }]] });

  const twinA = gitRepo(join(temp, "a", "chipos-gateway")), twinB = gitRepo(join(temp, "b", "chipos-gateway"));
  legacyProject(root, "twin", `ide_test_runtime = true\n\n[[repos]]\npath = "${repos["ide-dsh"]}"\n\n[[repos]]\npath = "${twinA}"\n\n[[repos]]\npath = "${twinB}"`);
  legacyProject(root, "plain", `name = "Plain"\n\n[[repos]]\npath = "${repos.target_mcp}"`);
  create(root, "modern");
  mkdirSync(join(root, "foreign"));
  writeFileSync(join(root, "foreign", "PROJECT.md"), '+++\nname = "Lookalike"\n+++\n');
  mkdirSync(join(root, "stray"));
  writeFileSync(join(root, "config.json"), `${JSON.stringify({ native: true, defaults: { thread_profile: "codex" } }, null, 2)}\n`);

  const exec = (args: string[], extra: Record<string, string> = {}) => spawnSync(process.execPath, [command, "--root", root, ...args], { env: { ...env, ...extra }, encoding: "utf8", timeout: 60_000 });
  const tp = (args: string[], extra?: Record<string, string>): string => {
    const result = exec(args, extra);
    assert.equal(result.status, 0, `tp ${args.join(" ")}\n${result.stdout}${result.stderr}`);
    return result.stdout;
  };
  return { temp, root, repos, chipos, exec, tp, json: <T,>(...args: string[]): T => JSON.parse(tp([...args, "--json"])) };
}

const probes = (repos: Record<string, string>): ThreadRecord[] => ([
  { repo: repos["ide-dsh"] }, { repo: repos.global_script }, { repo: repos.target_mcp, docker: true }, { repo: repos.target_mcp },
  { repo: repos["chipos-gateway"], docker: true },
] as ThreadRecord[]);

test("#14-1 preview reports projects, bindings, history and active work without writing or starting anything", (t) => {
  const { temp, root, repos, tp } = fixture(t);
  // A Tern stand-in that records any call; the preview must not inspect Tern.
  const calls = join(temp, "tern-calls.log"), stub = join(temp, "tern-stub");
  writeFileSync(stub, `#!/bin/sh\necho "$*" >> ${JSON.stringify(calls)}\nexit 1\n`, { mode: 0o700 });
  const before = tree(root);
  const report: MigrationPreview = JSON.parse(tp(["migrate", "preview", "--json"], { TP_TERN: stub }));
  assert.deepEqual(tree(root), before, "preview changed the data root");
  assert.equal(existsSync(calls), false, "preview called Tern");

  assert.deepEqual(report.foreign.map(({ slug }) => slug).sort(), ["foreign", "stray"]);
  const bySlug = Object.fromEntries(report.projects.map((project) => [project.slug, project]));
  assert.equal(bySlug.modern.status, "current");
  assert.equal(bySlug.modern.action, "none");
  assert.equal(bySlug.plain.action, "migrate");
  // Two checkouts named chipos-gateway: reported, not guessed.
  assert.equal(bySlug.twin.action, "blocked");
  assert.match(bySlug.twin.blockers!.join("\n"), /chipos-gateway/);

  const chipos = bySlug.chipos;
  assert.equal(chipos.status, "legacy");
  assert.equal(chipos.action, "migrate", chipos.blockers?.join("\n"));
  assert.deepEqual(chipos.plan!.workflows.map(({ id, capability, repo }) => [id, capability, repo]).sort(), [
    ["ide-test", "ide-test", "ide-dsh"], ["release-packaging", "release-packaging", "global_script"],
  ]);
  assert.deepEqual(Object.fromEntries(chipos.plan!.resources.map(({ id, kind }) => [id, kind])), {
    "chipos-gateway": "git-objects-read", "ide-dsh": "git-checkout-read", "ide-dsh-cli-tui": "git-checkout-read",
    "harness-cordis-based": "git-checkout-read", "chipos-release-x64": "colima-release", "chipos-linux-x64": "colima-docker",
  });
  assert.equal(chipos.plan!.resources.find(({ id }) => id === "chipos-release-x64")!.workspace, join(realpathSync(join(temp, "src")), ".tp-release-work"));
  assert.ok(chipos.plan!.repos.some(({ path, id }) => path === repos["ide-dsh"] && id === "ide-dsh"));
  assert.equal(chipos.endpoints.legacy.socket, "/tmp/legacy-tern.sock");
  assert.equal(chipos.plan!.endpoint!.socket, "/tmp/legacy-tern.sock");

  const t2 = chipos.threads.find(({ id }) => id === "t-0002")!;
  assert.equal(t2.pr, "https://github.com/example/repo/pull/7");
  assert.equal(t2.worktree, join(temp, "wt-2"));
  assert.equal(t2.report, join(root, "chipos", "threads", "t-0002.md"));
  assert.equal(t2.threadDir, join(root, "chipos", "agent", "threads", "t-0002"));
  assert.equal(t2.launch, "pane-2");

  const launch = (id: string) => chipos.launches.find((item) => item.id === id)!;
  assert.deepEqual(launch("pane-1").receipts, { queued: 1, delivering: 1, uncertain: 0, failed: 0, accepted: 2, completed: 1 });
  assert.equal(launch("pane-1").bootstrap, "accepted");
  assert.equal(launch("pane-1").owner, "t-0001");
  assert.deepEqual(launch("pane-2").unknown, ["sent/notes.txt"]);
  assert.equal(launch("pane-2").ended, true);
  assert.equal(launch("pane-3").receipts.uncertain, 1);
  assert.equal(launch("pane-c").owner, "coordinator");

  // Active legacy launches stay on the original bridge until the active handoff (#15).
  assert.deepEqual(chipos.handoff.map(({ target, launchId, approval }) => [target, launchId, approval]), [
    ["coordinator", "pane-c", false], ["t-0001", "pane-1", true], ["t-0003", "pane-3", false],
  ]);
});

test("#14-2 apply moves safe projects to schemaVersion 2 with the same grants and keeps history in place", (t) => {
  const { root, repos, chipos, json, tp } = fixture(t);
  const legacySettings = new Project(root, "chipos").read().settings;
  const legacyGrants = probes(repos).map((thread) => resolveWorkerGrant(legacySettings, thread, { legacy: true }).fingerprint);
  const history = files(join(chipos, ".state", "panes"));
  const records = files(join(chipos, "threads"));
  const original = readFileSync(join(chipos, "PROJECT.md"), "utf8");

  const result = json<Applied>("migrate", "apply");
  const outcome = Object.fromEntries(result.projects.map(({ slug, outcome }) => [slug, outcome]));
  assert.deepEqual(outcome, { chipos: "migrated", modern: "current", plain: "migrated", twin: "blocked" });

  const state = readJson<ProjectState>(join(chipos, ".state", "project.json"))!;
  assert.equal(state.owner, "tern-projects");
  assert.equal(state.schemaVersion, 2);
  assert.equal(state.backend, undefined, "older TP binaries must stop opening the migrated project");
  assert.equal(state.status, "active");
  assert.equal(state.created, "2026-01-01T00:00:00.000Z");
  assert.equal(readJson<{ socket: string }>(join(chipos, ".state", "tern.json"))!.socket, "/tmp/legacy-tern.sock");
  const project = Project.open(root, "chipos");
  assert.equal(project.legacy, false);
  // The original text stays; declarations are added.
  const text = readFileSync(join(chipos, "PROJECT.md"), "utf8");
  assert.match(text, /# keep this comment/);
  assert.equal(splitFront(text)!.body, splitFront(original)!.body);
  const declared = front(join(chipos, "PROJECT.md"));
  assert.deepEqual(declared.workflows.map(({ id }) => id).sort(), ["ide-test", "release-packaging"]);
  // Same capabilities and bound resources as before, so no idle launch is rebuilt and nothing widens.
  const migrated = project.read().settings;
  assert.deepEqual(probes(repos).map((thread) => resolveWorkerGrant(migrated, thread).fingerprint), legacyGrants);
  assert.equal(Object.hasOwn(threads.resolveGrant(project, { repo: repos.target_mcp } as ThreadRecord).capabilities, "ideTest"), false);
  assert.ok(Object.hasOwn(threads.resolveGrant(project, { repo: repos["ide-dsh"] } as ThreadRecord).capabilities, "ideTest"));
  assert.deepEqual(threads.resolveGrant(project, { repo: repos.target_mcp, docker: true } as ThreadRecord).resources.map(({ instance }) => instance), ["chipos-linux-x64"]);
  // History and thread records are untouched; no launch prompt is queued again.
  assert.deepEqual(files(join(chipos, ".state", "panes")), history);
  assert.deepEqual(files(join(chipos, "threads")), records);
  assert.equal(existsSync(join(chipos, ".state", "runs")), false);
  // The root keeps Tern as its preferred frontend once no project says backend "tern".
  assert.equal(readJson<{ defaults: Record<string, string> }>(join(root, "config.json"))!.defaults.frontend, "tern");
  assert.equal(readJson<{ defaults: Record<string, string> }>(join(root, "config.json"))!.defaults.thread_profile, "codex");
  // The blocked project is left exactly as it was.
  assert.equal(registrationStatus(join(root, "twin")), "registered");
  assert.equal(readJson<ProjectState>(join(root, "twin", ".state", "project.json"))!.backend, "tern");

  // Rerunning changes nothing.
  const after = files(root);
  const again = json<Applied>("migrate", "apply");
  assert.equal(again.projects.find(({ slug }) => slug === "chipos")!.outcome, "already-migrated");
  assert.deepEqual(files(root), after);
  // Ordinary settings writes round-trip the new declarations.
  tp(["set", "chipos", "goal", "next"]);
  assert.deepEqual(front(join(chipos, "PROJECT.md")).resources, declared.resources);
  assert.deepEqual(front(join(chipos, "PROJECT.md")).workflows, declared.workflows);
});

test("#14-3 an interrupted migration reruns without duplicating records and can be restored", (t) => {
  const { root, chipos, exec, json } = fixture(t);
  const original = files(chipos);
  for (const point of ["migrate-after-snapshot", "migrate-after-declarations", "migrate-after-registration"]) {
    const result = exec(["migrate", "apply", "chipos", "--json"], { TP_FAULT_POINT: point });
    assert.equal(result.status, 86, `${point}: ${result.stdout}${result.stderr}`);
  }
  // Each interruption left a project that current TP still opens.
  assert.equal(registrationStatus(chipos), "registered");
  assert.equal(json<Applied>("migrate", "apply", "chipos").projects[0].outcome, "migrated");
  const declared = front(join(chipos, "PROJECT.md"));
  assert.deepEqual(declared.workflows.map(({ id }) => id).sort(), ["ide-test", "release-packaging"]);
  assert.equal(declared.resources.length, new Set(declared.resources.map(({ id }) => id)).size);
  assert.equal(readFileSync(join(chipos, "PROJECT.md"), "utf8").match(/^id = "ide-dsh"$/gm)!.length, 2, "repo id and resource id once each");

  // No newer writes yet: restore the snapshot after verifying it.
  const restored = json<{ outcome: string }>("migrate", "rollback", "chipos");
  assert.equal(restored.outcome, "restored");
  const now = files(chipos);
  for (const [file, hash] of Object.entries(original)) assert.equal(now[file], hash, file);
  assert.equal(readJson<ProjectState>(join(chipos, ".state", "project.json"))!.backend, "tern");
  assert.equal(Project.open(root, "chipos").legacy, true);
  assert.equal(json<MigrationPreview>("migrate", "preview", "chipos").projects[0].status, "legacy");
});

test("#14-3 rollback refuses once new-version data exists, and apply waits for older writers to be upgraded", (t) => {
  const { root, chipos, exec, json, tp } = fixture(t);
  json("migrate", "apply", "chipos");
  tp(["set", "chipos", "goal", "written by schemaVersion 2"]);
  const kept = files(chipos);
  const refused = exec(["migrate", "rollback", "chipos"]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /PROJECT\.md changed after the migration/);
  assert.deepEqual(files(chipos), kept);

  json("migrate", "apply", "plain");
  mkdirSync(join(root, "plain", ".state", "runs", "new-launch"), { recursive: true });
  const runs = exec(["migrate", "rollback", "plain"]);
  assert.notEqual(runs.status, 0);
  assert.match(runs.stderr, /new-launch/);

  // Older TP versions still writing the root must be upgraded before anything moves.
  writeFileSync(join(root, ".legacy-writers"), "on\n");
  const before = files(root);
  const gated = exec(["migrate", "apply", "twin"]);
  assert.notEqual(gated.status, 0);
  assert.match(gated.stderr, /legacy-writers off/);
  assert.deepEqual(files(root), before);
  assert.equal(json<MigrationPreview>("migrate", "preview").legacyWriters, true);
});

test("#14-3 apply waits until the running ticker writes the current format", { skip: !psWorks && "ps -p PID -o command= is unavailable" }, (t) => {
  const { root, exec, json } = fixture(t);
  // A running ticker from an older TP would keep writing in the old format.
  const token = "old-ticker-token";
  const old = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", "--", "--ticker-token", token], { stdio: "ignore" });
  t.after(() => old.kill());
  writeJson(join(root, ".ticker.json"), { pid: old.pid, token, started: "2026-01-01T00:00:00.000Z" });
  const before = files(root);
  const gated = exec(["migrate", "apply"]);
  assert.notEqual(gated.status, 0);
  assert.match(gated.stderr, /ticker/);
  assert.deepEqual(files(root), before);
  assert.equal(json<MigrationPreview>("migrate", "preview").ticker.upgraded, false);
  writeJson(join(root, ".ticker.json"), { pid: old.pid, token, started: "2026-01-01T00:00:00.000Z", schemaVersion: 2 });
  assert.equal(exec(["migrate", "apply"]).status, 0);
});

test("#14-3 the ticker records the project format it writes", { skip: !psWorks && "ps -p PID -o command= is unavailable" }, async (t) => {
  const { root, tp } = fixture(t);
  let pid: number | undefined;
  const alive = () => { try { process.kill(pid!, 0); return true; } catch { return false; } };
  try {
    // A start that times out stops its own process (see the next test); one that succeeds is stopped below.
    ({ pid } = JSON.parse(tp(["ticker", "start"])) as { pid: number });
    assert.equal(JSON.parse(tp(["ticker", "status"])).schemaVersion, 2);
  } finally {
    // Stop it before the fixture removes the root: stop finds the ticker through the root's record.
    spawnSync(process.execPath, [command, "--root", root, "ticker", "stop"], { env });
    if (pid) {
      for (let tries = 0; tries < 100 && alive(); tries++) await new Promise((resolve) => setTimeout(resolve, 100));
      const leaked = alive();
      if (leaked) process.kill(pid, "SIGKILL");
      assert.equal(leaked, false, `ticker ${pid} did not exit after ticker stop`);
    }
  }
});

test("#14-3 a ticker start that times out stops the process it started, which never comes up later", { skip: !psWorks && "ps -p PID -o command= is unavailable" }, async (t) => {
  const { root } = fixture(t);
  const delay = 4000;
  const started = Date.now();
  const result = spawnSync(process.execPath, [command, "--root", root, "ticker", "start"], { env: { ...env, TP_TICKER_START_DELAY_MS: String(delay) }, encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ticker could not start; see /);
  assert.doesNotMatch(result.stderr, /did not exit/);
  // Past the delay, a surviving ticker would have recorded itself.
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, started + delay + 1500 - Date.now())));
  assert.equal(existsSync(join(root, ".ticker.json")), false);
  const listing = spawnSync("ps", ["-axo", "pid=,args="], { encoding: "utf8" });
  if (listing.status === 0) assert.deepEqual(listing.stdout.split("\n").filter((line) => line.includes(`--root ${root} `) && line.includes("ticker run")), []);
});

test("#14-3 a ticker start that times out stops every process in the group it started, even after the group leader exits", { skip: !psWorks && "ps -p PID -o command= is unavailable" }, async (t) => {
  const { temp, root } = fixture(t);
  const helperPid = join(temp, "helper.pid"), preload = join(temp, "helper.mjs");
  const isAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  // Loaded by the ticker process, which leads its group: a helper in the same group ignores SIGTERM,
  // while the slow ticker itself dies on it.
  writeFileSync(preload, `import { spawn } from "node:child_process";
if (process.argv.includes("--ticker-token")) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  spawn(process.execPath, ["-e", ${JSON.stringify(`process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(helperPid)}, String(process.pid)); setTimeout(() => {}, 30000);`)}], { stdio: "ignore", env }).unref();
}
`);
  let helper: number | undefined;
  try {
    const result = spawnSync(process.execPath, [command, "--root", root, "ticker", "start"], {
      env: { ...env, TP_TICKER_START_DELAY_MS: "4000", NODE_OPTIONS: `--import=${preload}` }, encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /ticker could not start; see /);
    assert.doesNotMatch(result.stderr, /did not exit/);
    helper = Number(readFileSync(helperPid, "utf8"));
    assert.equal(isAlive(helper), false, `helper ${helper} in the ticker's group survived the timeout`);
  } finally {
    if (helper && isAlive(helper)) process.kill(helper, "SIGKILL");
  }
});

test("#14-3 a ticker start that times out leaves the record of a ticker started meanwhile, which status and stop still find", { skip: !psWorks && "ps -p PID -o command= is unavailable" }, async (t) => {
  const { temp, root, tp } = fixture(t);
  // Start A sees no ticker at all, so it times out while start B comes up.
  const blind = join(temp, "blind-ps");
  mkdirSync(blind);
  writeFileSync(join(blind, "ps"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const a = spawn(process.execPath, [command, "--root", root, "ticker", "start"], {
    env: { ...env, PATH: `${blind}${delimiter}${env.PATH}`, TP_TICKER_START_DELAY_MS: "3000" }, stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  a.stderr!.on("data", (chunk) => { stderr += chunk; });
  const aExited = new Promise<number | null>((resolve) => a.on("exit", resolve));
  let pid: number | undefined;
  const alive = () => { try { process.kill(pid!, 0); return true; } catch { return false; } };
  try {
    ({ pid } = JSON.parse(tp(["ticker", "start"])) as { pid: number });
    assert.notEqual(await aExited, 0);
    assert.match(stderr, /ticker could not start; see /);
    assert.equal(JSON.parse(tp(["ticker", "status"])).pid, pid);
  } finally {
    spawnSync(process.execPath, [command, "--root", root, "ticker", "stop"], { env });
    if (pid) {
      for (let tries = 0; tries < 100 && alive(); tries++) await new Promise((resolve) => setTimeout(resolve, 100));
      const leaked = alive();
      if (leaked) process.kill(pid, "SIGKILL");
      assert.equal(leaked, false, `ticker ${pid} did not exit after ticker stop`);
    }
  }
});

// #15: review of #14 r1 (S-1, S-2, S-3, O-1).
test("#15 S-1/O-1: preview gives each thread's real Library and leaves deferred or record-less launches out of the handoff", (t) => {
  const { root, chipos, json } = fixture(t);
  mkdirSync(join(chipos, "library", "Work", "t-0002"), { recursive: true });
  thread(chipos, "t-0004", { status: "deferred", research: { github: "https://github.com/example/repo/issues/1" }, launch: { id: "pane-4", confirmed: true, ui: "acp", block: 14 } });
  pane(chipos, "pane-4", { runtime: { state: "idle", ended: false } });
  // A legacy launch whose runtime record holds null, as a crash while it was written could leave it.
  thread(chipos, "t-0005", { launch: { id: "pane-5", confirmed: true, ui: "acp", block: 15 } });
  pane(chipos, "pane-5", { runtime: null });
  const report = json<MigrationPreview>("migrate", "preview", "chipos").projects[0];
  const library = (id: string) => report.threads.find((item) => item.id === id)!.library;
  assert.equal(library("t-0002"), join(chipos, "library", "Work", "t-0002"));
  assert.equal(library("t-0001"), join(chipos, "agent", "threads", "t-0001", "library"));
  assert.deepEqual(report.handoff.map(({ target }) => target), ["coordinator", "t-0001", "t-0003", "t-0005"]);
  assert.equal(report.handoff.find(({ target }) => target === "t-0005")!.state, "unknown");
});

test("#15 S-2: preview and apply agree when the Gateway is registered through a symbolic link or is missing", (t) => {
  const { temp, root, repos, json } = fixture(t);
  mkdirSync(join(temp, "links"));
  symlinkSync(repos["chipos-gateway"], join(temp, "links", "chipos-gateway"));
  const gateways = { linked: join(temp, "links", "chipos-gateway"), missing: join(temp, "gone", "chipos-gateway") };
  for (const [slug, gateway] of Object.entries(gateways)) {
    legacyProject(root, slug, `ide_test_runtime = true\n\n[[repos]]\npath = "${repos["ide-dsh"]}"\n\n[[repos]]\npath = "${gateway}"`);
  }
  const preview = Object.fromEntries(json<MigrationPreview>("migrate", "preview", ...Object.keys(gateways)).projects.map((project) => [project.slug, project]));
  for (const slug of Object.keys(gateways)) {
    assert.equal(preview[slug].action, "blocked", `${slug}: ${JSON.stringify(preview[slug].plan)}`);
    assert.match(preview[slug].blockers!.join("\n"), /ide_test_runtime: .*chipos-gateway/);
  }
  const applied = json<Applied>("migrate", "apply", ...Object.keys(gateways)).projects;
  assert.deepEqual(applied.map(({ outcome }) => outcome), ["blocked", "blocked"]);
});

test("#15 S-3: a migration interrupted after registration still refuses a rollback over new-version writes, and an interrupted rollback reruns", (t) => {
  const { root, chipos, exec, json, tp } = fixture(t);
  assert.equal(exec(["migrate", "apply", "chipos"], { TP_FAULT_POINT: "migrate-after-registration" }).status, 86);
  // Written by schemaVersion 2 before the migration record was completed.
  tp(["set", "chipos", "goal", "written by schemaVersion 2"]);
  const kept = files(chipos);
  const refused = exec(["migrate", "rollback", "chipos"]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /PROJECT\.md changed after the migration/);
  assert.deepEqual(files(chipos), kept);
  // Rerunning apply completes the record with what the migration wrote, so the write still blocks a rollback.
  assert.equal(json<Applied>("migrate", "apply", "chipos").projects[0].outcome, "migrated");
  assert.match(exec(["migrate", "rollback", "chipos"]).stderr, /PROJECT\.md changed after the migration/);

  // A rollback interrupted after it restored the registration reruns to the snapshot.
  const other = fixture(t);
  const original = files(other.chipos);
  other.json<Applied>("migrate", "apply", "chipos");
  assert.equal(other.exec(["migrate", "rollback", "chipos"], { TP_FAULT_POINT: "rollback-after-registration" }).status, 86);
  assert.equal(readJson<ProjectState>(join(other.chipos, ".state", "project.json"))!.backend, "tern");
  assert.equal(other.json<{ outcome: string }>("migrate", "rollback", "chipos").outcome, "restored");
  const now = files(other.chipos);
  for (const [file, hash] of Object.entries(original)) assert.equal(now[file], hash, file);
});

test("#15 O-1: apply checks for older writers again once it holds the root lock", async (t) => {
  const { temp, root, chipos } = fixture(t);
  const ready = join(temp, "root-held");
  const holder = spawn(process.execPath, [fileURLToPath(new URL("fixtures/hold-lock.ts", import.meta.url)), "root", root, "", ready, "2500"], { env, stdio: "ignore" });
  const held = new Promise((resolve) => holder.on("close", resolve));
  for (const until = Date.now() + 10_000; !existsSync(ready); await new Promise((resolve) => setTimeout(resolve, 20))) assert.ok(Date.now() < until);
  const before = files(chipos);
  const apply = spawn(process.execPath, [command, "--root", root, "migrate", "apply", "chipos"], { env });
  let stderr = "";
  apply.stderr.on("data", (chunk) => { stderr += chunk; });
  const status = new Promise((resolve) => apply.on("close", resolve));
  // An older TP is registered while apply waits for the root lock.
  await new Promise((resolve) => setTimeout(resolve, 800));
  writeFileSync(join(root, ".legacy-writers"), "on\n");
  await held;
  assert.notEqual(await status, 0);
  assert.match(stderr, /legacy-writers off/);
  assert.deepEqual(files(chipos), before);
});

// Round 1 of the #15 review (t-0237).
const registration = (dir: string) => ["PROJECT.md", ".state/project.json", ".state/tern.json"].map((file) => existsSync(join(dir, file)) ? readFileSync(join(dir, file)) : null);

test("#15 r1 M-2: rollback refuses, each on its own, a new run, a prompt queued for a legacy launch, and an approval pending in a legacy pane", async (t) => {
  const cases: Record<string, (chipos: string) => string> = {
    // Only a new schemaVersion 2 run.
    run: (chipos) => { mkdirSync(join(chipos, ".state", "runs", "new-run"), { recursive: true }); return join(chipos, ".state", "runs", "new-run"); },
    // No run: one prompt queued for the legacy coordinator, as tp coordinator prompt records it.
    queued: (chipos) => { queuePrompt(join(chipos, ".state", "panes", "pane-c"), "ordinary queued message", "after-migration"); return join(chipos, ".state", "panes", "pane-c", "queue", receipt("after-migration")); },
    // No run: an approval a compatible runner recorded in its waiting legacy pane.
    approval: (chipos) => {
      const location = join(chipos, ".state", "panes", "pane-1");
      const id = interactions.open(location, { method: "session/request_permission", rpc: 7, turn: "turn-1", params: { options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] } });
      return join(location, "interactions", `${id}.json`);
    },
  };
  for (const [name, add] of Object.entries(cases)) {
    const { chipos, exec, json, tp } = fixture(t);
    json("migrate", "apply", "chipos");
    const added = add(chipos);
    if (name !== "run") assert.equal(readdirSync(join(chipos, ".state")).includes("runs") ? readdirSync(join(chipos, ".state", "runs")).length : 0, 0, name);
    // Undecided (pending); tp interaction show would need Tern to observe this legacy pane.
    if (name === "approval") assert.equal(interactions.read(dirname(dirname(added)), basename(added, ".json"))!.state, "pending");
    const before = registration(chipos);
    const refused = exec(["migrate", "rollback", "chipos"]);
    assert.notEqual(refused.status, 0, `${name}: ${refused.stdout}`);
    assert.match(refused.stderr, name === "run" ? /new-run started after the migration/ : new RegExp(`not reconciled: .*${added.split("/.state/")[1].replaceAll(".", "\\.")}`), name);
    assert.deepEqual(registration(chipos), before, `${name}: the registration changed`);
    assert.equal(readJson<ProjectState>(join(chipos, ".state", "project.json"))!.schemaVersion, 2);
    // Once it is reconciled (here: gone) the rollback goes ahead.
    rmSync(added, { recursive: true });
    assert.equal(json<{ outcome: string }>("migrate", "rollback", "chipos").outcome, "restored", name);
    tp(["migrate", "preview", "chipos"]);
  }
});

test("#15 r1 M-2: rollback refuses while a launch's runner is still running a turn", async (t) => {
  const { temp, chipos, exec, json } = fixture(t);
  json("migrate", "apply", "chipos");
  // pane-3 keeps its runner: it holds the launch lock while its runtime says it is working.
  const location = join(chipos, ".state", "panes", "pane-3");
  writeJson(join(location, "runtime.json"), { state: "working", ended: false });
  const ready = join(temp, "runner-held");
  const holder = spawn(process.execPath, ["--input-type=module", "-e", `
import { writeFileSync } from "node:fs";
import { withLifecycleLock } from ${JSON.stringify(new URL("../orchestrator/lifecycle-lock.ts", import.meta.url).href)};
await withLifecycleLock({ root: process.argv[1] }, async () => { writeFileSync(process.argv[2], ""); await new Promise((resolve) => setTimeout(resolve, 20_000)); }, ".agent.lock");
`, location, ready], { stdio: "ignore" });
  t.after(() => holder.kill("SIGKILL"));
  for (const until = Date.now() + 10_000; !existsSync(ready); await new Promise((resolve) => setTimeout(resolve, 20))) assert.ok(Date.now() < until);
  const before = registration(chipos);
  const refused = exec(["migrate", "rollback", "chipos"]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /panes\/pane-3 \(working\)/);
  assert.deepEqual(registration(chipos), before);
});

test("#15 r1 M-3: after a migration stopped before the registration, an edit made since survives rollback and apply", (t) => {
  for (const point of ["migrate-after-snapshot", "migrate-after-declarations"]) {
    const { chipos, exec, tp } = fixture(t);
    assert.equal(exec(["migrate", "apply", "chipos"], { TP_FAULT_POINT: point }).status, 86, point);
    tp(["set", "chipos", "goal", "preserve-this-edit"]);
    const kept = files(chipos);
    for (const args of [["migrate", "rollback", "chipos"], ["migrate", "apply", "chipos", "--json"]]) {
      const result = exec(args);
      assert.notEqual(result.status, 0, `${point} ${args[1]}: ${result.stdout}`);
      // apply reports the refusal per project; rollback as its error.
      const reason = args[1] === "apply" ? JSON.parse(result.stdout).projects[0].error : result.stderr;
      assert.match(reason, /PROJECT\.md changed after the migration started/, `${point} ${args[1]}`);
      assert.deepEqual(files(chipos), kept, `${point} ${args[1]} changed the project`);
      assert.equal(front(join(chipos, "PROJECT.md")).goal, "preserve-this-edit");
    }
  }
});

test("#15 r1 S-3: preview finds a Library archive not yet sorted into a category, and the sorted one", (t) => {
  const { chipos, json } = fixture(t);
  const library = () => json<MigrationPreview>("migrate", "preview", "chipos").projects[0].threads.find(({ id }) => id === "t-0002")!.library;
  mkdirSync(join(chipos, "library", "t-0002"));
  writeFileSync(join(chipos, "library", "t-0002", "result.txt"), "delivered\n");
  assert.equal(library(), join(chipos, "library", "t-0002"));
  mkdirSync(join(chipos, "library", "Work"));
  spawnSync("mv", [join(chipos, "library", "t-0002"), join(chipos, "library", "Work", "t-0002")]);
  assert.equal(library(), join(chipos, "library", "Work", "t-0002"));
});

test("#15 r1 S-5: a legacy launch whose runtime record holds null is observed like one without a record", (t) => {
  const { root, chipos } = fixture(t);
  writeJson(join(chipos, ".state", "panes", "pane-3", "runtime.json"), null);
  const project = new Project(root, "chipos");
  const launch = { id: "pane-3", confirmed: true, ui: "acp", block: 13 };
  // Its pane still shows it: running, state not yet known. Without its pane and launch lock: exited.
  const { live: shown } = paneLive(project, launch, { panes: [{ pane: 13, args: ["tp-launch-pane-3"] }], sessions: [] });
  assert.deepEqual([shown.state, Boolean(shown.ended)], ["starting", false]);
  const { live: gone } = paneLive(project, launch, { panes: [], sessions: [] });
  assert.deepEqual([gone.state, gone.ended], ["exited", true]);
});
