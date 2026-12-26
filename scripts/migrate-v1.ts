#!/usr/bin/env node
// One-off migration of a v1 project directory into a v2 root. Reads the source, writes only the target:
//   node scripts/migrate-v1.ts <v1 root>/<slug> [--root ~/tp-projects]
// The target project starts archived, so nothing runs or cleans up worktrees until `tp unarchive`.
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { defaultRoot } from "../src/core/config.ts";
import { now, readJson, readText, splitFront, validateSlug, writeAtomic, writeJson } from "../src/core/lib.ts";
import { INSTRUCTIONS_FILE, PROJECT_OWNER, Project, SCHEMA_VERSION, agentsFile, rootOf } from "../src/core/project.ts";
import { DEFAULTS, SETTINGS_FILE, parseSettings, renderSettings, type ProjectSettings, type RepoEntry } from "../src/core/settings.ts";
import { parseToml } from "../src/core/toml.ts";

// Thread record fields of features v2 no longer has.
const retiredThreadFields = ["docker", "lark", "browser", "grant", "sandbox"];
const threadId = /^t-\d{4,}$/;
const layout = ["memory", "scripts", "routines", "threads", "activity", "gates", "inbox/done", "uploads", ".state/scratch/coordinator"];
// Copied in this order: the v1 library archives files its thread directory still has.
const areas = ["agent/records", "memory", "agent/threads", "threads", "activity", "gates", "inbox", "scripts", "uploads", "routines", "scratch", "library"];
// Records kept in the project directory itself; elsewhere these are links into agent/records.
const rootRecords = ["TASKS.md", "MEMORY.md", "queue.md"];
const stateFiles = ["claims.json", "inbox-counter.json", "inbox-seen.json", "routines-approved.json", "tern.json"];

// Where a file of the v1 project lives in v2, by its path in the project; null when v2 has no place for it.
export function mapPath(path: string): string | null {
  const [top, area = "", ...inner] = path.split("/"), name = inner.join("/");
  if (path === "PROJECT.md") return INSTRUCTIONS_FILE;
  if (path === "MEMORY.md") return "memory/MEMORY.md";
  if (path === "queue.md") return "memory/records/queue.md";
  if (top === "library") {
    const parts = path.split("/").slice(threadId.test(area) ? 1 : 2);
    return threadId.test(parts[0] ?? "") ? ["threads", parts[0], "library", ...parts.slice(1)].join("/") : area ? `threads/${path}` : "threads";
  }
  if (top !== "agent") return ["TASKS.md", "activity", "gates", "inbox", "memory", "routines", "scratch", "scripts", "threads", "uploads"].includes(top) ? path : null;
  // The other records keep a directory of their own: doctor checks the memory topics beside MEMORY.md.
  if (area === "records") return name === "TASKS.md" || /^memory(\/|$)/.test(name) ? name : name === "MEMORY.md" || !name ? posix.join("memory", name) : `memory/records/${name}`;
  if (area === "threads") return posix.join("threads", name);
  if (area === "scratch") return posix.join(".state/scratch", name.replace(/^threads(\/|$)/, ""));
  return null;
}

export interface Places { readonly source: string; readonly target: string }

const decode = (path: string): string => { try { return decodeURIComponent(path); } catch { return path; } };

// Points a document at the new layout: links and paths relative to it, absolute paths into the old
// project and root, and the old directory names in prose. `from` and `to` are its old and new paths.
export function rewriteText(text: string, from: string, to: string, { source, target }: Places): string {
  const moved = (path: string): string | null => {
    const next = mapPath(path.replace(/\/$/, ""));
    return next === null ? null : path.endsWith("/") ? `${next}/` : next;
  };
  const link = (raw: string): string => {
    const [, path, suffix] = /^([^#?]*)(.*)$/s.exec(raw)!;
    if (!path || /^[a-z][a-z0-9+.-]*:|^\//i.test(path)) return raw;
    const next = moved(posix.join(posix.dirname(from), decode(path)));
    return next === null ? raw : `${posix.relative(posix.dirname(to), next) || "."}${path.endsWith("/") ? "/" : ""}${suffix}`;
  };
  const escaped = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const word = "[^\\s'\"`()<>\\[\\]{}|，。；：、（）】]*";
  return text
    .replace(/(\]\()([^)\s]+)(\))/g, (_, open, path, close) => open + link(path) + close)
    .replace(new RegExp(`(?<![\\w./(-])(?:\\.\\./)+${word}`, "g"), link)
    .replace(new RegExp(`${escaped(source)}(/${word})?(?![\\w-])`, "g"), (_, rest = "") => target + (rest.length > 1 ? `/${moved(rest.slice(1)) ?? rest.slice(1)}` : rest))
    .replace(new RegExp(`${escaped(dirname(source))}(?![\\w./-])`, "g"), dirname(target))
    .replace(new RegExp(`(?<![\\w./-])(?:agent/(?:records|threads|scratch)|library)/${word}`, "g"), (path) => moved(path) ?? path)
    // "$PROJECT_DIR/agent/records/…" in scripts.
    .replace(new RegExp(`(?<=\\$\\{?\\w+\\}?"?/)agent/(?:records|threads|scratch)/${word}`, "g"), (path) => moved(path) ?? path)
    .replace(/(?<![\w./-])PROJECT\.md\b/g, INSTRUCTIONS_FILE);
}

// PROJECT.md split into settings, the rules for agents, and the fields v2 does not have.
export function splitProjectFile(text: string): { settings: ProjectSettings; instructions: string; dropped: string[] } {
  const split = splitFront(text);
  if (!split) throw new Error("PROJECT.md has no front matter");
  const renamed: Record<string, string> = {
    governance_max_pending_gates: "max_pending_gates", governance_memory_bytes: "memory_max_bytes",
    governance_tasks_bytes: "tasks_max_bytes", governance_rules_bytes: "rules_max_bytes",
  };
  const settings: Record<string, unknown> = { ...DEFAULTS, repos: [] }, dropped: string[] = [];
  for (const [key, value] of Object.entries(parseToml(split.front, "PROJECT.md"))) {
    const name = renamed[key] ?? key;
    if (name === "repos") {
      settings.repos = (value as unknown as Record<string, string>[]).map(({ id, path, default_branch, ...rest }): RepoEntry => {
        dropped.push(...Object.keys(rest).map((field) => `[[repos]] ${path} · ${field}`));
        return { ...(id !== undefined && { id }), path, ...(default_branch !== undefined && { default_branch }) };
      });
    } else if (Object.hasOwn(DEFAULTS, name)) settings[name] = value;
    else dropped.push(Array.isArray(value) && typeof value[0] === "object" ? `[[${key}]] × ${value.length}` : `${key} = ${JSON.stringify(value)}`);
  }
  return { settings: parseSettings(renderSettings(settings as unknown as ProjectSettings)), instructions: split.body.trimStart(), dropped };
}

interface Copied { files: number; bytes: number; verified: number }
interface Noted { path: string; reason: string }
export interface MigrationResult {
  target: string;
  dropped: string[];
  categories: Record<string, Copied>;
  rewritten: string[];
  review: string[];
  failed: Noted[];
  skipped: Noted[];
  openThreads: string[];
}

function* walk(dir: string): Generator<{ path: string; kind: "file" | "link" | "other" }> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else yield { path, kind: entry.isFile() ? "file" : entry.isSymbolicLink() ? "link" : "other" };
  }
}

const buffer = Buffer.allocUnsafe(1 << 20);
function digest(path: string): string {
  const hash = createHash("sha256"), fd = openSync(path, "r");
  try { for (let size; (size = readSync(fd, buffer, 0, buffer.length, null)) > 0;) hash.update(buffer.subarray(0, size)); }
  finally { closeSync(fd); }
  return hash.digest("hex");
}

function copyFile(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
  const { atime, mtime } = statSync(from);
  utimesSync(to, atime, mtime);
}

// Documents and scripts still in use follow the new layout. Reports, activity, gates and the library
// are evidence whose hashes TP compares, so they stay byte for byte.
const rewritable = (path: string): boolean =>
  /^(?:TASKS\.md$|(?:memory|scripts|routines|scratch)\/.*\.(?:md|sh|py|m?js|ts|toml|json|ya?ml|txt)$)/.test(path);

type Copy = (from: string, to: string, category: string) => void;

export function migrate(sourceDir: string, targetRoot: string): MigrationResult {
  const source = realpathSync(resolve(sourceDir)), slug = basename(source);
  validateSlug(slug);
  if (!existsSync(join(source, "PROJECT.md"))) throw new Error(`${source} has no PROJECT.md; it is not a v1 project`);
  mkdirSync(targetRoot, { recursive: true });
  const root = rootOf(targetRoot), target = join(root, slug), partial = join(root, `.${slug}.migrating`);
  if (root === dirname(source) || `${root}/`.startsWith(`${source}/`)) throw new Error("the target root must be outside the v1 root");
  for (const path of [target, partial]) if (existsSync(path)) throw new Error(`${path} already exists; move it away before migrating`);
  const result: MigrationResult = { target, dropped: [], categories: {}, rewritten: [], review: [], failed: [], skipped: [], openThreads: [] };
  mkdirSync(partial);
  try {
    copyProject({ source, target }, partial, result);
    renameSync(partial, target);
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  }
  copyRootConfig(dirname(source), root, result);
  return result;
}

function copyProject(places: Places, partial: string, result: MigrationResult): void {
  const { source, target } = places, out = (path: string) => join(partial, path);
  const { settings, instructions, dropped } = splitProjectFile(readText(join(source, "PROJECT.md")));
  result.dropped.push(...dropped);
  for (const dir of layout) mkdirSync(out(dir), { recursive: true });
  writeAtomic(out(SETTINGS_FILE), renderSettings(settings));
  writeAtomic(out(INSTRUCTIONS_FILE), rewriteText(instructions, "PROJECT.md", INSTRUCTIONS_FILE, places));
  result.rewritten.push(INSTRUCTIONS_FILE);

  const count = (category: string, bytes: number, verified: boolean) => {
    const counts = result.categories[category] ??= { files: 0, bytes: 0, verified: 0 };
    counts.files++; counts.bytes += bytes;
    if (verified) counts.verified++;
  };
  const copy: Copy = (from, to, category) => {
    copyFile(from, out(to));
    const same = digest(from) === digest(out(to));
    count(category, statSync(out(to)).size, same);
    if (!same) result.failed.push({ path: relative(source, from), reason: "目标内容与源文件不同，可能在迁移期间被写入" });
  };
  // New path → old path, and the links to make once every file has its place.
  const origins = new Map<string, string>(), links: string[] = [];
  const place = (path: string, area: string) => {
    const rel = relative(source, path), to = mapPath(rel)!;
    if (!existsSync(out(to))) { copy(path, to, area); origins.set(to, rel); }
    else if (digest(path) === digest(out(to))) count(`${area}（与线程目录相同，已合并）`, statSync(path).size, true);
    else copy(path, `${to}.v1-archive`, `${area}（与线程目录不同，以 .v1-archive 并存）`);
  };
  for (const area of areas) {
    if (!lstatSync(join(source, area), { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const { path, kind } of walk(join(source, area))) {
      const rel = relative(source, path);
      if (kind === "file") place(path, area);
      // v1 linked library/<id> into its category; the files themselves are copied from there.
      else if (kind === "link" && !/^library\/t-\d+$/.test(rel)) links.push(rel);
      else if (kind === "other") result.skipped.push({ path: rel, reason: "不是普通文件" });
    }
  }
  for (const name of rootRecords) if (lstatSync(join(source, name), { throwIfNoEntry: false })?.isFile()) place(join(source, name), name);
  for (const rel of links) {
    const to = mapPath(rel)!, old = readlinkSync(join(source, rel));
    const linked = isAbsolute(old) ? null : mapPath(posix.join(posix.dirname(rel), old));
    if (!linked) result.skipped.push({ path: rel, reason: "符号链接指向项目外" });
    else if (lstatSync(out(to), { throwIfNoEntry: false })) result.skipped.push({ path: rel, reason: "符号链接的位置已有同名文件" });
    else {
      mkdirSync(dirname(out(to)), { recursive: true });
      symlinkSync(posix.relative(posix.dirname(to), linked), out(to));
    }
  }
  for (const name of stateFiles) if (existsSync(join(source, ".state", name))) copy(join(source, ".state", name), `.state/${name}`, ".state");
  rewriteDocuments(places, partial, origins, copy, result);
  moveThreadRecords(places, partial, result);
  const { created = now() } = readJson<{ created?: string }>(join(source, ".state", "project.json"), {});
  writeJson(out(".state/project.json"), { owner: PROJECT_OWNER, schemaVersion: SCHEMA_VERSION, status: "archived", created });
  writeAtomic(out("AGENTS.md"), agentsFile(new Project(dirname(target), basename(target)), settings));

  const handled = new Set([...areas.map((path) => path.split("/")[0]), ...rootRecords, "PROJECT.md", "AGENTS.md"]);
  for (const name of readdirSync(source).filter((name) => !handled.has(name))) {
    result.skipped.push({ path: name, reason: name === ".state" ? "已结案线程的运行记录、视图、协调者和调度员会话；切换后重新启动" : "v2 布局没有对应位置，需要时手工复制" });
  }
  result.skipped.push({ path: "agent/scratch", reason: "临时文件；文档链接到的文件已单独复制" });
}

// Rewrites documents, and brings along the scratch files they link to.
function rewriteDocuments(places: Places, partial: string, origins: ReadonlyMap<string, string>, copy: Copy, result: MigrationResult): void {
  const { source } = places;
  for (const { path, kind } of [...walk(partial)]) {
    const rel = relative(partial, path);
    if (kind !== "file" || (rel !== INSTRUCTIONS_FILE && !rewritable(rel))) continue;
    let text = readText(path);
    if (rel !== INSTRUCTIONS_FILE) {
      const next = rewriteText(text, origins.get(rel) ?? rel, rel, places);
      if (next !== text) {
        const { mode } = statSync(path);
        writeAtomic(path, text = next);
        chmodSync(path, mode);
        result.rewritten.push(rel);
      }
    }
    if (/\bagent\/(?:records|threads|scratch)\b/.test(text)) result.review.push(rel);
    for (const [, link] of text.matchAll(/\]\(([^)#\s]+)/g)) {
      const linked = posix.join(posix.dirname(rel), decode(link));
      if (!linked.startsWith(".state/scratch/") || existsSync(join(partial, linked))) continue;
      const from = ["agent/scratch/", "agent/scratch/threads/"].map((dir) => join(source, linked.replace(".state/scratch/", dir)))
        .find((old) => statSync(old, { throwIfNoEntry: false })?.isFile());
      if (from) copy(from, linked, "agent/scratch（文档链接到的文件）");
    }
  }
}

// Thread records point at their new directory. Resolved ones drop their finished launch; open ones
// keep it with its run directory, so their session can be resumed.
function moveThreadRecords({ source, target }: Places, partial: string, result: MigrationResult): void {
  const scratch = join(source, "agent", "scratch", "threads");
  for (const name of readdirSync(join(partial, "threads"))) {
    if (!name.endsWith(".json") || !threadId.test(name.slice(0, -5))) continue;
    const file = join(partial, "threads", name), record = readJson<Record<string, unknown>>(file)!;
    const id = name.slice(0, -5), open = record.status !== "resolved", launch = record.launch as { id: string } | null;
    for (const field of retiredThreadFields) delete record[field];
    record.thread_dir = join(target, "threads", id);
    mkdirSync(join(partial, "threads", id, "library"), { recursive: true });
    if (typeof record.cwd === "string" && record.cwd.startsWith(`${scratch}/`)) {
      record.cwd = join(target, ".state", "scratch", relative(scratch, record.cwd));
      record.directory = "";
    }
    const run = launch && join(source, ".state", "runs", launch.id);
    if (!open || !run || !existsSync(run)) record.launch = null;
    else for (const { path, kind } of walk(run)) if (kind === "file") copyFile(path, join(partial, ".state", "runs", launch.id, relative(run, path)));
    if (open) result.openThreads.push(`${id} · ${record.status} · ${record.title}`);
    writeJson(file, record);
  }
}

// Profiles live in the root's config.json. An existing one is left alone.
function copyRootConfig(from: string, root: string, result: MigrationResult): void {
  const config = readJson<{ frontends?: Record<string, { adapter?: string }>; defaults?: { frontend?: string } }>(join(from, "config.json"));
  if (!config || existsSync(join(root, "config.json"))) return;
  for (const [id, { adapter }] of Object.entries(config.frontends ?? {})) {
    if (adapter === "cli" || adapter === "tern") continue;
    delete config.frontends![id];
    if (config.defaults?.frontend === id) delete config.defaults.frontend;
    result.dropped.push(`config.json · 前端 ${id}`);
  }
  writeJson(join(root, "config.json"), config);
}

export function renderReport(source: string, { target, dropped, categories, rewritten, review, failed, skipped, openThreads }: MigrationResult): string {
  const rows = Object.entries(categories), sum = (key: keyof Copied) => rows.reduce((total, [, counts]) => total + counts[key], 0);
  const list = (items: string[]) => items.length ? items.map((item) => `- ${item}`) : ["- 无"];
  const noted = (items: Noted[]) => list(items.map(({ path, reason }) => `\`${path}\` · ${reason}`));
  return [
    "# v1 → v2 迁移报告", "", `- 源目录（只读）\`${source}\``, `- 目标目录 \`${target}\``, `- 完成时间 ${now()}`,
    `- 结果：${sum("files")} 个文件、${sum("bytes")} 字节，SHA-256 一致 ${sum("verified")} 个，不一致 ${failed.length} 个`,
    "", "## 文件核对", "", "| 源目录 | 文件数 | 字节数 | SHA-256 一致 |", "| --- | ---: | ---: | ---: |",
    ...rows.map(([name, { files, bytes, verified }]) => `| ${name} | ${files} | ${bytes} | ${verified} |`),
    `| **合计** | **${sum("files")}** | **${sum("bytes")}** | **${sum("verified")}** |`, "", "核对在改写内部路径之前进行。",
    "", "## 不一致的文件", "", ...noted(failed),
    "", "## 已清理的退场配置", "", ...list(dropped),
    "", "## 已更新内部路径的文件", "", ...list(rewritten.map((path) => `\`${path}\``)), "- `threads/*.json`：线程目录和独立工作目录，并去掉退场字段",
    "", "报告、动态、闸门和 `library/` 是历史证据，保持原样，其中的旧路径不改写。",
    "", "## 仍提到旧目录、需要人工核对的文件", "", ...list(review.map((path) => `\`${path}\``)),
    "", "## 未迁移", "", ...noted(skipped),
    "", "## 未结案的线程", "", ...list(openThreads),
    "", "## 切换步骤", "",
    "1. 停止 v1 的节拍器、协调者、调度员和仍在运行的线程。同一个 worktree 只能由一个 TP 根管理。",
    "2. 移走本次的目标目录，重新迁移，取得最终数据。",
    `3. 运行 \`tp doctor ${basename(target)}\` 核对配置和文档，再运行 \`tp unarchive ${basename(target)}\` 启用。迁移后的项目默认归档，启用前不会执行任务或清理。`, "",
  ].join("\n");
}

if (import.meta.main) {
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: { root: { type: "string" } } });
    if (positionals.length !== 1) throw new Error("use node scripts/migrate-v1.ts <v1 root>/<slug> [--root PATH]");
    const source = realpathSync(resolve(positionals[0])), result = migrate(source, values.root ?? defaultRoot());
    const report = join(result.target, "migration-report.md");
    writeAtomic(report, renderReport(source, result));
    console.log(`已迁移到 ${result.target}\n清理的退场配置：\n${result.dropped.map((item) => `- ${item}`).join("\n") || "- 无"}\n报告：${report}`);
    if (result.failed.length) throw new Error(`${result.failed.length} 个文件内容不一致，见报告`);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
