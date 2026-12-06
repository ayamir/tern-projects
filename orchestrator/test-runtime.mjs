import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "./lib.mjs";

export function prepareTestRuntime(location, ideRoot) {
  const dir = mkdtempSync("/private/tmp/tp-run-");
  const policy = join(location, "test-runtime.sb");
  const socketPath = `(path-regex #"^(/private)?${dir.slice("/private".length)}/")`;
  // ChipOS uses /tmp on Darwin regardless of TMPDIR. Its explicit instance
  // option requires the private profile directory to already exist.
  const instanceId = ideRoot ? randomUUID() : undefined;
  const instanceRoot = instanceId && `/tmp/chipos-dev-${instanceId}`;
  const mainSocket = `(path-regex #"^(/private)?${instanceRoot}/user/[0-9.]+-main[.]sock$")`;
  let ownsInstance = false;
  function close() {
    for (const path of [dir, ownsInstance && instanceRoot].filter(Boolean)) {
      try { rmdirSync(path); } catch (error) {
        if (!["ENOENT", "ENOTEMPTY"].includes(error.code)) throw error;
      }
    }
  }
  try {
    if (instanceRoot) {
      mkdirSync(instanceRoot, { mode: 0o700 });
      ownsInstance = true;
    }
    writeFileSync(policy, [
      `(allow network-bind network-inbound (local unix-socket ${socketPath}))`,
      `(allow network-outbound (remote unix-socket ${socketPath}))`,
      ...(ideRoot ? [
        `(allow network-bind network-inbound (local unix-socket ${mainSocket}))`,
        `(allow network-outbound (remote unix-socket ${mainSocket}))`,
        `(allow file-issue-extension (require-all (extension-class "com.apple.app-sandbox.read") (subpath ${JSON.stringify(join(ideRoot, ".build/electron/ChipOS.app"))})))`,
        String.raw`(allow mach-register mach-lookup (global-name-regex #"^com\.chipos\.code\.MachPortRendezvousServer\.[0-9]+$"))`,
      ] : []),
    ].join("\n"), { flag: "wx", mode: 0o600 });
  } catch (error) {
    close();
    throw error;
  }
  return { dir, policy, instanceId, close };
}

export function ideRuntimeInputs(config, home, instanceId) {
  const version = readFileSync(join(config.cwd, ".nvmrc"), "utf8").trim();
  if (!/^v?\d+\.\d+\.\d+$/.test(version)) throw new Error("expected an exact Node version in .nvmrc");
  const nodeDir = join(home, ".local/share/mise/installs/node", version.replace(/^v/, ""));
  const objectDir = join(config.gatewayRepo, ".git/objects");
  if (realpathSync(objectDir) !== objectDir) throw new Error("expected the registered Gateway checkout's own Git object store");
  const commit = git(config.gatewayRepo, "rev-parse", "--verify", "HEAD^{commit}");
  const inputs = [nodeDir, ...["Library/Caches/node-gyp", "Library/Caches/electron", ".cache/node/corepack/v1/pnpm"].map(path => join(home, path))];
  return {
    readonly: [objectDir, ...inputs.filter(path => existsSync(path) && realpathSync(path) === path)],
    env: { TP_IDE_ROOT: config.cwd, TP_IDE_NODE: nodeDir, TP_IDE_HOST_HOME: home,
      TP_GATEWAY_OBJECTS: objectDir, TP_GATEWAY_COMMIT: commit, TP_IDE_INSTANCE: instanceId },
  };
}
