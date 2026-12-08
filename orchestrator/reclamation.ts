import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonicalPrefix } from "./git-disposal.ts";
import { readJson } from "./lib.ts";
import { legacyWriters, Project, registrations, type ProjectSettings } from "./project.ts";
import { problem, reclaimDirectory } from "./reclamation/directory.ts";
import { releaseReclamation } from "./reclamation/release.ts";
import { idPattern, isOpen, list, metadata, pathExists } from "./thread-records.ts";
import type { DirectoryCleanup, ThreadRecord } from "./types.ts";

export interface Registration {
  project: Project;
  settings: ProjectSettings;
  threads: ThreadRecord[];
}

function readRegistry(project: Project): Registration[] {
  return registrations(project.root).map(({ slug, status, settings }) => {
    if (status === "unreadable") throw new Error(`project ${slug} has an unreadable .state/project.json; its worktree references cannot be verified`);
    if (!settings) throw new Error(`project ${slug} is registered but its PROJECT.md is missing; its worktree references cannot be verified`);
    const current = slug === project.slug ? project : new Project(project.root, slug);
    try { return { project: current, settings: current.read().settings, threads: list(current) }; }
    catch (error) {
      throw new Error(`project ${slug} has records that cannot be read (${problem(error)}); its worktree references cannot be verified`, { cause: error });
    }
  });
}

export const scratchRoot = (project: Project) => project.agentPath("scratch", "threads");
export const scratchPath = (project: Project, id: string) => join(scratchRoot(project), id);

export function assertNoLegacyWriters(project: Project): void {
  // Older TP can register a reference outside this lock.
  if (legacyWriters(project.root)) throw new Error("legacy writers protocol is on: an older TP may register a reference without the root lock; run tp legacy-writers off after upgrading every TP that writes this root");
}

export function checkRetention(thread: ThreadRecord, ignoreKeep?: boolean): void {
  const hold = join(metadata(thread), "cleanup.json");
  const stat = pathExists(hold);
  if (!stat) return;
  if (!stat.isFile()) throw new Error("cleanup.json is not a regular file");
  const declaration = readJson<{ keep?: unknown[] }>(hold);
  if (!declaration || typeof declaration !== "object" || Array.isArray(declaration)
      || (declaration.keep !== undefined && !Array.isArray(declaration.keep))) throw new Error("cleanup.json is not a valid retention declaration");
  if (ignoreKeep !== true && declaration.keep?.length) throw new Error("thread requested retention in cleanup.json");
}

function threadDependencies(thread: ThreadRecord): string[] {
  if (thread.dependencies !== undefined && (!Array.isArray(thread.dependencies) || thread.dependencies.some((path) => typeof path !== "string" || !path))) {
    throw new Error(`invalid dependencies for ${thread.id}`);
  }
  return [thread.cwd, thread.working_copy?.path, thread.working_copy?.source ?? thread.repo, ...(thread.dependencies ?? [])].filter(Boolean) as string[];
}

const identity = (path: string): string | undefined => {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat) return `${stat.dev}:${stat.ino}`;
};

function directoryReferences(registry: Registration[]) {
  const paths = new Map<string, string>(), directories = new Map<string, string>();
  for (const { settings, threads } of registry) {
    const dependencies = [...settings.repos.map(({ path }) => path), ...threads.flatMap((thread) => [
      ...(thread.thread_dir ? [thread.thread_dir] : []),
      ...(isOpen(thread) ? threadDependencies(thread) : []),
    ])];
    for (const dependency of dependencies) {
      const canonical = canonicalPrefix(dependency);
      for (const start of new Set([canonical, resolve(dependency)])) {
        for (let path = start; !paths.has(path); path = dirname(path)) {
          paths.set(path, dependency);
          // A filesystem alias can have a different realpath spelling and the same inode.
          const id = identity(path);
          if (id) directories.set(id, dependency);
        }
      }
    }
  }
  return { paths, directories };
}

// The snapshot is reused during a GC pass. Its caller holds the root lifecycle lock for
// writes, so TP cannot register a repository, a new thread or a worktree during disposal.
export function reclamation(project: Project) {
  let snapshot: Registration[] | undefined, references: ReturnType<typeof directoryReferences> | undefined;
  const registry = () => snapshot ??= readRegistry(project);

  function worktreeDependencies(id: string): string[] {
    return [project.root, ...registry().flatMap(({ project: current, settings, threads }) => [
      ...settings.repos.map(({ path }) => path),
      ...threads.map(({ id }) => current.agentPath("threads", id)),
      ...threads.filter((other) => !(current.slug === project.slug && other.id === id) && !other.cleanup?.gone && (other.working_copy || isOpen(other)))
        .flatMap(threadDependencies),
    ])];
  }

  function checkDirectoryReferences(path: string): void {
    references ??= directoryReferences(registry());
    const dependency = references.paths.get(path) ?? references.directories.get(identity(path) ?? "");
    if (dependency) throw new Error(`dependency uses this directory: ${dependency}`);
  }

  return { checkDirectoryReferences, worktreeDependencies, release: releaseReclamation(project, registry, checkDirectoryReferences) };
}

export function worktreeResidue(thread: ThreadRecord): boolean {
  const copy = thread.working_copy;
  if (!copy || thread.cleanup?.gone) return false;
  try { return !!(pathExists(copy.path) || copy.identity?.git_dir && pathExists(copy.identity.git_dir)); }
  catch { return true; }
}

export function reclaimScratch(project: Project, id: string, preview: boolean, authorize: (path: string) => void): DirectoryCleanup {
  if (!idPattern.test(id)) throw new Error("invalid scratch thread ID");
  const path = scratchPath(project, id);
  return reclaimDirectory(scratchRoot(project), path, preview, () => authorize(path));
}
