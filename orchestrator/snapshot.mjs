// Frontend-independent, read-only project view. Live execution state comes from an
// optional observer; without one it is reported as unknown.
import { readText } from "./lib.mjs";
import * as runs from "./runs.mjs";
import * as interactions from "./interactions.mjs";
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
    coordinator: {
      ...observe(record?.launch), profile: record ? record.profile ?? "codex" : settings.coordinator_profile,
      // Requests of an independent coordinator launch waiting for a person.
      ...(runs.owns(record?.launch) && { interactions: interactions.list(runs.runPath(project, record.launch.id)).filter(({ state }) => state === "pending") }),
    },
    threads: threads.map((thread) => records.row(project, thread, observe)),
    activity: activity.list(project, threads),
    paths, tasks: tasks.compact(readText(paths.tasks)).trim(),
    memory: readText(paths.memory).trim(), inbox: messages, routines: routines.loadAll(project),
  };
}

// events(target, cursor): the target launch's events after `cursor` (`<launchId>:<seq>`) in order,
// with the cursor to resume from. A cursor from another launch, or older than the retained events,
// gets a reset naming the current launch plus a full `snapshot()` (report and state are kept
// across launches) and all retained events of the current launch, so an older launch's late
// events never mix into the newer one. Reading creates no session.
export function events(project, launch, cursor, snapshot) {
  const { first, events: list } = runs.events(project, launch);
  const launchId = launch?.id ?? "";
  const last = list.at(-1)?.seq ?? first - 1;
  const result = { launchId, cursor: `${launchId}:${last}` };
  if (cursor === undefined) return { ...result, events: list };
  const [, from, seq] = /^(.*):(\d+)$/.exec(cursor) ?? [];
  if (from === undefined) throw new Error("cursor must be <launchId>:<seq>");
  const reset = from !== launchId ? { reason: "launch", previousLaunchId: from, launchId }
    : Number(seq) < first - 1 || Number(seq) > last ? { reason: "stale", launchId, retainedFrom: first } : undefined;
  if (!reset) return { ...result, events: list.filter((event) => event.seq > Number(seq)) };
  return { reset, ...result, snapshot: snapshot(), events: list };
}
