// #11: joint offline packaging uses only the inputs, Colima instance and workspace root that a
// project's own release workflow declares. A ChipOS-style legacy project and an independent
// project `acme` run side by side through the same resolver, host checks and Safehouse launch.
// Namespace imports keep each case reporting its own gap on a baseline without these exports.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { REPO, splitFront, writeJson } from "../orchestrator/lib.mjs";
import { Project, create, set } from "../orchestrator/project.mjs";
import * as release from "../orchestrator/release-runtime.mjs";
import * as safehouse from "../orchestrator/safehouse.mjs";
import { resolveGrant } from "../orchestrator/threads.mjs";
import * as permissions from "../orchestrator/worker-permissions.mjs";
import { startWorkerServices } from "../orchestrator/worker-services.mjs";

const mac = process.platform === "darwin";
const darwinSafehouse = mac && (() => {
  try { return Boolean(execFileSync("which", ["safehouse"], { encoding: "utf8" }).trim()); } catch { return false; }
})();
const packagingTools = join(REPO, "bin/packaging-tools");

function temp(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-release-wf-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function gitRepo(path) {
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "--quiet", path]);
  return realpathSync(path);
}

function declare(project, text) {
  const body = splitFront(readFileSync(project.path("PROJECT.md"), "utf8")).body;
  writeFileSync(project.path("PROJECT.md"), `+++\n${text.trim()}\n+++\n${body}`);
}

const capabilities = (grant) => Object.keys(grant.capabilities).sort();

function acmeFront(paths, { instance = "acme-release", workspace = paths.workspace, scripts = "scripts", extra = "" } = {}) {
  return `
name = "Acme"
release_packaging = true

${Object.entries({ scripts: paths.scripts, app: paths.app, engine: paths.engine, tools: paths.tools })
    .map(([id, path]) => `[[repos]]\nid = "${id}"\npath = "${path}"`).join("\n\n")}

[[resources]]
id = "app-src"
kind = "git-checkout-read"
repo = "app"
slot = "app"

[[resources]]
id = "engine-src"
kind = "git-checkout-read"
repo = "engine"

[[resources]]
id = "release-vm"
kind = "colima-release"
instance = "${instance}"
workspace = "${workspace}"
${extra}
[[workflows]]
id = "pack"
capability = "release-packaging"
repo = "${scripts}"
inputs = ["app-src", "engine-src", "release-vm"]
`;
}

// chipos: a project registered before schemaVersion 2 that keeps the original ChipOS bindings.
// acme: a schemaVersion 2 project with its own script repository, inputs, instance and workspace.
function twoProjects(t) {
  const root = temp(t);
  const chipos = {
    script: gitRepo(join(root, "chipos", "global_script")), ide: gitRepo(join(root, "chipos", "ide-dsh")),
    cliTui: gitRepo(join(root, "chipos", "ide-dsh-cli-tui")), harness: gitRepo(join(root, "chipos", "harness-cordis-based")),
  };
  const acme = {
    scripts: gitRepo(join(root, "acme", "pack-scripts")), app: gitRepo(join(root, "acme", "app")),
    engine: gitRepo(join(root, "acme", "engine")), tools: gitRepo(join(root, "acme", "tools")),
    workspace: join(root, "acme-release-work"),
  };
  mkdirSync(acme.workspace);
  mkdirSync(join(root, "chipos", ".tp-release-work"));
  const data = join(root, "data");
  const legacyDir = join(data, "chipos");
  mkdirSync(join(legacyDir, ".state"), { recursive: true });
  writeFileSync(join(legacyDir, "PROJECT.md"), `+++\nrelease_packaging = true\n\n${Object.values(chipos).map((path) => `[[repos]]\npath = "${path}"`).join("\n\n")}\n+++\n`);
  writeJson(join(legacyDir, ".state", "project.json"), { backend: "tern", status: "active" });
  const project = create(data, "acme", { repos: [acme.scripts, acme.app, acme.engine, acme.tools] });
  declare(project, acmeFront(acme));
  return { root, data, chipos, acme, chiposProject: Project.open(data, "chipos"), acmeProject: project };
}

test("#11-1 each project's release workflow binds only its own inputs, instance and workspace", (t) => {
  const { root, chipos, acme, chiposProject, acmeProject } = twoProjects(t);

  const packing = resolveGrant(acmeProject, { repo: acme.scripts });
  assert.deepEqual(capabilities(packing), ["releasePackaging", "testRuntime"]);
  assert.deepEqual(packing.resources, [
    { workflow: "pack", slot: "app", id: "app-src", kind: "git-checkout-read", repo: "app", path: acme.app, access: "read", pinsNode: true },
    { workflow: "pack", slot: "engine-src", id: "engine-src", kind: "git-checkout-read", repo: "engine", path: acme.engine, access: "read" },
    { workflow: "pack", slot: "instance", id: "release-vm", kind: "colima-release", path: acme.workspace, instance: "acme-release", access: "use" },
  ]);
  const flat = permissions.launchGrants(packing);
  assert.deepEqual(flat.releaseInputs, { app: acme.app, "engine-src": acme.engine });
  assert.equal(flat.releaseNode, acme.app, "the first declared input pins Node");
  assert.equal(flat.releaseInstance, "acme-release");
  assert.equal(flat.releaseWorkspace, acme.workspace);
  const brief = permissions.grantInstructions(packing).join("\n");
  assert.match(brief, /TP_RELEASE_APP_REPO, TP_RELEASE_ENGINE_SRC_REPO are read-only inputs/);
  assert.match(brief, /Colima instance acme-release/);
  assert.doesNotMatch(brief, /global_script|chipos/i);

  // Threads in another repository of the same project, or without a repository, get nothing.
  for (const thread of [{ repo: acme.app }, { repo: acme.tools }, {}, { repo: acme.app, docker: false }]) {
    const grant = resolveGrant(acmeProject, thread);
    assert.deepEqual(capabilities(grant), [], JSON.stringify(thread));
    assert.deepEqual(grant.resources, []);
    assert.equal(permissions.launchGrants(grant).releasePackaging, false);
  }
  // The release instance is never handed to a plain --docker thread.
  assert.throws(() => resolveGrant(acmeProject, { repo: acme.tools, docker: true }), /--docker requires a \[\[resources\]\] entry with kind = "colima-docker"/);

  // The legacy ChipOS project keeps its original instance and workspace beside ide-dsh.
  const legacy = resolveGrant(chiposProject, { repo: chipos.script });
  const legacyFlat = permissions.launchGrants(legacy);
  assert.deepEqual(legacyFlat.releaseInputs, { ide: chipos.ide, "cli-tui": chipos.cliTui, harness: chipos.harness });
  assert.equal(legacyFlat.releaseNode, chipos.ide);
  assert.equal(legacyFlat.releaseInstance, "chipos-release-x64");
  assert.equal(legacyFlat.releaseWorkspace, join(root, "chipos", ".tp-release-work"));
  assert.match(permissions.grantInstructions(legacy).join("\n"), /TP_RELEASE_CLI_TUI_REPO, TP_RELEASE_HARNESS_REPO, TP_RELEASE_IDE_REPO are read-only inputs/);
  assert.deepEqual(capabilities(resolveGrant(chiposProject, { repo: chipos.ide })), []);
  // A launch recorded before grant records compares equal to the same legacy binding.
  const old = {
    profile: "codex", testRuntime: true, testRuntimeVersion: 1, releasePackaging: true, releasePackagingVersion: 1,
    releaseRepos: { ide: chipos.ide, cliTui: chipos.cliTui, harness: chipos.harness },
  };
  assert.deepEqual(permissions.grantDrift(legacy, permissions.effectiveGrant(old)), []);

  // Neither project sees the other's resources.
  assert.ok(!JSON.stringify(packing).includes("chipos"));
  assert.ok(!JSON.stringify(legacy).includes("acme"));
});

test("#11-1 release declarations name only host-implemented resources with a safe shape", (t) => {
  const { acme, acmeProject } = twoProjects(t);
  const attempts = [
    [{ workspace: "relative/work" }, /release-vm: workspace must be an absolute path/],
    [{ workspace: acme.workspace + ":x" }, /release-vm: workspace must be an absolute path/],
    [{ instance: "../chipos-release-x64" }, /release-vm: instance must be a Colima profile name/],
    [{ extra: 'mounts = ["/"]\n' }, /release-vm: unsupported field mounts/],
    [{ workspace: join(acme.workspace, "missing") }, /workflow pack: input release-vm: ENOENT/],
  ];
  for (const [options, error] of attempts) {
    declare(acmeProject, acmeFront(acme, options));
    assert.throws(() => resolveGrant(acmeProject, { repo: acme.scripts }), error, JSON.stringify(options));
  }
  const front = acmeFront(acme);
  declare(acmeProject, front.replace('inputs = ["app-src", "engine-src", "release-vm"]', 'inputs = ["app-src", "engine-src"]'));
  assert.throws(() => resolveGrant(acmeProject, { repo: acme.scripts }), /workflow pack: no input fills instance/);
  declare(acmeProject, front.replace('inputs = ["app-src", "engine-src", "release-vm"]', 'inputs = ["release-vm"]'));
  assert.throws(() => resolveGrant(acmeProject, { repo: acme.scripts }), /workflow pack: no git-checkout-read input/);
  declare(acmeProject, front.replace('slot = "app"', 'slot = "instance"'));
  assert.throws(() => resolveGrant(acmeProject, { repo: acme.scripts }), /input app-src \(git-checkout-read\) needs a slot/);
  declare(acmeProject, front.replace('slot = "app"', 'slot = "App Repo"'));
  assert.throws(() => resolveGrant(acmeProject, { repo: acme.scripts }), /input app-src \(git-checkout-read\) needs a slot/);
});

test("#11-3 changing the script, an input, the instance or the workspace only touches the project's registration and is drift", (t) => {
  const { root, chipos, acme, chiposProject, acmeProject } = twoProjects(t);
  const thread = { repo: acme.scripts };
  const before = resolveGrant(acmeProject, thread);
  const chiposBefore = resolveGrant(chiposProject, { repo: chipos.script }).fingerprint;
  const nextWork = join(root, "acme-release-next");
  mkdirSync(nextWork);

  declare(acmeProject, acmeFront(acme, { instance: "acme-next" }));
  assert.deepEqual(permissions.grantDrift(resolveGrant(acmeProject, thread), before),
    [`resource pack/instance colima:acme-release@${acme.workspace} -> colima:acme-next@${acme.workspace}`]);
  declare(acmeProject, acmeFront(acme, { workspace: nextWork }));
  assert.deepEqual(permissions.grantDrift(resolveGrant(acmeProject, thread), before),
    [`resource pack/instance colima:acme-release@${acme.workspace} -> colima:acme-release@${nextWork}`]);

  // Moving an input repository keeps its ID and binds the new checkout.
  declare(acmeProject, acmeFront(acme));
  const engineNext = gitRepo(join(root, "acme", "engine-next"));
  set(acmeProject, "repos.replace", [acme.engine, engineNext]);
  assert.deepEqual(permissions.grantDrift(resolveGrant(acmeProject, thread), before), [`resource pack/engine-src engine:${acme.engine} -> engine:${engineNext}`]);

  // Moving the workflow to another script repository moves the grant with it.
  declare(acmeProject, acmeFront(acme, { scripts: "tools" }));
  assert.deepEqual(capabilities(resolveGrant(acmeProject, thread)), []);
  assert.deepEqual(capabilities(resolveGrant(acmeProject, { repo: acme.tools })), ["releasePackaging", "testRuntime"]);

  assert.equal(resolveGrant(chiposProject, { repo: chipos.script }).fingerprint, chiposBefore, "acme's changes never touch chipos");
});

test("#11-2 the host checks the declared instance's config and live mounts and the workspace boundary", { skip: !mac }, (t) => {
  const { root, acme, acmeProject } = twoProjects(t);
  const home = join(root, "home");
  const instanceDir = join(home, ".colima", "acme-release");
  mkdirSync(instanceDir, { recursive: true });
  writeFileSync(join(instanceDir, "colima.yaml"), `mounts:\n  - location: ${acme.workspace}\n    writable: true\n`);
  const live = (stdout, ok = true) => (args) => {
    assert.deepEqual(args.slice(0, 4), ["ssh", "-p", "acme-release", "--"]);
    return { ok, stdout };
  };
  assert.equal(release.releaseDockerHost(home, "acme-release", acme.workspace, live(`${acme.workspace} virtiofs mount0\n`)),
    `unix://${instanceDir}/docker.sock`);
  assert.throws(() => release.releaseDockerHost(home, "acme-release", acme.workspace, live(`${acme.workspace} virtiofs mount0\n/Users virtiofs mount1\n`)),
    /acme-release must be running with only/);
  assert.throws(() => release.releaseDockerHost(home, "acme-release", acme.workspace, live("", false)), /acme-release live mount check failed/);
  writeFileSync(join(instanceDir, "colima.yaml"), `mounts:\n  - location: ${root}\n`);
  assert.throws(() => release.releaseDockerHost(home, "acme-release", acme.workspace, () => assert.fail("config is checked first")),
    /acme-release colima.yaml must mount only/);
  assert.throws(() => release.releaseDockerHost(home, "../x", acme.workspace, () => assert.fail()), /invalid Colima instance name/);

  // The declared workspace root may be neither the home directory nor overlap an input.
  writeFileSync(join(acme.app, ".nvmrc"), `${process.versions.node}\n`);
  const config = (workspace) => ({
    ...permissions.grantedLaunch({ cwd: acme.scripts, profile: "codex", title: "t-0001", adapter: { command: "/usr/bin/true", args: [] },
      grant: resolveGrant(acmeProject, { repo: acme.scripts }) }),
    releaseWorkspace: workspace,
  });
  const unreachable = () => assert.fail("the Docker host is checked after the workspace");
  for (const workspace of [home, join(root, "acme")]) {
    assert.throws(() => release.prepareReleasePackaging(config(workspace), home, process.env, unreachable), /unsafe release workspace root/, workspace);
  }
  assert.throws(() => release.prepareReleasePackaging(config(join(home, ".colima")), home, process.env, unreachable), /unsafe release workspace root/);
});

// A fake host HOME with the Node version pinned by the first input and the declared instance.
function releaseHost(root, acme) {
  const home = join(root, "home");
  const nodeBin = join(home, ".local/share/mise/installs/node", process.versions.node, "bin");
  mkdirSync(nodeBin, { recursive: true });
  writeFileSync(join(nodeBin, "node"), "#!/bin/sh\n", { mode: 0o700 });
  writeFileSync(join(acme.app, ".nvmrc"), `${process.versions.node}\n`);
  mkdirSync(join(home, ".colima", "acme-release"), { recursive: true });
  writeFileSync(join(home, ".colima", "acme-release", "colima.yaml"), `mounts:\n  - location: ${acme.workspace}\n`);
  return { home, nodeBin };
}

test("#11-1 #11-2 only the release launch gets its tools, hdiutil bridge and instance socket; failures release services", { skip: !darwinSafehouse }, async (t) => {
  const { root, chipos, acme, acmeProject } = twoProjects(t);
  const { home, nodeBin } = releaseHost(root, acme);
  const threadDir = join(root, "thread");
  mkdirSync(threadDir);
  const base = { cwd: acme.scripts, profile: "codex", title: "t-0001", brief: join(threadDir, "brief.md"),
    additionalDirectories: [threadDir], adapter: { command: "/usr/bin/true", args: [] } };
  const location = (name) => { const path = acmeProject.path(".state", "panes", name); mkdirSync(path, { recursive: true }); return path; };
  const prepare = (stdout) => (config, _home, env) => release.prepareReleasePackaging(config, home, env,
    (actualHome, instance, workspace) => release.releaseDockerHost(actualHome, instance, workspace, () => ({ ok: true, stdout })));
  const grant = resolveGrant(acmeProject, { repo: acme.scripts, agent_settings: { agent: "codex" } });
  const runtimes = () => readdirSync("/private/tmp").filter((name) => name.startsWith("tp-run-")).sort();
  const servers = () => process.getActiveResourcesInfo().filter((name) => name === "TCPServerWrap").length;
  const idle = { runtimes: runtimes(), servers: servers() };

  const post = (url, token, args) => fetch(url, {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ action: "hdiutil", args, cwd: acme.scripts }),
  });
  const createArgs = (src, dest) => ["create", "-volname", "Acme", "-srcfolder", src, "-fs", "HFS+", "-format", "UDZO", "-ov", dest];
  let seen;
  const packLocation = location("pack");
  await safehouse.withWorkerSandbox({ ...base, grant }, packLocation, process.env, async (launch) => {
    const workDir = join(acme.workspace, "t-0001");
    seen = { url: `http://127.0.0.1:${launch.env.TP_SERVICE_PORT}`, runtime: launch.env.TMPDIR };
    assert.deepEqual(launch.env.PATH.split(delimiter).slice(0, 2), [packagingTools, nodeBin]);
    assert.equal(launch.env.DOCKER_HOST, `unix://${home}/.colima/acme-release/docker.sock`);
    assert.equal(launch.env.TP_RELEASE_WORKSPACE, workDir);
    assert.equal(launch.env.TP_RELEASE_APP_REPO, acme.app);
    assert.equal(launch.env.TP_RELEASE_ENGINE_SRC_REPO, acme.engine);
    assert.ok(launch.args.includes(`--add-dirs=${threadDir}:${workDir}`));
    const readonly = launch.args.find((arg) => arg.startsWith("--add-dirs-ro=")).split(":");
    assert.ok(readonly.includes(acme.app) && readonly.includes(acme.engine));
    assert.ok(!readonly.includes(acme.tools) && !readonly.includes(chipos.ide));
    // The Seatbelt rule for the instance socket is generated for this launch only.
    const policy = join(packLocation, "docker.sb");
    assert.ok(launch.args.includes(`--append-profile=${policy}`));
    assert.ok(readFileSync(policy, "utf8").includes('"/.colima/acme-release/docker.sock"'));
    assert.ok(!launch.args.some((arg) => /chipos/.test(arg)), "no ChipOS policy or path reaches acme");
    // The hdiutil bridge serves only this launch's writable roots.
    const token = launch.env.TP_SERVICE_TOKEN;
    mkdirSync(join(workDir, "payload"));
    for (const target of [join(root, "chipos", ".tp-release-work", "x.dmg"), join(acme.app, "x.dmg"), join(acme.workspace, "other.dmg")]) {
      const response = await post(seen.url, token, createArgs(join(workDir, "payload"), target));
      assert.equal(response.status, 400, target);
      assert.match(await response.text(), /outside this thread's writable directories/);
    }
    assert.equal((await post(seen.url, token, ["attach", join(workDir, "x.dmg")])).status, 400);
  }, prepare(`${acme.workspace} virtiofs mount0\n`));
  await assert.rejects(fetch(seen.url));
  assert.equal(existsSync(seen.runtime), false);

  // A thread outside the workflow gets neither the tools, the bridge nor the instance socket.
  const other = permissions.grantedLaunch({ ...base, cwd: acme.tools, grant: resolveGrant(acmeProject, { repo: acme.tools, agent_settings: { agent: "codex" } }) });
  assert.equal(other.releasePackaging, false);
  const plainLocation = location("plain");
  await safehouse.withWorkerSandbox(other, plainLocation, process.env, async (launch) => {
    assert.ok(!launch.env.PATH.split(delimiter).includes(packagingTools));
    assert.equal(launch.env.DOCKER_HOST, undefined);
    assert.equal(launch.env.TP_RELEASE_WORKSPACE, undefined);
    assert.ok(!launch.args.some((arg) => arg.includes("docker.sb")));
  });
  assert.equal(existsSync(join(plainLocation, "docker.sb")), false);
  const services = await startWorkerServices({ ...other, internalSsh: false });
  t.after(() => services.close());
  assert.equal((await post(`http://127.0.0.1:${services.env.TP_SERVICE_PORT}`, services.env.TP_SERVICE_TOKEN, ["verify", "x.dmg"])).status, 403);
  await services.close();

  // A failed live mount check blocks the launch before anything runs; a failing run releases services.
  let ran = false;
  await assert.rejects(safehouse.withWorkerSandbox({ ...base, grant }, location("bad-mounts"), process.env, async () => { ran = true; },
    prepare(`${acme.workspace} virtiofs mount0\n${home} virtiofs mount1\n`)), /acme-release must be running with only/);
  assert.equal(ran, false);
  await assert.rejects(safehouse.withWorkerSandbox({ ...base, grant }, location("failing"), process.env, async (launch) => {
    seen = { url: `http://127.0.0.1:${launch.env.TP_SERVICE_PORT}`, runtime: launch.env.TMPDIR };
    throw new Error("packaging crashed");
  }, prepare(`${acme.workspace} virtiofs mount0\n`)), /packaging crashed/);
  await assert.rejects(fetch(seen.url));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(runtimes(), idle.runtimes);
  assert.equal(servers(), idle.servers);
});
