import { spawnSync, type StdioOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { lifecycleStdio } from "./lock.ts";

export const REPO = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export const TP_LAUNCHER = join(REPO, "bin", "tp");
export const now = () => new Date().toISOString();
export const secondsSince = (stamp: string | undefined, at = Date.now()) => (at - (Date.parse(stamp as string) || at)) / 1000;
export const sha256 = (data: string | NodeJS.ArrayBufferView) => createHash("sha256").update(data).digest("hex");
export const quote = (value: unknown) => `'${String(value).replace(/'/g, "'\\''")}'`;

export const host = {
  shell(script: string, cwd?: string, stdin?: string, timeout?: number): ShellResult {
    const env: Record<string, string | undefined> = Object.fromEntries(Object.keys(process.env).filter((key) => key.startsWith("GIT_")).map((key) => [key, undefined]));
    return sh(["/bin/sh", "-c", script], cwd, stdin, { timeout, env });
  },
};

export interface ShellResult {
  ok: boolean;
  code: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  out: string;
}

export interface ShellOptions {
  timeout?: number;
  env?: Record<string, string | undefined>;
  maxBuffer?: number;
  stdio?: StdioOptions;
}

export function sh(tokens: readonly string[], cwd?: string, input?: string, { timeout = 60_000, env, maxBuffer = 4 * 1024 * 1024, stdio = lifecycleStdio() }: ShellOptions = {}): ShellResult {
  const result = spawnSync(tokens[0], tokens.slice(1), {
    encoding: "utf8", cwd, input, timeout, maxBuffer, stdio, env: env ? { ...process.env, ...env } : undefined,
  });
  const stdout = result.stdout ?? "", stderr = result.stderr ?? "";
  const out = [stdout, stderr, result.error?.message].filter(Boolean).join("\n").trim();
  return { ok: result.status === 0, code: result.status, timedOut: (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT", stdout, stderr, out };
}

export function git(cwd: string, ...args: string[]): string {
  const result = host.shell(`git -c core.hooksPath=/dev/null -c core.fsmonitor=false ${args.map(quote).join(" ")}`, cwd, undefined, 15_000);
  if (!result.ok) throw new Error(`git ${args.join(" ")}: ${result.out}`);
  return result.stdout.trimEnd();
}

export function readText(path: string): string {
  try { return readFileSync(path, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""; throw error; }
}

// JSON that TP itself writes; callers name the record type they expect. Pass no type
// argument for input from outside TP and narrow the unknown value.
export function readJson<T = unknown>(path: string): T | null;
export function readJson<T = unknown>(path: string, fallback: T): T;
export function readJson(path: string, fallback: unknown = null): unknown {
  const text = readText(path);
  return text ? JSON.parse(text) : fallback;
}

export function writeAtomic(path: string, data: string | NodeJS.ArrayBufferView, durable = false): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, data, { flag: "wx", mode: 0o600, flush: durable });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
  if (durable) {
    const fd = openSync(dirname(path), "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
}

export const writeJson = (path: string, value: unknown, durable?: boolean): void => writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`, durable);

export function splitFront(text: string): { front: string; body: string } | null {
  const match = /^\+\+\+\r?\n([\s\S]*?)^\+\+\+(?:\r?\n|$)([\s\S]*)/m.exec(text);
  return match?.index === 0 ? { front: match[1], body: match[2] } : null;
}

export function validateSlug(slug: string | null | undefined): asserts slug is string {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(slug ?? "")) throw new Error(`invalid slug ${slug ?? ""}`);
}

export const slugify = (text: unknown): string => String(text).normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 40).replace(/-+$/, "");
export const humanize = (slug: string): string => slug.split("-").map((part) => part[0]?.toUpperCase() + part.slice(1)).join(" ");
