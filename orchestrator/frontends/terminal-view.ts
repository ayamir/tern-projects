import * as launches from "../launches.ts";
import * as threads from "../threads.ts";
import type { Project } from "../project.ts";
import type { Owner } from "./contract.ts";

// What a terminal shows of one owner's launch: its state, report and pending requests.
export function terminalSnapshot(project: Project, owner: Owner) {
  const thread = owner.kind === "thread" ? threads.load(project, owner.id) : undefined;
  const launch = thread ? thread.launch : project.coordinator()?.launch;
  const live = launches.live(project, launch);
  return {
    project: project.slug, owner: thread?.id ?? "coordinator", title: thread?.title ?? "Coordinator",
    launchId: launch?.id ?? "", state: live.state, turn: live.turn,
    report: thread && threads.reportText(project, thread),
    notice: live.error ?? live.reason, interactions: live.interactions ?? [],
  };
}
