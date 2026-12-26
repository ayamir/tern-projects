// Launch operations shared by the coordinator, dispatcher and threads.
import { randomUUID } from "node:crypto";
import * as interactions from "./interactions.ts";
import { queuePrompt, stoppingError, type PromptOptions } from "./prompt-queue.ts";
import * as runs from "./runs.ts";
import type { Project } from "../core/project.ts";
import type { LaunchRecord, LiveState } from "../core/types.ts";

export type LaunchPromptOptions = PromptOptions & { expectedLaunchId?: string };
interface CloseOptions { ifIdle?: boolean; withAttachments?: boolean }

export type AfterRunClose = (project: Project, launch: LaunchRecord, options: CloseOptions) => void;

export const location = (project: Project, launch: LaunchRecord): string => runs.runPath(project, launch.id);

// Call in the same project commit as the write addressed to this owner.
export function requireExpected(launch: LaunchRecord | null | undefined, expectedLaunchId?: string): void {
  if (expectedLaunchId !== undefined && launch?.id !== expectedLaunchId) {
    throw new Error(`launch ${expectedLaunchId} is no longer current (current launch: ${launch?.id ?? "none"}); refresh the view`);
  }
}

// A launch's state; a blocked one lists the requests a person can answer.
export function live(project: Project, launch: LaunchRecord | null | undefined): LiveState {
  const state = runs.live(project, launch);
  if (!launch || state.state !== "blocked") return state;
  return { ...state, interactions: interactions.list(location(project, launch)).filter((record) => record.state === "pending") };
}

export function queue(project: Project, launch: LaunchRecord | null | undefined, text: string, key: string = randomUUID(), options?: PromptOptions): void {
  const status = runs.live(project, launch);
  if (!launch || !["starting", "idle", "working", "blocked"].includes(status.state)) throw new Error(`launch is ${status.state}; restart it before prompting`);
  if (status.stopping) throw stoppingError(launch.id);
  queuePrompt(location(project, launch), text, key, options);
}

export function interrupt(project: Project, launch: LaunchRecord | null | undefined, turn?: string): void {
  if (!launch) throw new Error("there is no active turn (unstarted)");
  runs.interrupt(project, launch, turn);
}

// Ends the runner. Interactive callers can request view cleanup after its exit has been
// confirmed, while background callers only end the execution.
export function close(project: Project, launch: LaunchRecord | null | undefined, options: CloseOptions = {}, afterRunClose?: AfterRunClose): void {
  if (!launch) return;
  runs.close(project, launch, options);
  afterRunClose?.(project, launch, options);
}
