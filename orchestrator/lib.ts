import { spawnSync, type StdioOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { lifecycleStdio } from "./lifecycle-lock.ts";

export const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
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

function splitTop(text: string, separator = ","): { parts: string[]; depth: number; string: string | null } {
  const parts: string[] = [];
  let depth = 0, string: string | null = null, start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (string) {
      if (char === "\\" && string === '"') index++;
      else if (char === string) string = null;
    } else if (char === '"' || char === "'") string = char;
    else if (char === "[" || char === "{") depth++;
    else if (char === "]" || char === "}") depth--;
    else if (char === separator && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  return { parts: [...parts, text.slice(start)], depth, string };
}

export type TomlValue = string | number | boolean | TomlValue[];
export type TomlTable = Record<string, TomlValue | Record<string, TomlValue>[]>;

function tomlValue(raw: string, where: string): TomlValue {
  const value = raw.trim();
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  if (value === "true" || value === "false") return value === "true";
  if (/^-?\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
  if (value.startsWith("[") && value.endsWith("]")) {
    return splitTop(value.slice(1, -1)).parts.filter((part) => part.trim()).map((part) => tomlValue(part, where));
  }
  if (value.startsWith('"')) return JSON.parse(value);
  throw new Error(`${where}: unsupported value ${value}`);
}

// The part of a line before a comment that starts outside a string.
function uncommented(line: string): string {
  let string: string | null = null;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (string) {
      if (char === "\\" && string === '"') index++;
      else if (char === string) string = null;
    } else if (char === '"' || char === "'") string = char;
    else if (char === "#") return line.slice(0, index);
  }
  return line;
}

// Tables and settings in source order with their line spans [start, end), so writers can
// change one setting and keep the rest of the text, comments and layout as written.
export interface TomlTableItem { type: "table"; name: string; start: number; end: number }
export interface TomlPairItem { type: "pair"; table: TomlTableItem | null; key: string; raw: string; start: number; end: number }
export type TomlItem = TomlTableItem | TomlPairItem;

export function scanToml(text: string, where = "front matter"): { lines: string[]; items: TomlItem[]; comment: (index: number) => string } {
  const lines = text.split("\n"), items: TomlItem[] = [];
  let table: TomlTableItem | null = null;
  for (let index = 0; index < lines.length; index++) {
    let line = uncommented(lines[index]).trim();
    if (!line) continue;
    const header = /^\[\[([A-Za-z0-9_-]+)\]\]$/.exec(line);
    if (header) {
      items.push(table = { type: "table", name: header[1], start: index, end: index + 1 });
      continue;
    }
    const pair = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (!pair) throw new Error(`${where}: invalid setting on line ${index + 1}`);
    const start = index;
    line = pair[2];
    while (splitTop(line).depth > 0 && index + 1 < lines.length) line += ` ${uncommented(lines[++index]).trim()}`;
    items.push({ type: "pair", table, key: pair[1], raw: line, start, end: index + 1 });
    if (table) table.end = index + 1;
  }
  return { lines, items, comment: (index) => lines[index].slice(uncommented(lines[index]).length) };
}

export function parseToml(text: string, where = "front matter"): TomlTable {
  const out: TomlTable = Object.create(null);
  const targets = new Map<TomlTableItem | null, Record<string, TomlValue>>([[null, out as Record<string, TomlValue>]]);
  for (const item of scanToml(text, where).items) {
    if (item.type === "table") ((out[item.name] ??= []) as Record<string, TomlValue>[]).push(targets.set(item, Object.create(null)).get(item)!);
    else targets.get(item.table)![item.key] = tomlValue(item.raw, `${where}: ${item.key}`);
  }
  return out;
}

export const tomlLine = (key: string, value: unknown) => `${key} = ${JSON.stringify(value)}`;

export function validateSlug(slug: string | null | undefined): asserts slug is string {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(slug ?? "")) throw new Error(`invalid slug ${slug ?? ""}`);
}

export const slugify = (text: unknown): string => String(text).normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 40).replace(/-+$/, "");
export const humanize = (slug: string): string => slug.split("-").map((part) => part[0]?.toUpperCase() + part.slice(1)).join(" ");
