// The background process of a root: it advances every project from its run records.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, realpathSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { executable } from "../core/config.ts";
import { TP_LAUNCHER, now, quote, readJson, secondsSince, sh, writeJson } from "../core/lib.ts";
import { LifecycleBusy, withLifecycleLock } from "../core/lock.ts";
import { Project, SCHEMA_VERSION, listSlugs, prefix } from "../core/project.ts";
import { promptReceipt } from "./prompt-queue.ts";
import { live as liveOf, runPath } from "./runs.ts";
import * as launches from "./launches.ts";
import * as threads from "./threads.ts";
import * as inbox from "../core/inbox.ts";
import { notify } from "./notify.ts";
import * as activity from "../core/activity.ts";
import { type CompletionNudge, type TickerState, runCommand, runRoutines, tickerState } from "./ticker/routine-runs.ts";
import { updateThread } from "./ticker/thread-update.ts";
import { advanceTracks } from "./ticker/track-stages.ts";

// <root>/.ticker.json: the running ticker, and the project format it writes.
export interface TickerRecord {
  pid: number;
  token: string;
  started: string;
  schemaVersion: number;
}

export interface TickOptions {
  at?: number;
  forcePr?: boolean;
  started?: string;
}

const tickerPath = (root: string, suffix: string): string => join(root, `.ticker.${suffix}`);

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

function completionNudgePending(project: Project, batch: CompletionNudge, activeLaunch: string | undefined): boolean {
  for (const launch of new Set([batch.launch, activeLaunch].filter(Boolean) as string[])) {
    if (promptReceipt(runPath(project, launch), batch.key, { sentOnly: true })) {
      inbox.markSeen(project, batch.ids);
      return false;
    }
  }
  return Boolean(activeLaunch && promptReceipt(runPath(project, activeLaunch), batch.key));
}

// One pass over a project from its run records and receipts. It asks no frontend, so a project
// advances with none running.
export function tick(project: Project, options: TickOptions = {}): void {
  const at = options.at ?? Date.now();
  const commands = tickRecords(project, { ...options, at });
  if (!commands) return;
  // Final cleanup takes the root lock before the project lock, so it runs after tickRecords.
  for (const thread of threads.list(project)) {
    const last = thread.cleanup;
    if (threads.isOpen(thread) || ((!thread.working_copy || last?.gone) && last?.scratch?.gone)) continue;
    try { threads.cleanup(project, thread.id); }
    catch (error) { console.error(`${now()} ${project.slug}/${thread.id}: ${(error as Error).message}`); }
  }
  for (const name of commands) {
    try { runCommand(project, name, at); }
    catch (error) { console.error(`${now()} ${project.slug}/routine ${name}: ${(error as Error).message}`); }
  }
  if (project.status === "active") {
    try { notify(project, at); }
    catch (error) { console.error(`${now()} ${project.slug}: ${(error as Error).message}`); }
  }
}

function tickRecords(project: Project, { forcePr = false, at = Date.now(), started = new Date(at).toISOString() }: TickOptions = {}): string[] | undefined {
  return project.lock(() => {
    if (project.status === "archived") return;
    const path = tickerState(project);
    const state = readJson<TickerState>(path, { routines: {} });
    const { settings } = project.read();
    const active = project.status === "active";
    const pollPrs = forcePr || !state.last_pr_poll || secondsSince(state.last_pr_poll, at) >= 120;
    const records = threads.list(project);
    for (const thread of records) {
      try {
        if (threads.isDeferred(thread)) continue;
        if (threads.isOpen(thread)) updateThread(project, thread, { pollPrs, settings, at, started, active });
        else threads.captureReport(project, thread);
      } catch (error) { console.error(`${now()} ${project.slug}/${thread.id}: ${(error as Error).message}`); }
    }
    if (active) advanceTracks(project);
    const filedReports = activity.fileReports(project, inbox.unhandled(project));
    if (filedReports.length) inbox.done(project, filedReports);
    inbox.archivePassive(project);
    const due = active ? runRoutines(project, state, at) : [];
    const dispatcher = project.dispatcher();
    const target = dispatcher?.enabled ? dispatcher.launch : project.coordinator()?.launch;
    const targetState = liveOf(project, target).state;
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
        // A long dispatcher session forgets its prompt. Unlike context, coordinator prompt cannot infer the root from cwd.
        const handoff = dispatcher?.enabled ? `\nHandoff to coordinator: ${prefix(project.root)} coordinator prompt ${project.slug} --text …` : "";
        launches.queue(project, target, `${inbox.nudgeText(messages)}\nRun ${contextCommand(project)} --active${handoff}`, key);
      }
    }
    if (pollPrs) {
      state.last_pr_poll = new Date(at).toISOString();
      inbox.pruneDone(project, 30);
    }
    writeJson(path, state, true);
    return due;
  });
}
