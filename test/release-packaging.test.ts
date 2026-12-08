import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { REPO } from "../orchestrator/lib.ts";
import {
  prepareReleasePackaging, releaseDockerHost, validateReleaseColimaConfig, validateReleaseMounts,
} from "../orchestrator/release-runtime.ts";
import { sandboxWorker } from "../orchestrator/safehouse.ts";
import { prepareTestRuntime } from "../orchestrator/test-runtime.ts";
import { validateHdiutilArgs } from "../orchestrator/worker-hdiutil.ts";
import { workerGrants, workerLaunchGrants } from "../orchestrator/worker-permissions.ts";
import { startWorkerServices, type WorkerServices } from "../orchestrator/worker-services.ts";
import type { ShellResult } from "../orchestrator/lib.ts";
import type { LaunchConfig } from "../orchestrator/types.ts";

const exec = promisify(execFile);
const mac = process.platform === "darwin";
const packagingTools = join(REPO, "bin/packaging-tools");

function temp(t: Pick<TestContext, "after">) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-release-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("tp set stores and disables the release packaging project switch", t => {
  const root = temp(t);
  const tp = (...args: string[]) => execFileSync(process.execPath, [join(REPO, "bin/tp.ts"), "--root", root, ...args], { encoding: "utf8" });
  tp("new", "release-fixture");
  assert.match(readFileSync(join(root, "release-fixture/PROJECT.md"), "utf8"), /^release_packaging = false$/m);
  for (const value of ["true", "false"]) {
    assert.equal(JSON.parse(tp("set", "release-fixture", "release_packaging", value, "--json")).release_packaging, value === "true");
  }
});

test("release packaging is scoped to global_script and requires each registered repository", t => {
  const root = temp(t);
  const releaseRepos = {
    ide: join(root, "ide-dsh"),
    cliTui: join(root, "ide-dsh-cli-tui"),
    harness: join(root, "harness-cordis-based"),
  };
  const thread = { repo: join(root, "global_script") };
  const repos = [...Object.values(releaseRepos), thread.repo].map(path => ({ path }));
  const settings = { release_packaging: true, repos };
  for (const task of [{}, { repo: releaseRepos.ide }, { repo: join(root, "global_script-other") }]) {
    // Without the release workflow nothing is bound, so unregistered checkouts are irrelevant here.
    const grants = workerLaunchGrants(settings, task);
    assert.equal(grants.releasePackaging, false);
    assert.equal(grants.testRuntime, false);
    assert.equal(grants.releasePackagingVersion, undefined);
    assert.equal(grants.releaseInputs, undefined);
  }
  assert.equal(workerGrants({}, thread).releasePackaging, false);
  for (const { path } of repos) execFileSync("git", ["init", "--quiet", path]);
  for (const missing of repos) {
    assert.throws(() => workerLaunchGrants({ ...settings, repos: repos.filter(repo => repo !== missing) }, thread),
      { message: `release_packaging requires a registered ${basename(missing.path)} repository` });
  }
  assert.deepEqual(workerLaunchGrants(settings, thread), {
    lark: false, browser: false, internalSsh: false, ideTest: false, hostTest: false,
    testRuntime: true, testRuntimeVersion: 4, releasePackaging: true, releasePackagingVersion: 1,
    releaseInputs: { ide: releaseRepos.ide, "cli-tui": releaseRepos.cliTui, harness: releaseRepos.harness },
    releaseNode: releaseRepos.ide, releaseInstance: "chipos-release-x64", releaseWorkspace: join(root, ".tp-release-work"),
  });
  // A second checkout with a legacy name is ambiguous: the compatibility layer refuses to guess.
  for (const [name, path] of [["ide-dsh", releaseRepos.ide], ["global_script", thread.repo]]) {
    const twin = join(root, "copy", name);
    execFileSync("git", ["init", "--quiet", twin]);
    assert.throws(() => workerLaunchGrants({ ...settings, repos: [...repos, { path: twin }] }, thread),
      { message: `release_packaging: ${path}, ${realpathSync(twin)} are all named ${name}; give the repositories a repos.id and declare a release-packaging [[workflows]] entry` });
  }
  rmSync(join(releaseRepos.ide, ".git"), { recursive: true });
  assert.throws(() => workerLaunchGrants(settings, thread), /invalid registered ide-dsh repository/);
});

test("release Colima requires an explicit sole workspace mount in the saved config", () => {
  const root = "/Users/fixture/projects/.tp-release-work";
  const item = `  - location: "${root}/"\n`;
  assert.doesNotThrow(() => validateReleaseColimaConfig(`vmType: vz\nmounts:\n${item}    writable: true\n`, root));
  assert.doesNotThrow(() => validateReleaseColimaConfig(`mounts: [{location: '${root}', writable: true}]\n`, root));
  for (const yaml of [
    `mounts: [{location: '${root}'}]\n`, `mounts: [{location: '${root}', writable: false}]\n`, `mounts:\n${item}    writable: "true"\n`,
    "mounts: []", "mounts: null", "mounts:\n  - location: /Users/fixture", "mounts:\n  - location: ~/",
    `mounts:\n${item}  - location: /tmp\n`, `mounts:\n${item}mounts: null\n`,
    "mounts: [{writable: true}]", "vmType: vz",
  ]) assert.throws(() => validateReleaseColimaConfig(yaml, root), /colima.yaml must mount only .* with writable: true/, yaml);
});

test("release Colima live check accepts only the workspace and optional Rosetta mount", () => {
  const root = "/Users/fixture/projects with spaces/.tp-release-work";
  const share = root.replaceAll(" ", "\\x20") + " virtiofs mount0 rw,relatime\n";
  const rosetta = "/mnt/lima-rosetta virtiofs vz-rosetta ro,relatime\n";
  for (const output of [share, rosetta + share, share + rosetta]) {
    assert.doesNotThrow(() => validateReleaseMounts(output, root));
  }
  for (const output of [
    "", rosetta, "/Users/fixture virtiofs mount0 rw\n", share + "/extra 9p mount1 rw\n",
    share + "/mnt/lima-rosetta virtiofs mount1 rw\n", share + share, share + rosetta + rosetta,
    share + "/extra fuse.sshfs source-name rw\n", share + "malformed\n", share.replace(" rw,relatime", ""),
  ]) assert.throws(() => validateReleaseMounts(output, root), /must be running with only/);
  for (const options of ["ro,relatime", "relatime", "rwx"]) {
    assert.throws(() => validateReleaseMounts(share.replace("rw,relatime", options), root), /mounts .* read-only; packaging needs it writable/, options);
  }
});

test("release Docker host requires both the persisted and live checks", t => {
  const home = temp(t);
  const root = join(home, "projects/.tp-release-work");
  const config = join(home, ".colima/chipos-release-x64");
  mkdirSync(root, { recursive: true });
  mkdirSync(config, { recursive: true });
  const alias = join(home, "release");
  symlinkSync(root, alias);
  const yaml = join(config, "colima.yaml");
  writeFileSync(yaml, `mounts:\n  - location: ${alias}\n    writable: true\n`);
  assert.equal(releaseDockerHost(home, "chipos-release-x64", root, args => {
    assert.deepEqual(args, ["ssh", "-p", "chipos-release-x64", "--", "findmnt", "-rn", "-t", "virtiofs,9p,sshfs,fuse.sshfs", "-o", "TARGET,FSTYPE,SOURCE,OPTIONS"]);
    return { ok: true, stdout: `${root} virtiofs mount0 rw\n` } as ShellResult;
  }), "unix://" + join(config, "docker.sock"));
  assert.throws(() => releaseDockerHost(home, "chipos-release-x64", root, () => ({ ok: false, stdout: `${root} virtiofs mount0 rw\n` }) as ShellResult), /live mount check failed/);
  assert.throws(() => releaseDockerHost(home, "chipos-release-x64", root, () => ({ ok: true, stdout: "" }) as ShellResult), /chipos-release-x64 must be running with only/);
  assert.throws(() => releaseDockerHost(home, "chipos-release-x64", root, () => ({ ok: true, stdout: `${root} virtiofs mount0 ro\n` }) as ShellResult), /read-only/);
  writeFileSync(yaml, `mounts:\n  - location: ${alias}\n    writable: false\n`);
  assert.throws(() => releaseDockerHost(home, "chipos-release-x64", root, () => assert.fail("must check YAML first")), /writable: true/);
  writeFileSync(yaml, "mounts: null\n");
  assert.throws(() => releaseDockerHost(home, "chipos-release-x64", root, () => assert.fail("must check YAML first")), /chipos-release-x64 colima.yaml must mount only/);
});

test("release sandbox orders its tools and grants only its own writable packaging directory", { skip: !mac }, t => {
  const root = temp(t);
  const home = join(root, "home");
  const workspaceRoot = join(root, ".tp-release-work");
  const nodeDir = join(home, ".local/share/mise/installs/node/24.18.0");
  const nodeBin = join(nodeDir, "bin");
  const releaseRepos = {
    ide: join(root, "ide-dsh"), cliTui: join(root, "ide-dsh-cli-tui"), harness: join(root, "harness-cordis-based"),
  };
  const cwd = join(root, "global_script");
  const thread = join(root, "thread");
  const electron = join(home, "Library/Caches/electron");
  for (const dir of [workspaceRoot, nodeBin, cwd, thread, electron, ...Object.values(releaseRepos)]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(releaseRepos.ide, ".nvmrc"), "v24.18.0\n");
  writeFileSync(join(nodeBin, "node"), "#!/bin/sh\n", { mode: 0o700 });
  symlinkSync(electron, join(home, "Library/Caches/node-gyp"));
  const config = {
    title: "t-0180", profile: "claude", cwd, brief: join(thread, "brief.md"), docker: true,
    additionalDirectories: [thread], releasePackaging: true, releaseNode: releaseRepos.ide,
    releaseInputs: { ide: releaseRepos.ide, "cli-tui": releaseRepos.cliTui, harness: releaseRepos.harness },
    releaseInstance: "chipos-release-x64", releaseWorkspace: workspaceRoot,
    adapter: { command: "/bin/true", args: [], env: { DOCKER_CONTEXT: "inherited" } },
  } satisfies LaunchConfig;
  const env = { ...process.env, PATH: process.env.PATH, DOCKER_CONTEXT: "inherited" };
  const socket = "unix://" + join(home, ".colima/chipos-release-x64/docker.sock");
  const release = prepareReleasePackaging(config, home, env, (actualHome, instance, actualRoot) => {
    assert.equal(actualHome, home);
    assert.equal(instance, "chipos-release-x64");
    assert.equal(actualRoot, workspaceRoot);
    return socket;
  });
  const { workDir } = release;
  assert.equal(dirname(workDir), workspaceRoot);
  assert.match(basename(workDir), /^t-0180-/);
  assert.equal(statSync(workDir).mode & 0o777, 0o700);
  const runtime = prepareTestRuntime(thread, undefined, release.policy);
  t.after(() => runtime.close());
  const policy = readFileSync(runtime.policy, "utf8");
  assert.ok(policy.includes(`(deny file-write* (subpath "${release.readonly[0]}")`));
  assert.ok(policy.includes(`(require-all (subpath "${workspaceRoot}") (require-not (subpath "${workDir}")))`));
  const services = { env: { TP_SERVICE_PORT: "4567", TP_SERVICE_TOKEN: "fixture" } } as Partial<WorkerServices> as WorkerServices;
  const project = join(root, "project");
  const docker = { host: socket, policy: join(thread, "docker.sb") };
  assert.throws(() => sandboxWorker(config, project, env, services, runtime, release), /missing release packaging runtime/);
  assert.throws(() => sandboxWorker(config, root, env, services, runtime, release, docker), /workspace overlaps a read-only directory/);
  const launch = sandboxWorker(config, project, env, services, runtime, release, docker);
  assert.deepEqual(launch.env.PATH!.split(delimiter).slice(0, 2), [packagingTools, nodeBin]);
  // Release packaging keeps runtime tools such as ps but never gets the host test command.
  const found = (command: string) => spawnSync("/bin/sh", ["-c", `command -v ${command}`], { env: { PATH: launch.env.PATH } }).status === 0;
  assert.ok(found("ps"));
  assert.ok(!found("tp-host-test"));
  assert.deepEqual(launch.args.filter(arg => arg.startsWith("--add-dirs=")), [`--add-dirs=${thread}:${workDir}`]);
  assert.ok(launch.args.includes(`--append-profile=${docker.policy}`));
  assert.ok(!launch.args.some(arg => arg.endsWith("/sandbox/chipos-docker.sb")));
  const readonly = launch.args.find(arg => arg.startsWith("--add-dirs-ro="))!.slice("--add-dirs-ro=".length).split(":");
  for (const path of [nodeDir, electron, ...Object.values(releaseRepos)]) assert.ok(readonly.includes(path));
  for (const path of [home, workspaceRoot, join(home, ".ssh"), join(home, ".codex"), join(home, ".config")]) {
    assert.ok(!readonly.includes(path));
  }
  assert.equal(launch.env.TP_RELEASE_NODE_GYP_CACHE, undefined);
  assert.equal(launch.env.DOCKER_CONTEXT, undefined);
  assert.equal(launch.env.TMPDIR, runtime.dir);
  assert.ok(launch.args.includes(`--append-profile=${runtime.policy}`));
  assert.ok(launch.args.includes(`TMPDIR=${runtime.dir}`));
  const passed = launch.args.find(arg => arg.startsWith("--env-pass="))!.slice("--env-pass=".length).split(",");
  for (const [name, value] of Object.entries({
    TP_RELEASE_WORKSPACE: workDir, TP_RELEASE_IDE_REPO: releaseRepos.ide, TP_RELEASE_CLI_TUI_REPO: releaseRepos.cliTui,
    TP_RELEASE_HARNESS_REPO: releaseRepos.harness, TP_RELEASE_ELECTRON_CACHE: electron,
    DOCKER_HOST: socket, DOCKER_CONFIG: join(thread, ".docker"),
    CHIPOS_DOCKER_CONTEXT: "default", CHIPOS_REH_DOCKER_CONTEXT_LINUX_X64: "default", CHIPOS_REH_CONTAINER_RUNTIME: "docker",
    ...services.env,
  })) {
    assert.equal(launch.env[name], value);
    assert.ok(passed.includes(name));
  }
  assert.ok(isAbsolute(launch.env.DEVELOPER_DIR!));
  assert.ok(passed.includes("DEVELOPER_DIR"));
  assert.throws(() => sandboxWorker({ ...config, additionalDirectories: [releaseRepos.ide] },
    project, env, services, runtime, release, docker), /read-only inputs overlap/);
  assert.throws(() => sandboxWorker({ ...config, additionalDirectories: [workspaceRoot] },
    project, env, services, runtime, release, docker), /workspace overlaps/);
  assert.notEqual(prepareReleasePackaging(config, home, env, () => socket).workDir, workDir, "each launch gets its own directory");
  writeFileSync(join(releaseRepos.ide, ".nvmrc"), "lts/*\n");
  assert.throws(() => prepareReleasePackaging(config, home, env, () => socket), /expected an exact Node version/);
});

const createArgs = (src: string, dest: string) => ["create", "-volname", "Test ChipOS 1.0", "-srcfolder", src, "-fs", "HFS+", "-format", "UDZO", "-ov", dest];

test("hdiutil normalizes relative and reordered create and verify operands", t => {
  const root = temp(t);
  const src = join(root, "stage files");
  const image = join(root, "test image.dmg");
  mkdirSync(src);
  assert.deepEqual(validateHdiutilArgs(["create", "test image.dmg", "-ov", "-fs", "HFS+", "-srcfolder", "stage files",
    "-volname", "Test ChipOS 1.0", "-format", "UDZO"], [root], root), createArgs(src, image));
  writeFileSync(image, "fixture");
  assert.deepEqual(validateHdiutilArgs(["verify", "test image.dmg"], [root], root), ["verify", image]);
});

test("hdiutil refuses invalid options, external paths and symbolic link operands", t => {
  const parent = temp(t);
  const root = join(parent, "thread");
  const other = root + "-other";
  const external = join(other, "outside.dmg");
  mkdirSync(root);
  mkdirSync(other);
  writeFileSync(external, "outside");
  symlinkSync(other, join(root, "redirect"));
  symlinkSync(external, join(root, "redirect.dmg"));
  mkdirSync(join(root, "folder.dmg"));
  for (const args of [
    ["attach", "a.dmg"], ["verify", "a.dmg", "-verbose"], ["verify", "a.zip"], ["verify", "folder.dmg"],
    ["verify", "redirect.dmg"], ["verify", external], ["verify", "redirect/outside.dmg"],
    createArgs("/etc", "a.dmg"), createArgs("redirect", "a.dmg"), createArgs(".", external),
    createArgs(".", "redirect.dmg"), createArgs(".", "redirect/other.dmg"), createArgs(".", "a.img"),
    [...createArgs(".", "a.dmg"), "-ov"], [...createArgs(".", "a.dmg"), "-verbose"],
    createArgs(".", "a.dmg").map(arg => arg === "HFS+" ? "APFS" : arg),
    createArgs(".", "a.dmg").map(arg => arg === "UDZO" ? "UDRO" : arg),
    createArgs(".", "a.dmg").map(arg => arg === "Test ChipOS 1.0" ? "name/with/slash" : arg),
  ]) assert.throws(() => validateHdiutilArgs(args, [root], root), /hdiutil:/, JSON.stringify(args));
});

test("hdiutil service requires its grant and token, then forwards native output and status", { skip: !mac }, async t => {
  const parent = temp(t);
  const root = join(parent, "worker");
  const src = join(root, "src");
  const target = join(root, "image.dmg");
  const external = join(parent, "outside.dmg");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "payload"), "fixture");
  writeFileSync(external, "outside");
  symlinkSync("/Applications", join(src, "Applications"));
  const stdout = Buffer.from([0xff, 0x41, 0x0a]);
  const stderr = Buffer.from("native stderr\n");
  let executions = 0;
  const execute = async (command: string, args: string[]) => {
    executions++;
    assert.equal(command, "/usr/bin/hdiutil");
    if (args[0] === "create") {
      assert.equal(readFileSync(join(args[4], "payload"), "utf8"), "fixture");
      assert.equal(readlinkSync(join(args[4], "Applications")), "/Applications");
      writeFileSync(args.at(-1)!, "image");
      // A destination replaced after validation must be checked at publication.
      if (args[2] === "Changed target") symlinkSync(external, join(root, "changed.dmg"));
      return { stdout, stderr };
    }
    assert.equal(readFileSync(args[1], "utf8"), "image");
    if (basename(args[1]) === "failed.dmg") throw Object.assign(new Error("native failure"), { code: 7, stdout, stderr });
    return { stdout, stderr };
  };
  const options = { hdiutilRoots: [root], hdiutilOptions: { stagingParent: parent, execute } };
  const services = await startWorkerServices({ releasePackaging: true }, options);
  t.after(() => services.close());
  const plain = await startWorkerServices({}, options);
  t.after(() => plain.close());
  const post = ({ env }: WorkerServices, args: string[], overrides: Record<string, string> = {}) => fetch("http://127.0.0.1:" + env.TP_SERVICE_PORT, {
    method: "POST", headers: { authorization: "Bearer " + env.TP_SERVICE_TOKEN, "content-type": "application/json", ...overrides },
    body: JSON.stringify({ action: "hdiutil", args, cwd: root }),
  });
  assert.match(services.env.TP_SERVICE_TOKEN, /^[a-f\d]{64}$/);
  assert.equal((await post(plain, createArgs(src, target))).status, 403);
  assert.equal((await post(services, createArgs(src, target), { authorization: "Bearer invalid" })).status, 403);
  assert.equal((await post(services, createArgs(src, target), { origin: "https://example.invalid" })).status, 403);
  assert.equal((await post(services, ["attach", target])).status, 400);
  assert.equal((await post(services, createArgs(src, external))).status, 400);
  assert.equal(executions, 0);
  const run = (args: string[]) => exec(join(packagingTools, "hdiutil"), args, { cwd: root, env: { ...process.env, ...services.env }, encoding: "buffer" });
  const created = await run(createArgs("src", "image.dmg"));
  assert.deepEqual(created, { stdout, stderr });
  assert.equal(readFileSync(target, "utf8"), "image");
  assert.deepEqual(await run(["verify", "image.dmg"]), { stdout, stderr });
  writeFileSync(join(root, "failed.dmg"), "image");
  await assert.rejects(run(["verify", "failed.dmg"]), (error: NodeJS.ErrnoException & { stdout: Buffer; stderr: Buffer }) => {
    assert.equal(error.code, 7);
    assert.deepEqual(error.stdout, stdout);
    assert.deepEqual(error.stderr, stderr);
    return true;
  });
  assert.equal((await post(services, createArgs(src, "changed.dmg").map(arg => arg === "Test ChipOS 1.0" ? "Changed target" : arg))).status, 400);
  assert.equal(readFileSync(external, "utf8"), "outside");
  assert.equal(executions, 4);
});

test("tp-release-pack seeds private caches and preserves its command environment and status", { skip: !mac }, t => {
  const root = temp(t);
  const workspace = join(root, "work");
  const sources = {
    TP_RELEASE_NODE_GYP_CACHE: "node-gyp",
    TP_RELEASE_ELECTRON_CACHE: "electron",
    TP_RELEASE_COREPACK_PNPM_CACHE: "corepack/v1/pnpm",
  };
  const pass = {
    TP_RELEASE_WORKSPACE: workspace, TP_SERVICE_PORT: "4567", TP_SERVICE_TOKEN: "fixture",
    DOCKER_HOST: "unix:///fixture.sock", DOCKER_CONFIG: "/fixture/docker",
    DEVELOPER_DIR: execFileSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8" }).trim(),
    CHIPOS_DOCKER_CONTEXT: "default", CHIPOS_REH_DOCKER_CONTEXT_LINUX_X64: "default", CHIPOS_REH_CONTAINER_RUNTIME: "docker",
    PATH: process.env.PATH,
  };
  const env = { ...process.env, ...pass } as Record<string, string>;
  for (const [key, directory] of Object.entries(sources)) {
    env[key] = join(root, "host", directory);
    mkdirSync(env[key], { recursive: true });
    writeFileSync(join(env[key], "sentinel"), "host");
  }
  const wrapper = join(packagingTools, "tp-release-pack");
  const wrapped = execFileSync(wrapper, ["/usr/bin/env"], { env, encoding: "utf8" }).trim().split("\n");
  for (const [key, value] of Object.entries({
    ...pass, HOME: join(workspace, ".home"), XDG_CACHE_HOME: join(workspace, ".cache"),
    COREPACK_HOME: join(workspace, ".cache/corepack"), npm_config_cache: join(workspace, ".cache/npm"),
    npm_config_devdir: join(workspace, ".cache/node-gyp"), electron_config_cache: join(workspace, ".cache/electron"),
  })) assert.ok(wrapped.includes(key + "=" + value), key);
  for (const [key, directory] of Object.entries(sources)) {
    const seeded = join(workspace, ".cache", directory, "sentinel");
    assert.equal(readFileSync(seeded, "utf8"), "host");
    writeFileSync(seeded, "private");
    assert.equal(readFileSync(join(env[key], "sentinel"), "utf8"), "host");
  }
  assert.throws(() => execFileSync(wrapper, ["/bin/sh", "-c", 'test -d "$HOME" && exit 9'], { env }), { status: 9 });
  assert.equal(readFileSync(join(workspace, ".cache/electron/sentinel"), "utf8"), "private");
  assert.ok(existsSync(join(workspace, ".home")));
});
