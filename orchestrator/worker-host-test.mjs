import { spawn } from "node:child_process";
import { lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

// Commands here run outside Seatbelt so they can apply their own sandbox-exec profiles.
// The synthesized HOME keeps host credentials out of reach of tools that look in HOME.
const invalid = message => new Error(`tp-host-test: ${message}`);
const DEFAULT_TIMEOUT = 600, MAX_TIMEOUT = 3600, KILL_GRACE = 2000;
const PATH_VARIABLES = new Set(["CHIPOS_HOME", "CODEX_HOME", "NATIVE_CODEX_BINARY",
  "GATEWAY_RUNTIME_BUNDLE", "GATEWAY_RUNTIME_ARCHIVE", "GOCACHE", "GOMODCACHE", "GOTMPDIR"]);
const ALLOWED_VARIABLES = new Set([...PATH_VARIABLES, "NODE_OPTIONS", "NODE_ENV", "CI", "DEBUG", "FORCE_COLOR", "NO_COLOR",
  "CHIPOS_GATEWAY_VERSION", "CGO_ENABLED", "GOOS", "GOARCH", "GOTOOLCHAIN", "GOPROXY",
  "TZ", "LANG", "LC_ALL", ...["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap(key => [key, key.toLowerCase()])]);

// Go selectors are scalar names, never filesystem paths. Proxy URLs must not carry credentials.
const GO_SCALARS = {
  CHIPOS_GATEWAY_VERSION: /^[A-Za-z0-9][A-Za-z0-9._+-]*$/,
  CGO_ENABLED: /^[01]$/,
  GOOS: /^[a-z0-9]+$/,
  GOARCH: /^[a-z0-9]+$/,
  GOTOOLCHAIN: /^(?:auto|local|go[0-9][A-Za-z0-9._-]*(?:\+(?:auto|path))?)$/,
};
function safeProxy(value) {
  return value.split(/[,|]/).every(proxy => {
    if (proxy === "direct" || proxy === "off") return true;
    try {
      const url = new URL(proxy);
      return ["https:", "http:"].includes(url.protocol) && !!url.hostname &&
        !url.username && !url.password && !url.search && !url.hash;
    } catch { return false; }
  });
}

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
    if ((GO_SCALARS[key] && !GO_SCALARS[key].test(value)) || (key === "GOPROXY" && !safeProxy(value))) throw invalid(`invalid value for ${key}`);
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
const signalGroup = (kill, pid, name) => {
  try { kill(-pid, name); return true; } catch (error) { return error.code !== "ESRCH"; }
};

// Whether the process group became empty within the given time.
async function emptied(kill, pid, ms) {
  for (const deadline = Date.now() + ms; signalGroup(kill, pid, 0); await sleep(50)) if (Date.now() >= deadline) return false;
  return true;
}

// SIGTERM, then SIGKILL after a grace period. Resolves whether the group is empty, which is
// false only if a member survives SIGKILL (for example one this user cannot signal).
async function reapGroup(kill, pid) {
  if (!signalGroup(kill, pid, "SIGTERM") || await emptied(kill, pid, KILL_GRACE)) return true;
  signalGroup(kill, pid, "SIGKILL");
  return emptied(kill, pid, KILL_GRACE);
}

// Runs one command in its own process group. Output goes to write as it arrives; when write
// returns false, reading pauses until drain resolves. The status is resolved only after every
// member of the group has exited or been killed; a group that survives is reported as leaked.
export function hostTest(request, roots, runtime, { signal, write, drain, environment, kill = process.kill } = {}) {
  const { args, cwd, env, timeout } = validateHostTest(request, roots);
  const child = spawn(args[0], args.slice(1), {
    cwd, env: hostTestEnv(runtime, env, environment), detached: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const limit = AbortSignal.any([AbortSignal.timeout(timeout * 1000), ...(signal ? [signal] : [])]);
  let timedOut = false, reaping, settle;
  const finished = new Promise(resolve => {
    settle = resolve;
    child.once("error", error => resolve({ error }));
    child.once("close", (code, name) => resolve({ code, name }));
  });
  // A group that survives SIGKILL can hold the pipes open indefinitely, so its close is not awaited.
  const reap = () => (reaping ??= (child.pid ? reapGroup(kill, child.pid) : Promise.resolve(true))
    .then(empty => { if (!empty) settle({ leaked: true }); return empty; }));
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
  return finished.then(async ({ code, name, error, leaked }) => {
    limit.removeEventListener("abort", aborted);
    if (leaked || !await reap()) {
      for (const output of streams) output.removeAllListeners("data").destroy();
      child.removeAllListeners("exit").removeAllListeners("close").unref();
      write("stderr", Buffer.from(`tp-host-test: process group ${child.pid} survived SIGKILL; its runtime is kept\n`));
      return { code: 125, leaked: child.pid };
    }
    if (error) {
      write("stderr", Buffer.from(`tp-host-test: ${error.message}\n`));
      return { code: 127 };
    }
    // A command that handles SIGTERM and exits 0 must still fail its timeout.
    if (timedOut) return { code: 124 };
    return name ? { code: null, signal: name } : { code };
  });
}
