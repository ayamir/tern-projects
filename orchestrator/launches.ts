// Routes execution by launch ownership. Independent runs are observed from their own records;
// the legacy executor is loaded synchronously only for existing pane launches.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import * as interactions from "./interactions.ts";
import { queuePrompt, stoppingError, type PromptOptions } from "./prompt-queue.ts";
import * as runs from "./runs.ts";
import type { Project } from "./project.ts";
import type { LaunchRecord, LiveState } from "./types.ts";

export type LaunchPromptOptions = PromptOptions & { expectedLaunchId?: string };
interface CloseOptions { ifIdle?: boolean; withAttachments?: boolean }

export type AfterRunClose = (project: Project, launch: LaunchRecord, options: CloseOptions) => void;

// A legacy pane is itself the executor. Its verified locator is kept alongside the state.
export interface ExecutionObservation {
  live: LiveState;
  pane?: { block: number; label: string };
}

export interface LegacyProbe {
  attempted: boolean;
  error?: string;
  recovered: string;
}

export interface LegacyObserver {
  observe(launch: LaunchRecord): ExecutionObservation;
  queue(launch: LaunchRecord, text: string, key: string, options?: PromptOptions): void;
  available(): boolean;
  readonly probe: LegacyProbe | undefined;
}

export interface LegacyExecutor {
  observer(project: Project): LegacyObserver;
  dispatch(project: Project, launch: LaunchRecord, record: (launch: LaunchRecord) => void): LaunchRecord;
  queue(project: Project, launch: LaunchRecord, text: string, key: string, options?: PromptOptions): void;
  interrupt(project: Project, launch: LaunchRecord, turn?: string): void;
  close(project: Project, launch: LaunchRecord, options: CloseOptions): void;
}

export interface Observer {
  observe(launch: LaunchRecord | null | undefined): ExecutionObservation;
  live(launch: LaunchRecord | null | undefined): LiveState;
  queue(launch: LaunchRecord, text: string, key?: string, options?: PromptOptions): void;
  legacyAvailable(launch: LaunchRecord): boolean;
  readonly legacyProbe: LegacyProbe | undefined;
}

const require = createRequire(import.meta.url);
const legacy = (): LegacyExecutor => require("./legacy/tern-pane.ts").executor;

const panePath = (project: Project, id: string): string => project.path(".state", "panes", id);
export const location = (project: Project, launch: LaunchRecord): string => runs.owns(launch) ? runs.runPath(project, launch.id) : panePath(project, launch.id);
// For records that kept only a launch ID.
export const locationOf = (project: Project, id: string): string => existsSync(runs.runPath(project, id)) ? runs.runPath(project, id) : panePath(project, id);

// Call in the same project commit as the write addressed to this owner.
export function requireExpected(launch: LaunchRecord | null | undefined, expectedLaunchId?: string): void {
  if (expectedLaunchId !== undefined && launch?.id !== expectedLaunchId) {
    throw new Error(`launch ${expectedLaunchId} is no longer current (current launch: ${launch?.id ?? "none"}); refresh the view`);
  }
}

// Each observer reuses one inventory for the legacy executors it encounters. A blocked launch
// lists its answerable requests at its own execution path.
export function observer(project: Project): Observer {
  let observedLegacy: LegacyObserver | undefined;
  const legacyObserver = () => observedLegacy ??= legacy().observer(project);
  const observe = (launch: LaunchRecord | null | undefined): ExecutionObservation => {
    if (!launch) return { live: { state: "unstarted" } };
    const result = runs.owns(launch) ? { live: runs.live(project, launch) } : legacyObserver().observe(launch);
    if (result.live.state !== "blocked") return result;
    const pending = interactions.list(location(project, launch)).filter((record) => record.state === "pending");
    return { ...result, live: { ...result.live, interactions: pending } };
  };
  return {
    observe,
    live: (launch) => observe(launch).live,
    queue(launch, text, key = randomUUID(), options) {
      if (runs.owns(launch)) queueRun(project, launch, text, key, options);
      else legacyObserver().queue(launch, text, key, options);
    },
    legacyAvailable: (launch) => !runs.owns(launch) && legacyObserver().available(),
    get legacyProbe() { return observedLegacy?.probe; },
  };
}

function queueRun(project: Project, launch: LaunchRecord, text: string, key: string, options?: PromptOptions): void {
  const status = runs.live(project, launch);
  if (!["starting", "idle", "working", "blocked"].includes(status.state)) throw new Error(`launch is ${status.state}; restart it before prompting`);
  if (status.stopping) throw stoppingError(launch.id);
  queuePrompt(runs.runPath(project, launch.id), text, key, options);
}

export function queue(project: Project, launch: LaunchRecord | null | undefined, text: string, key: string = randomUUID(), options?: PromptOptions): void {
  if (!launch) throw new Error("pane is unstarted; restart it before prompting");
  if (runs.owns(launch)) queueRun(project, launch, text, key, options);
  else legacy().queue(project, launch, text, key, options);
}

export function confirmLegacy(project: Project, launch: LaunchRecord, record: (launch: LaunchRecord) => void): LaunchRecord {
  if (runs.owns(launch)) throw new Error("only a legacy launch is confirmed by its pane");
  return legacy().dispatch(project, launch, record);
}

export function interrupt(project: Project, launch: LaunchRecord | null | undefined, turn?: string): void {
  if (!launch) throw new Error("there is no active turn (unstarted)");
  if (runs.owns(launch)) runs.interrupt(project, launch, turn);
  else legacy().interrupt(project, launch, turn);
}

// Ends the executor. Interactive callers can request view cleanup after the independent
// runner's exit has been confirmed, while background callers only end the execution.
export function close(project: Project, launch: LaunchRecord | null | undefined, options: CloseOptions = {}, afterRunClose?: AfterRunClose): void {
  if (!launch) return;
  if (!runs.owns(launch)) return legacy().close(project, launch, options);
  runs.close(project, launch, options);
  afterRunClose?.(project, launch, options);
}
