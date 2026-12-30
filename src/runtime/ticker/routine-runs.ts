// Scheduled routines: due prompts, and approved commands claimed before they run.
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { now, readJson, validateSlug, writeJson, sha256 } from "../../core/lib.ts";
import { lifecycleStdio, released, withLifecycleLock } from "../../core/lock.ts";
import { Project, prefix } from "../../core/project.ts";
import * as inbox from "../../core/inbox.ts";
import { fault } from "../runs.ts";
import * as routines from "../routines.ts";
import type { RoutineState } from "../routines.ts";

// A scheduled command claimed before it runs; its lock proves the command may still run.
interface RoutineClaim {
  id: string;
  at: string;
  command: string;
}

// What the ticker keeps per routine in .state/ticker.json.
export interface RoutineRun extends RoutineState {
  last_run: string;
  item?: string;
  claim?: RoutineClaim;
  uncertain?: RoutineClaim & { item: string };
}

// A nudge tied to the launch selected when queued, until that prompt is delivered.
export interface NudgeReceipt {
  launch: string;
  key: string;
}

export interface CompletionNudge extends NudgeReceipt {
  ids: string[];
}

export type CoordinatorNudge = NudgeReceipt & (
  | { thread: string; report: { item: string; hash?: string } }
  | { thread: string; question: string }
  | { item: string }
);

// .state/ticker.json: per-project ticker state.
export interface TickerState {
  routines: Record<string, RoutineRun>;
  last_pr_poll?: string;
  completion_nudge?: CompletionNudge;
  coordinator_nudge?: CoordinatorNudge;
}

// A routine run that still needs attention (tp routine list).
export interface PendingRoutine {
  name: string;
  state: "claimed" | "uncertain";
  claimed_at: string;
  item?: string;
}

const routineState = (project: Project): string => project.path(".state", "routines-approved.json");

export const tickerState = (project: Project): string => project.path(".state", "ticker.json");

// Held from a claim until its result is recorded, by the ticker and the command it runs (and
// that command's children). A free lock with the claim still recorded means the result is lost.
const claimLock = (name: string, id: string): string => `routine-${name}-${id}.lock`;

export function approveRoutine(project: Project, name: string, command: string): void {
  return project.lock(() => {
    const routine = routines.loadAll(project).routines.find((entry) => entry.name === name);
    if (!routine?.command || routine.command !== command) throw new Error("routine command changed during confirmation");
    const path = routineState(project);
    writeJson(path, { ...readJson<Record<string, string>>(path, {}), [name]: sha256(command) }, true);
  });
}

// Settles a recorded claim once nothing holds its lock: the command may or may not have run, so
// it is reported once (Inbox and routine list) and that claim is never run again. Returns false
// while the claim's command or one of its children still runs.
function settleClaim(project: Project, name: string, prior: RoutineRun): boolean {
  const lock = claimLock(name, prior.claim!.id);
  if (!released(project.path(".state"), lock)) return false;
  const item = inbox.write(project, "routine", name, "uncertain",
    `${name}: the command claimed at ${prior.claim!.at} may have run, but its result was not recorded. Check its effects before running it by hand.`,
    "", `uncertain:${prior.claim!.id}`);
  prior.uncertain = { ...prior.claim!, item };
  delete prior.claim;
  rmSync(project.path(".state", lock), { force: true });
  return true;
}

// Prompt routines are written here. Due commands are returned to run outside the project lock.
export function runRoutines(project: Project, state: TickerState, at: number): string[] {
  // Recorded claims are settled whatever the routine's current configuration: one that was
  // disabled or removed after its command ran still gets its reconciliation item.
  for (const [name, prior] of Object.entries(state.routines)) {
    try { validateSlug(name); } catch { continue; }
    if (prior?.claim) settleClaim(project, name, prior);
  }
  const { routines: scheduled, broken } = routines.loadAll(project);
  for (const item of broken) inbox.write(project, "routine", item.file, "config error", item.error, "", item.hash);
  const commands: string[] = [];
  for (const routine of scheduled) {
    if (!routine.enabled || !routine.trigger.schedule) continue;
    const prior = state.routines[routine.name] ??= { last_run: new Date(at).toISOString() };
    if (prior.claim) continue;
    if (!routines.isDue(routine.trigger.schedule, new Date(prior.last_run), new Date(at))) continue;
    if (routine.command) {
      commands.push(routine.name);
      continue;
    }
    const due = prior.last_run;
    prior.last_run = new Date(at).toISOString();
    if (!prior.item || !inbox.unhandled(project).some((item) => item.id === prior.item)) {
      prior.item = inbox.write(project, "routine", routine.name, "due", `${routine.name} is due`, routine.prompt, `due:${due}`);
    }
  }
  return commands;
}

// Claims a due command in a short commit, runs it with no project lock held (it may call this
// project's CLI), then records its output if the claim is still the current one. The claim's lock
// is taken before the claim is written, so another ticker sees a live claim and skips it.
export function runCommand(project: Project, name: string, at: number): void {
  // A newer format gets no lock file; the commit below checks again under the project lock.
  if (!project.writable) return;
  const id = randomUUID(), lock = claimLock(name, id);
  let recorded = false;
  try {
    withLifecycleLock({ root: project.path(".state") }, () => {
      const claim = project.lock(() => {
        const routine = routines.loadAll(project).routines.find((entry) => entry.name === name);
        if (project.status !== "active" || !routine?.enabled || !routine.command || !routine.trigger.schedule) return;
        const state = readJson<TickerState>(tickerState(project), { routines: {} });
        const prior = state.routines[name] ??= { last_run: new Date(at).toISOString() };
        if (prior.claim && !settleClaim(project, name, prior)) return;
        let claimed: typeof routine | undefined;
        if (routines.isDue(routine.trigger.schedule, new Date(prior.last_run), new Date(at))) {
          prior.last_run = new Date(at).toISOString();
          if (readJson<Record<string, string>>(routineState(project), {})[name] !== sha256(routine.command)) {
            inbox.write(project, "routine-approval", name, "needs approval",
              `Approve the command with ${prefix(project.root)} routine approve ${project.slug} ${name}`,
              "", `command:${sha256(routine.command)}`);
          } else {
            prior.claim = { id, at: now(), command: sha256(routine.command) };
            claimed = routine;
          }
        }
        writeJson(tickerState(project), state, true);
        recorded = Boolean(claimed);
        return claimed;
      });
      if (!claim) return;
      // The command inherits only this claim's lock: a child it leaves running keeps this claim
      // live until the result is recorded, but never holds back a later claim.
      const output = routines.runCommand(project, claim, lifecycleStdio({ innermost: true }));
      fault("routine-before-record");
      project.lock(() => {
        const state = readJson<TickerState>(tickerState(project), { routines: {} });
        if (state.routines[name]?.claim?.id !== id) return;
        inbox.write(project, "routine", name, "output", `${name}: ${output.exit}`, `${claim.prompt}\n\n${output.block}`, output.outputHash);
        delete state.routines[name].claim;
        writeJson(tickerState(project), state, true);
        recorded = false;
      });
    }, lock);
  } finally {
    // Kept only while a recorded claim may need it as evidence.
    if (!recorded) rmSync(project.path(".state", lock), { force: true });
  }
}

// Routine runs that still need attention: each recorded claim, and each lost result whose Inbox
// item is unhandled (a routine can lose several). Includes routines since disabled or removed.
export function pendingRoutines(project: Project): PendingRoutine[] {
  const { routines: state = {} } = readJson<TickerState>(tickerState(project), { routines: {} });
  const claimed = Object.entries(state).filter(([, prior]) => prior?.claim).map(([name, prior]): PendingRoutine => ({ name, state: "claimed", claimed_at: prior.claim!.at }));
  const lost = inbox.unhandled(project).filter(({ kind, event }) => kind === "routine" && event === "uncertain")
    .map(({ id, subject, summary, created }): PendingRoutine => ({ name: subject, state: "uncertain", claimed_at: / claimed at (\S+) may have run/.exec(summary)?.[1] ?? created, item: id }));
  return [...claimed, ...lost];
}
