import { execFile } from "node:child_process";
import { lstatSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const files = fileURLToPath(new URL("./worker-hdiutil-files.py", import.meta.url));
// The native hdiutil's result, with output bytes base64-encoded for the worker.
export interface HdiutilResult {
  code: number;
  signal: NodeJS.Signals | undefined;
  stdout: string;
  stderr: string;
}

export interface HdiutilOptions {
  signal?: AbortSignal;
  developerDir?: string;
  stagingParent?: string;
  execute?: (file: string, args: string[], options: { cwd: string; encoding: "buffer"; env: Record<string, string>; signal?: AbortSignal }) =>
    Promise<{ stdout: Buffer | string; stderr: Buffer | string }>;
}

type ExecFailure = { code?: unknown; signal?: NodeJS.Signals; stdout?: Buffer | string; stderr?: Buffer | string };

const invalid = (message: string) => new Error(`hdiutil: ${message}`);

function inside(path: string, roots: string[]): string {
  if (!roots.some(root => path === root || path.startsWith(root + sep))) {
    throw invalid("path is outside this thread's writable directories");
  }
  return path;
}

function imagePath(cwd: string, input: string, roots: string[], existing: boolean): string {
  if (!input.endsWith(".dmg")) throw invalid("expected a .dmg image path");
  const path = resolve(cwd, input);
  const parent = inside(realpathSync.native(dirname(path)), roots);
  if (!statSync(parent).isDirectory()) throw invalid("image parent must be a directory");
  const image = join(parent, basename(path));
  const entry = lstatSync(image, { throwIfNoEntry: false });
  if ((entry && !entry.isFile()) || (existing && !entry)) throw invalid("image must be a regular file");
  return existing ? inside(realpathSync.native(image), roots) : image;
}

export function validateHdiutilArgs(args: unknown, roots: string[], cwd: unknown = roots[0]): string[] {
  if (!Array.isArray(args) || args.some(arg => typeof arg !== "string" || !arg || arg.includes("\0"))) {
    throw invalid("expected nonempty string arguments");
  }
  const [action, ...operands] = args as string[];
  if (action !== "create" && action !== "verify") throw invalid("only create and verify are allowed");
  if (typeof cwd !== "string" || !isAbsolute(cwd) || cwd.includes("\0")) throw invalid("expected an absolute working directory");
  if (action === "verify") {
    if (operands.length !== 1 || operands[0].startsWith("-")) throw invalid("verify takes one image path");
    return ["verify", imagePath(cwd, operands[0], roots, true)];
  }

  const options = new Map<string, string | true>();
  let target: string | undefined;
  for (let i = 0; i < operands.length; i++) {
    const option = operands[i];
    if (!option.startsWith("-")) {
      if (target) throw invalid("create takes one image path");
      target = option;
    } else {
      if (!["-ov", "-volname", "-srcfolder", "-fs", "-format"].includes(option) || options.has(option)) {
        throw invalid("unsupported or repeated create option");
      }
      options.set(option, option === "-ov" ? true : operands[++i]);
    }
  }
  const volname = options.get("-volname") as string | undefined;
  const source = options.get("-srcfolder") as string | undefined;
  if (!options.has("-ov") || !volname || !/^[A-Za-z0-9._ -]{1,64}$/.test(volname)
    || !source || source.startsWith("-") || options.get("-fs") !== "HFS+" || options.get("-format") !== "UDZO" || !target) {
    throw invalid("create requires -volname NAME -srcfolder DIR -fs HFS+ -format UDZO -ov IMAGE.dmg");
  }
  const directory = inside(realpathSync.native(resolve(cwd, source)), roots);
  if (!statSync(directory).isDirectory()) throw invalid("source must be a directory");
  return ["create", "-volname", volname, "-srcfolder", directory, "-fs", "HFS+", "-format", "UDZO", "-ov", imagePath(cwd, target, roots, false)];
}

export async function workerHdiutil(args: unknown, cwd: unknown, roots: string[], { signal, developerDir, stagingParent = homedir(), execute = exec }: HdiutilOptions = {}): Promise<HdiutilResult> {
  const validated = validateHdiutilArgs(args, roots, cwd);
  const create = validated[0] === "create";
  const target = validated.at(-1)!;
  const stage = mkdtempSync(join(realpathSync.native(stagingParent), ".tp-hdiutil-"));
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: stage, CFFIXED_USER_HOME: stage, TMPDIR: stage,
    ...(developerDir ? { DEVELOPER_DIR: developerDir } : {}),
  };
  try {
    const image = join(stage, basename(target));
    const source = join(stage, "source");
    const stageFiles = (action: string, from: string, to: string) => exec("/usr/bin/python3", [files, action, from, to], { cwd: stage, env, signal });
    // The native tool opens its operands by name. Snapshot through no-follow
    // descriptors so it never sees paths a worker can replace mid-request.
    await (create ? stageFiles("directory", validated[4], source) : stageFiles("file", target, image));
    const nativeArgs = create ? [...validated.slice(0, 4), source, ...validated.slice(5, -1), image] : ["verify", image];
    let result: { code: number; signal?: NodeJS.Signals; stdout?: Buffer | string; stderr?: Buffer | string };
    try {
      const { stdout, stderr } = await execute("/usr/bin/hdiutil", nativeArgs, { cwd: stage, encoding: "buffer", env, signal });
      result = { code: 0, stdout, stderr };
    } catch (failure) {
      const error = failure as ExecFailure;
      if (!Number.isInteger(error.code) && !error.signal) throw error;
      result = { code: Number.isInteger(error.code) ? error.code as number : 1, signal: error.signal, stdout: error.stdout, stderr: error.stderr };
    }
    if (create && result.code === 0) await stageFiles("publish", image, target);
    return {
      code: result.code, signal: result.signal,
      stdout: Buffer.from(result.stdout ?? "").toString("base64"),
      stderr: Buffer.from(result.stderr ?? "").toString("base64"),
    };
  } finally {
    try { rmSync(stage, { recursive: true, force: true }); }
    catch (error) {
      if (!["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code!)) throw error;
      // Some payload directories are read-only. Do not follow their links.
      await exec("/bin/chmod", ["-RP", "u+rwx", stage], { env });
      rmSync(stage, { recursive: true, force: true });
    }
  }
}
