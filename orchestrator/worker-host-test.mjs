import { spawn } from "node:child_process";
import { mkdirSync, realpathSync, statSync } from "node:fs";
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
function canonical(path) {
  for (let existing = path; ; existing = dirname(existing)) {
    try { return join(realpathSync.native(existing), relative(existing, path)); }
    catch (error) { if (error.code !== "ENOENT" || existing === dirname(existing)) throw error; }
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
    // Tool versions and package caches, never credentials, stay those of the host account.
    COREPACK_HOME: join(home, ".cache/node/corepack"),
    MISE_DATA_DIR: join(home, ".local/share/mise"), MISE_CONFIG_DIR: join(home, ".config/mise"),
    MISE_STATE_DIR: join(home, ".local/state/mise"), MISE_CACHE_DIR: join(home, "Library/Caches/mise"),
    ...(runtime.codexBin && { CODEX_HOME: privateDirectory(runtime.codexHome), NATIVE_CODEX_BINARY: runtime.codexBin }),
  };
  for (const key of ["USER", "LOGNAME", "LANG", "LC_ALL", "TERM", "SHELL"]) if (host[key] !== undefined) env[key] = host[key];
  return { ...env, ...overrides };
}

// Runs one command in its own process group and resolves with its status once every
// member of the group has exited or been killed. Output is passed to write as it arrives.
export function hostTest(request, roots, runtime, { signal, write, environment } = {}) {
  const { args, cwd, env, timeout } = validateHostTest(request, roots);
  const child = spawn(args[0], args.slice(1), {
    cwd, env: hostTestEnv(runtime, env, environment), detached: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const limit = AbortSignal.any([AbortSignal.timeout(timeout * 1000), ...(signal ? [signal] : [])]);
  let killer;
  const group = name => {
    try { process.kill(-child.pid, name); } catch (error) { if (error.code !== "ESRCH") throw error; }
  };
  // Leftover members are terminated as well when the command itself exits.
  const stop = () => {
    if (!child.pid || killer) return;
    group("SIGTERM");
    killer = setTimeout(group, KILL_GRACE, "SIGKILL");
  };
  const aborted = () => {
    if (limit.reason?.name === "TimeoutError") write("stderr", Buffer.from(`tp-host-test: timed out after ${timeout}s\n`));
    stop();
  };
  limit.addEventListener("abort", aborted, { once: true });
  if (limit.aborted) aborted();
  child.stdout.on("data", data => write("stdout", data));
  child.stderr.on("data", data => write("stderr", data));
  child.once("exit", stop);
  return new Promise(resolve => {
    child.once("error", error => {
      limit.removeEventListener("abort", aborted);
      write("stderr", Buffer.from(`tp-host-test: ${error.message}\n`));
      resolve({ code: 127 });
    });
    child.once("close", (code, name) => {
      limit.removeEventListener("abort", aborted);
      // Once the group is empty, its ID may be reused and must not be signalled again.
      try { process.kill(-child.pid, 0); } catch { clearTimeout(killer); }
      resolve(name ? { code: null, signal: name } : { code });
    });
  });
}
