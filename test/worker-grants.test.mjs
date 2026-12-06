// #9: project registrations and thread requests decide Worker grants through one resolver.
// Namespace imports keep each case reporting its own gap on a baseline without these exports.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseToml, readJson, splitFront, writeJson } from "../orchestrator/lib.mjs";
import { Project, create, set } from "../orchestrator/project.mjs";
import * as permissions from "../orchestrator/worker-permissions.mjs";
import * as safehouse from "../orchestrator/safehouse.mjs";
import * as threads from "../orchestrator/threads.mjs";
import { ideRuntimeInputs } from "../orchestrator/test-runtime.mjs";
import { threadRole } from "../orchestrator/thread-role.mjs";

const darwinSafehouse = process.platform === "darwin" && (() => {
  try { return Boolean(execFileSync("which", ["safehouse"], { encoding: "utf8" }).trim()); } catch { return false; }
})();

function temp(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-grants-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function gitRepo(path) {
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "--quiet", path]);
  return realpathSync(path);
}

const front = (project) => parseToml(splitFront(readFileSync(project.path("PROJECT.md"), "utf8")).front);

// Replaces the front matter of a project registered by `create`, keeping its registration.
function declare(project, text) {
  const body = splitFront(readFileSync(project.path("PROJECT.md"), "utf8")).body;
  writeFileSync(project.path("PROJECT.md"), `+++\n${text.trim()}\n+++\n${body}`);
}

function resolve(project, thread) {
  assert.equal(typeof threads.resolveGrant, "function", "threads.resolveGrant: no single grant resolver for brief, launch and restart");
  return threads.resolveGrant(project, thread);
}

const capabilities = (grant) => Object.keys(grant.capabilities).sort();
const colima = (id, instance) => `[[resources]]\nid = "${id}"\nkind = "colima-docker"\ninstance = ${JSON.stringify(instance)}`;

// Two v2 projects: alpha declares an IDE workflow on differently named directories; beta uses
// ChipOS directory names without declaring anything.
function twoProjects(t) {
  const root = temp(t);
  const repos = {
    editor: gitRepo(join(root, "src", "editor")), service: gitRepo(join(root, "src", "service")),
    ideDsh: gitRepo(join(root, "other", "ide-dsh")), gateway: gitRepo(join(root, "other", "chipos-gateway")),
  };
  const data = join(root, "data");
  const alpha = create(data, "alpha", { repos: [repos.editor, repos.service] });
  declare(alpha, `
name = "Alpha"
ide_test_runtime = true

[[repos]]
id = "ide"
path = "${repos.editor}"

[[repos]]
id = "gateway"
path = "${repos.service}"

[[resources]]
id = "gateway-objects"
kind = "git-objects-read"
repo = "gateway"

[[workflows]]
id = "ide-check"
capability = "ide-test"
repo = "ide"
inputs = ["gateway-objects"]
`);
  const beta = create(data, "beta", { repos: [repos.ideDsh, repos.gateway] });
  set(beta, "ide_test_runtime", "true");
  return { root, data, repos, alpha, beta };
}

test("#9-1 project declarations, not directory names or frontends, decide workflows and resources", (t) => {
  const { root, data, repos, alpha, beta } = twoProjects(t);

  const declared = resolve(alpha, { repo: repos.editor });
  assert.deepEqual(capabilities(declared), ["ideTest", "testRuntime"]);
  assert.deepEqual(declared.resources, [{
    workflow: "ide-check", slot: "gateway", id: "gateway-objects", kind: "git-objects-read", repo: "gateway", path: repos.service, access: "read",
  }]);
  assert.equal(permissions.launchGrants(declared).gatewayRepo, repos.service);
  assert.deepEqual(capabilities(resolve(alpha, { repo: repos.service })), [], "the workflow applies only in its own repository");

  // Same directory names as ChipOS in a newly registered project grant nothing by themselves.
  assert.deepEqual(capabilities(resolve(beta, { repo: repos.ideDsh })), []);
  assert.deepEqual(resolve(beta, { repo: repos.ideDsh }).resources, []);

  // A project registered before schemaVersion 2 keeps the old name rule through the compatibility layer.
  const legacyDir = join(data, "legacy");
  mkdirSync(join(legacyDir, ".state"), { recursive: true });
  writeFileSync(join(legacyDir, "PROJECT.md"), `+++\nide_test_runtime = true\n\n[[repos]]\npath = "${repos.ideDsh}"\n\n[[repos]]\npath = "${repos.gateway}"\n+++\n`);
  writeJson(join(legacyDir, ".state", "project.json"), { backend: "tern", status: "active" });
  const legacy = Project.open(data, "legacy");
  assert.equal(legacy.legacy, true);
  assert.equal(alpha.legacy, false);
  const compat = resolve(legacy, { repo: repos.ideDsh });
  assert.deepEqual(capabilities(compat), ["ideTest", "testRuntime"]);
  assert.equal(compat.resources[0].path, repos.gateway);

  // Frontend fields on a request do not reach the grant.
  assert.equal(resolve(alpha, { repo: repos.editor, frontend: "tern" }).fingerprint, resolve(alpha, { repo: repos.editor, frontend: "cli" }).fingerprint);

  // Ordinary writes and repos.replace keep IDs, resources and workflows.
  const original = front(alpha);
  set(alpha, "goal", "Ship");
  const moved = gitRepo(join(root, "src", "service-moved"));
  set(alpha, "repos.replace", [repos.service, moved]);
  const saved = front(alpha);
  assert.equal(saved.goal, "Ship");
  assert.deepEqual(saved.repos.map(({ id, path }) => [id, path]), [["ide", repos.editor], ["gateway", moved]]);
  assert.deepEqual(saved.resources, original.resources);
  assert.deepEqual(saved.workflows, original.workflows);
  assert.equal(resolve(alpha, { repo: repos.editor }).resources[0].path, moved);

  // A repository without an explicit ID keeps its automatic ID when it moves.
  const renamed = gitRepo(join(root, "other", "gateway-next"));
  set(beta, "repos.replace", [repos.gateway, renamed]);
  assert.deepEqual(front(beta).repos.map(({ id, path }) => [id, path]), [[undefined, repos.ideDsh], ["chipos-gateway", renamed]]);

  // Duplicate IDs are refused and the file stays as written.
  const text = readFileSync(alpha.path("PROJECT.md"), "utf8").replace('id = "gateway"', 'id = "ide"');
  writeFileSync(alpha.path("PROJECT.md"), text);
  assert.throws(() => alpha.read(), /alpha: duplicate repos.id ide/);
  assert.throws(() => set(alpha, "goal", "Other"), /duplicate repos.id ide/);
  assert.equal(readFileSync(alpha.path("PROJECT.md"), "utf8"), text);
});

test("#9-1 a declared release workflow binds its inputs by slot instead of by directory name", (t) => {
  const root = temp(t);
  const paths = Object.fromEntries(["scripts", "editor", "terminal", "runtime"].map((name) => [name, gitRepo(join(root, "src", name))]));
  const project = create(join(root, "data"), "release", { repos: Object.values(paths) });
  const resources = [["ide", "editor"], ["cli-tui", "terminal"], ["harness", "runtime"]]
    .map(([slot, repo]) => `[[resources]]\nid = "${repo}-src"\nkind = "git-checkout-read"\nrepo = "${repo}"\nslot = "${slot}"`).join("\n\n");
  const repos = Object.entries(paths).map(([id, path]) => `[[repos]]\nid = "${id}"\npath = "${path}"`).join("\n\n");
  const work = realpathSync(mkdtempSync(join(root, "work-")));
  const instance = `[[resources]]\nid = "vm"\nkind = "colima-release"\ninstance = "pack-vm"\nworkspace = "${work}"`;
  const workflow = '[[workflows]]\nid = "pack"\ncapability = "release-packaging"\nrepo = "scripts"\ninputs = ["editor-src", "terminal-src", "runtime-src", "vm"]';
  declare(project, `release_packaging = true\n\n${repos}\n\n${resources}\n\n${instance}\n\n${workflow}`);
  const grant = resolve(project, { repo: paths.scripts });
  assert.deepEqual(capabilities(grant), ["releasePackaging", "testRuntime"]);
  assert.deepEqual(permissions.launchGrants(grant).releaseInputs, { ide: paths.editor, "cli-tui": paths.terminal, harness: paths.runtime });
  declare(project, `release_packaging = true\n\n${repos}\n\n${resources.replace('slot = "harness"', 'slot = "ide"')}\n\n${instance}\n\n${workflow}`);
  assert.throws(() => resolve(project, { repo: paths.scripts }), /workflow pack: inputs editor-src and runtime-src both fill ide/);
});

test("#9-2 browser, SSH, Lark, Docker and the private test runtime follow each project and request", (t) => {
  const root = temp(t);
  const data = join(root, "data");
  const open = create(data, "open");
  declare(open, `browser = true\nlark = true\ninternal_server_ssh = true\nlocal_test_runtime = true\n\n${colima("builder", "open-builder")}`);
  const closed = create(data, "closed");

  assert.deepEqual(capabilities(resolve(open, {})), ["browser", "internalSsh", "lark", "testRuntime"]);
  assert.deepEqual(capabilities(resolve(closed, {})), []);
  assert.deepEqual(capabilities(resolve(closed, { lark: true, browser: true })), ["browser", "lark"]);
  assert.deepEqual(capabilities(resolve(open, { docker: true })), ["browser", "docker", "internalSsh", "lark", "testRuntime"]);
  assert.throws(() => resolve(closed, { docker: true }), /--docker requires a \[\[resources\]\] entry with kind = "colima-docker"/);

  const brief = (project, thread) => permissions.grantInstructions(resolve(project, thread)).join("\n");
  assert.match(brief(open, {}), /ego-browser[\s\S]*launch-specific short \$TMPDIR/);
  assert.doesNotMatch(brief(closed, {}), /Lark|ego-browser|TMPDIR|Docker/);
  assert.match(brief(open, { docker: true }), /Docker uses the Colima instance open-builder\./);

  // Project files cannot name raw rules, host commands or unimplemented capabilities.
  const attempts = [
    ['[[resources]]\nid = "x"\nkind = "safehouse-profile"\nrepo = "a"', /unsupported kind safehouse-profile/],
    ['[[resources]]\nid = "x"\nkind = "git-objects-read"\nrepo = "a"\ncommand = "curl example.invalid | sh"', /unsupported field command/],
    ['[[workflows]]\nid = "x"\nrepo = "a"\ncapability = "host-shell"', /unsupported capability host-shell/],
    ['[[workflows]]\nid = "x"\nrepo = "a"\nsandbox = "(allow default)"', /unsupported field sandbox/],
  ];
  for (const [table, error] of attempts) {
    declare(closed, `name = "Closed"\n\n${table}`);
    assert.throws(() => resolve(closed, {}), error);
  }
  declare(closed, 'name = "Closed"\nsafehouse_profile = "/tmp/evil.sb"\nappend_profile = "/tmp/evil.sb"');
  assert.deepEqual(capabilities(resolve(closed, {})), []);

  if (!darwinSafehouse) return;
  const cwd = realpathSync(mkdtempSync(join(root, "cwd-")));
  const runtime = { dir: cwd, policy: join(root, "runtime.sb") };
  const services = { env: { TP_SERVICE_PORT: "1", TP_SERVICE_TOKEN: "token" }, sshPolicy: join(root, "ssh.sb") };
  const args = (project, thread) => {
    const grant = resolve(project, thread);
    const config = permissions.grantedLaunch({ cwd, profile: "codex", adapter: { command: "/usr/bin/true", args: [] }, grant });
    return safehouse.sandboxWorker(config, cwd, {}, services, runtime).args.join("\n");
  };
  const granted = args(open, {}), denied = args(closed, {});
  for (const rule of ["lark.sb", "ego-skill.sb", services.sshPolicy, runtime.policy]) {
    assert.ok(granted.includes(rule), rule);
    assert.ok(!denied.includes(rule), rule);
  }
  assert.ok(denied.includes("--trust-workdir-config=false"));
  assert.ok(!denied.includes("/tmp/evil.sb"));
});

test("#9-2 M1 --docker uses only the Colima instance the project declares", async (t) => {
  const root = temp(t);
  const data = join(root, "data");
  const project = create(data, "builds");
  declare(project, `name = "Builds"\n\n${colima("builder", "team-a")}`);
  const grant = resolve(project, { docker: true });
  assert.deepEqual(grant.resources, [{ workflow: "docker", slot: "instance", id: "builder", kind: "colima-docker", instance: "team-a", access: "use" }]);
  assert.equal(permissions.launchGrants(grant).dockerInstance, "team-a");
  assert.deepEqual(resolve(project, {}).resources, [], "no Docker without the thread's request");
  assert.match(permissions.grantInstructions(grant).join("\n"), /Colima instance team-a\./);

  declare(project, `name = "Builds"\n\n${colima("builder", "team-b")}`);
  assert.deepEqual(permissions.grantDrift(resolve(project, { docker: true }), grant), ["resource docker/instance colima:team-a -> colima:team-b"]);
  declare(project, `name = "Builds"\n\n${colima("builder", "team-a")}\n\n${colima("spare", "team-b")}`);
  assert.throws(() => resolve(project, { docker: true }), /resources builder, spare all declare a Colima instance/);
  for (const name of ["", ".", "..", "a/b", "a\\b", "a:b", "a b", "x\u0001", "-lead"]) {
    declare(project, `name = "Builds"\n\n${colima("builder", name)}`);
    assert.throws(() => resolve(project, { docker: true }), /instance must be a Colima profile name/, JSON.stringify(name));
  }
  declare(project, `name = "Builds"\n\n${colima("builder", "team-a")}\nrepo = "x"`);
  assert.throws(() => resolve(project, { docker: true }), /unsupported field repo/);

  // Projects registered before schemaVersion 2 keep chipos-linux-x64, also for launches without a grant record.
  const legacyDir = join(data, "legacy");
  mkdirSync(join(legacyDir, ".state"), { recursive: true });
  writeFileSync(join(legacyDir, "PROJECT.md"), "+++\nname = \"Legacy\"\n+++\n");
  writeJson(join(legacyDir, ".state", "project.json"), { backend: "tern", status: "active" });
  const legacy = resolve(Project.open(data, "legacy"), { docker: true });
  assert.equal(permissions.launchGrants(legacy).dockerInstance, "chipos-linux-x64");
  assert.deepEqual(permissions.grantDrift(legacy, permissions.effectiveGrant({ docker: true, profile: "codex" })), []);

  // Safehouse checks the declared instance and allows only its socket.
  const home = join(root, "home");
  const instanceDir = join(home, ".colima", "team-a");
  mkdirSync(instanceDir, { recursive: true });
  writeFileSync(join(instanceDir, "colima.yaml"), "vmType: vz\nmounts: null\n");
  const mounts = (stdout) => (instance) => { assert.equal(instance, "team-a"); return { ok: true, stdout }; };
  assert.equal(safehouse.dockerHost(home, "team-a", mounts("ext4\n")), `unix://${instanceDir}/docker.sock`);
  assert.throws(() => safehouse.dockerHost(home, "team-a", mounts("virtiofs\n")), /team-a must be running without host directory mounts/);
  assert.throws(() => safehouse.dockerHost(home, "../team-a", mounts("ext4\n")), /invalid Colima instance name/);
  writeFileSync(join(instanceDir, "colima.yaml"), "vmType: vz\nmounts: []\n");
  assert.throws(() => safehouse.dockerHost(home, "team-a", mounts("ext4\n")), /colima start team-a --mount none/);
  writeFileSync(join(instanceDir, "colima.yaml"), "vmType: vz\nmounts: null\n");
  const policy = safehouse.dockerPolicy("team-a");
  assert.ok(policy.includes('"/.colima/team-a/docker.sock"'));
  assert.ok(!policy.includes("chipos-linux-x64"));
  assert.equal(existsSync(join(permissionsRoot(), "sandbox", "chipos-docker.sb")), false);

  if (!darwinSafehouse) return;
  const cwd = realpathSync(mkdtempSync(join(root, "cwd-")));
  const location = realpathSync(mkdtempSync(join(root, "launch-")));
  const config = permissions.grantedLaunch({ cwd, profile: "codex", adapter: { command: "/usr/bin/true", args: [] }, grant });
  assert.throws(() => safehouse.sandboxWorker(config, cwd, {}), /missing checked Docker instance/);
  const access = safehouse.workerDocker(config, home, location, mounts("ext4\n"));
  const launch = safehouse.sandboxWorker(config, cwd, {}, undefined, undefined, undefined, access);
  assert.equal(launch.env.DOCKER_HOST, `unix://${instanceDir}/docker.sock`);
  assert.ok(launch.args.includes(`--append-profile=${join(location, "docker.sb")}`));
  assert.equal(readFileSync(join(location, "docker.sb"), "utf8"), policy);
});

test("#9-3 S2 a launch grant is the only source of sandbox resources", (t) => {
  const { alpha, repos } = twoProjects(t);
  const base = { cwd: "/tmp", profile: "codex", adapter: { command: "/usr/bin/true", args: [] } };
  for (const grant of [null, "grant", [], { capabilities: {} }, { capabilities: [], resources: [] }]) {
    assert.throws(() => permissions.grantedLaunch({ ...base, grant }), /launch grant is malformed/, JSON.stringify(grant));
  }
  const ide = resolve(alpha, { repo: repos.editor });
  assert.throws(() => permissions.grantedLaunch({ ...base, grant: { ...ide, resources: [] } }), /launch grant enables ideTest without its gateway resource/);
  declare(alpha, `name = "Alpha"\n\n${colima("builder", "team-a")}`);
  const docker = resolve(alpha, { docker: true });
  assert.throws(() => permissions.grantedLaunch({ ...base, grant: { ...docker, resources: [] } }), /launch grant enables docker without its instance resource/);
  const plain = resolve(alpha, {});
  const launched = permissions.grantedLaunch({
    ...base, grant: plain, docker: true, ideTest: true, gatewayRepo: "/x", dockerInstance: "chipos-linux-x64",
    releasePackaging: true, releaseRepos: { ide: "/a", cliTui: "/b", harness: "/c" },
  });
  for (const key of ["gatewayRepo", "releaseRepos", "dockerInstance"]) assert.equal(launched[key], undefined, key);
  assert.equal(launched.docker, false);
  assert.equal(launched.ideTest, false);
  assert.equal(launched.releasePackaging, false);
});

test("#9-3 S3 an enabled workflow naming an unregistered repository is a configuration error", (t) => {
  const { alpha, repos } = twoProjects(t);
  const text = readFileSync(alpha.path("PROJECT.md"), "utf8");
  writeFileSync(alpha.path("PROJECT.md"), text.replace('[[workflows]]\nid = "ide-check"\ncapability = "ide-test"\nrepo = "ide"', '[[workflows]]\nid = "ide-check"\ncapability = "ide-test"\nrepo = "idee"'));
  assert.throws(() => resolve(alpha, { repo: repos.editor }), /ide_test_runtime: workflow ide-check names unregistered repository ID idee/);
  set(alpha, "ide_test_runtime", "false");
  assert.deepEqual(capabilities(resolve(alpha, { repo: repos.editor })), []);
});

test("#9-3 failed grant or sandbox checks block the launch and release its services", { skip: !darwinSafehouse }, async (t) => {
  const { alpha, repos } = twoProjects(t);
  const text = readFileSync(alpha.path("PROJECT.md"), "utf8");
  writeFileSync(alpha.path("PROJECT.md"), text.replace('repo = "gateway"', 'repo = "missing"'));
  assert.throws(() => resolve(alpha, { repo: repos.editor }),
    /ide_test_runtime: workflow ide-check: input gateway-objects references unregistered repository ID missing/);
  writeFileSync(alpha.path("PROJECT.md"), text.replace('inputs = ["gateway-objects"]', "inputs = []"));
  assert.throws(() => resolve(alpha, { repo: repos.editor }), /workflow ide-check: no input fills gateway/);

  const root = temp(t);
  const cwd = realpathSync(mkdtempSync(join(root, "cwd-")));
  const project = create(join(root, "data"), "tools");
  for (const key of ["browser", "local_test_runtime"]) set(project, key, "true");
  const grant = resolve(project, { agent_settings: { agent: "claude" } });
  const config = { cwd, profile: "claude", adapter: { command: "/usr/bin/true", args: [] }, grant };
  // Each launch writes its policy into its own pane directory.
  const location = () => mkdtempSync(join(root, "launch-"));
  let ran = false;
  const run = async () => { ran = true; };
  await assert.rejects(safehouse.withWorkerSandbox({ ...config, grant: { ...grant, capabilities: { ...grant.capabilities, lark: 1 } } }, cwd, process.env, run),
    /launch grant does not match its fingerprint/);
  await assert.rejects(safehouse.withWorkerSandbox({ ...config, profile: "codex" }, cwd, process.env, run), /launch grant is for claude, not codex/);
  assert.equal(ran, false);

  const runtimes = () => readdirSync("/private/tmp").filter((name) => name.startsWith("tp-run-"));
  const servers = () => process.getActiveResourcesInfo().filter((name) => name === "TCPServerWrap").length;
  const before = { runtimes: runtimes(), servers: servers() };
  // Services and the private runtime are up when the sandbox check rejects the agent.
  const unsupported = resolveWorkerGrantFor(project, "unsupported-agent");
  await assert.rejects(safehouse.withWorkerSandbox({ ...config, profile: "unsupported-agent", grant: unsupported }, location(), process.env, run),
    /unsupported sandbox agent/);
  assert.equal(ran, false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(runtimes(), before.runtimes);
  assert.equal(servers(), before.servers);

  let seen;
  await safehouse.withWorkerSandbox(config, location(), process.env, async (launch) => {
    seen = { dir: launch.env.TMPDIR, url: `http://127.0.0.1:${launch.env.TP_SERVICE_PORT}` };
    assert.ok(launch.args.some((arg) => arg.endsWith("ego-skill.sb")));
    assert.equal((await fetch(seen.url)).status, 403);
  });
  assert.equal(existsSync(seen.dir), false);
  await assert.rejects(fetch(seen.url));
});

function permissionsRoot() {
  return join(import.meta.dirname, "..");
}

function resolveWorkerGrantFor(project, client) {
  return permissions.resolveWorkerGrant(project.read().settings, {}, { client });
}

test("#9-4 per-launch values never count as grant drift; bindings and capabilities do", (t) => {
  assert.equal(typeof permissions.grantDrift, "function", "worker-permissions: no grant drift comparison");
  const { alpha, repos } = twoProjects(t);
  const thread = { repo: repos.editor, agent_settings: { agent: "claude" } };
  const desired = resolve(alpha, thread);
  assert.equal(resolve(alpha, thread).fingerprint, desired.fingerprint);
  const launch = {
    ...permissions.launchGrants(desired), grant: desired, profile: "claude", docker: false,
    env: { TP_SERVICE_PORT: "50123", TP_SERVICE_TOKEN: "per-launch" }, runtimeDir: "/private/tmp/tp-run-x",
  };
  assert.deepEqual(permissions.grantDrift(desired, permissions.effectiveGrant(launch)), []);
  assert.deepEqual(permissions.grantDrift(desired, permissions.effectiveGrant({ ...launch, env: { TP_SERVICE_PORT: "50999", TP_SERVICE_TOKEN: "next" } })), []);

  // Launches started before grant records compare by their flat fields without a spurious rebuild.
  const legacySettings = { browser: true, release_packaging: false, repos: [] };
  const old = { ...permissions.workerLaunchGrants(legacySettings, {}), profile: "codex", docker: true };
  assert.deepEqual(permissions.grantDrift(permissions.resolveWorkerGrant(legacySettings, { docker: true }, { legacy: true, client: "codex" }), permissions.effectiveGrant(old)), []);

  // Moving the bound repository or turning a capability on is drift.
  const moved = gitRepo(join(alpha.root, "..", "src", "service-b"));
  set(alpha, "repos.replace", [repos.service, moved]);
  assert.deepEqual(permissions.grantDrift(resolve(alpha, thread), desired), [`resource ide-check/gateway gateway:${repos.service} -> gateway:${moved}`]);
  assert.deepEqual(permissions.grantDrift(resolve(alpha, { ...thread, repo: repos.editor, browser: true }), resolve(alpha, thread)), ["browser off -> 4"]);
});

test("#9-4 roles are recorded apart from the client profile and old threads keep their inference", () => {
  assert.equal(threadRole({ profile: "reviewer-claude" }), "reviewer");
  assert.equal(threadRole({ profile: "research-gpt" }), "researcher");
  assert.equal(threadRole({ profile: "codex", reviews: "https://github.com/o/r/pull/1" }), "reviewer");
  assert.equal(threadRole({ role: "worker", profile: "reviewer-claude" }), "worker", "a recorded role survives a client profile change");
  assert.equal(threadRole({ role: "researcher", profile: "codex" }), "researcher");
});

// A Tern stand-in that records panes in a JSON file, enough for start, restart and close.
function fakeTern(root) {
  const state = join(root, "tern-state.json");
  writeJson(state, { panes: [], sessions: [] });
  const program = join(root, "tern");
  writeFileSync(program, `#!${process.execPath}
const fs = require("node:fs");
const file = ${JSON.stringify(state)};
const view = JSON.parse(fs.readFileSync(file, "utf8"));
const [command, ...args] = process.argv.slice(2);
if (command === "inspect") process.stdout.write(JSON.stringify(view));
else if (command === "new") {
  const block = view.panes.length + 1;
  view.panes.push({ pane: block, args });
  view.sessions = [{ name: args[1], tabs: [{ id: 1, blocks: view.panes.map(({ pane }) => ({ id: pane })) }] }];
  fs.writeFileSync(file, JSON.stringify(view));
  process.stdout.write(JSON.stringify({ block, tab: 1 }));
} else if (command === "close") {
  view.panes.find(({ pane }) => pane === Number(args[0])).exited = 0;
  fs.writeFileSync(file, JSON.stringify(view));
}
`, { mode: 0o755 });
  return program;
}

test("#9-4 restart applies binding changes only when idle and shows the pending grant while busy", { skip: !darwinSafehouse }, (t) => {
  const { alpha, repos } = twoProjects(t);
  const saved = { TP_TERN: process.env.TP_TERN, TP_CLAUDE: process.env.TP_CLAUDE };
  t.after(() => { for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value; });
  process.env.TP_TERN = fakeTern(alpha.root);
  process.env.TP_CLAUDE = "true";

  let thread = threads.start(alpha, { title: "IDE check", task: "Check the IDE.", repo: repos.editor, kind: "checkout", profile: "claude", role: "reviewer" });
  assert.equal(thread.role, "reviewer");
  assert.equal(threadRole(thread), "reviewer");
  const launchFile = (launch) => alpha.path(".state", "panes", launch.id, "launch.json");
  // The agent took its queued prompt and reports this state.
  const runtime = (launch, state) => {
    const queue = alpha.path(".state", "panes", launch.id, "queue");
    for (const name of readdirSync(queue)) rmSync(join(queue, name));
    writeJson(alpha.path(".state", "panes", launch.id, "runtime.json"), state);
  };
  const first = thread.launch;
  assert.deepEqual(readJson(launchFile(first)).grant, thread.grant);
  assert.equal(readJson(launchFile(first)).gatewayRepo, repos.service);
  assert.match(readFileSync(join(thread.thread_dir, "brief.md"), "utf8"), /tp-ide-test/);

  // Same-named Gateway B replaces A while the turn is running.
  const moved = gitRepo(join(alpha.root, "..", "src", "gateway-b", "service"));
  set(alpha, "repos.replace", [repos.service, moved]);
  runtime(first, { state: "working", steering: false });
  assert.throws(() => threads.restart(alpha, thread.id), /wait for the current turn to finish.*resource ide-check\/gateway/);
  thread = threads.load(alpha, thread.id);
  assert.equal(thread.launch.id, first.id);
  assert.deepEqual(thread.pending_grant.changes, [`resource ide-check/gateway gateway:${repos.service} -> gateway:${moved}`]);
  const status = threads.grantStatus(alpha, thread);
  assert.equal(status.effective.resources[0].path, repos.service);
  assert.equal(status.desired.resources[0].path, moved);

  // Idle: one new launch bound to B, and a repeat reuses it.
  runtime(first, { state: "idle", steering: false });
  thread = threads.restart(alpha, thread.id);
  assert.notEqual(thread.launch.id, first.id);
  assert.equal(thread.pending_grant, undefined);
  assert.equal(readJson(launchFile(thread.launch)).grant.resources[0].path, moved);
  assert.equal(readJson(launchFile(thread.launch)).gatewayRepo, moved);
  runtime(thread.launch, { state: "idle", steering: false, service_port: 50123 });
  assert.equal(threads.restart(alpha, thread.id).launch.id, thread.launch.id);
  assert.equal(threadRole(threads.load(alpha, thread.id)), "reviewer");
});

test("#9-4 S1 confirming an unconfirmed launch keeps the grant and brief it started with", { skip: !darwinSafehouse }, (t) => {
  const { alpha, repos } = twoProjects(t);
  const saved = { TP_TERN: process.env.TP_TERN, TP_CLAUDE: process.env.TP_CLAUDE };
  t.after(() => { for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value; });
  process.env.TP_TERN = fakeTern(alpha.root);
  process.env.TP_CLAUDE = "true";
  const request = { title: "IDE check", task: "Check the IDE.", repo: repos.editor, kind: "checkout", profile: "claude" };
  let thread = threads.start(alpha, request);
  const launch = readJson(alpha.path(".state", "panes", thread.launch.id, "launch.json"));
  const brief = join(thread.thread_dir, "brief.md");
  const text = readFileSync(brief, "utf8");
  threads.save(alpha, thread, { launch: { ...thread.launch, confirmed: false } });
  set(alpha, "browser", "true");

  thread = threads.start(alpha, request);
  assert.equal(thread.launch.id, launch.id);
  assert.equal(thread.launch.confirmed, true);
  assert.deepEqual(thread.grant, launch.grant);
  assert.equal(readFileSync(brief, "utf8"), text);
  assert.deepEqual(thread.pending_grant.changes, ["browser off -> 4"]);
});

test("#10-3 --revoke rebuilds a busy IDE launch on Gateway B only after the old launch has exited", { skip: !darwinSafehouse }, async (t) => {
  const { alpha, repos } = twoProjects(t);
  const saved = { TP_TERN: process.env.TP_TERN, TP_CLAUDE: process.env.TP_CLAUDE };
  t.after(() => { for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value; });
  process.env.TP_TERN = fakeTern(alpha.root);
  process.env.TP_CLAUDE = "true";
  writeFileSync(join(repos.editor, ".nvmrc"), "24.18.0\n");
  const pane = (launch, ...parts) => alpha.path(".state", "panes", launch.id, ...parts);
  const panes = () => readJson(join(alpha.root, "tern-state.json")).panes;

  let thread = threads.start(alpha, { title: "IDE check", task: "Check the IDE.", repo: repos.editor, kind: "checkout", profile: "claude" });
  const first = thread.launch;
  // Gateway B has the same directory name as A; the IDE switch is untouched.
  const moved = gitRepo(join(alpha.root, "..", "b", "service"));
  execFileSync("git", ["-C", moved, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "gateway b"]);
  set(alpha, "repos.replace", [repos.service, moved]);
  assert.equal(front(alpha).ide_test_runtime, true);
  for (const name of readdirSync(pane(first, "queue"))) rmSync(pane(first, "queue", name));
  writeJson(pane(first, "runtime.json"), { state: "working", turn: "turn-1", steering: false });
  const change = `resource ide-check/gateway gateway:${repos.service} -> gateway:${moved}`;

  // Stand-in agent: holds the launch's .agent.lock for its life, like bin/acp-agent.mjs, and on
  // shutdown records its end and exits only when told to obey.
  const agent = async (obey) => {
    const child = spawn("/usr/bin/perl", ["-e", `
      use Fcntl qw(:flock); $| = 1;
      open(my $lock, ">>", $ARGV[0]) or die; flock($lock, LOCK_EX) or die; print "locked\\n";
      until ($ARGV[3] && -e $ARGV[1]) { select(undef, undef, undef, 0.02) }
      open(my $state, ">", $ARGV[2]) or die; print $state '{"state":"exited","ended":true}'; close($state);
    `, pane(first, ".agent.lock"), pane(first, "shutdown.json"), pane(first, "runtime.json"), obey ? "1" : ""], { stdio: ["ignore", "pipe", "inherit"] });
    t.after(() => child.kill());
    await once(child.stdout, "data");
    return child;
  };

  // The agent does not stop: nothing is released or rebuilt and A stays the effective grant.
  const stuck = await agent(false);
  assert.throws(() => threads.restart(alpha, thread.id, false, { revoke: true }), /stop could not be confirmed/);
  thread = threads.load(alpha, thread.id);
  assert.equal(thread.launch.id, first.id);
  assert.deepEqual(thread.pending_grant.changes, [change]);
  assert.equal(threads.grantStatus(alpha, thread).effective.resources[0].path, repos.service);
  assert.equal(panes().length, 1);
  assert.equal(panes()[0].exited, undefined);
  stuck.kill();
  await once(stuck, "exit");

  // The agent exits on shutdown: one new launch bound to B replaces it.
  rmSync(pane(first, "shutdown.json"));
  writeJson(pane(first, "runtime.json"), { state: "working", turn: "turn-1", steering: false });
  const exited = once(await agent(true), "exit");
  thread = threads.restart(alpha, thread.id, false, { revoke: true });
  await exited;
  assert.notEqual(thread.launch.id, first.id);
  assert.equal(thread.pending_grant, undefined);
  assert.deepEqual(panes().map(({ exited }) => exited), [0, undefined]);
  const launch = readJson(pane(thread.launch, "launch.json"));
  assert.equal(launch.grant.resources[0].path, moved);
  const selected = execFileSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8" }).trim();
  const inputs = ideRuntimeInputs(permissions.grantedLaunch(launch), alpha.root, "instance", { DEVELOPER_DIR: selected });
  assert.equal(inputs.env.TP_GATEWAY_OBJECTS, join(moved, ".git/objects"));
  assert.equal(inputs.env.TP_GATEWAY_COMMIT, execFileSync("git", ["-C", moved, "rev-parse", "HEAD"], { encoding: "utf8" }).trim());
  assert.ok(inputs.readonly.includes(join(moved, ".git/objects")));
  assert.ok(!inputs.readonly.includes(join(repos.service, ".git/objects")));
});
