// Frontend-independent, read-only project view. Live execution state comes from an
// optional observer; without one it is reported as unknown.
import { readText } from "../core/lib.ts";
import * as runs from "../runtime/runs.ts";
import { prefix } from "../core/project.ts";
import * as records from "../core/thread.ts";
import * as inbox from "../core/inbox.ts";
import * as tasks from "../core/tasks.ts";
import * as routines from "../runtime/routines.ts";
import * as activity from "../core/activity.ts";
import { list as listClaims, type ClaimRecord } from "../core/claims.ts";
import { list as listGates, type Gate } from "../core/gate.ts";
import type { Project } from "../core/project.ts";
import type { ProjectSettings } from "../core/settings.ts";
import type { Profile } from "../core/config.ts";
import type { InboxItem } from "../core/inbox.ts";
import type { ActivityCard } from "../core/activity.ts";
import type { BrokenRoutine, Routine } from "../runtime/routines.ts";
import type { TranscriptEvent } from "../core/acp.ts";
import type { LaunchRecord, LiveState } from "../core/types.ts";

// The public project snapshot (snapshotVersion SNAPSHOT_VERSION).
export interface Board {
  snapshotVersion: number;
  slug: string;
  settings: ProjectSettings;
  instructions: string;
  profiles: Profile[];
  status: string | undefined;
  command: string;
  coordinator: LiveState & { profile: string };
  dispatcher?: LiveState & { enabled: boolean; profile: string };
  pendingGates?: Gate[];
  claims?: ClaimRecord[];
  threads: records.ThreadRow[];
  activity: ActivityCard[];
  paths: { coordinatorScratch: string; tasks: string; memory: string; memoryDirectory: string };
  tasks: string;
  memory: string;
  inbox: InboxItem[];
  routines: { routines: Routine[]; broken: BrokenRoutine[] };
}

// A launch's events after a cursor; `reset` when the cursor is from another launch or stale.
export interface EventPage {
  launchId: string;
  cursor: string;
  events: TranscriptEvent[];
  reset?: { reason: "launch"; previousLaunchId: string; launchId: string } | { reason: "stale"; launchId: string; retainedFrom: number };
  snapshot?: unknown;
}

// Format version of the public snapshot below; bump it when fields change meaning.
export const SNAPSHOT_VERSION = 1;

// `seen` keeps tp context's read receipt; every other caller leaves the Inbox untouched.
export function board(project: Project, { seen = false, observe = records.unobserved }: { seen?: boolean; observe?: records.Observe } = {}): Board {
  const { settings, instructions, profiles } = project.read();
  const messages = inbox.unhandled(project);
  const dispatcher = project.dispatcher();
  if (seen && !dispatcher?.enabled) {
    const readIds = messages.filter(({ kind }) => !inbox.needsDeliveryReceipt(kind)).map(({ id }) => id);
    if (readIds.length) project.lock(() => {
      if (!project.dispatcher()?.enabled) inbox.markSeen(project, readIds);
    });
  }
  const pendingGates = seen ? listGates(project) : [];
  const claims = listClaims(project);
  const record = project.coordinator();
  const threads = records.list(project);
  const assignable = [...profiles.values()].filter(({ name }) => !settings.thread_profiles.length || settings.thread_profiles.includes(name));
  const paths = {
    coordinatorScratch: project.path(".state", "scratch", "coordinator"),
    tasks: project.path("TASKS.md"),
    memory: project.path("memory", "MEMORY.md"),
    memoryDirectory: project.path("memory"),
  };
  return {
    snapshotVersion: SNAPSHOT_VERSION, slug: project.slug, settings, instructions, profiles: assignable, status: project.status, command: prefix(project.root),
    coordinator: { ...observe(record?.launch, { kind: "coordinator" }), profile: record ? record.profile ?? "codex" : settings.coordinator_profile },
    ...(dispatcher && { dispatcher: { ...observe(dispatcher.launch, { kind: "dispatcher" }), enabled: dispatcher.enabled, profile: dispatcher.profile } }),
    ...(pendingGates.length && { pendingGates }),
    ...(claims.length && { claims }),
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
export function events(project: Project, launch: LaunchRecord | null | undefined, cursor: string | undefined, snapshot: () => unknown): EventPage {
  const { first, events: list } = runs.events(project, launch);
  const launchId = launch?.id ?? "";
  const last = list.at(-1)?.seq ?? first - 1;
  const result = { launchId, cursor: `${launchId}:${last}` };
  if (cursor === undefined) return { ...result, events: list };
  const [, from, seq] = /^(.*):(\d+)$/.exec(cursor) ?? [];
  if (from === undefined) throw new Error("cursor must be <launchId>:<seq>");
  const reset: EventPage["reset"] = from !== launchId ? { reason: "launch", previousLaunchId: from, launchId }
    : Number(seq) < first - 1 || Number(seq) > last ? { reason: "stale", launchId, retainedFrom: first } : undefined;
  if (!reset) return { ...result, events: list.filter((event) => event.seq > Number(seq)) };
  return { reset, ...result, snapshot: snapshot(), events: list };
}
