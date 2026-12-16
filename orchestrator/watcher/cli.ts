import { spawn } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { validateSlug } from "../lib.ts";
import { released } from "../lifecycle-lock.ts";
import { HealthFiles } from "./health.ts";
import { listSlugs, Project, rootOf } from "../project.ts";
import { assertDirectory, pathExists } from "../thread-records.ts";
import { isEventName, isUtc, threadPattern, type TelemetryEvent } from "../telemetry/codec.ts";
import { privateDirectory, readOnline, readRegular } from "../telemetry/segments.ts";

const text = { type: "string" } as const, json = { type: "boolean" } as const;
type Filters = { event?: string; thread?: string; limit: number };
type Query = { root?: string; json: boolean } & (
  | { action: "start" | "stop" }
  | { action: "run"; once: boolean; intervalMs?: number }
  | { action: "status"; slug?: string }
  | { action: "events"; slug: string; filters: Filters }
);

function query(prefix: string[], [action, ...args]: string[]): Query {
  const { root } = parseArgs({ args: prefix, options: { root: text } }).values;
  if (action === "run" || action === "start" || action === "stop") {
    const { values, tokens } = parseArgs({ args, tokens: true, options: {
      json, ...(action === "run" && { once: json, "interval-ms": text }),
    } });
    const names = tokens.filter(t => t.kind === "option").map(t => t.name);
    if (root === "" || new Set(names).size !== names.length) throw new Error();
    const common = { root, json: !!values.json };
    if (action !== "run") return { ...common, action };
    const interval = values["interval-ms"];
    if (interval !== undefined && (typeof interval !== "string" || !/^[1-9][0-9]*$/.test(interval) || !Number.isSafeInteger(Number(interval)))) throw new Error();
    return { ...common, action, once: !!values.once, intervalMs: interval ? Number(interval) : undefined };
  }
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

function health(path: string) {
  return readRegular(path, (fd, { size }) => {
    if (size > 32 * 1024 * 1024) throw new Error();
    const data = JSON.parse(readFileSync(fd, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
    const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
    const heartbeat = data.heartbeat_at ?? data.heartbeat ?? data.last_ok;
    return {
      faults: data.faults as Record<string, string> | undefined,
      stopped: data.running === false,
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
  const faults = daemon?.faults ?? {};
  const fault = project ? Object.hasOwn(faults, project.slug) && faults[project.slug] : Object.values(faults)[0];
  const now = Date.now();
  const ages = [daemon, sample].map(record => record?.heartbeat_at ? now - Date.parse(record.heartbeat_at) : NaN);
  const status = !daemon || daemon.stopped ? "not_running" : ages[0] > 120_000 ? "stale"
    : project?.status === "paused" ? "paused" : fault ? "unknown" : ages[1] > 120_000 ? "stale"
    : !sample ? "not_running" : ages.some(age => !Number.isFinite(age) || age < 0) ? "unknown" : "healthy";
  const message = status === "unknown" && fault
    ? fault === "low_space" ? "磁盘空间不足，监护已暂停写入"
      : fault === "state_budget" || fault === "root_budget" ? "监护容量已满，已暂停采集" : "监护记录暂不可用"
    : {
      paused: "监护已暂停", not_running: "监护未运行", stale: "监护数据已过期",
      unknown: "无法确认监护状态，请检查心跳时间", healthy: "监护运行中",
    }[status];
  const result = {
    project: project?.slug ?? null, status, message, heartbeat_at: daemon?.heartbeat_at ?? null,
    last_ok: sample?.last_ok ?? null, gaps: sample?.gaps ?? null,
    dropped_known: sample?.dropped_known ?? null, bad_lines: sample?.bad_lines ?? null,
  };
  const summary = [result.project, message, result.heartbeat_at, result.gaps === null ? null : `数据缺口 ${result.gaps} 处`];
  return { result, text: summary.filter(Boolean).join(" · "), code: 0 };
}

function events(project: Project, filters: Filters) {
  // A rotation or eviction may have replaced the manifest while we opened its files.
  try { return snapshot(project, filters); }
  catch { return snapshot(project, filters); }
}

function snapshot(project: Project, { event, thread, limit }: Filters) {
  const seen = new Set<string>(), recent: TelemetryEvent[] = [];
  let duplicates = 0, matched = 0;
  const skipped = readOnline(project, entry => {
    if (seen.has(entry.event_id)) { duplicates++; return; }
    seen.add(entry.event_id);
    if (event && entry.event !== event || thread && entry.thread_id !== thread) return;
    // Keep the last N matches in a ring without allocating space for a caller-supplied limit.
    recent[matched++ % limit] = entry;
  });
  const bad = skipped ?? 0;
  const status = skipped === null ? "missing" : !seen.size && bad ? "invalid" : matched ? "ok" : "empty";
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

type Request = Extract<Query, { action: "run" | "start" | "stop" }>;

function current(root: string) {
  const dir = join(root, ".watcher");
  if (!pathExists(dir)) return null;
  privateDirectory(dir);
  if (released(dir, "daemon.lock")) return null;
  return registration(dir);
}

function registration(dir: string) {
  return readRegular(join(dir, "daemon.json"), (fd, stat) => {
    if (stat.size > 1024 * 1024) throw new Error();
    const { version, pid, instance, running } = JSON.parse(readFileSync(fd, "utf8"));
    if (version !== 1 || running !== true || !Number.isSafeInteger(pid) || pid < 1
      || typeof instance !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(instance)) return null;
    return { instance, pid };
  }, true);
}

async function control(root: string, request: Request) {
  const { action } = request;
  const reply = (status: string, message: string, record?: ReturnType<typeof current>) => {
    console.log(request.json ? JSON.stringify({ status, ...record }) : message);
    return 0;
  };
  if (action === "stop") {
    const record = current(root);
    if (!record) return reply("not_running", "监护未运行");
    // 实例号属于当前根中持锁的服务。即使此时换届，旧请求也无法停止新实例。
    const files = new HealthFiles(root);
    if (current(root)?.instance === record.instance) files.requestStop(record.instance);
    for (let i = 0; i < 200; i++) {
      if (current(root)?.instance !== record.instance) return reply("stopped", "监护已停止", record);
      await sleep(50);
    }
    return reply("requested", "已请求停止监护，请稍后查看状态", record);
  }

  const projects = listSlugs(root);
  if (!projects.length) return 3;
  if (action === "run") {
    const { runDaemon } = await import("./daemon.ts");
    const code = await runDaemon({ root, projects, once: request.once, intervalMs: request.intervalMs });
    return code || reply(request.once ? "completed" : "stopped", request.once ? "本轮监护已完成" : "监护已停止");
  }

  // 子进程自己取锁。父进程只接受该子进程在锁内发布的登记。
  const args = [fileURLToPath(new URL("./daemon.ts", import.meta.url)), "--root", root,
    ...projects.flatMap(slug => ["--project", slug])];
  const child = spawn(process.execPath, args, { detached: true, stdio: "ignore", cwd: root });
  let failed = false;
  child.once("error", () => { failed = true; });
  child.unref();
  const dir = join(root, ".watcher");
  const alive = () => !failed && child.exitCode === null && child.signalCode === null;
  for (let i = 0; i < 200 && alive(); i++) {
    try {
      privateDirectory(dir);
      const record = registration(dir);
      // released 会短暂尝试独占锁，等本次子进程发布登记后再核对。
      if (record && record.pid === child.pid && !released(dir, "daemon.lock")) {
        return reply("started", "监护已启动", record);
      }
    } catch { /* 子进程持锁后才覆盖旧登记，本轮仍可能读到损坏的文件。 */ }
    await sleep(50);
  }
  if (alive()) child.kill("SIGTERM");
  return failed ? 5 : child.exitCode || 5;
}

export async function watcher(prefix: string[], args: string[]): Promise<number> {
  if (args[0] === "backfill") {
    const { backfillCommand } = await import("./index.ts");
    return backfillCommand([...prefix, ...args.slice(1)]);
  }
  let request: Query;
  try { request = query(prefix, args); }
  catch {
    console.error("监护查询参数有误，请运行 tp help 查看用法。");
    return 2;
  }
  try {
    const root = rootOf(request.root);
    if (request.action !== "status" && request.action !== "events") {
      const code = await control(root, request);
      if (code) console.error(code === 4 ? "该数据根已有监护实例。" : code === 3 ? "没有可监护的项目。" : "监护操作失败，请检查数据根和可用空间。");
      return code;
    }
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
