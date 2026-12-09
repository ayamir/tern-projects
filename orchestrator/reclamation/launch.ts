import { join } from "node:path";
import { location, observer } from "../launches.ts";
import { readJson } from "../lib.ts";
import { released } from "../lifecycle-lock.ts";
import { owns } from "../runs.ts";
import { pathExists } from "../thread-records.ts";
import { canonicalDirectory } from "./directory.ts";
import type { Project } from "../project.ts";
import type { LaunchConfig, LaunchRecord } from "../types.ts";

function launchDirectory(project: Project, launch: LaunchRecord): string {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(launch.id)) throw new Error("invalid launch ID");
  const path = location(project, launch);
  canonicalDirectory(path);
  return path;
}

function regularFileIfPresent(path: string): void {
  const stat = pathExists(path);
  if (stat && !stat.isFile()) throw new Error(`launch liveness cannot be verified: ${path} is not a regular file`);
}

export function readLaunchConfig(project: Project, launch: LaunchRecord): LaunchConfig | null {
  const path = join(launchDirectory(project, launch), "launch.json");
  regularFileIfPresent(path);
  return readJson<LaunchConfig>(path);
}

export function assertAgentExited(project: Project, launch: LaunchRecord, seen = observer(project)): void {
  const dir = launchDirectory(project, launch);
  for (const name of ["launch.json", "runtime.json", "started"]) regularFileIfPresent(join(dir, name));
  const live = seen.live(launch);
  const why = live.reason ?? live.error ?? (!owns(launch) ? seen.legacyProbe?.error : undefined);
  // A runner can write its final state before its process and Agent have released the lock.
  if (live.ended !== true || ["uncertain", "unknown"].includes(live.state) || !released(dir)) {
    throw new Error(`the Agent may still be running (${live.state}${why ? `: ${why}` : ""})`);
  }
}
