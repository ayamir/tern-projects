import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { validateSlug } from "../lib.ts";
import { Project, rootOf } from "../project.ts";
import { assertDirectory } from "../thread-records.ts";
import { isEventName, isUtc, MAX_LINE_BYTES, parseEventLine, threadPattern, type TelemetryEvent } from "../telemetry/codec.ts";

const text = { type: "string" } as const, json = { type: "boolean" } as const;
type Filters = { event?: string; thread?: string; limit: number };
type Query = { root?: string; json: boolean } & (
  | { action: "status"; slug?: string }
  | { action: "events"; slug: string; filters: Filters }
);

function query(prefix: string[], [action, ...args]: string[]): Query {
  const { root } = parseArgs({ args: prefix, options: { root: text } }).values;
  const options = { project: text, event: text, thread: text, limit: text, json };
  const { positionals, values, tokens } = parseArgs({ args, options, allowPositionals: true, strict: true, tokens: true });
  const names = tokens.filter(token => token.kind === "option").map(token => token.name);
  if (root === "" || new Set(names).size !== names.length) throw new Error();
  const common = { root, json: values.json ?? false };
  if (action === "status" && !positionals.length && names.every(name => name === "project" || name === "json")) {
    return { ...common, action, slug: values.project };
  }
  if (action !== "events" || positionals.length !== 1 || values.project !== undefined) throw new Error();
  const { event, thread, limit = "100" } = values;
  if ((event !== undefined && !isEventName(event)) || (thread !== undefined && !threadPattern.test(thread))
    || !/^[1-9][0-9]*$/.test(limit) || !Number.isSafeInteger(Number(limit))) throw new Error();
  return { ...common, action, slug: positionals[0], filters: { event, thread, limit: Number(limit) } };
}

function openProject(root: string, slug: string): Project {
  validateSlug(slug);
  const dir = join(root, slug);
  assertDirectory(dir);
  assertDirectory(join(dir, ".state"));
  if (!lstatSync(join(dir, ".state", "project.json")).isFile()) throw new Error();
  return Project.open(root, slug);
}

// Only read regular files under canonical directories. Never create a directory, file or lock.
function readFile<T>(path: string, read: (fd: number, size: number) => T): T | null {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  assertDirectory(dirname(path));
  if (!stat.isFile() || stat.nlink !== 1) throw new Error();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || !opened.isFile() || opened.nlink !== 1) throw new Error();
    return read(fd, opened.size);
  } finally { closeSync(fd); }
}

function health(path: string) {
  return readFile(path, (fd, size) => {
    if (size > 32 * 1024 * 1024) throw new Error();
    const data = JSON.parse(readFileSync(fd, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
    const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
    const heartbeat = data.heartbeat_at ?? data.heartbeat ?? data.last_ok;
    return {
      heartbeat_at: isUtc(heartbeat) ? heartbeat : null,
      last_ok: isUtc(data.last_ok) ? data.last_ok : null,
      gaps: Array.isArray(data.gaps) ? data.gaps.length : count(data.gaps),
      dropped_known: count(data.dropped_known), bad_lines: count(data.bad_lines),
    };
  });
}

function status(root: string, project?: Project) {
  const dir = join(root, ".watcher");
  const daemon = health(join(dir, "daemon.json"));
  const sample = project ? health(join(dir, project.slug, "health.json")) : daemon;
  const now = Date.now();
  const ages = [daemon, sample].map(record => record?.heartbeat_at ? now - Date.parse(record.heartbeat_at) : NaN);
  const status = !daemon ? "not_running" : ages.some(age => age > 120_000) ? "stale"
    : !sample ? "not_running" : ages.some(age => !Number.isFinite(age) || age < 0) ? "unknown" : "healthy";
  const message = {
    not_running: "监护未运行", stale: "监护数据已过期", unknown: "无法确认监护状态，请检查心跳时间", healthy: "监护运行中",
  }[status];
  const result = {
    project: project?.slug ?? null, status, message, heartbeat_at: daemon?.heartbeat_at ?? null,
    last_ok: sample?.last_ok ?? null, gaps: sample?.gaps ?? null,
    dropped_known: sample?.dropped_known ?? null, bad_lines: sample?.bad_lines ?? null,
  };
  const summary = [result.project, message, result.heartbeat_at, result.gaps === null ? null : `数据缺口 ${result.gaps} 处`];
  return { result, text: summary.filter(Boolean).join(" · "), code: 0 };
}

// Snapshot the initial file size. Keep at most one line across reads, even when a bad line
// spans many blocks. A tail without LF is uncommitted and must never become a query result.
function* lines(fd: number, size: number): Generator<string | null> {
  const buffer = Buffer.allocUnsafe(64 * 1024), line = Buffer.allocUnsafe(MAX_LINE_BYTES);
  let length = 0;
  while (size > 0) {
    const n = readSync(fd, buffer, 0, Math.min(buffer.length, size), null);
    if (!n) throw new Error();
    size -= n;
    const block = buffer.subarray(0, n);
    let start = 0;
    while (start < n) {
      const lf = block.indexOf(10, start);
      const end = lf < 0 ? n : lf + 1;
      if (length + end - start <= line.length) block.copy(line, length, start, end);
      length += end - start;
      start = end;
      if (lf >= 0) {
        yield length > 1 && length <= line.length ? line.toString("utf8", 0, length) : null;
        length = 0;
      }
    }
  }
  if (length) yield null;
}

function events(project: Project, { event, thread, limit }: Filters) {
  const seen = new Set<string>(), recent: TelemetryEvent[] = [];
  let bad = 0, duplicates = 0, matched = 0;
  const present = readFile(project.path("telemetry", "events.jsonl"), (fd, size) => {
    for (const line of lines(fd, size)) {
      if (line === null) { bad++; continue; }
      let entry: TelemetryEvent;
      try { entry = parseEventLine(line); }
      catch { bad++; continue; }
      if (entry.project !== project.slug) { bad++; continue; }
      if (seen.has(entry.event_id)) { duplicates++; continue; }
      seen.add(entry.event_id);
      if (event && entry.event !== event || thread && entry.thread_id !== thread) continue;
      // Keep the last N matches in a ring without allocating space for a caller-supplied limit.
      recent[matched++ % limit] = entry;
    }
    return true;
  });
  const status = !present ? "missing" : !seen.size && bad ? "invalid" : matched ? "ok" : "empty";
  const first = matched % limit;
  const result = {
    project: project.slug, status, partial: bad > 0, bad_lines: bad, duplicates, matched,
    events: matched > limit ? recent.slice(first).concat(recent.slice(0, first)) : recent,
  };
  const rows = result.events.map(e => {
    const when = e.time_quality === "observed" ? `发现于 ${e.ts}` : e.ts ?? "时间未知";
    return [when, e.event, e.thread_id, e.outcome].filter(Boolean).join(" · ");
  });
  if (!rows.length) rows.push(status === "missing" ? "尚无事件记录" : status === "invalid" ? "没有可读取的事件" : "没有符合条件的事件");
  if (matched > limit) rows.push(`共 ${matched} 条匹配事件，显示最近 ${limit} 条`);
  if (bad || duplicates) rows.push(`已跳过 ${bad} 行无效记录、${duplicates} 条重复事件`);
  return { result, text: rows.join("\n"), code: status === "missing" || status === "invalid" ? 3 : 0 };
}

export function watcher(prefix: string[], args: string[]): number {
  let request: Query;
  try { request = query(prefix, args); }
  catch {
    console.error("监护查询参数有误，请运行 tp help 查看用法。");
    return 2;
  }
  try {
    const root = rootOf(request.root);
    let project: Project | undefined;
    if (request.slug !== undefined) {
      try { project = openProject(root, request.slug); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code && code !== "ENOENT" && code !== "ENOTDIR") throw error;
        console.error("无法打开项目，请检查项目名和注册信息。");
        return 2;
      }
    }
    const output = request.action === "status" ? status(root, project) : events(project!, request.filters);
    console.log(request.json ? JSON.stringify(output.result) : output.text);
    return output.code;
  } catch {
    console.error("无法读取监护数据，请检查文件和读取权限。");
    return 5;
  }
}
