// Follow-up prompts, interrupts and answers to a thread's requests.
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readText, writeAtomic, sha256 } from "../../core/lib.ts";
import { Project } from "../../core/project.ts";
import * as launches from "../launches.ts";
import * as runs from "../runs.ts";
import * as queue from "../prompt-queue.ts";
import * as interactions from "../interactions.ts";
import { file, isDeferred, isOpen, list, load } from "../../core/thread.ts";
import { REWORK_REASONS, type ReworkReason } from "../../core/ledger.ts";
import type { Interaction } from "../interactions.ts";
import type { LaunchPromptOptions } from "../launches.ts";
import type { Delivery } from "../prompt-queue.ts";
import type { LaunchRecord, ThreadRecord } from "../../core/types.ts";
import { liveStates, rework } from "./record.ts";
import { archiveReport, recordVerdict } from "./review.ts";

// How tp interaction answer decides a request: CLI flags or a frontend's native ACP reply.
export interface AnswerFlags {
  option?: string;
  text?: string;
  reply?: Parameters<typeof interactions.fromReply>[1];
  expectedLaunchId?: string;
}

// A request found among the project's launches; `earlier` ones can no longer be answered.
interface FoundInteraction {
  thread?: string;
  launch?: LaunchRecord;
  earlier?: boolean;
  location: string;
  record: Interaction;
  launchState: () => string;
}

export function prompt(project: Project, id: string, text: string, key: string = randomUUID(), {
  steer = false, expectedLaunchId, prompt, reason,
}: LaunchPromptOptions & { reason?: string } = {}): Delivery | null {
  if (reason !== undefined && !REWORK_REASONS.includes(reason as typeof REWORK_REASONS[number])) {
    throw new Error(`--reason takes ${REWORK_REASONS.join(", ")}`);
  }
  return project.lock(() => {
    let thread = load(project, id);
    launches.requireExpected(thread.launch, expectedLaunchId);
    if (isDeferred(thread)) throw new Error("use thread recheck --ref REF for a deferred thread");
    if (!isOpen(thread)) throw new Error("thread is resolved");
    // A retried request returns its original delivery record, whatever the launch's state now.
    const location = thread.launch && launches.location(project, thread.launch);
    const prior = location && queue.delivery(location, key, text, { prompt });
    if (prior) return prior;
    const { state, turn, steering, stopping } = runs.live(project, thread.launch);
    if (!liveStates.includes(state)) throw new Error(`launch is ${state}; restart the thread`);
    if (stopping) throw queue.stoppingError(thread.launch!.id);
    if (steer && turn && steering === undefined) throw new Error("run thread restart after the active turn to enable steering");
    if (steer && turn && !steering) throw new Error("the ACP adapter does not support steering");
    if (prompt !== undefined) queue.validatePrompt(text, prompt);
    else if (!text.trim() || Buffer.byteLength(text) > 128 * 1024 || text.includes("\0")) throw new Error("invalid prompt");
    const taskFile = file(project, id, "task.md");
    const task = readText(taskFile);
    const marker = `<!-- follow-up ${sha256(key)} -->`;
    if (!task.split("\n").includes(marker)) {
      const followUp = text.trim() || "[ACP attachment]";
      writeAtomic(taskFile, `${task.trimEnd()}${task.includes("\n## Follow-ups\n") ? "" : "\n\n## Follow-ups"}\n\n${marker}\n\n${followUp}\n`, true);
    }
    // Input for a running turn belongs to its round. Otherwise a new round starts, whose report replaces this one.
    if (!turn) {
      thread = recordVerdict(project, thread);
      archiveReport(thread);
    }
    launches.queue(project, thread.launch, text, key, { steer, prompt });
    rework(project, thread, reason as ReworkReason | undefined ?? "prompt");
    return queue.delivery(location!, key);
  });
}

export function stop(project: Project, id: string, { turn, expectedLaunchId }: { turn?: string; expectedLaunchId?: string } = {}): void {
  project.lock(() => {
    const { launch } = load(project, id);
    launches.requireExpected(launch, expectedLaunchId);
    launches.interrupt(project, launch, turn);
  });
}

// Delivery records of the thread's current launch (carried across normal restarts), or one by request ID.
// A writable project records the settlement of crashed claims under the lock; a newer-format
// project only gets it projected in memory, so this query never changes its files.
export function deliveries(project: Project, thread: ThreadRecord, key?: string): Delivery[] | Delivery | null {
  const location = thread.launch && launches.location(project, thread.launch);
  if (!location) return key === undefined ? [] : null;
  const read = (write: boolean) => key === undefined ? queue.deliveries(location, { write }) : queue.delivery(location, key, undefined, { write });
  return project.writable ? project.lock(() => read(true)) : read(false);
}

// Finds a request among current project launches and earlier launches (no longer answerable).
function findInteraction(project: Project, id: string): FoundInteraction {
  if (!interactions.idPattern.test(id ?? "")) throw new Error("expected an interaction ID");
  const owners = [...list(project).filter(isOpen).map(({ id: thread, launch }) => ({ thread, launch })),
    { thread: "coordinator", launch: project.coordinator()?.launch },
    { thread: "dispatcher", launch: project.dispatcher()?.launch }].filter(({ launch }) => launch) as { thread: string; launch: LaunchRecord }[];
  for (const owner of owners) {
    const location = launches.location(project, owner.launch);
    const record = interactions.read(location, id);
    if (record) return { ...owner, location, record, launchState: () => runs.live(project, owner.launch).state };
  }
  const dir = project.path(".state", "runs");
  for (const launch of existsSync(dir) ? readdirSync(dir) : []) {
    const record = interactions.read(join(dir, launch), id);
    if (record) return { earlier: true, location: join(dir, launch), record, launchState: () => "replaced" };
  }
  throw new Error(`no interaction ${id} in project ${project.slug}`);
}

// A request and where it stands, including ones that can no longer be answered.
export function interaction(project: Project, id: string) {
  const { thread, record, launchState } = findInteraction(project, id);
  return { ...interactions.settle(record, launchState()), thread: thread ?? null };
}

// Answers a pending request of a current launch in a short commit under the project lock.
// The first decision wins and never
// changes; repeating it returns its result while it is in force. An answer to a cancelled, expired
// or other launch's request is refused, and so is a retry whose delivery cannot be confirmed.
// `flags` are the CLI's --option/--text, or `reply`: a frontend's native ACP reply.
export function answer(project: Project, id: string, flags: AnswerFlags) {
  if (!interactions.idPattern.test(id ?? "")) throw new Error("expected an interaction ID");
  return project.lock(() => {
    const found = findInteraction(project, id);
    if (found.earlier) throw new Error(`interaction ${id} belongs to an earlier launch and can no longer be answered`);
    launches.requireExpected(found.launch, flags.expectedLaunchId);
    const { location, thread } = found;
    let record = found.record;
    const decision = interactions.check(record, flags.reply ? interactions.fromReply(record, flags.reply) : interactions.fromFlags(record, flags));
    const launchState = found.launchState();
    if (record.state === "pending") {
      if (launchState !== "blocked") throw new Error(`interaction ${id} expired: its launch is ${launchState}`);
      interactions.decide(location, id, decision);
      record = interactions.read(location, id)!;
    }
    record = interactions.settle(record, launchState);
    const { outcome, reason } = record.decision!;
    if (outcome) throw new Error(`interaction ${id} was ${outcome}${reason ? ` (${reason})` : ""}; it can no longer be answered`);
    const chosen = interactions.describe(record.decision!);
    if (!interactions.same(record.decision!, decision)) throw new Error(`interaction ${id} was already answered with ${chosen}`);
    if (record.state === "failed") throw new Error(`interaction ${id} was answered with ${chosen} but it could not be sent (${record.delivery!.reason})`);
    if (record.state === "withdrawn") throw new Error(`interaction ${id} was answered with ${chosen} but withdrawn before it was sent (${record.delivery!.reason})`);
    if (record.state === "uncertain") throw new Error(`interaction ${id} was answered with ${chosen}; delivery is uncertain: ${record.reason}`);
    return { ...record, thread };
  });
}
