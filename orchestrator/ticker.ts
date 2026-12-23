import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, realpathSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { executable } from "./config.ts";
import { TP_LAUNCHER, now, quote, readJson, readText, secondsSince, sha256, sh, validateSlug, writeJson } from "./lib.ts";
import { LifecycleBusy, lifecycleStdio, released, withLifecycleLock } from "./lifecycle-lock.ts";
import { Project, SCHEMA_VERSION, listSlugs, prefix, type ProjectSettings } from "./project.ts";
import { promptReceipt } from "./prompt-queue.ts";
import { fault, owns } from "./runs.ts";
import { boardGroup, row as threadRow } from "./thread-records.ts";
import { threadRole } from "./thread-role.ts";
import * as launches from "./launches.ts";
import * as threads from "./threads.ts";
import * as inbox from "./inbox.ts";
import * as pr from "./pr.ts";
import * as routines from "./routines.ts";
import * as activity from "./activity.ts";
import type { Observer } from "./launches.ts";
import type { RoutineState } from "./routines.ts";
import type { ThreadRecord } from "./types.ts";

// <root>/.ticker.json: the running ticker, and the project format it writes.
export interface TickerRecord {
  pid: number;
  token: string;
  started: string;
  schemaVersion: number;
}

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
interface CompletionNudge {
  launch: string;
  key: string;
  ids: string[];
}

// .state/ticker.json: per-project ticker state.
export interface TickerState {
  routines: Record<string, RoutineRun>;
  last_pr_poll?: string;
  completion_nudge?: CompletionNudge;
  outage?: string;
}

// Optional watcher hints: scalars copied after a commit. A sender runs in a later unref'd
// macrotask, outside the project lock. Both a synchronous throw and a rejected promise are
// consumed; nothing waits for the sender or retries it. Nothing is copied or queued unless
// TP_WATCHER_SOCKET is set and a sender is installed. Records stay the source of truth.
export type TickerHint =
  | { kind: "pr"; project: string; thread: string; sequence: number; state: "OPEN" | "MERGED" | "CLOSED" | null; head_oid: string | null }
  | { kind: "tick"; project: string; at: string };
let hintSender: ((hint: TickerHint) => void | Promise<unknown>) | undefined;
export function setTickerHintSender(sender?: (hint: TickerHint) => void | Promise<unknown>): void { hintSender = sender; }
function hint(scalars: () => TickerHint): void {
  const sender = hintSender;
  if (!sender || !process.env.TP_WATCHER_SOCKET) return;
  const value = scalars();
  // A lost hint only lowers coverage.
  setImmediate(() => { Promise.resolve().then(() => sender(value)).catch(() => {}); }).unref();
}

// A routine run that still needs attention (tp routine list).
export interface PendingRoutine {
  name: string;
  state: "claimed" | "uncertain";
  claimed_at: string;
  item?: string;
}

export interface TickOptions {
  at?: number;
  forcePr?: boolean;
  started?: string;
}

const tickerPath = (root: string, suffix: string): string => join(root, `.ticker.${suffix}`);
const states = new Set(["starting", "working", "blocked", "unknown", "uncertain"]);
const routineState = (project: Project): string => project.path(".state", "routines-approved.json");
const tickerState = (project: Project): string => project.path(".state", "ticker.json");
// Held from a claim until its result is recorded, by the ticker and the command it runs (and
// that command's children). A free lock with the claim still recorded means the result is lost.
const claimLock = (name: string, id: string): string => `routine-${name}-${id}.lock`;

function contextCommand(project: Project): string {
  try {
    if (realpathSync(executable("tp")) === realpathSync(TP_LAUNCHER)) return "tp context";
  } catch {}
  const local = relative(project.dir, TP_LAUNCHER);
  const command = local.startsWith(".") ? local : `./${local}`;
  return `${quote(command.length < TP_LAUNCHER.length ? command : TP_LAUNCHER)} context`;
}

export function status(root: string): TickerRecord | null {
  const record = readJson<TickerRecord>(tickerPath(root, "json"));
  if (!record || !Number.isInteger(record.pid) || record.pid <= 0) return null;
  const result = sh(["ps", "-p", String(record.pid), "-o", "command="], undefined, undefined, { timeout: 2000 });
  return result.ok && result.stdout.includes(`--ticker-token ${record.token}`) ? record : null;
}

export async function start(root: string): Promise<TickerRecord> {
  mkdirSync(root, { recursive: true });
  const prior = status(root);
  if (prior) return prior;
  const token = randomUUID(), fd = openSync(tickerPath(root, "log"), "a", 0o600);
  let child;
  try {
    child = spawn(TP_LAUNCHER, ["--root", root, "--ticker-token", token, "ticker", "run"], {
      cwd: root, detached: true, stdio: ["ignore", fd, fd],
    });
    child.unref();
  } finally { closeSync(fd); }
  for (let tries = 0; tries < 30; tries++) {
    const running = status(root);
    if (running) return running;
    await sleep(50);
  }
  // Not up in time: stop the process group this call started so it cannot come up later, and
  // confirm the whole group exited before reporting the failure. It runs `bin/tp`, which execs
  // Node in place, so the child leads the group; a member can outlive it.
  const alive = () => { try { process.kill(-child.pid!, 0); return true; } catch { return false; } };
  const signal = (name: NodeJS.Signals) => { try { process.kill(-child.pid!, name); } catch {} };
  signal("SIGTERM");
  for (let tries = 0; tries < 20 && alive(); tries++) await sleep(100);
  if (alive()) signal("SIGKILL");
  for (let tries = 0; tries < 20 && alive(); tries++) await sleep(50);
  // Every ticker writes its record holding .ticker.lock, so check and remove under it: a busy lock
  // means a ticker runs and the record is its own.
  try {
    withLifecycleLock({ root }, () => {
      if (readJson<TickerRecord>(tickerPath(root, "json"))?.token === token) rmSync(tickerPath(root, "json"), { force: true });
    }, ".ticker.lock");
  } catch (error) { if (!(error instanceof LifecycleBusy)) throw error; }
  throw new Error(`ticker could not start${alive() ? ` and its process group ${child.pid} did not exit` : ""}; see ${tickerPath(root, "log")}`);
}

export async function stop(root: string): Promise<boolean> {
  const prior = status(root);
  if (!prior) return false;
  writeJson(tickerPath(root, "stop"), prior.token);
  for (let tries = 0; tries < 20 && status(root)?.token === prior.token; tries++) await sleep(100);
  return true;
}

export async function run(root: string, token: string): Promise<void> {
  // Test hook: a ticker slow to come up, for start()'s timeout.
  if (process.env.TP_TICKER_START_DELAY_MS) await sleep(Number(process.env.TP_TICKER_START_DELAY_MS));
  mkdirSync(root, { recursive: true });
  return withLifecycleLock({ root }, async () => {
    const pidFile = tickerPath(root, "json");
    const started = now();
    let stopping = false;
    const onSignal = () => { stopping = true; };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    // The project format this ticker writes, so a migration can refuse an older running ticker.
    writeJson(pidFile, { pid: process.pid, token, started, schemaVersion: SCHEMA_VERSION }, true);
    try {
      while (!stopping && readJson(tickerPath(root, "stop")) !== token) {
        for (const slug of listSlugs(root)) {
          try { tick(Project.open(root, slug), { started }); }
          catch (error) { console.error(`${now()} ${slug}: ${(error as Error).message}`); }
        }
        for (let interval = 0; interval < 60 && !stopping && readJson(tickerPath(root, "stop")) !== token; interval++) await sleep(250);
      }
    } finally {
      if (readJson<TickerRecord>(pidFile)?.token === token) rmSync(pidFile, { force: true });
      process.off("SIGTERM", onSignal);
      process.off("SIGINT", onSignal);
    }
  }, ".ticker.lock", { wait: 2_000 }); // outlasts a timed-out start() checking its record under the lock
}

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
function runRoutines(project: Project, state: TickerState, at: number): string[] {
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
function runCommand(project: Project, name: string, at: number): void {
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

function otherPrs(project: Project, thread: ThreadRecord, ...excluded: (string | undefined)[]): boolean {
  const report = readText(threads.homeReportPath(project, thread.id));
  for (const [repo, numbers] of pr.reportRefs(report, thread.origin, ...excluded)) {
    const opened = pr.openOwnNumbers(repo, pr.hostOf(thread.origin));
    if ([...numbers].some((number) => opened.has(number))) return true;
  }
  return false;
}

function followOwnPr(project: Project, thread: ThreadRecord, settings: ProjectSettings, active: boolean): ThreadRecord {
  const report = readText(threads.homeReportPath(project, thread.id));
  const declared = pr.prLine(report);
  if (declared.note) inbox.write(project, "pr", thread.id, "bad PR line", declared.note, "", `invalid:${thread.report_hash}`);
  const url = declared.url || thread.pr || (thread.branch && pr.findByBranch(thread.origin, thread.branch));
  if (!url) return thread;
  const reduced = pr.reduce(pr.view(url, thread.origin), thread.branch, thread.origin);
  if (reduced.ignored) {
    inbox.write(project, "pr", thread.id, "PR ignored", reduced.ignored, "", `ignored:${url}:${reduced.ignored}`);
    return thread;
  }
  const summary = pr.withChecks(reduced.summary!, settings.pr_checks);
  const previous = thread.pr === url ? thread.pr_summary : undefined;
  if (JSON.stringify(summary) === JSON.stringify(previous)) return thread;
  const events = pr.prEvents(previous, summary, pr.ownLogin(thread.origin));
  const sequence = (thread.pr_sequence ?? 0) + 1;
  const followups = [...(thread.pr_followups ?? [])];
  if (active && events.length) {
    for (const routine of routines.loadAll(project).routines) {
      if (!routine.enabled || !routine.trigger.pr) continue;
      const fired = events.filter((event) => routine.trigger.pr!.includes(event));
      if (fired.length) followups.push({
        key: `pr:${thread.id}:${sequence}:${routine.name}`, name: routine.name,
        text: pr.prRoutinePrompt(routine.name, routine.prompt, url, fired, summary),
      });
    }
  }
  if (events.some((event) => event !== "opened") || summary.state === "CLOSED") {
    inbox.write(project, "pr", thread.id, pr.prEventPhrase(events, summary), `${url}: ${pr.describeChange(previous, summary)}`, "", `own:${sequence}`);
  }
  const saved = threads.save(project, thread, {
    pr: url, pr_state: summary.state, pr_review: summary.review_decision, pr_summary: summary,
    merged_at: summary.state === "MERGED" ? thread.merged_at || now() : "",
    pr_sequence: sequence, pr_followups: followups,
  });
  hint(() => ({
    kind: "pr", project: project.slug, thread: thread.id, sequence,
    state: (["OPEN", "MERGED", "CLOSED"] as const).find((state) => state === summary.state) ?? null,
    head_oid: /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(summary.head_oid) ? summary.head_oid : null,
  }));
  return saved;
}

function followReviewedPr(project: Project, thread: ThreadRecord): ThreadRecord {
  const declared = pr.reviewedPrLine(readText(threads.homeReportPath(project, thread.id)));
  if (declared.note && !thread.reviews) inbox.write(project, "pr", thread.id, "bad Reviewed-PR line", declared.note, "", `invalid-reviewed:${thread.report_hash}`);
  const url = thread.reviews || declared.url;
  if (!url) return thread;
  const state = pr.reviewedState(url);
  const key = url.toLowerCase().replace(/\/0+(?=\d+$)/, "/");
  if (state === "CLOSED") inbox.write(project, "pr", thread.id, "reviewed PR closed", `${url} closed without merging`, "", `review-closed:${key}`);
  if (thread.reviewed_pr?.url === url && thread.reviewed_pr.state === state) return thread;
  return threads.save(project, thread, { reviewed_pr: { url, state, merged_at: state === "MERGED" ? now() : "" } });
}

function followups(project: Project, thread: ThreadRecord, observer: Observer): ThreadRecord {
  if (!thread.pr_followups?.length || observer.live(thread.launch).state !== "idle") return thread;
  for (const entry of thread.pr_followups) {
    threads.prompt(project, thread.id, entry.text, entry.key, { observer });
    inbox.write(project, "routine", entry.name, "sent to thread", `${entry.name} queued a follow-up for ${thread.id}`, "", entry.key);
  }
  return threads.save(project, threads.load(project, thread.id), { pr_followups: [] });
}

function updateThread(project: Project, thread: ThreadRecord, observer: Observer, { pollPrs, settings, at, started, active }: { pollPrs: boolean; settings: ProjectSettings; at: number; started: string; active: boolean }): void {
  if (thread.status !== "open" && thread.launch) {
    const { live, pane } = observer.observe(thread.launch);
    if (pane && ["starting", "working", "blocked", "idle"].includes(live.state)) {
      thread = threads.save(project, thread, { status: "open", error: "", launch: { ...thread.launch, confirmed: true, block: pane.block } });
    }
  }
  // Observe the end of the turn before syncing a report that may have been written during it.
  const { live, pane } = observer.observe(thread.launch);
  if (thread.status === "open") {
    try {
      thread = threads.sync(project, thread);
      if (thread.sync_error) thread = threads.save(project, thread, { sync_error: "" });
    }
    catch (error) {
      inbox.write(project, "thread-state", thread.id, "report sync blocked", (error as Error).message, "", `sync:${(error as Error).message}`);
      if (thread.sync_error !== (error as Error).message) threads.save(project, thread, { sync_error: (error as Error).message });
      return;
    }
  }
  thread = threads.captureReport(project, thread);
  const row = threadRow(project, thread, () => live);
  const state = live.turn_error ? "error" : live.state;
  const launchId = thread.launch?.id;
  const lastLaunchId = thread.last_state_launch;
  const newLaunch = launchId !== undefined && launchId !== lastLaunchId
    && (lastLaunchId !== undefined || thread.last_state === undefined || thread.last_state === "unstarted");
  const stateChanged = thread.last_state !== state || thread.last_group !== row.group;
  const idleGroup = state === "exited" ? boardGroup(thread, { state: "idle" }, row.progress) : row.group;
  const completed = thread.status === "open" && ["idle", "exited"].includes(state)
    && ["ready-for-review", "landing", "idle"].includes(row.group)
    && Boolean(thread.report_hash && thread.activity_report_hash === thread.report_hash
      && thread.acked_report_hash !== thread.report_hash && thread.quiet_report_hash !== thread.report_hash
      && !inbox.hasKey(project, "thread-completion", thread.id, `completed:${thread.report_hash}`));
  if (stateChanged || newLaunch) {
    const change = (thread.state_sequence ?? 0) + 1;
    // Any non-quiet worker/reviewer becoming idle or exiting without delivering a new report
    // (including a resumed ready-for-review thread that stopped mid-rework) must wake the dispatcher.
    const stopped = ["idle", "exited"].includes(state) && ["idle", "ready-for-review"].includes(idleGroup);
    const sameStop = state === "exited" && !newLaunch && thread.last_state === "idle"
      && ["idle", "ready-for-review"].includes(thread.last_group ?? "");
    const quietCompleted = Boolean(thread.report_hash && thread.quiet_report_hash === thread.report_hash && row.progress?.percent === 100);
    if (thread.quiet !== true && thread.status === "open" && launchId && stopped && !completed && !quietCompleted
      && threadRole(thread) !== "triager"
      && (newLaunch || sameStop || thread.last_state === "working" || thread.last_state === "starting")) {
      const summary = `${thread.id} ${thread.title}: ${inbox.stoppedWithoutReport}`;
      const recent = row.progress?.activity || activity.detail(project, thread).latest?.text || "not reported";
      const body = [`State: ${state}`, `Progress: ${row.progress ? `${row.progress.percent}%` : "not reported"}`, `Last activity: ${recent}`,
        live.error && `Error: ${live.error}`].filter(Boolean).join("\n");
      const sequence = sameStop ? thread.state_sequence ?? 0 : change;
      inbox.write(project, "thread-state", thread.id, inbox.stoppedWithoutReport, summary, body, `stopped:${sequence}`);
    } else if (thread.quiet !== true && (stateChanged || live.turn_error)
      && ((state !== "unknown" && row.group === "waiting-on-you") || row.group === "landing")) {
      // A launch that cannot be observed is not reported as waiting on the user.
      const locator = pane ? ` · ${pane.label}` : "";
      const reason = row.group === "waiting-on-you" && (live.error || thread.error);
      inbox.write(project, "thread-state", thread.id, row.group === "landing" ? "landing" : "waiting on you",
        `${thread.id} ${thread.title}: ${state}${locator}${reason ? ` · ${reason}` : ""}`, "", `state:${change}`);
    }
    thread = threads.save(project, thread, { last_state: state, last_group: row.group, last_state_launch: launchId, state_sequence: change, last_state_change: now() });
  } else if (launchId !== thread.last_state_launch) {
    // Seed older records without replaying the notification for their last observed state.
    thread = threads.save(project, thread, { last_state_launch: launchId });
  }
  // The idle group holds an unacked report only for a standing Triager, which still announces it.
  if (completed && thread.report_hash) {
    // Keep the report available for review without replaying its reminder when quiet is disabled.
    if (thread.quiet === true) thread = threads.save(project, thread, { quiet_report_hash: thread.report_hash });
    else inbox.write(project, "thread-completion", thread.id, "completed",
      `${thread.id} completed. Review threads/${thread.id}.md.`, "", `completed:${thread.report_hash}`);
  }
  let prUnknown = false;
  if (pollPrs) {
    for (const update of [
      (record: ThreadRecord) => followOwnPr(project, record, settings, active),
      (record: ThreadRecord) => followReviewedPr(project, record),
    ]) {
      try { thread = update(thread); }
      catch (error) {
        prUnknown = true;
        inbox.write(project, "pr", thread.id, "PR status unavailable", (error as Error).message, "", `pr-fail:${(error as Error).message}`);
      }
    }
    if (Boolean(thread.pr_unknown) !== prUnknown) thread = threads.save(project, thread, { pr_unknown: prUnknown });
  }
  const requested = thread.pr_followups?.length;
  if (active) thread = followups(project, thread, observer);
  // An unobservable launch is "unknown", so nothing below acts on a state it cannot see.
  if (thread.pr_unknown || states.has(state) || row.group === "waiting-on-you" || requested || thread.status !== "open" || thread.research) return;
  if (threadRole(thread) === "triager") return;
  const ownMerged = thread.pr_state === "MERGED";
  const reviewedMerged = thread.reviewed_pr?.state === "MERGED" && (!thread.pr || ownMerged);
  const mergedAt = ownMerged ? thread.merged_at : reviewedMerged ? thread.reviewed_pr!.merged_at : "";
  if (mergedAt && thread.report_hash && (row.progress?.percent === 100 || secondsSince(mergedAt, at) >= 600)
      && !otherPrs(project, thread, thread.pr, thread.reviewed_pr?.url)) {
    threads.markResolved(project, thread.id, ownMerged ? "merged" : "reviewed PR merged");
  } else if (settings.auto_resolve_days && row.group === "idle" && thread.report_hash
      && Math.min(threads.idleFor(thread, at), secondsSince(started, at)) >= settings.auto_resolve_days * 86400) {
    threads.markResolved(project, thread.id, "auto");
  }
}

function completionNudgePending(project: Project, batch: CompletionNudge, activeLaunch: string | undefined): boolean {
  for (const launch of new Set([batch.launch, activeLaunch].filter(Boolean) as string[])) {
    if (promptReceipt(launches.locationOf(project, launch), batch.key, { sentOnly: true })) {
      inbox.markSeen(project, batch.ids);
      return false;
    }
  }
  return Boolean(activeLaunch && promptReceipt(launches.locationOf(project, activeLaunch), batch.key));
}

// One pass over a project from its run records and receipts. Tern is asked only about Tern
// launches, so a project of independent launches advances with no frontend running.
export function tick(project: Project, options: TickOptions = {}): void {
  const at = options.at ?? Date.now();
  const ticked = tickRecords(project, { ...options, at });
  if (!ticked) return;
  const { observer, commands } = ticked;
  // Final cleanup takes the root lock before the project lock, so it runs after tickRecords.
  for (const thread of threads.list(project)) {
    const last = thread.cleanup;
    if (threads.isOpen(thread) || ((!thread.working_copy || last?.gone) && last?.scratch?.gone
        && last.release_work && !last.release_work.blocked && !last.release_work.error)) continue;
    // A Tern launch's exit cannot be confirmed while Tern is unreachable; the next tick retries.
    try {
      if (thread.launch && !owns(thread.launch) && !observer.legacyAvailable(thread.launch)) continue;
      threads.cleanup(project, thread.id, false, observer);
    }
    catch (error) { console.error(`${now()} ${project.slug}/${thread.id}: ${(error as Error).message}`); }
  }
  for (const name of commands) {
    try { runCommand(project, name, at); }
    catch (error) { console.error(`${now()} ${project.slug}/routine ${name}: ${(error as Error).message}`); }
  }
  hint(() => ({ kind: "tick", project: project.slug, at: new Date(at).toISOString() }));
}

function tickRecords(project: Project, { forcePr = false, at = Date.now(), started = new Date(at).toISOString() }: TickOptions = {}): { observer: Observer; commands: string[] } | undefined {
  return project.lock(() => {
    if (project.status === "archived") return;
    const path = tickerState(project);
    const state = readJson<TickerState>(path, { routines: {} });
    const { settings } = project.read();
    const active = project.status === "active";
    const pollPrs = forcePr || !state.last_pr_poll || secondsSince(state.last_pr_poll, at) >= 120;
    const observer = launches.observer(project);
    const records = threads.list(project);
    for (const thread of records) {
      try {
        if (threads.isDeferred(thread)) continue;
        if (threads.isOpen(thread)) updateThread(project, thread, observer, { pollPrs, settings, at, started, active });
        else threads.captureReport(project, thread);
      } catch (error) { console.error(`${now()} ${project.slug}/${thread.id}: ${(error as Error).message}`); }
    }
    const filedReports = activity.fileReports(project, inbox.unhandled(project));
    if (filedReports.length) inbox.done(project, filedReports);
    inbox.archivePassive(project);
    const due = active ? runRoutines(project, state, at) : [];
    const dispatcher = project.dispatcher();
    const target = dispatcher?.enabled ? dispatcher.launch : project.coordinator()?.launch;
    const targetState = observer.live(target).state;
    if (state.completion_nudge && !completionNudgePending(project, state.completion_nudge, target?.id)) {
      delete state.completion_nudge;
    }
    const quietThreads = new Set(records.filter(({ quiet }) => quiet === true).map(({ id }) => id));
    const messages = settings.nudge && active && !state.completion_nudge ? inbox.pendingNudges(project, quietThreads) : [];
    if (messages.length && target && targetState === "idle") {
      const ids = messages.map(({ id }) => id);
      const key = `inbox:${inbox.hashIds(ids)}`;
      // The dispatcher owns its Inbox receipts even if the coordinator reads the shared context.
      const receiptIds = dispatcher?.enabled ? ids : messages.filter(({ kind }) => inbox.needsDeliveryReceipt(kind)).map(({ id }) => id);
      if (receiptIds.length) {
        state.completion_nudge = { launch: target.id, key, ids: receiptIds };
        writeJson(path, state, true);
      }
      if (!promptReceipt(launches.location(project, target), key)) {
        observer.queue(target, `${inbox.nudgeText(messages)}\nRun ${contextCommand(project)}`, key);
      }
    }
    const probe = observer.legacyProbe;
    if (probe?.attempted) {
      if (!probe.error && state.outage) inbox.write(project, "outage", "local", "working again", probe.recovered, "", `up:${state.outage}`);
      if (probe.error) {
        state.outage ??= now();
        inbox.write(project, "outage", "local", "unreachable", probe.error, "", `down:${state.outage}`);
      } else delete state.outage;
    }
    if (pollPrs) {
      state.last_pr_poll = new Date(at).toISOString();
      inbox.pruneDone(project, 30);
    }
    writeJson(path, state, true);
    return { observer, commands: due };
  });
}
