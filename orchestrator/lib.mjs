import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { lifecycleStdio } from "./lifecycle-lock.mjs";

export const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
export const TP_LAUNCHER = join(REPO, "bin", "tp");
export const now = () => new Date().toISOString();
export const secondsSince = (stamp, at = Date.now()) => (at - (Date.parse(stamp) || at)) / 1000;
export const sha256 = (data) => createHash("sha256").update(data).digest("hex");
export const quote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;

export const host = {
  shell(script, cwd, stdin, timeout) {
    const env = Object.fromEntries(Object.keys(process.env).filter((key) => key.startsWith("GIT_")).map((key) => [key, undefined]));
    return sh(["/bin/sh", "-c", script], cwd, stdin, { timeout, env });
  },
};

export function sh(tokens, cwd, input, { timeout = 60_000, env, maxBuffer = 4 * 1024 * 1024 } = {}) {
  const result = spawnSync(tokens[0], tokens.slice(1), {
    encoding: "utf8", cwd, input, timeout, maxBuffer, stdio: lifecycleStdio(), env: env ? { ...process.env, ...env } : undefined,
  });
  const stdout = result.stdout ?? "", stderr = result.stderr ?? "";
  const out = [stdout, stderr, result.error?.message].filter(Boolean).join("\n").trim();
  return { ok: result.status === 0, code: result.status, timedOut: result.error?.code === "ETIMEDOUT", stdout, stderr, out };
}

export function git(cwd, ...args) {
  const result = host.shell(`git -c core.hooksPath=/dev/null -c core.fsmonitor=false ${args.map(quote).join(" ")}`, cwd, undefined, 15_000);
  if (!result.ok) throw new Error(`git ${args.join(" ")}: ${result.out}`);
  return result.stdout.trimEnd();
}

export function readText(path) {
  try { return readFileSync(path, "utf8"); } catch (error) { if (error.code === "ENOENT") return ""; throw error; }
}

export function readJson(path, fallback = null) {
  const text = readText(path);
  return text ? JSON.parse(text) : fallback;
}

export function writeAtomic(path, data, durable = false) {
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

export const writeJson = (path, value, durable) => writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`, durable);

export function splitFront(text) {
  const match = /^\+\+\+\r?\n([\s\S]*?)^\+\+\+(?:\r?\n|$)([\s\S]*)/m.exec(text);
  return match?.index === 0 ? { front: match[1], body: match[2] } : null;
}

function splitTop(text, separator = ",") {
  const parts = [];
  let depth = 0, string = null, start = 0;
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

function tomlValue(raw, where) {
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

export function parseToml(text, where = "front matter") {
  const out = Object.create(null);
  let target = out;
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index++) {
    let line = splitTop(lines[index], "#").parts[0].trim();
    if (!line) continue;
    const table = /^\[\[([A-Za-z0-9_-]+)\]\]$/.exec(line);
    if (table) {
      (out[table[1]] ??= []).push((target = Object.create(null)));
      continue;
    }
    const pair = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (!pair) throw new Error(`${where}: invalid setting on line ${index + 1}`);
    line = pair[2];
    while (splitTop(line).depth > 0 && index + 1 < lines.length) line += ` ${splitTop(lines[++index], "#").parts[0].trim()}`;
    target[pair[1]] = tomlValue(line, `${where}: ${pair[1]}`);
  }
  return out;
}

export const tomlLine = (key, value) => `${key} = ${JSON.stringify(value)}`;

export function validateSlug(slug) {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(slug ?? "")) throw new Error(`invalid slug ${slug ?? ""}`);
}

export const slugify = (text) => String(text).normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 40).replace(/-+$/, "");
export const humanize = (slug) => slug.split("-").map((part) => part[0]?.toUpperCase() + part.slice(1)).join(" ");
