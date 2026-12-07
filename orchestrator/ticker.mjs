import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, realpathSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { executable } from "./config.mjs";
import { TP_LAUNCHER, now, quote, readJson, readText, secondsSince, sha256, sh, validateSlug, writeJson } from "./lib.mjs";
import { lifecycleStdio, released, withLifecycleLock } from "./lifecycle-lock.mjs";
import { Project, SCHEMA_VERSION, listSlugs, prefix } from "./project.mjs";
import { promptReceipt } from "./prompt-queue.mjs";
import { fault, owns } from "./runs.mjs";
import { row as threadRow } from "./thread-records.mjs";
import * as launches from "./launches.mjs";
import * as threads from "./threads.mjs";
import * as inbox from "./inbox.mjs";
import * as pr from "./pr.mjs";
import * as routines from "./routines.mjs";
import * as activity from "./activity.mjs";

const tickerPath = (root, suffix) => join(root, `.ticker.${suffix}`);
const states = new Set(["starting", "working", "blocked", "unknown", "uncertain"]);
const routineState = (project) => project.path(".state", "routines-approved.json");
const tickerState = (project) => project.path(".state", "ticker.json");
// Held from a claim until its result is recorded, by the ticker and the command it runs (and
// that command's children). A free lock with the claim still recorded means the result is lost.
const claimLock = (name, id) => `routine-${name}-${id}.lock`;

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

// Settles a recorded claim once nothing holds its lock: the command may or may not have run, so
// it is reported once (Inbox and routine list) and that claim is never run again. Returns false
// while the claim's command or one of its children still runs.
function settleClaim(project, name, prior) {
  const lock = claimLock(name, prior.claim.id);
  if (!released(project.path(".state"), lock)) return false;
  const item = inbox.write(project, "routine", name, "uncertain",
    `${name}: the command claimed at ${prior.claim.at} may have run, but its result was not recorded. Check its effects before running it by hand.`,
    "", `uncertain:${prior.claim.id}`);
  prior.uncertain = { ...prior.claim, item };
  delete prior.claim;
  rmSync(project.path(".state", lock), { force: true });
  return true;
}

// Prompt routines are written here. Due commands are returned to run outside the project lock.
function runRoutines(project, state, at) {
  // Recorded claims are settled whatever the routine's current configuration: one that was
  // disabled or removed after its command ran still gets its reconciliation item.
  for (const [name, prior] of Object.entries(state.routines)) {
    try { validateSlug(name); } catch { continue; }
    if (prior?.claim) settleClaim(project, name, prior);
  }
  const { routines: scheduled, broken } = routines.loadAll(project);
  for (const item of broken) inbox.write(project, "routine", item.file, "config error", item.error, "", item.hash);
  const commands = [];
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
function runCommand(project, name, at) {
  // A newer format gets no lock file; the commit below checks again under the project lock.
  if (!project.writable) return;
  const id = randomUUID(), lock = claimLock(name, id);
  let recorded = false;
  try {
    withLifecycleLock({ root: project.path(".state") }, () => {
      const claim = project.lock(() => {
        const routine = routines.loadAll(project).routines.find((entry) => entry.name === name);
        if (project.status !== "active" || !routine?.enabled || !routine.command || !routine.trigger.schedule) return;
        const state = readJson(tickerState(project), { routines: {} });
        const prior = state.routines[name] ??= { last_run: new Date(at).toISOString() };
        if (prior.claim && !settleClaim(project, name, prior)) return;
        let claimed;
        if (routines.isDue(routine.trigger.schedule, new Date(prior.last_run), new Date(at))) {
          prior.last_run = new Date(at).toISOString();
          if (readJson(routineState(project), {})[name] !== sha256(routine.command)) {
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
        const state = readJson(tickerState(project), { routines: {} });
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
export function pendingRoutines(project) {
  const { routines: state = {} } = readJson(tickerState(project), { routines: {} });
  const claimed = Object.entries(state).filter(([, prior]) => prior?.claim).map(([name, prior]) => ({ name, state: "claimed", claimed_at: prior.claim.at }));
  const lost = inbox.unhandled(project).filter(({ kind, event }) => kind === "routine" && event === "uncertain")
    .map(({ id, subject, summary, created }) => ({ name: subject, state: "uncertain", claimed_at: / claimed at (\S+) may have run/.exec(summary)?.[1] ?? created, item: id }));
  return [...claimed, ...lost];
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

function followups(project, thread, observer) {
  if (!thread.pr_followups?.length || observer.live(thread.launch).state !== "idle") return thread;
  for (const entry of thread.pr_followups) {
    threads.prompt(project, thread.id, entry.text, entry.key, { view: observer.viewFor(thread.launch) });
    inbox.write(project, "routine", entry.name, "sent to thread", `${entry.name} queued a follow-up for ${thread.id}`, "", entry.key);
  }
  return threads.save(project, threads.load(project, thread.id), { pr_followups: [] });
}

function updateThread(project, thread, observer, { pollPrs, settings, at, started, active }) {
  if (thread.status !== "open" && thread.launch) {
    const state = observer.live(thread.launch);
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
  const row = threadRow(project, thread, observer.live);
  const state = row.live.state;
  if (thread.last_state !== state || thread.last_group !== row.group) {
    const change = (thread.state_sequence ?? 0) + 1;
    // A launch that cannot be observed is not reported as waiting on the user.
    if ((state !== "unknown" && row.group === "waiting-on-you") || row.group === "landing") {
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
  if (active) thread = followups(project, thread, observer);
  // An unobservable launch is "unknown", so nothing below acts on a state it cannot see.
  if (thread.pr_unknown || states.has(state) || row.group === "waiting-on-you" || requested || thread.status !== "open" || thread.research) return;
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
    if (promptReceipt(launches.locationOf(project, launch), batch.key, { sentOnly: true })) {
      inbox.markSeen(project, batch.ids);
      return false;
    }
  }
  return Boolean(activeLaunch && promptReceipt(launches.locationOf(project, activeLaunch), batch.key));
}

// One pass over a project from its run records and receipts. Tern is asked only about Tern
// launches, so a project of independent launches advances with no frontend running.
export function tick(project, options = {}) {
  const at = options.at ?? Date.now();
  const ticked = tickRecords(project, { ...options, at });
  if (!ticked) return;
  const { observer, commands } = ticked;
  // Final cleanup takes the root lock before the project lock, so it runs after tickRecords.
  for (const thread of threads.list(project)) {
    if (threads.isDeferred(thread) || threads.isOpen(thread) || !thread.working_copy || thread.cleanup?.gone) continue;
    // A Tern launch's exit cannot be confirmed while Tern is unreachable; the next tick retries.
    if (thread.launch && !owns(thread.launch) && !observer.view) continue;
    try { threads.cleanup(project, thread.id, false, observer.viewFor(thread.launch)); }
    catch (error) { console.error(`${now()} ${project.slug}/${thread.id}: ${error.message}`); }
  }
  for (const name of commands) {
    try { runCommand(project, name, at); }
    catch (error) { console.error(`${now()} ${project.slug}/routine ${name}: ${error.message}`); }
  }
}

function tickRecords(project, { forcePr = false, at = Date.now(), started = new Date(at).toISOString() } = {}) {
  return project.lock(() => {
    if (project.status === "archived") return;
    const path = tickerState(project);
    const state = readJson(path, { routines: {} });
    const { settings } = project.read();
    const active = project.status === "active";
    const pollPrs = forcePr || !state.last_pr_poll || secondsSince(state.last_pr_poll, at) >= 120;
    const observer = launches.observer(project);
    for (const thread of threads.list(project)) {
      try {
        if (threads.isDeferred(thread)) continue;
        if (threads.isOpen(thread)) updateThread(project, thread, observer, { pollPrs, settings, at, started, active });
        else threads.captureReport(project, thread);
      } catch (error) { console.error(`${now()} ${project.slug}/${thread.id}: ${error.message}`); }
    }
    const filedReports = activity.fileReports(project, inbox.unhandled(project));
    if (filedReports.length) inbox.done(project, filedReports);
    const due = active ? runRoutines(project, state, at) : [];
    const coordinator = project.coordinator();
    const coordinatorState = observer.live(coordinator?.launch).state;
    if (state.completion_nudge && !completionNudgePending(project, state.completion_nudge, coordinator?.launch?.id)) {
      delete state.completion_nudge;
    }
    const messages = settings.nudge && active && !state.completion_nudge ? inbox.pendingNudges(project) : [];
    if (messages.length && coordinatorState === "idle") {
      const key = `inbox:${inbox.hashIds(messages.map((item) => item.id))}`;
      const completionIds = messages.filter(({ kind }) => kind === "thread-completion").map(({ id }) => id);
      if (completionIds.length) {
        state.completion_nudge = { launch: coordinator.launch.id, key, ids: completionIds };
        writeJson(path, state, true);
      }
      if (!promptReceipt(launches.location(project, coordinator.launch), key)) {
        launches.queue(project, coordinator.launch, `${inbox.nudgeText(messages)}\nRun ${contextCommand(project)}`, key, observer.viewFor(coordinator.launch));
      }
    }
    if (observer.probed) {
      if (!observer.error && state.outage) inbox.write(project, "outage", "local", "working again", "Tern daemon responds again", "", `up:${state.outage}`);
      if (observer.error) {
        state.outage ??= now();
        inbox.write(project, "outage", "local", "unreachable", observer.error, "", `down:${state.outage}`);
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
