import { join } from "node:path";
import { readJson, readText } from "./lib.ts";
import { released, withLifecycleLock } from "./lifecycle-lock.ts";
import { assertNoLegacyWriters, checkRetention, reclaimScratch, reclamation, scratchRoot, worktreeResidue } from "./reclamation.ts";
import { canonicalDirectory, names, problem, reclaimDirectory } from "./reclamation/directory.ts";
import { runIdPattern } from "./runs.ts";
import { file, idPattern, isOpen, list, pathExists } from "./thread-records.ts";
import { cleanup } from "./threads.ts";
import type { Project } from "./project.ts";
import type { DirectoryCleanup, LaunchConfig, RuntimeRecord, ThreadRecord } from "./types.ts";

const categories = ["worktree", "scratch", "release_work", "orphan_scratch", "runs", "views"] as const;
type Category = typeof categories[number];
type Status = "removed" | "would-remove" | "blocked" | "error";
interface Item { path: string; thread?: string; status: Status; bytes?: number; reason?: string }
interface Summary { items: Item[]; counts: Record<Status, number>; bytes: number }
export interface GcReport { project: string; dryRun: boolean; categories: Record<Category, Summary> }

// Read-only observers, installed explicitly. Each runs after the locks unwind and receives a copy.
// It cannot change the report, the exit status or anything GC removed, not even by rejecting later.
type GcObserver = (report: GcReport) => void | PromiseLike<unknown>;
const observers = new Set<GcObserver>();
export function observeGc(observer: GcObserver): () => void {
  observers.add(observer);
  return () => { observers.delete(observer); };
}

const runRetention = 14 * 24 * 60 * 60 * 1000;
const adapterName = /^[a-z][a-z0-9-]{0,31}$/;
const endpointName = /^[a-f0-9]{16}$/;

function endedRunOwner(path: string, id: string, threads: Map<string, ThreadRecord>, current: Set<string>, cutoff: number): ThreadRecord {
  if (current.has(id)) throw new Error("a thread or the coordinator still references this launch");
  const record = (name: string): string => {
    const file = join(path, name);
    const stat = pathExists(file);
    if (!stat?.isFile()) throw new Error(`run cannot be verified: ${name} is missing or not a regular file`);
    if (stat.mtimeMs > cutoff) throw new Error("run is within the 14-day retention period");
    return file;
  };
  if (pathExists(path)!.mtimeMs > cutoff) throw new Error("run is within the 14-day retention period");
  const launch = readJson<LaunchConfig>(record("launch.json"));
  const binding = launch?.binding as { thread?: string } | undefined;
  const thread = binding?.thread && threads.get(binding.thread);
  if (launch?.id !== id || launch.executor !== "run" || !thread || isOpen(thread) || !thread.archived_at) {
    throw new Error("run is not bound to an archived, resolved thread");
  }
  if (readJson<RuntimeRecord>(record("runtime.json"))?.ended !== true || !/^[1-9]\d*$/.test(readText(record("started")))) {
    throw new Error("runner exit is unconfirmed");
  }
  record(".agent.lock");
  if (!released(path)) throw new Error("the runner or Agent still holds the launch lock");
  return thread;
}

function scan(root: string, valid: RegExp, add: (result: DirectoryCleanup) => void): string[] {
  try { return names(root).filter((name) => valid.test(name)); }
  catch (error) { add({ path: root, blocked: problem(error) }); return []; }
}

const summaryOf = (): Summary => ({ items: [], counts: { removed: 0, "would-remove": 0, blocked: 0, error: 0 }, bytes: 0 });

function addItem(summary: Summary, { path, bytes, blocked, error }: DirectoryCleanup, preview: boolean, thread?: string): void {
  const reason = blocked ?? error;
  const status = blocked ? "blocked" : error ? "error" : preview ? "would-remove" : "removed";
  summary.items.push({ path, status, ...(thread && { thread }), ...(bytes !== undefined && { bytes }), ...(reason && { reason }) });
  summary.counts[status]++;
  if (!reason) summary.bytes += bytes ?? 0;
}

export function summarize(items: (DirectoryCleanup & { thread?: string })[], preview: boolean): Summary {
  const summary = summaryOf();
  for (const item of items) addItem(summary, item, preview, item.thread);
  return summary;
}

function reclaimView(parent: string, launchId: string, preview: boolean, authorize: (path: string) => void): DirectoryCleanup {
  const path = join(parent, launchId);
  try {
    if (!canonicalDirectory(parent) || !canonicalDirectory(path)) return { path, gone: true };
    const endpoints = names(path).map((name) => {
      const endpoint = join(path, name);
      if (!endpointName.test(name) || !canonicalDirectory(endpoint)) throw new Error(`invalid endpoint directory: ${endpoint}`);
      return endpoint;
    });
    const remove = (index: number): DirectoryCleanup => index === endpoints.length
      ? reclaimDirectory(parent, path, preview, () => authorize(path))
      : withLifecycleLock({ root: endpoints[index] }, () => remove(index + 1), ".view.lock", { readOnly: true });
    return remove(0);
  } catch (error) { return { path, blocked: problem(error) }; }
}

export function collect(project: Project, { preview = false, ignoreKeep = false } = {}): GcReport {
  const report: GcReport = project.lock(() => {
    const summaries = Object.fromEntries(categories.map((category) => [category, summaryOf()])) as Record<Category, Summary>;
    const add = (category: Category, item: DirectoryCleanup, thread?: string) => addItem(summaries[category], item, preview, thread);
    const safety = reclamation(project);
    const threads = new Map(list(project).map((thread) => [thread.id, thread]));
    const releaseBlocked = new Set<string>();
    for (const thread of threads.values()) {
      if (isOpen(thread)) continue;
      const worktree = worktreeResidue(thread);
      const result = cleanup(project, thread.id, preview, undefined, { ignoreKeep, inventory: safety });
      if (worktree) add("worktree", { path: thread.working_copy!.path, ...result }, thread.id);
      if (result.scratch && (result.scratch.bytes !== undefined || result.scratch.blocked || result.scratch.error)) add("scratch", result.scratch, thread.id);
      for (const entry of result.release_work?.directories ?? []) add("release_work", entry, thread.id);
      if (result.release_work?.blocked || result.release_work?.error) releaseBlocked.add(thread.id);
    }

    const authorize = (path: string) => {
      assertNoLegacyWriters(project);
      safety.checkDirectoryReferences(path);
    };
    for (const id of scan(scratchRoot(project), idPattern, (result) => add("orphan_scratch", result))) {
      // Check the index file as well as the parsed IDs, including an inconsistent record.
      if (threads.has(id) || pathExists(file(project, id, "json"))) continue;
      add("orphan_scratch", reclaimScratch(project, id, preview, authorize), id);
    }

    const runRoot = project.path(".state", "runs");
    const viewRoot = project.path(".state", "views");
    const current = new Set([...threads.values()].map(({ launch }) => launch?.id).filter((id): id is string => Boolean(id)));
    const coordinator = project.coordinator()?.launch?.id;
    if (coordinator) current.add(coordinator);
    const cutoff = Date.now() - runRetention;
    const runIds = new Set(scan(runRoot, runIdPattern, (result) => add("runs", result)));
    let viewRootBlocked = false;
    const adapters = scan(viewRoot, adapterName, (result) => {
      viewRootBlocked = true;
      add("views", result);
    }).map((name) => join(viewRoot, name));
    for (const id of runIds) {
      const path = join(runRoot, id);
      let thread: string | undefined;
      const authorizeRun = () => {
        authorize(path);
        const owner = endedRunOwner(path, id, threads, current, cutoff);
        thread = owner.id;
        checkRetention(owner, ignoreKeep);
        // Keep the launch's workspace binding available for a retry.
        if (releaseBlocked.has(owner.id)) throw new Error("the thread's release workspace cleanup is pending");
      };
      const planned = reclaimDirectory(runRoot, path, true, authorizeRun);
      if (planned.blocked || planned.error || planned.gone) {
        add("runs", planned, thread);
        continue;
      }
      const views = adapters.map((adapter) => reclaimView(adapter, id, preview, authorize))
        .filter(({ gone, bytes }) => !gone || bytes !== undefined);
      for (const result of views) add("views", result, thread);
      // Keep the run's ownership evidence for the next GC when a binding cannot be reclaimed.
      const result = viewRootBlocked || views.some(({ blocked, error }) => blocked || error) ? { path, blocked: "view record cleanup is pending" }
        : preview ? planned : reclaimDirectory(runRoot, path, false, authorizeRun);
      add("runs", result, thread);
    }
    // Earlier GC only removed runs. Recheck the run path under the project lock before
    // reclaiming a view that no launch or historical run can still claim.
    for (const adapter of adapters) {
      for (const id of scan(adapter, runIdPattern, (result) => add("views", result))) {
        if (runIds.has(id)) continue;
        add("views", reclaimView(adapter, id, preview, (path) => {
          canonicalDirectory(runRoot);
          if (current.has(id) || pathExists(join(runRoot, id))) throw new Error("a thread, coordinator or run record still references this launch");
          authorize(path);
        }));
      }
    }
    return { project: project.slug, dryRun: preview, categories: summaries };
  }, { root: true, readOnly: preview });
  for (const observer of observers) {
    try {
      const pending = observer(structuredClone(report));
      if (pending && typeof pending.then === "function") pending.then(undefined, () => {});
    } catch { /* Observation cannot fail GC. */ }
  }
  return report;
}

export function render(result: Pick<GcReport, "project" | "dryRun"> & { categories: Record<string, Summary> }): string {
  const lines = [`${result.project} · ${result.dryRun ? "GC preview" : "GC"}`];
  for (const [category, { items, counts, bytes }] of Object.entries(result.categories)) {
    lines.push(`${category} · ${items.length} · ${Object.entries(counts).map(([status, count]) => `${count} ${status}`).join(", ")} · ~${bytes} B`);
    for (const { path, status, reason, bytes } of items) {
      lines.push(`  ${[status, bytes !== undefined && `~${bytes} B`, path, reason].filter(Boolean).join(" · ")}`);
    }
  }
  return lines.join("\n");
}
