// Compatibility for launches whose runner belongs to a Tern pane.
import { join } from "node:path";
import * as frontends from "../frontends.ts";
import { closeAttachments, closeBlock, command, inspect, matching, tabFor } from "../frontends/tern-host.ts";
import { ternDescriptor } from "../frontends/tern-settings.ts";
import { cancelTurn } from "../interactions.ts";
import { released } from "../lifecycle-lock.ts";
import { readJson } from "../lib.ts";
import {
  busyError, delivering, interruptTurn, promptFiles, queuePrompt, requestShutdown, shutdownAccepted, stoppingError, withdrawShutdown, type PromptOptions,
} from "../prompt-queue.ts";
import type { ExecutionObservation, LegacyExecutor, LegacyObserver, LegacyProbe } from "../launches.ts";
import type { TernView } from "../frontends/tern-host.ts";
import type { Project } from "../project.ts";
import type { LaunchRecord, RuntimeRecord } from "../types.ts";

const panePath = (project: Project, id: string): string => project.path(".state", "panes", id);

export function live(project: Project, launch: LaunchRecord, view: TernView | undefined): ExecutionObservation {
  if (!view) return { live: { state: "unknown" } };
  const found = matching(view, launch.id);
  const pane = found && { block: found.pane, label: `Tern block ${found.pane}` };
  const location = panePath(project, launch.id);
  // Read in the reverse order a prompt advances, as runs.live() does.
  const queued = promptFiles(join(location, "queue")).length;
  const claimed = delivering(location);
  // A runtime that is not an object (JSON null) says nothing: the pane and launch lock decide.
  const recorded = readJson<RuntimeRecord | null>(join(location, "runtime.json"), {});
  const state: RuntimeRecord = recorded && typeof recorded === "object" ? recorded : {};
  if (!found && !state.ended && !launch.confirmed) return { live: { ...state, state: "uncertain" } };
  if (!found || found.exited != null) {
    const ended = Boolean(state.ended || released(location));
    return { pane, live: { ...state, ended, state: state.state === "error" ? "error" : ended ? "exited" : "gone" } };
  }
  return { pane, live: {
    ...state, queued, ...(shutdownAccepted(location) && { stopping: true }),
    state: state.ended ? (state.state === "error" ? "error" : "exited") : state.state === "idle" && (queued || claimed) ? "working" : state.state ?? "starting",
  } };
}

function observer(project: Project): LegacyObserver {
  let view: TernView | undefined, probe: LegacyProbe | undefined;
  const inventory = () => {
    if (!probe) {
      const attempted = Boolean(frontends.active(project.root, ternDescriptor));
      probe = { attempted, recovered: "Tern daemon responds again" };
      if (!attempted) probe.error = "no Tern frontend is enabled";
      else try { view = inspect(project); } catch (error) { probe.error = (error as Error).message; }
    }
    return view;
  };
  return {
    observe: (launch) => live(project, launch, inventory()),
    queue: (launch, text, key, options) => queue(project, launch, text, key, options, inventory()),
    available: () => Boolean(inventory()),
    get probe() { return probe; },
  };
}

// Confirms a legacy Tern launch whose pane already runs it. New launches are independent runs
// (runs.ts) that Tern only shows through attach().
function dispatch(project: Project, existing: LaunchRecord, record: (launch: LaunchRecord) => void): LaunchRecord {
  const view = inspect(project);
  const pane = matching(view, existing.id);
  if (!pane) throw new Error(`no pane for launch ${existing.id}; use restart after checking its status. The original launch was retained.`);
  const tab = existing.tab ?? (existing.confirmed ? undefined : tabFor(view, pane.pane)?.id);
  const found: LaunchRecord = { ...existing, confirmed: true, block: pane.pane, tab };
  record(found);
  return found;
}

function queue(project: Project, launch: LaunchRecord, text: string, key: string, { steer = false, prompt }: PromptOptions = {}, view: TernView = inspect(project)): void {
  const { live: status } = live(project, launch, view);
  if (!["starting", "idle", "working", "blocked"].includes(status.state)) throw new Error(`pane is ${status.state}; restart it before prompting`);
  if (status.stopping) throw stoppingError(launch.id);
  if (prompt !== undefined) throw new Error("ACP content requires an independent launch");
  queuePrompt(panePath(project, launch.id), text, key, { steer });
}

function interrupt(project: Project, launch: LaunchRecord, turn?: string): void {
  const { live: state } = live(project, launch, inspect(project));
  if (!state.turn || !["working", "blocked"].includes(state.state)) throw new Error(`there is no active turn (${state.state})`);
  if (turn !== undefined && turn !== state.turn) throw new Error(`turn ${turn} is not the active turn ${state.turn}`);
  const location = panePath(project, launch.id);
  interruptTurn(location, state.turn);
  cancelTurn(location, state.turn);
}

const olderExecutorError = (id: string): Error & { older: boolean } => Object.assign(new Error(`launch ${id} runs an older executor that cannot be ended only when idle, `
  + "so it keeps running on its Tern channel and nothing was started. Finish or answer its turn there and exit that Agent "
  + "(or close its Tern pane)"), { older: true });

// `ifIdle` ends an ACP launch only if its runner finds nothing queued, claimed or running (runs.close()).
function close(project: Project, launch: LaunchRecord, { withAttachments = false, ifIdle = false }: { withAttachments?: boolean; ifIdle?: boolean } = {}): void {
  const before = inspect(project);
  const { live: state, pane } = live(project, launch, before);
  if (state.state === "uncertain") throw new Error("cannot close an unconfirmed launch");
  const location = panePath(project, launch.id);
  if (pane && !state.ended && ["starting", "working", "blocked", "idle"].includes(state.state)) {
    // An older runner (c4df246) stops on any request: an idle-only one could end a turn it just began.
    if (ifIdle && launch.ui === "acp" && !state.close_if_idle) throw olderExecutorError(launch.id);
    const refused = requestShutdown(location, ifIdle && launch.ui === "acp");
    const delay = new Int32Array(new SharedArrayBuffer(4));
    const answered = () => refused() || readJson<RuntimeRecord>(join(location, "runtime.json"))?.ended || (launch.ui === "acp" && released(location));
    const wait = () => { for (let attempt = 0; attempt < 50 && !answered(); attempt++) Atomics.wait(delay, 0, 0, 50); };
    wait();
    // A withdrawal that loses to the runner taking the request waits for that runner's answer.
    if (ifIdle && launch.ui === "acp" && !answered() && !withdrawShutdown(location)) wait();
    if (refused()) throw busyError(launch.id, refused()!);
  }
  const view = inspect(project);
  const { live: final, pane: finalPane } = live(project, launch, view);
  if (!final.ended && !(launch.ui === "acp" && released(location))) {
    throw new Error("Agent stop could not be confirmed; retry after it exits");
  }
  if (withAttachments) {
    const remaining = closeAttachments(project, location, launch.tab, finalPane?.block ?? pane?.block, finalPane ? view : before, view);
    const primary = matching(remaining, launch.id);
    if (primary) closeBlock(project, primary.pane);
  } else if (finalPane) command(project, ["close", String(finalPane.block)]);
}

export const executor = { observer, dispatch, queue, interrupt, close } satisfies LegacyExecutor;
