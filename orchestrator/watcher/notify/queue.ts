import { sha256 } from "../../lib.ts";
import type { TelemetryEvent } from "../../telemetry/codec.ts";

export type Notice = Omit<TelemetryEvent<"watcher.alert">["payload"], "channels"> & {
  project: string;
  affected?: number;
  duration_ms?: number | null;
  highPriority?: boolean;
};

type Channel = "inbox" | "lark";
export type Targets = Partial<Record<Channel, string>>;
type Phase = Pick<Notice, "episode" | "transition">;
type Entry = Phase & { key: string; rule: string; subject: string; affected: number; minutes: number | null; high: boolean };
type Mark = Phase & { target?: string; status: "queued" | "suppressed" | "uncertain" | "delivered" | "failed" };
export interface Batch {
  channel: Channel;
  target: string;
  items: Entry[];
  slot?: string;
  attempts: number;
  due: number;
}

export interface Queue {
  marks: Record<string, Mark>;
  batches: Batch[];
  inbox: number[];
  counts: { delivered: number; failed: number; uncertain: number; suppressed: number; cooldown: number; recovered: number };
}

export const minute = 60_000, maxBatches = 100;
const phases = ["open", "escalate", "recover"];
const hash = (value: string) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const positive = (n?: number | null): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;

export function empty(): Queue {
  return { marks: {}, batches: [], inbox: [],
    counts: { delivered: 0, failed: 0, uncertain: 0, suppressed: 0, cooldown: 0, recovered: 0 } };
}

export function current(q: Queue, item: Entry) {
  const mark = q.marks[item.key];
  return mark.episode === item.episode && mark.transition === item.transition;
}

const keyOf = (project: string, rule: string, key: string) => sha256(JSON.stringify([project, rule, key]));

export function hasUrgent(q: Queue, project: string, rule: string, key: string, episode: number) {
  const mark = q.marks[keyOf(project, rule, key)];
  return mark?.episode === episode && mark.target !== undefined && mark.target !== "inbox"
    && mark.transition !== "recover" && mark.status !== "suppressed" && mark.status !== "failed";
}

// Only fixed fields enter the queue. A later stage supersedes unsent work, even
// when that stage is local-only (in particular, recovery during a retry delay).
export function enqueue(q: Queue, project: string, notices: readonly Notice[], targets: Targets) {
  for (const n of notices) {
    if (n.project !== project || !hash(n.alert_key) || !hash(n.subject_id) || !positive(n.episode)
      || typeof n.rule !== "string" || !/^W0[1-9]$/.test(n.rule) || !phases.includes(n.transition)) {
      q.counts.suppressed++;
      continue;
    }
    const { episode, transition, rule } = n;
    const key = keyOf(project, rule, n.alert_key);
    const prior = q.marks[key];
    if (prior && (prior.episode > episode || (prior.episode === episode
      && phases.indexOf(prior.transition) >= phases.indexOf(transition)))) {
      q.counts.cooldown++;
      continue;
    }
    const mark: Mark = q.marks[key] = { episode, transition, status: "suppressed" };
    let channel: Channel | undefined;
    if (transition === "recover") {
      q.counts.recovered++;
      if (prior?.episode === episode && prior.status === "delivered" && prior.target === targets.lark) channel = "lark";
    } else if (n.severity === "critical" && rule !== "W05") channel = "lark";
    else if (n.severity === "warning" && rule !== "W01" && rule !== "W09") channel = "inbox";
    const target = channel && targets[channel];
    if (!channel || !target) { q.counts.suppressed++; continue; }
    const recovery = transition === "recover";
    let batch = q.batches.find(b => b.target === target && !b.attempts && (b.items[0].transition === "recover") === recovery);
    if (!batch) {
      if (q.batches.length >= maxBatches) { q.counts.suppressed++; continue; }
      batch = { channel, target, items: [], attempts: 0, due: 0 };
      q.batches.push(batch);
    }
    mark.status = "queued";
    mark.target = target;
    batch.items.push({ key, episode, transition, rule, subject: sha256(project + n.subject_id).slice(0, 10),
      affected: positive(n.affected) ? n.affected : 1, high: n.highPriority === true,
      minutes: n.duration_ms === 0 || positive(n.duration_ms) ? Math.floor(n.duration_ms / minute) : null });
  }
  for (const b of q.batches) {
    b.items = b.items.filter(item => current(q, item));
    if (targets[b.channel] !== b.target) {
      for (const item of b.items) q.marks[item.key].status = "suppressed";
      q.counts.suppressed += b.items.length;
      b.items = [];
    }
  }
  q.batches = q.batches.filter(b => b.items.length);
}

export function reserve(q: Queue, batch: Batch) {
  q.batches.splice(q.batches.indexOf(batch), 1);
  // If the process exits after this commit the result is unknown. It must not be replayed.
  for (const item of batch.items) q.marks[item.key].status = "uncertain";
  q.counts.uncertain++;
  batch.attempts++;
}

export function finish(q: Queue, batch: Batch, status: "delivered" | "failed" | "queued") {
  q.counts.uncertain--;
  if (status !== "queued") q.counts[status]++;
  for (const item of batch.items) if (current(q, item)) q.marks[item.key].status = status;
}

export function summary(batch: Batch) {
  const count = batch.items.reduce((sum, item) => sum + item.affected, 0);
  const first = batch.items.find(item => item.high) ?? batch.items[0];
  return { count, first };
}
