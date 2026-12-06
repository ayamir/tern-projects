// Frontend-independent, read-only project view. Live execution state comes from an
// optional observer; without one it is reported as unknown.
import { readText } from "./lib.mjs";
import { prefix } from "./project.mjs";
import * as records from "./thread-records.mjs";
import * as inbox from "./inbox.mjs";
import * as tasks from "./tasks.mjs";
import * as routines from "./routines.mjs";
import * as activity from "./activity.mjs";

// Format version of the public snapshot below; bump it when fields change meaning.
export const SNAPSHOT_VERSION = 1;

// `seen` keeps tp context's read receipt; every other caller leaves the Inbox untouched.
export function board(project, { seen = false, observe = records.unobserved } = {}) {
  const { settings, instructions, profiles } = project.read();
  const messages = inbox.unhandled(project);
  if (seen) {
    const readIds = messages.filter(({ kind }) => kind !== "thread-completion").map(({ id }) => id);
    inbox.markSeen(project, readIds);
  }
  const record = project.coordinator();
  const threads = records.list(project);
  const assignable = [...profiles.values()].filter(({ name }) => !settings.thread_profiles.length || settings.thread_profiles.includes(name));
  const paths = {
    coordinatorScratch: project.agentPath("scratch", "coordinator"),
    tasks: project.recordPath("TASKS.md"),
    memory: project.recordPath("MEMORY.md"),
    memoryDirectory: project.recordPath("memory"),
  };
  return {
    snapshotVersion: SNAPSHOT_VERSION, slug: project.slug, settings, instructions, profiles: assignable, status: project.status, command: prefix(project.root),
    coordinator: { ...observe(record?.launch), profile: record ? record.profile ?? "codex" : settings.coordinator_profile },
    threads: threads.map((thread) => records.row(project, thread, observe)),
    activity: activity.list(project, threads),
    paths, tasks: tasks.compact(readText(paths.tasks)).trim(),
    memory: readText(paths.memory).trim(), inbox: messages, routines: routines.loadAll(project),
  };
}
