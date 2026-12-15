import { legacyWriters, SCHEMA_VERSION, type Project } from "../../project.ts";
import type { evaluate, Snapshot } from "../daemon.ts";
import { deliverInbox } from "./inbox-bridge.ts";
import { deliverCard, destination, reserveCard, type LarkGrant } from "./lark.ts";
import { empty, enqueue, hasUrgent, type Notice, type Queue, type Targets } from "./queue.ts";
import { readQueue, registered, transaction } from "./state.ts";

export type { Notice } from "./queue.ts";

export interface NotifyOptions {
  inbox?: { project: string };
  lark?: LarkGrant;
  maintenance?: boolean;
  now?: () => number;
}

function authorized(project: Project, options: NotifyOptions) {
  const targets: Targets = {};
  const state = project.state();
  if (state.status !== "active" || state.schemaVersion !== SCHEMA_VERSION || options.maintenance) return { targets };
  const { mute, nudge } = project.read().settings;
  if (mute) return { targets };
  if (options.inbox?.project === project.slug && nudge && !legacyWriters(project.root)) targets.inbox = "inbox";
  const lark = destination(project, options.lark);
  if (lark) targets.lark = lark.target;
  return { targets, send: lark?.send };
}

function diagnostics(q: Queue, available = true) {
  return { available, queued: q.batches.length, ...q.counts };
}

export function diagnoseNotifications(project: Project) {
  try { return diagnostics(readQueue(registered(project))); }
  catch { return diagnostics(empty(), false); }
}

// Pass the current grants on every cycle, including an empty cycle to drain pending work.
export function notify(project: Project, notices: readonly Notice[], options: NotifyOptions = {}) {
  return dispatch(project, options, () => notices);
}

async function dispatch(project: Project, options: NotifyOptions, collect: (queue: Queue) => readonly Notice[]) {
  try {
    project = registered(project);
    const clock = options.now ?? Date.now;
    const { send, reservation } = transaction(project, (q, save) => {
      const now = clock();
      if (!Number.isSafeInteger(now) || now < 0) throw new Error("无法核对通知时间");
      const { targets, send } = authorized(project, options);
      enqueue(q, project.slug, collect(q), targets);
      const reservation = reserveCard(project, q, now);
      deliverInbox(project, q, now, save);
      save();
      return { send, reservation };
    });
    if (send && reservation) await deliverCard(project, send, reservation, clock);
    return diagnoseNotifications(project);
  } catch { return diagnostics(empty(), false); }
}

// Use E06's grouped card as the source of severity and affected count. Its ledger
// contains individual transitions, including changes hidden by a higher severity.
export async function notifyDecision(project: Project, snapshot: Snapshot, { next, alerts }: ReturnType<typeof evaluate>,
  options: NotifyOptions = {}, additional: readonly Notice[] = []) {
  if (next.project !== project.slug || snapshot.project !== project.slug) return diagnostics(empty(), false);
  const notices: Notice[] = [...additional];
  const joined = (subject: string) => subject === "coordinator" || subject === "inbox";
  const incidents = Object.entries(next.incidents);
  const stalled = incidents.some(([, i]) => i.subject === "coordinator" && (i.phase === "open" || i.phase === "escalated"));
  for (const card of next.cards) {
    if (!card.due) continue;
    const { alert_key, subject, rule, episode, severity, affected } = card;
    const incident = next.incidents[alert_key];
    const since = subject === "inbox" ? snapshot.unseen.reduce((a, b) => Math.min(a, b), next.at)
      : subject === "ticker" ? next.ticker_since : rule === "W01" ? next.last_progress : next.exited_since;
    const transition = alerts.find(a => a.payload.alert_key === alert_key)?.payload.transition ?? "open";
    notices.push({ project: next.project, rule, episode, transition, severity, affected, alert_key,
      subject_id: incident.subject_id, duration_ms: since === undefined ? null : next.at - since });
  }
  for (const { payload } of alerts) {
    if (payload.transition === "recover") notices.push({ ...payload, project: next.project });
  }
  return dispatch(project, { ...options, inbox: stalled ? undefined : options.inbox,
    maintenance: options.maintenance || snapshot.maintenance || snapshot.mute }, q => {
    // A change of leader in a still-critical group is not another emergency.
    return notices.filter(n => n.severity !== "critical" || !joined(next.incidents[n.alert_key]?.subject ?? "")
      || !incidents.some(([key, i]) => key !== n.alert_key && joined(i.subject) && i.phase === "escalated"
        && hasUrgent(q, next.project, i.rule, key, i.episode)));
  });
}
