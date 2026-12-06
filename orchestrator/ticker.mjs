import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, realpathSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { executable } from "./config.mjs";
import { TP_LAUNCHER, now, quote, readJson, readText, secondsSince, sha256, sh, writeJson } from "./lib.mjs";
import { withLifecycleLock } from "./lifecycle-lock.mjs";
import { Project, SCHEMA_VERSION, listSlugs, prefix } from "./project.mjs";
import * as tern from "./tern.mjs";
import * as launches from "./launches.mjs";
import { owns } from "./runs.mjs";
import * as threads from "./threads.mjs";
import * as inbox from "./inbox.mjs";
import * as pr from "./pr.mjs";
import * as routines from "./routines.mjs";
import * as activity from "./activity.mjs";

const tickerPath = (root, suffix) => join(root, `.ticker.${suffix}`);
const states = new Set(["starting", "working", "blocked", "unknown", "uncertain"]);
const routineState = (project) => project.path(".state", "routines-approved.json");

function contextCommand(project) {
  try {
    if (realpathSync(executable("tp")) === realpathSync(TP_LAUNCHER)) return "tp context";
  } catch {}
  const local = relative(project.dir, TP_LAUNCHER);
  const command = local.startsWith(".") ? local : `./${local}`;
  return `${quote(command.length < TP_LAUNCHER.length ? command : TP_LAUNCHER)} context`;
}

export function status(root) {
  const record = readJson(tickerPath(root, "json"));
  if (!record || !Number.isInteger(record.pid) || record.pid <= 0) return null;
  const result = sh(["ps", "-p", String(record.pid), "-o", "command="], undefined, undefined, { timeout: 2000 });
  return result.ok && result.stdout.includes(`--ticker-token ${record.token}`) ? record : null;
}

export async function start(root) {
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
  throw new Error(`ticker could not start; see ${tickerPath(root, "log")}`);
}

export async function stop(root) {
  const prior = status(root);
  if (!prior) return false;
  writeJson(tickerPath(root, "stop"), prior.token);
  for (let tries = 0; tries < 20 && status(root)?.token === prior.token; tries++) await sleep(100);
  return true;
}

export async function run(root, token) {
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
          catch (error) { console.error(`${now()} ${slug}: ${error.message}`); }
        }
        for (let interval = 0; interval < 60 && !stopping && readJson(tickerPath(root, "stop")) !== token; interval++) await sleep(250);
      }
    } finally {
      if (readJson(pidFile)?.token === token) rmSync(pidFile, { force: true });
      process.off("SIGTERM", onSignal);
      process.off("SIGINT", onSignal);
    }
  }, ".ticker.lock");
}

export function approveRoutine(project, name, command) {
  return project.lock(() => {
    const routine = routines.loadAll(project).routines.find((entry) => entry.name === name);
    if (!routine?.command || routine.command !== command) throw new Error("routine command changed during confirmation");
    const path = routineState(project);
    writeJson(path, { ...readJson(path, {}), [name]: sha256(command) }, true);
  });
}

function runRoutines(project, state, at) {
  const { routines: scheduled, broken } = routines.loadAll(project);
  for (const item of broken) inbox.write(project, "routine", item.file, "config error", item.error, "", item.hash);
  for (const routine of scheduled) {
    if (!routine.enabled || !routine.trigger.schedule) continue;
    const prior = state.routines[routine.name] ??= { last_run: new Date(at).toISOString() };
    if (!routines.isDue(routine.trigger.schedule, new Date(prior.last_run), new Date(at))) continue;
    const due = prior.last_run;
    prior.last_run = new Date(at).toISOString();
    if (routine.command) {
      if (readJson(routineState(project), {})[routine.name] !== sha256(routine.command)) {
        inbox.write(project, "routine-approval", routine.name, "needs approval",
          `Approve the command with ${prefix(project.root)} routine approve ${project.slug} ${routine.name}`,
          "", `command:${sha256(routine.command)}`);
        continue;
      }
      writeJson(project.path(".state", "ticker.json"), state, true);
      const output = routines.runCommand(project, routine);
      inbox.write(project, "routine", routine.name, "output", `${routine.name}: ${output.exit}`, `${routine.prompt}\n\n${output.block}`, output.outputHash);
    } else if (!prior.item || !inbox.unhandled(project).some((item) => item.id === prior.item)) {
      prior.item = inbox.write(project, "routine", routine.name, "due", `${routine.name} is due`, routine.prompt, `due:${due}`);
    }
  }
}

function otherPrs(project, thread, ...excluded) {
  const report = readText(threads.homeReportPath(project, thread.id));
  for (const [repo, numbers] of pr.reportRefs(report, thread.origin, ...excluded)) {
    const opened = pr.openOwnNumbers(repo, pr.hostOf(thread.origin));
    if ([...numbers].some((number) => opened.has(number))) return true;
  }
  return false;
}

function followOwnPr(project, thread, settings, active) {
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
  const summary = pr.withChecks(reduced.summary, settings.pr_checks);
  const previous = thread.pr === url ? thread.pr_summary : undefined;
  if (JSON.stringify(summary) === JSON.stringify(previous)) return thread;
  const events = pr.prEvents(previous, summary, pr.ownLogin(thread.origin));
  const sequence = (thread.pr_sequence ?? 0) + 1;
  const followups = [...(thread.pr_followups ?? [])];
  if (active && events.length) {
    for (const routine of routines.loadAll(project).routines) {
      if (!routine.enabled || !routine.trigger.pr) continue;
      const fired = events.filter((event) => routine.trigger.pr.includes(event));
      if (fired.length) followups.push({
        key: `pr:${thread.id}:${sequence}:${routine.name}`, name: routine.name,
        text: pr.prRoutinePrompt(routine.name, routine.prompt, url, fired, summary),
      });
    }
  }
  inbox.write(project, "pr", thread.id, pr.prEventPhrase(events, summary), `${url}: ${pr.describeChange(previous, summary)}`, "", `own:${sequence}`);
  return threads.save(project, thread, {
    pr: url, pr_state: summary.state, pr_review: summary.review_decision, pr_summary: summary,
    merged_at: summary.state === "MERGED" ? thread.merged_at || now() : "",
    pr_sequence: sequence, pr_followups: followups,
  });
}

function followReviewedPr(project, thread) {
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

function followups(project, thread, view) {
  if (!thread.pr_followups?.length || launches.live(project, thread.launch, view).state !== "idle") return thread;
  for (const entry of thread.pr_followups) {
    threads.prompt(project, thread.id, entry.text, entry.key, { view });
    inbox.write(project, "routine", entry.name, "sent to thread", `${entry.name} queued a follow-up for ${thread.id}`, "", entry.key);
  }
  return threads.save(project, threads.load(project, thread.id), { pr_followups: [] });
}

function updateThread(project, thread, view, { pollPrs, settings, at, started, active }) {
  if (thread.status !== "open" && thread.launch) {
    const state = launches.live(project, thread.launch, view);
    if (state.block && ["starting", "working", "blocked", "idle"].includes(state.state)) {
      thread = threads.save(project, thread, { status: "open", error: "", launch: { ...thread.launch, confirmed: true, block: state.block } });
    }
  }
  if (thread.status === "open") {
    try {
      thread = threads.sync(project, thread);
      if (thread.sync_error) thread = threads.save(project, thread, { sync_error: "" });
    }
    catch (error) {
      inbox.write(project, "thread-state", thread.id, "report sync blocked", error.message, "", `sync:${error.message}`);
      if (thread.sync_error !== error.message) threads.save(project, thread, { sync_error: error.message });
      return;
    }
  }
  thread = threads.captureReport(project, thread);
  const row = threads.row(project, thread, view);
  const state = row.live.state;
  if (thread.last_state !== state || thread.last_group !== row.group) {
    const change = (thread.state_sequence ?? 0) + 1;
    if ((view && row.group === "waiting-on-you") || row.group === "landing") {
      const locator = row.live.block ? ` · Tern block ${row.live.block}` : "";
      inbox.write(project, "thread-state", thread.id, row.group === "landing" ? "landing" : "waiting on you",
        `${thread.id} ${thread.title}: ${state}${locator}`, "", `state:${change}`);
    }
    thread = threads.save(project, thread, { last_state: state, last_group: row.group, state_sequence: change, last_state_change: now() });
  }
  if (thread.status === "open" && ["idle", "exited"].includes(state) && ["ready-for-review", "landing"].includes(row.group)
      && row.progress?.percent === 100 && thread.report_hash && thread.activity_report_hash === thread.report_hash
      && thread.acked_report_hash !== thread.report_hash) {
    inbox.write(project, "thread-completion", thread.id, "completed",
      `${thread.id} completed. Review threads/${thread.id}.md.`, "", `completed:${thread.report_hash}`);
  }
  let prUnknown = false;
  if (pollPrs) {
    for (const update of [
      (record) => followOwnPr(project, record, settings, active),
      (record) => followReviewedPr(project, record),
    ]) {
      try { thread = update(thread); }
      catch (error) {
        prUnknown = true;
        inbox.write(project, "pr", thread.id, "PR status unavailable", error.message, "", `pr-fail:${error.message}`);
      }
    }
    if (Boolean(thread.pr_unknown) !== prUnknown) thread = threads.save(project, thread, { pr_unknown: prUnknown });
  }
  const requested = thread.pr_followups?.length;
  if (view && active) thread = followups(project, thread, view);
  if (!view || thread.pr_unknown || states.has(state) || row.group === "waiting-on-you" || requested || thread.status !== "open" || thread.research) return;
  const ownMerged = thread.pr_state === "MERGED";
  const reviewedMerged = thread.reviewed_pr?.state === "MERGED" && (!thread.pr || ownMerged);
  const mergedAt = ownMerged ? thread.merged_at : reviewedMerged ? thread.reviewed_pr.merged_at : "";
  if (mergedAt && thread.report_hash && (row.progress?.percent === 100 || secondsSince(mergedAt, at) >= 600)
      && !otherPrs(project, thread, thread.pr, thread.reviewed_pr?.url)) {
    threads.markResolved(project, thread.id, ownMerged ? "merged" : "reviewed PR merged");
  } else if (settings.auto_resolve_days && row.group === "idle" && thread.report_hash
      && Math.min(threads.idleFor(thread, at), secondsSince(started, at)) >= settings.auto_resolve_days * 86400) {
    threads.markResolved(project, thread.id, "auto");
  }
}

function completionNudgePending(project, batch, activeLaunch) {
  for (const launch of new Set([batch.launch, activeLaunch].filter(Boolean))) {
    if (tern.promptReceipt(launches.locationOf(project, launch), batch.key, { sentOnly: true })) {
      inbox.markSeen(project, batch.ids);
      return false;
    }
  }
  return Boolean(activeLaunch && tern.promptReceipt(launches.locationOf(project, activeLaunch), batch.key));
}

export function tick(project, options) {
  const ticked = tickRecords(project, options);
  if (!ticked) return;
  // Final cleanup takes the root lock before the project lock, so it runs after tickRecords.
  for (const thread of threads.list(project)) {
    if (threads.isDeferred(thread) || threads.isOpen(thread) || !thread.working_copy || thread.cleanup?.gone) continue;
    // A Tern launch's exit cannot be confirmed while Tern is unreachable; the next tick retries.
    if (!ticked.view && thread.launch && !owns(thread.launch)) continue;
    try { threads.cleanup(project, thread.id, false, ticked.view); }
    catch (error) { console.error(`${now()} ${project.slug}/${thread.id}: ${error.message}`); }
  }
}

function tickRecords(project, { forcePr = false, at = Date.now(), started = new Date(at).toISOString() } = {}) {
  return project.lock(() => {
    if (project.status === "archived") return;
    const path = project.path(".state", "ticker.json");
    const state = readJson(path, { routines: {} });
    const { settings } = project.read();
    const active = project.status === "active";
    const pollPrs = forcePr || !state.last_pr_poll || secondsSince(state.last_pr_poll, at) >= 120;
    let view;
    try {
      view = tern.inspect(project);
      if (state.outage) inbox.write(project, "outage", "local", "working again", "Tern daemon responds again", "", `up:${state.outage}`);
      delete state.outage;
    } catch (error) {
      state.outage ??= now();
      inbox.write(project, "outage", "local", "unreachable", error.message, "", `down:${state.outage}`);
    }
    for (const thread of threads.list(project)) {
      try {
        if (threads.isDeferred(thread)) continue;
        if (threads.isOpen(thread)) updateThread(project, thread, view, { pollPrs, settings, at, started, active });
        else threads.captureReport(project, thread);
      } catch (error) { console.error(`${now()} ${project.slug}/${thread.id}: ${error.message}`); }
    }
    const filedReports = activity.fileReports(project, inbox.unhandled(project));
    if (filedReports.length) inbox.done(project, filedReports);
    if (active) runRoutines(project, state, at);
    const coordinator = project.coordinator();
    if (state.completion_nudge && !completionNudgePending(project, state.completion_nudge, coordinator?.launch?.id)) {
      delete state.completion_nudge;
    }
    const messages = settings.nudge && active && view && !state.completion_nudge ? inbox.pendingNudges(project) : [];
    if (messages.length && launches.live(project, coordinator?.launch, view).state === "idle") {
      const key = `inbox:${inbox.hashIds(messages.map((item) => item.id))}`;
      const completionIds = messages.filter(({ kind }) => kind === "thread-completion").map(({ id }) => id);
      if (completionIds.length) {
        state.completion_nudge = { launch: coordinator.launch.id, key, ids: completionIds };
        writeJson(path, state, true);
      }
      if (!tern.promptReceipt(launches.location(project, coordinator.launch), key)) {
        launches.queue(project, coordinator.launch, `${inbox.nudgeText(messages)}\nRun ${contextCommand(project)}`, key, view);
      }
    }
    if (pollPrs) {
      state.last_pr_poll = new Date(at).toISOString();
      inbox.pruneDone(project, 30);
    }
    writeJson(path, state, true);
    return { view };
  });
}
