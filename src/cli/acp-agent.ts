// The detached runner of one launch: acp-agent.ts <run>/launch.json tp-launch-<id>.
import { closeSync, mkdtempSync, openSync, realpathSync, rmSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { nativeCodexEnv } from "../core/config.ts";
import { readJson } from "../core/lib.ts";
import { withLifecycleLock } from "../core/lock.ts";
import type { LaunchConfig, RuntimeRecord } from "../core/types.ts";
import { verifyLaunch, type LaunchPlacement } from "../core/worktree.ts";
import { relay, type ShutdownRequest } from "../runtime/runner/relay.ts";
import { runtimeFile, writeState } from "../runtime/runner/state.ts";

const config = readJson<LaunchConfig>(process.argv[2])!;
const location = dirname(process.argv[2]);
// A resumed launch keeps the original session's configuration until its session opens.
const before: RuntimeRecord = { session: config.resume, session_config: config.resume ? config.original : undefined, ended: true };

function agentEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...config.adapter.env };
  const localBin = join(homedir(), ".local", "bin");
  const searchPath = (env.PATH ?? "/usr/bin:/bin").split(delimiter);
  if (!searchPath.includes(localBin)) env.PATH = [...searchPath, localBin].join(delimiter);
  return config.native && config.profile === "codex" ? nativeCodexEnv(env) : env;
}

try {
  await withLifecycleLock({ root: location }, async () => {
    if (process.argv[3] !== `tp-launch-${config.id}`) throw new Error("invalid launch marker");
    const marker = openSync(join(location, "started"), "wx", 0o600);
    try { writeSync(marker, String(process.pid)); } finally { closeSync(marker); }
    // Each launch gets its own temporary directory. Unix socket paths have a short limit, so it
    // sits directly under /tmp rather than in the long per-user directory macOS assigns.
    let tmp: string | undefined;
    try {
      // Every recorded launch carries the identity of its working directory.
      verifyLaunch(config as LaunchPlacement);
      // An idle-only request is answered once the session is open.
      const shutdown = readJson<ShutdownRequest>(join(location, "shutdown.json"));
      if (shutdown && !shutdown.ifIdle) return writeState(location, { ...before, state: "exited" });
      tmp = mkdtempSync(join(realpathSync("/tmp"), "tp-"));
      await relay(config, location, { ...agentEnv(), TMPDIR: tmp });
    } catch (failure) {
      if (!readJson<RuntimeRecord>(runtimeFile(location))?.ended) writeState(location, { ...before, state: "error", error: (failure as Error).message });
      throw failure;
    } finally { if (tmp) rmSync(tmp, { recursive: true, force: true }); }
  }, ".agent.lock", { wait: 2000 });
} catch (failure) {
  console.error((failure as Error).message);
  process.exitCode = 1;
}
