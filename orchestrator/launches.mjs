// Routes each launch to the executor that owns it: an independent runner (ui "run", runs.mjs)
// or a legacy Tern pane (tern.mjs). A Tern view of an independent launch only adds where it is
// shown. Tern is inspected at most once per observer, only for Tern launches (or, for observers
// that show where a launch is, Tern views) and only while a Tern frontend is enabled.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import * as frontends from "./frontends.mjs";
import * as interactions from "./interactions.mjs";
import { queuePrompt, stoppingError } from "./prompt-queue.mjs";
import * as runs from "./runs.mjs";
import * as tern from "./tern.mjs";

export const location = (project, launch) => runs.owns(launch) ? runs.runPath(project, launch.id) : tern.panePath(project, launch.id);
// For records that kept only a launch ID.
export const locationOf = (project, id) => existsSync(runs.runPath(project, id)) ? runs.runPath(project, id) : tern.panePath(project, id);

// Live state from a Tern view the caller already has; without one a Tern launch is unknown.
// A blocked launch lists the requests a person can still answer; every view (board, thread
// show and attach) reads them here.
export function live(project, launch, view) {
  let state = runs.owns(launch) ? runs.live(project, launch) : tern.live(project, launch, view);
  const block = runs.owns(launch) && view && tern.viewBlock(project, launch, view);
  if (block) state = { ...state, block };
  if (state.state !== "blocked") return state;
  return { ...state, interactions: interactions.list(location(project, launch)).filter((record) => record.state === "pending") };
}

// A view at the active Tern frontend's endpoint, the one observers inspect.
const viewed = (project, launch) => Boolean(tern.viewRecord(project, launch));

// For callers that have not inspected Tern: the first Tern launch observed triggers one inspection.
// `probed` tells whether Tern itself was asked, so its outage can be told from its absence.
// An independent launch's state never needs Tern: only observers with `views` (board, thread
// show and list) ask Tern for the block that shows it; scheduling and the ticker do not.
export function observer(project, view, { views = false } = {}) {
  let inspected = view !== undefined, probed = false, error;
  const ternView = () => {
    if (!inspected) {
      inspected = true;
      if (!frontends.active(project.root, "tern")) error = "no Tern frontend is enabled";
      else {
        probed = true;
        try { view = tern.inspect(project); } catch (failure) { error = failure.message; }
      }
    }
    return view;
  };
  return {
    live: (launch) => live(project, launch, launch && (!runs.owns(launch) || ((views || inspected) && viewed(project, launch))) ? ternView() : undefined),
    // The view a queue or prompt call for this launch needs; independent launches need none.
    viewFor: (launch) => (runs.owns(launch) ? undefined : ternView()),
    get view() { return ternView(); },
    get error() { return error; },
    get probed() { return probed; },
  };
}

export function queue(project, launch, text, key = randomUUID(), view, options) {
  if (!runs.owns(launch)) return tern.queue(project, launch, text, key, view, options);
  const status = runs.live(project, launch);
  if (!["starting", "idle", "working", "blocked"].includes(status.state)) throw new Error(`launch is ${status.state}; restart it before prompting`);
  if (status.stopping) throw stoppingError(launch.id);
  queuePrompt(runs.runPath(project, launch.id), text, key, options);
}

export const interrupt = (project, launch, turn) => runs.owns(launch) ? runs.interrupt(project, launch, turn) : tern.interrupt(project, launch, turn);

// Ends the launch, then closes the Tern view that showed it while Tern is enabled. With
// attachments the view's tab splits and PiPs close too, and a view that stays open is an error;
// otherwise closing the view is best effort. With ifIdle a busy launch keeps running and throws.
export function close(project, launch, options = {}) {
  if (!runs.owns(launch)) return tern.close(project, launch, options);
  runs.close(project, launch, options);
  if (!tern.viewRecords(project, launch).length || !frontends.active(project.root, "tern")) return;
  try { tern.detach(project, launch, options); }
  catch (error) { if (options.withAttachments) throw error; }
}
