import { join } from "node:path";
import { live, runPath } from "./runs.ts";
import { released } from "../core/lock.ts";
import { pathExists } from "../core/thread.ts";
import { canonicalDirectory } from "../core/reclamation/directory.ts";
import type { Project } from "../core/project.ts";
import type { LaunchRecord } from "../core/types.ts";

function launchDirectory(project: Project, launch: LaunchRecord): string {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(launch.id)) throw new Error("invalid launch ID");
  const path = runPath(project, launch.id);
  canonicalDirectory(path);
  return path;
}

function regularFileIfPresent(path: string): void {
  const stat = pathExists(path);
  if (stat && !stat.isFile()) throw new Error(`launch liveness cannot be verified: ${path} is not a regular file`);
}

export function assertAgentExited(project: Project, launch: LaunchRecord): void {
  const dir = launchDirectory(project, launch);
  for (const name of ["launch.json", "runtime.json", "started"]) regularFileIfPresent(join(dir, name));
  const { state, ended, reason, error } = live(project, launch);
  const why = reason ?? error;
  // A runner can write its final state before its process and Agent have released the lock.
  if (ended !== true || state === "uncertain" || !released(dir)) {
    throw new Error(`the Agent may still be running (${state}${why ? `: ${why}` : ""})`);
  }
}
