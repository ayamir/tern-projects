import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { sha256 } from "../lib.ts";
import { Project, rootOf } from "../project.ts";
import { assertDirectory } from "../thread-records.ts";
import { readOnline, readRegular } from "../telemetry/segments.ts";
import { isUtc, serializeEventLine, threadPattern, validateEvent, type TelemetryEvent } from "../telemetry/codec.ts";
import schema from "../telemetry/event.schema.json" with { type: "json" };
import { dataset, publish, PublishConflict, readBaseline, type Conflict } from "./manifest.ts";
import { count, digestPattern, ordinal, scanSources, type Counts, type Window } from "./sources.ts";

function order(a: TelemetryEvent, b: TelemetryEvent) {
  if (a.ts !== b.ts) return (a.ts ?? "~") < (b.ts ?? "~") ? -1 : 1;
  return schema.properties.event.enum.indexOf(a.event) - schema.properties.event.enum.indexOf(b.event)
    || a.event_id.localeCompare(b.event_id);
}

export type BackfillOptions = Window & { publish?: boolean; expectInput?: string };

function coverage(eligible: number, known: number, censored = 0, conflict = 0) {
  return { eligible, known, unknown: eligible - known - censored - conflict, censored, conflict };
}

export async function backfill(project: Project, options: BackfillOptions) {
  const { through, asOf, expectInput } = options;
  if (!isUtc(asOf) || typeof through !== "string" || !threadPattern.test(through) || !ordinal(through)
    || (options.publish !== undefined && typeof options.publish !== "boolean")
    || (options.publish ? !digestPattern.test(expectInput ?? "") : expectInput !== undefined)) throw new TypeError("无效的回填参数");
  const { events: candidates, eligible, ...inputs } = await scanSources(project, options);
  const { events, conflicts: conflict_sources } = reconcile(candidates);
  const event_counts: Counts = {}, missing: Counts = {};
  let unknown = 0, confirmed = 0, reportConflicts = 0;
  let conflicts = (inputs.excluded.conflicting_receipt ?? 0) + conflict_sources.length;
  for (const event of events) {
    validateEvent(event);
    count(event_counts, event.event);
    for (const field of event.missing) count(missing, field);
    if (event.event === "launch.observed" && event.payload.stage === "confirmed") confirmed++;
    if (event.event === "report.captured" && event.quality === "conflict") reportConflicts++;
    if (!event.ts) unknown++;
    if (event.quality === "conflict") conflicts++;
  }
  const summary = { ...dataset(project, inputs.input_digest, options), ...inputs, event_counts, missing,
    candidates: events.length, unknown, conflicts, conflict_sources,
    partial: !!Object.keys(inputs.bad_records).length || conflicts > 0 || !!inputs.excluded.censored_launch,
    coverage: {
      threads: coverage(eligible.threads, event_counts["thread.recorded"] ?? 0),
      launches: coverage(eligible.launches, confirmed, inputs.excluded.censored_launch),
      reports: coverage(eligible.reports, (event_counts["report.captured"] ?? 0) - reportConflicts, 0, reportConflicts),
      source_time: coverage(events.length, events.filter(e => e.time_quality === "source").length),
    } };
  const added = options.publish ? publish(project, summary, events, expectInput!) : 0;
  return { events, summary, added };
}

// The v1 reader verifies the published sealed and active byte ranges. Pin the
// resulting ordered prefix, not a timestamp: late arrivals can have older ts.
// A changed or evicted prefix must fail closed, never slide to a newer window.
export interface Watermark { project: string; count: number; sha256: string; bad_lines: number }

function online(project: Project, limit = Infinity, collect = false) {
  function snapshot() {
    const hash = createHash("sha256"), events: TelemetryEvent[] = [];
    let count = 0, invalid = 0;
    const bad = readOnline(project, event => {
      if (count >= limit) return;
      count++;
      hash.update(serializeEventLine(event));
      if (event.backfilled) invalid++;
      else if (collect) events.push(event);
    });
    return { events, watermark: { project: project.slug, count, sha256: hash.digest("hex"), bad_lines: (bad ?? 0) + invalid } };
  }
  try { return snapshot(); }
  catch { return snapshot(); } // active segment rotated during open
}

export function onlineWatermark(project: Project): Watermark { return online(project).watermark; }

// Missing evidence is not a contradiction. Collection metadata, observer and
// discovery time can differ, but two known values of the same fact must agree.
function disagrees(group: TelemetryEvent[]) {
  const known = new Map<string, string>();
  for (const event of group) {
    if (event.quality === "conflict") return true;
    const pr = event.event === "pr.merged" || event.event === "pr.opened";
    const core = {
      thread_id: pr ? null : event.thread_id, launch_id: event.launch_id, repo: event.repo, pr: event.pr,
      head_oid: event.head_oid, round: event.round, outcome: event.outcome,
      ts: event.time_quality === "source" ? event.ts : null, policy_version: event.policy_version,
      role: !pr && event.role_source === "explicit" ? event.role : null,
      family: pr ? null : event.family, task_type: event.task_type, issue: event.issue,
      ...(pr ? { state: event.payload.state } : event.payload),
    };
    for (const [field, value] of Object.entries(core)) {
      if (value === null || value === "unknown" || field === "evidence"
        || (field === "receipt_id" && event.event === "review.submitted")) continue;
      const encoded = JSON.stringify(value);
      if (known.has(field) && known.get(field) !== encoded) return true;
      known.set(field, encoded);
    }
  }
  return false;
}

function rank(event: TelemetryEvent) {
  if (!event.backfilled && event.quality === "exact" && (event.event !== "review.submitted"
    || event.payload.evidence === "verified" || event.payload.evidence === "adjudicated")) return 0;
  return (event.backfilled ? 1 : 4) + ["exact", "derived", "partial"].indexOf(event.quality);
}

function prefer(a: TelemetryEvent, b: TelemetryEvent) {
  if (a.event === "pr.merged" && b.event === "pr.merged" && a.backfilled && b.backfilled && a.head_oid !== b.head_oid) {
    return a.head_oid ? -1 : 1;
  }
  return rank(a) - rank(b) || a.missing.length - b.missing.length || serializeEventLine(a).localeCompare(serializeEventLine(b));
}

// Keep a single conflicted observation in the historical record for audit.
// In the inference union, even a verified duplicate cannot clear a conflict.
function reconcile(candidates: TelemetryEvent[], previous?: Conflict[]) {
  const excluded = new Map(previous?.map(c => [c.event_id, c]));
  const groups = new Map<string, TelemetryEvent[]>();
  // Hash order cannot resolve a simultaneous unbound withdrawal, even if
  // one version arrived online and the other is in the chosen baseline.
  const unbound = new Map<string, Set<string>>();
  for (const event of candidates) {
    if (event.event !== "report.captured" || event.head_oid || !event.ts) continue;
    const key = event.thread_id + "/" + event.ts;
    const hashes = unbound.get(key) ?? new Set<string>();
    hashes.add(event.payload.report_hash);
    unbound.set(key, hashes);
  }
  for (let event of candidates) {
    if (event.event === "review.submitted" && event.outcome === "pass") {
      const hashes = unbound.get(event.thread_id + "/" + event.ts);
      // A verdict and its own capture share a timestamp, even across sources.
      if (hashes && (hashes.size > 1 || !hashes.has(event.payload.report_hash))) event = { ...event, quality: "conflict" };
    }
    const own = groups.get(event.event_id) ?? [];
    own.push(event);
    groups.set(event.event_id, own);
  }
  const events: TelemetryEvent[] = [];
  for (const [event_id, group] of groups) {
    if (excluded.has(event_id) || ((previous || group.length > 1) && disagrees(group))) {
      const sources = excluded.get(event_id)?.sources ?? [];
      for (const event of group) sources.push({ backfilled: event.backfilled, source: event.source, sha256: sha256(serializeEventLine(event)) });
      excluded.set(event_id, { event_id, sources: sources.sort((a, b) => a.sha256.localeCompare(b.sha256)) });
    } else {
      events.push(group.sort(prefer)[0]);
    }
  }
  return { events: events.sort(order), conflicts: [...excluded.values()].sort((a, b) => a.event_id.localeCompare(b.event_id)) };
}

export function readUnion(project: Project, datasetId: string, watermark: Watermark) {
  if (watermark.project !== project.slug || !Number.isSafeInteger(watermark.count) || watermark.count < 0
    || !Number.isSafeInteger(watermark.bad_lines) || watermark.bad_lines < 0 || !digestPattern.test(watermark.sha256)) throw new TypeError("无效的读取范围");
  const history = readBaseline(project, datasetId);
  const current = online(project, watermark.count, true);
  if (current.watermark.count !== watermark.count || current.watermark.sha256 !== watermark.sha256) {
    throw new Error("这批在线记录已变化或不再保留。");
  }
  const result = reconcile([...history.events, ...current.events], history.conflicts);
  return { dataset_id: datasetId, watermark, ...result, partial: history.partial || !!result.conflicts.length || watermark.bad_lines > 0 };
}

const value = { type: "string" } as const, flag = { type: "boolean" } as const;

// E11 can pass the global prefix and the arguments after "watcher backfill".
// This slice deliberately does not register a new command on TP's main path.
export async function backfillCommand(args: string[]): Promise<number> {
  let project: Project, options: BackfillOptions, json: boolean;
  try {
    const { tokens, positionals, values } = parseArgs({ args, tokens: true, allowPositionals: true, options: {
      root: value, through: value, "as-of": value, "dry-run": flag, publish: flag, "expect-input": value, json: flag,
    } });
    const names = tokens.filter(t => t.kind === "option").map(t => t.name);
    if (names.length !== new Set(names).size || positionals.length !== 1 || values.root === ""
      || values["dry-run"] && values.publish) throw new Error();
    json = !!values.json;
    options = { through: values.through ?? "t-999999999999", asOf: values["as-of"] ?? new Date().toISOString(),
      publish: values.publish, expectInput: values["expect-input"] };
    const root = rootOf(values.root);
    const candidate = new Project(root, positionals[0]);
    assertDirectory(candidate.dir);
    assertDirectory(candidate.path(".state"));
    if (!readRegular(candidate.path(".state/project.json"), () => true)) throw new Error();
    project = Project.open(root, candidate.slug);
    if (!project.writable) return 3;
  } catch {
    console.error("请检查项目、截止范围和回填参数。");
    return 2;
  }
  try {
    const { summary, added } = await backfill(project, options);
    const mode = options.publish ? "publish" : "dry-run";
    if (json) console.log(JSON.stringify({ mode, ...summary, added }));
    else console.log([
      options.publish ? `已发布，新增 ${added} 条。` : "仅预览，未写入。",
      `输入摘要 ${summary.input_digest}`, `候选 ${summary.candidates} 条，时间未知 ${summary.unknown} 条，冲突 ${summary.conflicts} 条。`,
      `来源 ${JSON.stringify(summary.sources)}`, `异常 ${JSON.stringify(summary.bad_records)}`, `覆盖情况 ${JSON.stringify(summary.coverage)}`,
    ].join("\n"));
    return 0;
  } catch (error) {
    if (error instanceof PublishConflict) { console.error(error.message); return error.exitCode; }
    if (error instanceof TypeError) { console.error("请核对截止范围与预览摘要。"); return 2; }
    console.error("无法读取或保存历史记录，请检查文件和可用空间。");
    return 5;
  }
}

if (import.meta.main) process.exitCode = await backfillCommand(process.argv.slice(2));
