import { statSync } from "node:fs";
import * as coordinator from "../coordinator.ts";
import * as interactions from "../interactions.ts";
import * as runs from "../runs.ts";
import * as snapshot from "../snapshot.ts";
import * as threads from "../threads.ts";
import type { Interaction } from "../interactions.ts";
import type { Project } from "../project.ts";
import type { Owner } from "./contract.ts";
import type { EventPage } from "../snapshot.ts";

export interface TerminalSnapshot {
  project: string;
  owner: string;
  title: string;
  launchId: string;
  state: string;
  turn?: string;
  report?: string;
  notice?: string;
  interactions: Interaction[];
}

export interface TerminalFrame {
  snapshot: TerminalSnapshot;
  events: EventPage;
}

export interface TerminalConnection {
  read(cursor?: string): TerminalFrame;
  prompt(launchId: string, text: string): string;
  stop(launchId: string, turn: string): void;
  answer(launchId: string, id: string, flags: { option?: string; text?: string }): string;
}

// Read the launch once so the frame and its event cursor always refer to the same launch.
// A legacy pane remains visible through its own frontend until the user explicitly hands it over.
function observation(project: Project, owner: Owner) {
  const thread = owner.kind === "thread" ? threads.load(project, owner.id) : undefined;
  const registered = thread ? thread.launch : project.coordinator()?.launch;
  const launch = runs.owns(registered) ? registered : undefined;
  const live = runs.live(project, launch);
  const frame: TerminalSnapshot = {
    project: project.slug, owner: thread?.id ?? "coordinator", title: thread?.title ?? "Coordinator",
    launchId: launch?.id ?? "", state: registered && !launch ? "legacy" : live.state, turn: live.turn,
    report: thread && threads.reportText(project, thread),
    notice: registered && !launch ? "This launch is running in a legacy pane." : live.error ?? live.reason,
    interactions: launch && live.state === "blocked"
      ? interactions.list(runs.runPath(project, launch.id)).filter((request) => request.state === "pending") : [],
  };
  return { launch, frame };
}

export const terminalSnapshot = (project: Project, owner: Owner): TerminalSnapshot => observation(project, owner).frame;

export function terminalConnection(project: Project, owner: Owner): TerminalConnection {
  let previous: { cursor: string; file: string } | undefined;
  return {
    read(cursor) {
      const { launch, frame } = observation(project, owner);
      const stat = launch && statSync(runs.runPath(project, launch.id, "events.jsonl"), { throwIfNoEntry: false, bigint: true });
      const file = frame.launchId + ":" + (stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(":") : "");
      if (previous && cursor === previous.cursor && file === previous.file) {
        return { snapshot: frame, events: { launchId: frame.launchId, cursor, events: [] } };
      }
      const events = snapshot.events(project, launch, cursor, () => frame);
      previous = { cursor: events.cursor, file };
      return { snapshot: frame, events };
    },
    prompt(expectedLaunchId, text) {
      const options = { steer: true, expectedLaunchId };
      if (owner.kind === "thread") return threads.prompt(project, owner.id, text, undefined, options)?.state ?? "submitted";
      coordinator.prompt(project, text, undefined, options);
      return "queued";
    },
    stop(expectedLaunchId, turn) {
      if (owner.kind === "thread") threads.stop(project, owner.id, { expectedLaunchId, turn });
      else coordinator.stop(project, { expectedLaunchId, turn });
    },
    answer(expectedLaunchId, id, flags) {
      return threads.answer(project, id, { ...flags, expectedLaunchId }).state;
    },
  };
}
