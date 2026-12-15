import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { canonicalPrefix, inside } from "../git-disposal.ts";
import { pathsOverlap, protectedReleasePath } from "../release-paths.ts";
import { runIdPattern } from "../runs.ts";
import { idPattern } from "../thread-records.ts";
import { configuredReleaseWorkspaces, effectiveGrant } from "../worker-permissions.ts";
import { names, problem, reclaimDirectory } from "./directory.ts";
import { assertAgentExited, readLaunchConfig } from "./launch.ts";
import type { Project } from "../project.ts";
import type { Registration } from "../reclamation.ts";
import type { CleanupOutcome, DirectoryCleanup, Grant, LaunchConfig, LaunchRecord, ThreadRecord } from "../types.ts";

const flatRoot = (path: string | undefined): string[] => path === undefined ? [] : [path];

function grantRoots(grant: unknown): string[] {
  if (grant == null) return [];
  if (typeof grant !== "object" || Array.isArray(grant)) throw new Error("release grant is malformed");
  const { resources = [], releaseWorkspace } = grant as Partial<Grant> & { releaseWorkspace?: string };
  if (!Array.isArray(resources)) throw new Error("release grant resources are malformed");
  return [...flatRoot(releaseWorkspace), ...resources.filter(({ kind }) => kind === "colima-release").flatMap(({ path }) => flatRoot(path))];
}

function launchRoots(config: LaunchConfig | null): string[] {
  return [...grantRoots(config?.grant ?? effectiveGrant(config)), ...flatRoot(config?.releaseWorkspace)];
}

interface ReleaseLaunch { launch: LaunchRecord; roots: string[] }

function releaseHistory(project: Project): Map<string, ReleaseLaunch[]> {
  const history = new Map<string, ReleaseLaunch[]>();
  for (const [storage, ui] of [["runs", "run"], ["panes", "acp"]]) {
    for (const id of names(project.path(".state", storage)).filter((id) => runIdPattern.test(id))) {
      const launch = { id, ui };
      const config = readLaunchConfig(project, launch);
      const binding = config?.binding as { thread?: string } | undefined;
      const thread = binding?.thread ?? (storage === "panes" ? config?.title : undefined);
      if (!thread || !idPattern.test(thread)) continue;
      const roots = launchRoots(config);
      if (!roots.length) continue;
      const entries = history.get(thread) ?? [];
      entries.push({ launch, roots });
      history.set(thread, entries);
    }
  }
  return history;
}

// Thread IDs are delimited by '-' rather than a numeric prefix match, so t-0001 never claims
// t-00010 or another release directory.
const directoryThread = (name: string): string => name.split("-", 2).join("-");

// Index each workspace once per pass.
function workspaceChildren(root: string): Map<string, string[]> {
  const children = new Map<string, string[]>();
  for (const name of names(root)) {
    const id = directoryThread(name);
    if (!idPattern.test(id)) continue;
    const paths = children.get(id) ?? [];
    paths.push(join(root, name));
    children.set(id, paths);
  }
  return children;
}

export function releaseReclamation(project: Project, registry: () => Registration[], checkReferences: (path: string) => void) {
  const histories = new Map<string, ReturnType<typeof releaseHistory>>();
  const history = (current: Project) => {
    if (!histories.has(current.slug)) histories.set(current.slug, releaseHistory(current));
    return histories.get(current.slug)!;
  };
  const workspaces = new Map<string, ReturnType<typeof workspaceChildren>>();
  const configured = new Map<string, string[]>();
  const declared = (current: Project, read = () => current.read().settings): string[] => {
    if (!configured.has(current.slug)) configured.set(current.slug, configuredReleaseWorkspaces(read()));
    return configured.get(current.slug)!;
  };

  // Resolve the roots registered in this data root once, including earlier launches. A path
  // in a nested workspace must not disappear just because its parent's name looks eligible.
  let namespaces: {
    slug: string;
    directory: string;
    protectedPaths: string[];
    configuredPaths: string[];
    recordedPaths: Map<string, string[]>;
    allRoots: string[];
  }[] | undefined;
  const registrations = () => namespaces ??= registry().map(({ project: current, settings, threads }) => {
    const configuredPaths = declared(current, () => settings).map(canonicalPrefix);
    const historical = history(current);
    const recordedPaths = new Map(threads.map((thread) => [thread.id, [...new Set([
      ...grantRoots(thread.grant), ...grantRoots(thread.launch?.grant), ...flatRoot(thread.launch?.releaseWorkspace),
      ...launchRoots(thread.launch ? readLaunchConfig(current, thread.launch) : null),
      ...(historical.get(thread.id)?.flatMap(({ roots }) => roots) ?? []),
    ])].map(canonicalPrefix)]));
    return { slug: current.slug, directory: current.dir, configuredPaths, recordedPaths,
      protectedPaths: [...["agent", ".state", "threads", "library", "uploads", "inbox", "routines"].map((dir) => current.path(dir)),
        ...settings.repos.map(({ path }) => canonicalPrefix(path))],
      allRoots: [...new Set([...configuredPaths, ...[...recordedPaths.values()].flat()])],
    };
  });

  function checkWorkspace(root: string, path: string, id: string): void {
    if (protectedReleasePath(root, homedir())) throw new Error(`unsafe release workspace root: ${root}`);
    for (const { slug, directory, protectedPaths, configuredPaths, recordedPaths, allRoots } of registrations()) {
      if (inside(directory, root) || protectedPaths.some((entry) => pathsOverlap(root, entry))) {
        throw new Error(`unsafe release workspace root: ${root} overlaps data used by ${slug}`);
      }
      // IDs are local to a project. A shared root and the same ID have no unique owner.
      const other = slug !== project.slug && recordedPaths.get(id);
      if (other && [...configuredPaths, ...other].includes(root)) {
        throw new Error(`release workspace is shared by ${project.slug}/${id} and ${slug}/${id}: ${root}`);
      }
      if (allRoots.some((entry) => inside(entry, path))) throw new Error(`nested release workspace in ${path}`);
    }
  }

  // Every release root recorded for a thread: the workflow, its grants, its launch and earlier launches.
  function recordedRoots(thread: ThreadRecord, unreadable: (error: unknown) => void) {
    const roots = new Set<string>(), prior: ReleaseLaunch[] = [];
    for (const read of [() => declared(project), () => grantRoots(thread.grant), () => grantRoots(thread.launch?.grant), () => flatRoot(thread.launch?.releaseWorkspace),
      () => launchRoots(thread.launch ? readLaunchConfig(project, thread.launch) : null), () => {
        prior.push(...(history(project).get(thread.id) ?? []));
        return prior.flatMap(({ roots }) => roots);
      }]) {
      try { for (const root of read()) roots.add(root); }
      catch (error) { unreadable(error); }
    }
    return { roots, prior };
  }

  // Read-only: throws unless the directory is this thread's alone, under a root recorded for it
  // that cleanup would accept. A formal archive, a shared root and a failure placeholder all fail.
  function confirmOwner(thread: ThreadRecord, path: string): void {
    const root = dirname(path);
    if (directoryThread(basename(path)) !== thread.id || !recordedRoots(thread, () => {}).roots.has(root)) {
      throw new Error(`release directory is not recorded for ${thread.id}: ${path}`);
    }
    checkWorkspace(root, path, thread.id);
  }

  const reclaim = (thread: ThreadRecord, preview: boolean, authorize: () => void): NonNullable<CleanupOutcome["release_work"]> => {
    const directories: DirectoryCleanup[] = [];
    const { roots, prior } = recordedRoots(thread, (error) => directories.push({ path: project.dir, blocked: problem(error) }));
    const verified = new Set<string>();
    for (const root of roots) {
      try {
        if (!workspaces.has(root)) workspaces.set(root, workspaceChildren(root));
        for (const path of workspaces.get(root)?.get(thread.id) ?? []) {
          directories.push(reclaimDirectory(root, path, preview, () => {
            authorize();
            checkReferences(path);
            checkWorkspace(root, path, thread.id);
            for (const { launch, roots } of prior) {
              if (launch.id === thread.launch?.id || verified.has(launch.id) || !roots.includes(root)) continue;
              assertAgentExited(project, launch);
              verified.add(launch.id);
            }
          }));
        }
      } catch (error) { directories.push({ path: root, blocked: problem(error) }); }
    }
    return {
      directories,
      removed: preview ? [] : directories.filter(({ gone, bytes }) => gone && bytes !== undefined).map(({ path }) => path),
      blocked: directories.find(({ blocked }) => blocked)?.blocked,
      error: directories.find(({ error }) => error)?.error,
    };
  };
  return Object.assign(reclaim, { confirmOwner });
}
