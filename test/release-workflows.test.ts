// #11: joint offline packaging uses only the inputs, Colima instance and workspace root that a
// project's own release workflow declares. A ChipOS-style legacy project and an independent
// project `acme` run side by side through the same resolver, host checks and Safehouse launch.
// Namespace imports keep each case reporting its own gap on a baseline without these exports.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { REPO, splitFront, writeJson, type ShellResult } from "../orchestrator/lib.ts";
import { Project, create, set } from "../orchestrator/project.ts";
import * as release from "../orchestrator/release-runtime.ts";
import * as safehouse from "../orchestrator/safehouse.ts";
import { resolveGrant } from "../orchestrator/threads.ts";
import * as permissions from "../orchestrator/worker-permissions.ts";
import { validateHdiutilArgs } from "../orchestrator/worker-hdiutil.ts";
import { startWorkerServices } from "../orchestrator/worker-services.ts";
import type { GrantRequest } from "../orchestrator/worker-permissions.ts";
import type { Grant, LaunchConfig } from "../orchestrator/types.ts";

const mac = process.platform === "darwin";
const darwinSafehouse = mac && (() => {
  try { return Boolean(execFileSync("which", ["safehouse"], { encoding: "utf8" }).trim()); } catch { return false; }
})();
const packagingTools = join(REPO, "bin/packaging-tools");

function temp(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-release-wf-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function gitRepo(path: string) {
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "--quiet", path]);
  return realpathSync(path);
}

function declare(project: Project, text: string) {
  const body = splitFront(readFileSync(project.path("PROJECT.md"), "utf8"))!.body;
  writeFileSync(project.path("PROJECT.md"), `+++\n${text.trim()}\n+++\n${body}`);
}

const capabilities = (grant: Grant) => Object.keys(grant.capabilities).sort();

type FrontOptions = { instance?: string; workspace?: string; scripts?: string; extra?: string };

function acmeFront(paths: Record<string, string>, { instance = "acme-release", workspace = paths.workspace, scripts = "scripts", extra = "" }: FrontOptions = {}) {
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
function twoProjects(t: TestContext) {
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
    { workflow: "pack", slot: "script", id: "scripts", kind: "workflow-repo", repo: "scripts", path: acme.scripts, access: "run" },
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
  for (const thread of [{ repo: acme.app }, { repo: acme.tools }, {}, { repo: acme.app, docker: false }] as GrantRequest[]) {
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
  // A launch recorded before grant records matches the legacy inputs and instance; only the script
  // identity it never recorded differs, so it is rebuilt once.
  const old = {
    profile: "codex", testRuntime: true, testRuntimeVersion: 4, releasePackaging: true, releasePackagingVersion: 1,
    releaseRepos: { ide: chipos.ide, cliTui: chipos.cliTui, harness: chipos.harness },
  };
  assert.deepEqual(permissions.grantDrift(legacy, permissions.effectiveGrant(old as LaunchConfig)), [`resource release-packaging/script none -> global_script:${chipos.script}`]);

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
  ] as [FrontOptions, RegExp][];
  for (const [options, error] of attempts) {
    declare(acmeProject, acmeFront(acme, options));
    assert.throws(() => resolveGrant(acmeProject, { repo: acme.scripts }), error, JSON.stringify(options));
  }
  // S2: the workspace must be declared by its canonical path, not through a symbolic link.
  const alias = join(dirname(acme.workspace), "release-alias");
  symlinkSync(acme.workspace, alias);
  for (const workspace of [alias, join(alias, "."), acme.workspace + "/"]) {
    declare(acmeProject, acmeFront(acme, { workspace }));
    assert.throws(() => resolveGrant(acmeProject, { repo: acme.scripts }), /release-vm: workspace .* must be its canonical path .* without symbolic links/, workspace);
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
  const moved = resolveGrant(acmeProject, { repo: acme.tools });
  assert.deepEqual(capabilities(moved), ["releasePackaging", "testRuntime"]);
  // S1: the script repository is part of the grant record, so its fingerprint and drift name it.
  assert.notEqual(moved.fingerprint, before.fingerprint);
  assert.deepEqual(permissions.grantDrift(moved, before), [`resource pack/script scripts:${acme.scripts} -> tools:${acme.tools}`]);

  assert.equal(resolveGrant(chiposProject, { repo: chipos.script }).fingerprint, chiposBefore, "acme's changes never touch chipos");
});

// A fake host HOME with the Node version pinned by the first input, a host build cache and the
// declared instance's saved config.
function releaseHost(root: string, acme: Record<string, string>) {
  const home = join(root, "home");
  const nodeBin = join(home, ".local/share/mise/installs/node", process.versions.node, "bin");
  mkdirSync(nodeBin, { recursive: true });
  mkdirSync(join(home, "Library/Caches/electron"), { recursive: true });
  writeFileSync(join(nodeBin, "node"), "#!/bin/sh\n", { mode: 0o700 });
  writeFileSync(join(acme.app, ".nvmrc"), `${process.versions.node}\n`);
  const instanceDir = join(home, ".colima", "acme-release");
  mkdirSync(instanceDir, { recursive: true });
  writeFileSync(join(instanceDir, "colima.yaml"), `mounts:\n  - location: ${acme.workspace}\n    writable: true\n`);
  return { home, nodeBin, instanceDir };
}

const releaseConfig = (project: Project, repo: string, overrides: Partial<LaunchConfig> = {}) => ({
  ...permissions.grantedLaunch<LaunchConfig>({ cwd: repo, profile: "codex", title: "t-0001", adapter: { command: "/usr/bin/true", args: [] },
    grant: resolveGrant(project, { repo }) }),
  ...overrides,
});

test("#11-2 S3 the host checks the declared instance's writable config and live mounts", { skip: !mac }, (t) => {
  const { root, acme } = twoProjects(t);
  const { home, instanceDir } = releaseHost(root, acme);
  const live = (stdout: string, ok = true) => (args: string[]) => {
    assert.deepEqual(args, ["ssh", "-p", "acme-release", "--", "findmnt", "-rn", "-t", "virtiofs,9p,sshfs,fuse.sshfs", "-o", "TARGET,FSTYPE,SOURCE,OPTIONS"]);
    return { ok, stdout } as ShellResult;
  };
  const share = `${acme.workspace} virtiofs mount0 rw,relatime\n`;
  assert.equal(release.releaseDockerHost(home, "acme-release", acme.workspace, live(share)), `unix://${instanceDir}/docker.sock`);
  assert.throws(() => release.releaseDockerHost(home, "acme-release", acme.workspace, live(`${share}/Users virtiofs mount1 rw\n`)),
    /acme-release must be running with only/);
  assert.throws(() => release.releaseDockerHost(home, "acme-release", acme.workspace, live(share.replace("rw,", "ro,"))),
    /acme-release mounts .* read-only; packaging needs it writable/);
  assert.throws(() => release.releaseDockerHost(home, "acme-release", acme.workspace, live("", false)), /acme-release live mount check failed/);
  for (const yaml of [`mounts:\n  - location: ${root}\n    writable: true\n`, `mounts:\n  - location: ${acme.workspace}\n`,
    `mounts:\n  - location: ${acme.workspace}\n    writable: false\n`]) {
    writeFileSync(join(instanceDir, "colima.yaml"), yaml);
    assert.throws(() => release.releaseDockerHost(home, "acme-release", acme.workspace, () => assert.fail("config is checked first")),
      /acme-release colima.yaml must mount only .* with writable: true/, yaml);
  }
  assert.throws(() => release.releaseDockerHost(home, "../x", acme.workspace, () => assert.fail()), /invalid Colima instance name/);
});

test("#11-2 M2 a workspace root reaching any read-only path is refused before anything is created", { skip: !mac }, (t) => {
  const { root, data, acme, acmeProject } = twoProjects(t);
  const { home, nodeBin } = releaseHost(root, acme);
  const unreachable = () => assert.fail("the Docker host is checked after the workspace");
  const outside = [acmeProject.path(), acme.scripts];
  const refused = [
    [home, /unsafe release workspace root/], [join(home, ".colima"), /unsafe release workspace root/],
    // Containers would write: the inputs, the pinned Node, a host build cache, the project or the script checkout.
    [join(root, "acme"), /overlaps .*acme\/(app|engine)/], [join(home, ".local/share/mise"), /overlaps .*installs\/node/],
    [join(home, "Library/Caches"), /overlaps .*Caches\/electron/], [data, /overlaps .*data\/acme/],
    [join(acme.app, "dist"), /overlaps .*acme\/app/], [join(dirname(nodeBin), "lib"), /overlaps .*installs\/node/],
  ] as [string, RegExp][];
  for (const [workspace, error] of refused) {
    mkdirSync(workspace, { recursive: true });
    const before = readdirSync(workspace).sort();
    assert.throws(() => release.prepareReleasePackaging(releaseConfig(acmeProject, acme.scripts, { releaseWorkspace: workspace }), home, process.env, unreachable, outside),
      error, workspace);
    assert.deepEqual(readdirSync(workspace).sort(), before, `nothing was created in ${workspace}`);
  }
});

test("#11-1 M1 every launch, restart and project gets its own workspace directory and cannot write the others", { skip: !mac }, (t) => {
  const { root, chipos, acme, chiposProject, acmeProject } = twoProjects(t);
  const { home } = releaseHost(root, acme);
  writeFileSync(join(chipos.ide, ".nvmrc"), `${process.versions.node}\n`);
  const host = () => "unix:///fixture.sock";
  // acme starts, restarts and runs a parallel launch; chipos registers the same root and thread number.
  const configs = [
    releaseConfig(acmeProject, acme.scripts), releaseConfig(acmeProject, acme.scripts), releaseConfig(acmeProject, acme.scripts),
    releaseConfig(chiposProject, chipos.script, { releaseWorkspace: acme.workspace }),
  ];
  const launches = configs.map((config) => release.prepareReleasePackaging(config, home, process.env, host));
  const dirs = launches.map(({ workDir }) => workDir);
  assert.equal(new Set(dirs).size, dirs.length, dirs.join("\n"));
  for (const { workDir, policy } of launches) {
    assert.equal(dirname(workDir), acme.workspace);
    assert.match(basename(workDir), /^t-0001-/);
    assert.equal(statSync(workDir).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(workDir), [], "a launch never inherits an earlier launch's files");
    assert.ok(policy.includes(`(deny file-write* (require-all (subpath "${acme.workspace}") (require-not (subpath "${workDir}"))))`));
    for (const other of dirs.filter((dir) => dir !== workDir)) {
      mkdirSync(join(workDir, "payload"), { recursive: true });
      assert.throws(() => validateHdiutilArgs(["create", "-volname", "X", "-srcfolder", join(workDir, "payload"), "-fs", "HFS+", "-format", "UDZO", "-ov", join(other, "x.dmg")], [workDir]),
        /outside this thread's writable directories/);
    }
  }
});

test("#11-1 #11-2 only the release launch gets its tools, hdiutil bridge and instance socket; failures release services", { skip: !darwinSafehouse }, async (t) => {
  const { root, chipos, acme, acmeProject } = twoProjects(t);
  const { home, nodeBin } = releaseHost(root, acme);
  const threadDir = join(root, "thread");
  mkdirSync(threadDir);
  const base = { cwd: acme.scripts, profile: "codex", title: "t-0001", brief: join(threadDir, "brief.md"),
    additionalDirectories: [threadDir], adapter: { command: "/usr/bin/true", args: [] } };
  const location = (name: string) => { const path = acmeProject.path(".state", "panes", name); mkdirSync(path, { recursive: true }); return path; };
  const prepare = (stdout: string) => (config: LaunchConfig, _home: string, env: Record<string, string | undefined>, _host: unknown, outside: string[]) => release.prepareReleasePackaging(config, home, env,
    (actualHome, instance, workspace) => release.releaseDockerHost(actualHome, instance, workspace, () => ({ ok: true, stdout }) as ShellResult), outside);
  const grant = resolveGrant(acmeProject, { repo: acme.scripts, agent_settings: { agent: "codex" } });
  const runtimes = () => readdirSync("/private/tmp").filter((name) => name.startsWith("tp-run-")).sort();
  const servers = () => process.getActiveResourcesInfo().filter((name) => name === "TCPServerWrap").length;
  const idle = { runtimes: runtimes(), servers: servers() };

  const post = (url: string, token: string, args: string[]) => fetch(url, {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ action: "hdiutil", args, cwd: acme.scripts }),
  });
  const createArgs = (src: string, dest: string) => ["create", "-volname", "Acme", "-srcfolder", src, "-fs", "HFS+", "-format", "UDZO", "-ov", dest];
  let seen: { url: string; runtime: string | undefined } | undefined;
  const packLocation = location("pack");
  await safehouse.withWorkerSandbox({ ...base, grant }, packLocation, process.env, async (launch) => {
    const workDir = launch.env.TP_RELEASE_WORKSPACE!;
    assert.equal(dirname(workDir), acme.workspace);
    assert.match(basename(workDir), /^t-0001-/);
    seen = { url: `http://127.0.0.1:${launch.env.TP_SERVICE_PORT}`, runtime: launch.env.TMPDIR };
    assert.deepEqual(launch.env.PATH!.split(delimiter).slice(0, 2), [packagingTools, nodeBin]);
    assert.equal(launch.env.DOCKER_HOST, `unix://${home}/.colima/acme-release/docker.sock`);
    assert.equal(launch.env.TP_RELEASE_APP_REPO, acme.app);
    assert.equal(launch.env.TP_RELEASE_ENGINE_SRC_REPO, acme.engine);
    assert.ok(launch.args.includes(`--add-dirs=${threadDir}:${workDir}`));
    const readonly = launch.args.find((arg) => arg.startsWith("--add-dirs-ro="))!.split(":");
    assert.ok(readonly.includes(acme.app) && readonly.includes(acme.engine));
    assert.ok(!readonly.includes(acme.tools) && !readonly.includes(chipos.ide));
    // The Seatbelt rule for the instance socket is generated for this launch only.
    const policy = join(packLocation, "docker.sb");
    assert.ok(launch.args.includes(`--append-profile=${policy}`));
    assert.ok(readFileSync(policy, "utf8").includes('"/.colima/acme-release/docker.sock"'));
    assert.ok(!launch.args.some((arg) => /chipos/.test(arg)), "no ChipOS policy or path reaches acme");
    // The hdiutil bridge serves only this launch's writable roots.
    const token = launch.env.TP_SERVICE_TOKEN!;
    mkdirSync(join(workDir, "payload"));
    for (const target of [join(root, "chipos", ".tp-release-work", "x.dmg"), join(acme.app, "x.dmg"), join(acme.workspace, "other.dmg")]) {
      const response = await post(seen.url, token, createArgs(join(workDir, "payload"), target));
      assert.equal(response.status, 400, target);
      assert.match(await response.text(), /outside this thread's writable directories/);
    }
    assert.equal((await post(seen.url, token, ["attach", join(workDir, "x.dmg")])).status, 400);
  }, prepare(`${acme.workspace} virtiofs mount0 rw\n`));
  await assert.rejects(fetch(seen!.url));
  assert.equal(existsSync(seen!.runtime!), false);

  // A thread outside the workflow gets neither the tools, the bridge nor the instance socket.
  const other = permissions.grantedLaunch<LaunchConfig>({ ...base, cwd: acme.tools, grant: resolveGrant(acmeProject, { repo: acme.tools, agent_settings: { agent: "codex" } }) });
  assert.equal(other.releasePackaging, false);
  const plainLocation = location("plain");
  await safehouse.withWorkerSandbox(other, plainLocation, process.env, async (launch) => {
    assert.ok(!launch.env.PATH!.split(delimiter).includes(packagingTools));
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
    prepare(`${acme.workspace} virtiofs mount0 rw\n${home} virtiofs mount1 rw\n`)), /acme-release must be running with only/);
  assert.equal(ran, false);
  await assert.rejects(safehouse.withWorkerSandbox({ ...base, grant }, location("failing"), process.env, async (launch) => {
    seen = { url: `http://127.0.0.1:${launch.env.TP_SERVICE_PORT}`, runtime: launch.env.TMPDIR };
    throw new Error("packaging crashed");
  }, prepare(`${acme.workspace} virtiofs mount0 rw\n`)), /packaging crashed/);
  await assert.rejects(fetch(seen!.url));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(runtimes(), idle.runtimes);
  assert.equal(servers(), idle.servers);
});
