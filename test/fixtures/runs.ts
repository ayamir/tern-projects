// Shared fixture for independent-run tests: a data root on a host without Tern, a recording
// Safehouse stand-in and ACP fixture agents (acp-complete, acp-wait, and acp-nosteer, which
// does not declare steering; acp-claude and agy for the other two clients; acp-crash, an
// adapter that exits at once).
import assert from "node:assert/strict";
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { quote, readJson, readText } from "../../orchestrator/lib.ts";
import { released } from "../../orchestrator/lifecycle-lock.ts";

export const base = fileURLToPath(new URL("../..", import.meta.url));
const command = join(base, "bin", "tp.ts");
const acpFixture = fileURLToPath(new URL("acp.ts", import.meta.url));
// A host without Tern: no PATH entry provides it and no Tern endpoint is configured.
const hostPath = process.env.PATH!.split(delimiter).filter((dir) => dir && !existsSync(join(dir, "tern"))).join(delimiter);

// Per-call environment additions and standard input for a CLI run.
export interface RunExtra {
  env?: Record<string, string | undefined>;
  input?: string;
}

export interface BackgroundResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export function fixture(context: Pick<TestContext, "after">) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "tp-run-")));
  const root = join(temp, "projects"), tools = join(temp, "tools"), sandboxLog = join(temp, "safehouse.log");
  mkdirSync(tools);
  // Records the arguments built by the Safehouse launcher, then runs the sandboxed command.
  writeFileSync(join(tools, "safehouse"), `#!/bin/sh
printf '%s\\n' "$*" >> ${quote(sandboxLog)}
while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done
shift
exec "$@"
`, { mode: 0o755 });
  writeFileSync(join(tools, "codex"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  for (const [name, extra, env = "", client = "codex"] of [["acp-complete", " --auto-complete"], ["acp-wait", ""],
    ["acp-nosteer", "", "export TP_FIXTURE_NO_STEERING=1\n"], ["acp-claude", " --auto-complete", "", "claude"], ["agy", " --auto-complete", "", "antigravity"]]) {
    writeFileSync(join(tools, name), `#!/bin/sh
export TP_FIXTURE_CLI=${quote(join(base, "bin", "tp"))}
${env}exec ${quote(process.execPath)} ${quote(acpFixture)} ${client}${extra}
`, { mode: 0o755 });
  }
  writeFileSync(join(tools, "acp-crash"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  const env: NodeJS.ProcessEnv = {
    ...process.env, PATH: `${tools}${delimiter}${hostPath}`, TP_CODEX: join(tools, "codex"), TP_CODEX_ACP: join(tools, "acp-complete"),
    TP_CLAUDE: join(tools, "codex"), TP_CLAUDE_ACP: join(tools, "acp-claude"), TP_ANTIGRAVITY: join(tools, "agy"),
  };
  for (const key of ["TP_TERN", "TERN_DAEMON_SOCKET", "TERN_CONFIG_DIR", "TERN_PANE", "TERN_WINDOW_KEY", "TP_FAULT_POINT"]) delete env[key];
  const runners = new Set<number>();
  context.after(async () => {
    for (const project of existsSync(root) ? readdirSync(root) : []) {
      const runs = join(root, project, ".state", "runs");
      for (const id of existsSync(runs) ? readdirSync(runs) : []) {
        // Only a runner still holding its launch lock: an exited runner's PID may belong to
        // another test's process by now.
        const pid = readJson<{ pid?: number }>(join(runs, id, "runtime.json"))?.pid ?? (Number(readText(join(runs, id, "started"))) || undefined);
        if (pid && !released(join(runs, id))) runners.add(pid);
      }
    }
    for (const pid of runners) try { process.kill(-pid, "SIGKILL"); } catch {}
    await sleep(100);
    rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  });
  const exec = (args: string[], extra: RunExtra = {}): SpawnSyncReturns<string> => spawnSync(process.execPath, [command, "--root", root, ...args],
    { env: { ...env, ...extra.env }, input: extra.input, encoding: "utf8", timeout: 30_000 });
  const tp = (args: string[], extra?: RunExtra): string => {
    const result = exec(args, extra);
    assert.equal(result.status, 0, `tp ${args.join(" ")}\n${result.stdout}${result.stderr}`);
    return result.stdout.trim();
  };
  // CLI JSON whose shape each test asserts; callers that read fields name the type they expect.
  const json = <T = any>(args: string[], extra?: RunExtra): T => JSON.parse(tp(args.includes("--json") ? args : [...args, "--json"], extra));
  const fail = (args: string[], extra?: RunExtra): SpawnSyncReturns<string> => {
    const result = exec(args, extra);
    assert.notEqual(result.status, 0, `tp ${args.join(" ")} should fail\n${result.stdout}`);
    return result;
  };
  // Starts a CLI without waiting, as a second concurrent caller would.
  const background = (args: string[], extra: RunExtra = {}): Promise<BackgroundResult> => new Promise((resolve) => {
    const child = spawn(process.execPath, [command, "--root", root, ...args], { env: { ...env, ...extra.env } });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    if (extra.input !== undefined) child.stdin.end(extra.input);
  });
  const repo = (name: string): string => {
    const path = join(temp, name);
    mkdirSync(path);
    const git = (...args: string[]): void => assert.equal(spawnSync("git", ["-C", path, ...args]).status, 0, args.join(" "));
    git("init", "-q", "-b", "main");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
    return realpathSync(path);
  };
  const runDirs = (slug: string): string[] => {
    const runs = join(root, slug, ".state", "runs");
    return existsSync(runs) ? readdirSync(runs).sort() : [];
  };
  const threadFiles = (slug: string): string[] => readdirSync(join(root, slug, "threads")).filter((name) => name.endsWith(".json")).sort();
  // A fixture adapter for `client` with extra fixture environment (Safehouse passes the Worker no
  // other variables). Returns the CLI environment that selects it for new launches.
  const adapter = (client: string, extra: Record<string, string> = {}): Record<string, string> => {
    const name = `acp-${client}-${Object.keys(extra).join("-").toLowerCase()}`;
    writeFileSync(join(tools, name), `#!/bin/sh
export TP_FIXTURE_CLI=${quote(join(base, "bin", "tp"))}
${Object.entries(extra).map(([key, value]) => `export ${key}=${quote(value)}\n`).join("")}exec ${quote(process.execPath)} ${quote(acpFixture)} ${client} --auto-complete
`, { mode: 0o755 });
    return { [client === "antigravity" ? "TP_ANTIGRAVITY" : `TP_${client.toUpperCase()}_ACP`]: join(tools, name) };
  };
  return { temp, root, env, tp, json, fail, exec, background, repo, runDirs, threadFiles, sandboxLog, tools, adapter };
}

// Resolves with the first truthy result of `check`.
export type Truthy<T> = Exclude<T, false | 0 | "" | null | undefined>;

export async function eventually<T>(check: () => T, timeout = 15_000): Promise<Truthy<T>> {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const result = check();
    if (result) return result as Truthy<T>;
    await sleep(150);
  }
  assert.fail(`timed out waiting for ${check.toString()}`);
}

export const startArgs = (slug: string, repo: string, requestId: string, title = "Fixture work"): string[] =>
  ["thread", "start", slug, "--title", title, "--repo", repo, "--task-file", "-", "--request-id", requestId, "--json"];
