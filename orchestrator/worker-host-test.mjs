import { spawn } from "node:child_process";
import { lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

// Commands here run outside Seatbelt so they can apply their own sandbox-exec profiles.
// The synthesized HOME keeps host credentials out of reach of tools that look in HOME.
const invalid = message => new Error(`tp-host-test: ${message}`);
const DEFAULT_TIMEOUT = 600, MAX_TIMEOUT = 3600, KILL_GRACE = 2000;
const PATH_VARIABLES = new Set(["CHIPOS_HOME", "CODEX_HOME", "NATIVE_CODEX_BINARY"]);
const ALLOWED_VARIABLES = new Set([...PATH_VARIABLES, "NODE_OPTIONS", "NODE_ENV", "CI", "DEBUG", "FORCE_COLOR", "NO_COLOR",
  "TZ", "LANG", "LC_ALL", ...["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap(key => [key, key.toLowerCase()])]);

function within(path, roots) {
  if (!roots.some(root => path === root || path.startsWith(root + sep))) {
    throw invalid("path is outside this thread's writable directories");
  }
  return path;
}

// Canonical form of a path that may not exist yet: its nearest existing ancestor is resolved.
// A dangling symbolic link on the way could later be created anywhere, so it is refused.
function canonical(path) {
  for (let existing = path; ; existing = dirname(existing)) {
    try { return join(realpathSync.native(existing), relative(existing, path)); }
    catch (error) {
      if (error.code !== "ENOENT" || existing === dirname(existing)) throw error;
      if (lstatSync(existing, { throwIfNoEntry: false })) throw invalid(`${path} passes through a dangling symbolic link`);
    }
  }
}

export function validateHostTest({ args, cwd, env = {}, timeout = DEFAULT_TIMEOUT }, roots) {
  if (!Array.isArray(args) || !args[0] || args.some(arg => typeof arg !== "string" || arg.includes("\0"))) {
    throw invalid("expected a command and string arguments");
  }
  if (typeof cwd !== "string" || !isAbsolute(cwd) || cwd.includes("\0")) throw invalid("expected an absolute working directory");
  const directory = within(realpathSync.native(cwd), roots);
  if (!statSync(directory).isDirectory()) throw invalid("working directory must be a directory");
  if (!env || typeof env !== "object" || Array.isArray(env)) throw invalid("expected environment variables as an object");
  for (const [key, value] of Object.entries(env)) {
    if (!ALLOWED_VARIABLES.has(key)) throw invalid(`environment variable ${key} is not allowed`);
    if (typeof value !== "string" || value.includes("\0")) throw invalid(`invalid value for ${key}`);
    if (PATH_VARIABLES.has(key) && (!isAbsolute(value) || !within(canonical(value), roots))) throw invalid(`${key} must be an absolute path`);
  }
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT) throw invalid(`timeout must be 1 to ${MAX_TIMEOUT} seconds`);
  return { args, cwd: directory, env, timeout };
}

// A directory of the launch's runtime, refused if the worker replaced it with a link elsewhere.
function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (realpathSync.native(path) !== path) throw invalid(`${path} must be a directory of this launch`);
  return path;
}

export function hostTestEnv(runtime, overrides = {}, { home = realpathSync.native(homedir()), node = process.execPath, host = process.env } = {}) {
  const testHome = privateDirectory(runtime.hostHome);
  const env = {
    PATH: [runtime.codexBin && dirname(runtime.codexBin), dirname(node), join(home, ".local/share/mise/shims"),
      "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].filter(Boolean).join(":"),
    HOME: testHome, CFFIXED_USER_HOME: testHome, TMPDIR: runtime.dir, TP_TEST_RUNTIME_DIR: runtime.dir,
    CHIPOS_HOME: privateDirectory(runtime.chiposHome),
    // Tool installations and package caches stay those of the host account. mise configuration
    // and state, which can set environment variables, default to the private HOME.
    COREPACK_HOME: join(home, ".cache/node/corepack"),
    MISE_DATA_DIR: join(home, ".local/share/mise"), MISE_CACHE_DIR: join(home, "Library/Caches/mise"),
    ...(runtime.codexBin && { CODEX_HOME: privateDirectory(runtime.codexHome), NATIVE_CODEX_BINARY: runtime.codexBin }),
  };
  for (const key of ["USER", "LOGNAME", "LANG", "LC_ALL", "TERM", "SHELL"]) if (host[key] !== undefined) env[key] = host[key];
  return { ...env, ...overrides };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// Whether the group still has members; EPERM means a member exists that cannot be signalled.
const signalGroup = (pid, name) => {
  try { process.kill(-pid, name); return true; } catch (error) { return error.code !== "ESRCH"; }
};

// Whether the process group became empty within the given time.
async function emptied(pid, ms) {
  for (const deadline = Date.now() + ms; signalGroup(pid, 0); await sleep(50)) if (Date.now() >= deadline) return false;
  return true;
}

// SIGTERM, then SIGKILL after a grace period; resolves once no member of the group is left
// (or, for a member this user cannot signal, after the second grace period).
async function reapGroup(pid) {
  if (!signalGroup(pid, "SIGTERM") || await emptied(pid, KILL_GRACE)) return;
  signalGroup(pid, "SIGKILL");
  await emptied(pid, KILL_GRACE);
}

// Runs one command in its own process group. Output goes to write as it arrives; when write
// returns false, reading pauses until drain resolves. The status is resolved only after every
// member of the group has exited or been killed, so nothing outlives the request.
export function hostTest(request, roots, runtime, { signal, write, drain, environment } = {}) {
  const { args, cwd, env, timeout } = validateHostTest(request, roots);
  const child = spawn(args[0], args.slice(1), {
    cwd, env: hostTestEnv(runtime, env, environment), detached: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const limit = AbortSignal.any([AbortSignal.timeout(timeout * 1000), ...(signal ? [signal] : [])]);
  let timedOut = false, reaping;
  const reap = () => (reaping ??= child.pid ? reapGroup(child.pid) : Promise.resolve());
  const aborted = () => {
    if (limit.reason?.name === "TimeoutError") {
      timedOut = true;
      write("stderr", Buffer.from(`tp-host-test: timed out after ${timeout}s\n`));
    }
    reap();
  };
  limit.addEventListener("abort", aborted, { once: true });
  if (limit.aborted) aborted();
  const streams = [child.stdout, child.stderr];
  for (const [name, stream] of [["stdout", child.stdout], ["stderr", child.stderr]]) {
    stream.on("data", data => {
      if (write(name, data) !== false || !drain) return;
      for (const output of streams) output.pause();
      drain().then(() => { for (const output of streams) output.resume(); });
    });
  }
  // Leftover members are terminated as well when the command itself exits.
  child.once("exit", reap);
  const finished = new Promise(resolve => {
    child.once("error", error => resolve({ error }));
    child.once("close", (code, name) => resolve({ code, name }));
  });
  return finished.then(async ({ code, name, error }) => {
    limit.removeEventListener("abort", aborted);
    await reap();
    if (error) {
      write("stderr", Buffer.from(`tp-host-test: ${error.message}\n`));
      return { code: 127 };
    }
    // A command that handles SIGTERM and exits 0 must still fail its timeout.
    if (timedOut) return { code: 124 };
    return name ? { code: null, signal: name } : { code };
  });
}
