// One immutable directory per dataset. Only the final rename publishes it.
// A private staging directory and its completed blocks survive process death.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { sha256, writeAtomic } from "../lib.ts";
import { LifecycleBusy, withLifecycleLock } from "../lifecycle-lock.ts";
import type { Project } from "../project.ts";
import { assertDirectory, pathExists } from "../thread-records.ts";
import { canonicalJson, isUtc, parseEventLine, serializeEventLine, threadPattern, type TelemetryEvent } from "../telemetry/codec.ts";
import schema from "../telemetry/event.schema.json" with { type: "json" };
import { identity, privateDirectory, readRegular, regular } from "../telemetry/segments.ts";
import { digestPattern, inputDigest, ordinal, type Counts, type Window } from "./sources.ts";

const parserVersion = 1;
const limit = 256 * 1024 ** 2;
const lockWaitMs = 15_000;
const perShard = 100;
const shardName = (i: number) => String(i + 1).padStart(6, "0") + ".jsonl";
const datasetId = (parser: number, input: string, through: string, asOf: string) =>
  sha256(canonicalJson([1, parser, input, through, asOf]));

// Bind the implementation actually executed, including projection and codec,
// without relying on an available checkout or attributing today's HEAD to TP.
const toolSha = sha256(canonicalJson([
  "backfill.ts", "manifest.ts", "sources.ts", "launch.ts", "pr.ts", "review.ts",
  "../telemetry/codec.ts", "../telemetry/event.schema.json",
].map(name => [name, sha256(fs.readFileSync(new URL(name, import.meta.url)))])));

export function dataset(project: Project, input: string, { through, asOf }: Window) {
  return { version: 1, project: project.slug, parser_version: parserVersion, tool_sha: toolSha,
    through, as_of: asOf, input_digest: input, dataset_id: datasetId(parserVersion, input, through, asOf) };
}

export interface Conflict {
  event_id: string;
  sources: { backfilled: boolean; source: string; sha256: string }[];
}
type Summary = ReturnType<typeof dataset> & {
  sources: Counts; event_counts: Counts; missing: Counts; bad_records: Counts; excluded: Counts;
  candidates: number; coverage: Record<string, Counts>; unknown: number; conflicts: number;
  partial: boolean; conflict_sources: Conflict[];
};
interface Shard { count: number; bytes: number; sha256: string }
type Manifest = Summary & { shards: Shard[] };

export class PublishConflict extends Error {
  readonly exitCode = 4;
  constructor(message = "回填输入或已发布内容不一致，请重新预览并核对。") { super(message); }
}

function requireMatch(condition: unknown): asserts condition {
  if (!condition) throw new PublishConflict();
}

function sync(dir: string) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function read(path: string, max = limit) {
  return readRegular(path, (fd, st) => {
    requireMatch(st.size <= max);
    return fs.readFileSync(fd);
  }, true);
}

function validBlock(path: string, shard: Shard) {
  const bytes = read(path);
  return bytes && bytes.length === shard.bytes && sha256(bytes) === shard.sha256
    && pathExists(path + ".sha256")?.size === 65 && read(path + ".sha256", 65)?.toString() === shard.sha256 + "\n" ? bytes : null;
}

// A hard exit can leave writeAtomic's private temporary file before rename.
// Only the named staging directory is mutable, never a completed dataset.
function discardIncompleteWrites(dir: string) {
  for (const name of fs.readdirSync(dir)) {
    if (!/^(?:\d{6}\.jsonl(?:\.sha256)?|manifest\.(?:json|sha256))\.[a-f0-9-]{36}\.tmp$/.test(name)) continue;
    const path = join(dir, name);
    regular(fs.lstatSync(path));
    fs.unlinkSync(path);
  }
}

function blocks(events: TelemetryEvent[]) {
  const ids = [...new Set(events.flatMap(e => e.thread_id ? [e.thread_id] : []))];
  ids.sort((a, b) => ordinal(a) - ordinal(b) || a.localeCompare(b));
  const positions = new Map(ids.map((id, i) => [id, Math.floor(i / perShard)]));
  const groups = Array.from({ length: Math.max(1, Math.ceil(ids.length / perShard)) }, (): TelemetryEvent[] => []);
  for (const event of events) groups[event.thread_id ? positions.get(event.thread_id)! : 0].push(event);
  return groups;
}

function usage(dir: string): number {
  if (!pathExists(dir)?.isDirectory()) return 0;
  let size = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) size += usage(path);
    else if (entry.isFile()) size += fs.lstatSync(path).size;
  }
  return size;
}

function capacity(project: Project, base: string) {
  const free = fs.statfsSync(base);
  let remaining = Math.min(limit - usage(base), free.bavail * free.bsize - 1024 ** 3);
  let total = usage(join(project.root, ".watcher"));
  for (const entry of fs.readdirSync(project.root, { withFileTypes: true })) {
    if (entry.isDirectory() && /^[a-z0-9][a-z0-9-]{0,39}$/.test(entry.name)) total += usage(join(project.root, entry.name, "telemetry"));
  }
  remaining = Math.min(remaining, 4 * 1024 ** 3 - total);
  return (path: string, data: string | Buffer) => {
    remaining -= Buffer.byteLength(data) - (pathExists(path)?.size ?? 0);
    if (remaining < 0) throw new Error("存储空间不足，未发布。");
    writeAtomic(path, data, true);
  };
}

function verifyFiles(dir: string, manifest: Manifest, visit?: (event: TelemetryEvent) => void) {
  const stored = read(join(dir, "manifest.json"));
  requireMatch(stored && read(join(dir, "manifest.sha256"), 65)?.toString() === sha256(stored) + "\n");
  if (stored.toString() !== canonicalJson(manifest) + "\n") {
    const previous = JSON.parse(stored.toString());
    if (previous?.dataset_id === manifest.dataset_id && previous.project === manifest.project
      && typeof previous.tool_sha === "string" && digestPattern.test(previous.tool_sha) && previous.tool_sha !== manifest.tool_sha) {
      throw new PublishConflict("工具版本已变化，请使用上次发布时的版本重试。");
    }
    throw new PublishConflict();
  }
  requireMatch(fs.readdirSync(dir).length === manifest.shards.length * 2 + 2);
  let count = 0;
  for (const [i, shard] of manifest.shards.entries()) {
    const bytes = validBlock(join(dir, shardName(i)), shard);
    requireMatch(bytes);
    if (!visit) continue;
    requireMatch(!bytes.length || bytes.at(-1) === 10);
    const lines = bytes.toString().split("\n");
    lines.pop();
    requireMatch(lines.length === shard.count);
    for (const line of lines) {
      const event = parseEventLine(line);
      requireMatch(event.backfilled && event.project === manifest.project && event.observed_at === manifest.as_of
        && (!event.thread_id || ordinal(event.thread_id) <= ordinal(manifest.through)));
      visit(event);
      count++;
    }
  }
  if (visit) requireMatch(count === manifest.candidates);
}

// Validate the entire chosen version before returning any facts. Never discover
// or concatenate other baselines, including a concurrent staging directory.
export function readBaseline(project: Project, id: string) {
  requireMatch(typeof id === "string" && digestPattern.test(id));
  const dir = project.path("telemetry", "baseline", id);
  privateDirectory(dir);
  let manifest: Manifest;
  try { manifest = JSON.parse(read(join(dir, "manifest.json"))!.toString()); }
  catch { throw new PublishConflict(); }
  requireMatch(manifest.version === 1 && manifest.project === project.slug && manifest.dataset_id === id
    && digestPattern.test(manifest.input_digest) && isUtc(manifest.as_of) && threadPattern.test(manifest.through)
    && datasetId(manifest.parser_version, manifest.input_digest, manifest.through, manifest.as_of) === id
    && Array.isArray(manifest.shards) && manifest.shards.length && Array.isArray(manifest.conflict_sources));
  for (const conflict of manifest.conflict_sources) {
    requireMatch(digestPattern.test(conflict.event_id) && Object.keys(conflict).length === 2 && Array.isArray(conflict.sources)
      && conflict.sources.every(s => Object.keys(s).length === 3 && s.backfilled === true
        && schema.properties.source.enum.includes(s.source) && typeof s.sha256 === "string" && digestPattern.test(s.sha256)));
  }
  const events: TelemetryEvent[] = [];
  verifyFiles(dir, manifest, event => events.push(event));
  return { events, conflicts: manifest.conflict_sources, partial: manifest.partial === true };
}

export function publish(project: Project, summary: Summary, events: TelemetryEvent[], expectInput: string) {
  requireMatch(summary.project === project.slug && summary.input_digest === expectInput
    && summary.dataset_id === datasetId(parserVersion, expectInput, summary.through, summary.as_of)
    && events.length === summary.candidates && events.every(e => e.backfilled && e.project === project.slug && e.observed_at === summary.as_of));
  assertDirectory(project.dir);
  const telemetry = project.path("telemetry"), base = join(telemetry, "baseline");
  const parent = identity(fs.lstatSync(project.dir));
  const telemetryId = privateDirectory(telemetry, true), baseId = privateDirectory(base, true);
  const lock = ".publish.lock", final = join(base, summary.dataset_id);
  try {
    return withLifecycleLock({ root: base }, () => {
      const lockId = regular(fs.lstatSync(join(base, lock)));
      function check() {
        assertDirectory(project.dir);
        requireMatch(identity(fs.lstatSync(project.dir)) === parent && privateDirectory(telemetry) === telemetryId
          && privateDirectory(base) === baseId && regular(fs.lstatSync(join(base, lock))) === lockId);
      }
      check();
      const complete = !!pathExists(final);
      const prefix = "." + summary.dataset_id + ".partial-";
      const existing = fs.readdirSync(base).find(name => name.startsWith(prefix) && /^[0-9a-f-]{36}$/.test(name.slice(prefix.length)));
      const dir = complete ? final : join(base, existing ?? prefix + randomUUID());
      const dirId = privateDirectory(dir, !complete);
      if (!complete && existing) discardIncompleteWrites(dir);
      const save = complete ? null : capacity(project, base);
      const manifest: Manifest = { ...summary, shards: [] };
      for (const [i, group] of blocks(events).entries()) {
        const path = join(dir, shardName(i));
        const bytes = Buffer.from(group.map(serializeEventLine).join(""));
        const shard = { count: group.length, bytes: bytes.length, sha256: sha256(bytes) };
        manifest.shards.push(shard);
        if (!save) continue;
        check();
        requireMatch(privateDirectory(dir) === dirId);
        if (validBlock(path, shard)) continue;
        save(path, bytes);
        save(path + ".sha256", shard.sha256 + "\n");
      }
      if (save) {
        const data = canonicalJson(manifest) + "\n";
        save(join(dir, "manifest.sha256"), sha256(data) + "\n");
        save(join(dir, "manifest.json"), data);
      }
      try { verifyFiles(dir, manifest); }
      catch (error) { if (complete && !(error instanceof PublishConflict)) throw new PublishConflict(); throw error; }
      // TP writers never share this lock. Re-enumerate as well as re-hash, so
      // even a new file arriving during block fsync invalidates the preview.
      requireMatch(inputDigest(project, { through: summary.through, asOf: summary.as_of }) === expectInput);
      check();
      requireMatch(privateDirectory(dir) === dirId);
      if (complete) return 0;
      requireMatch(!pathExists(final));
      fs.renameSync(dir, final);
      sync(base);
      sync(telemetry);
      sync(project.dir);
      return events.length;
    }, lock, { wait: lockWaitMs });
  } catch (error) {
    if (error instanceof LifecycleBusy) throw new PublishConflict(`等待发布锁已满 ${lockWaitMs / 1000} 秒，请稍后重试。`);
    throw error;
  }
}
