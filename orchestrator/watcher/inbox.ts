import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import * as interactions from "../interactions.ts";
import { locationOf } from "../launches.ts";
import { parseToml, sha256, splitFront } from "../lib.ts";
import type { Project } from "../project.ts";
import { promptReceipt } from "../prompt-queue.ts";
import { live, owns, runIdPattern } from "../runs.ts";
import { isUtc, threadPattern, type TelemetryEvent } from "../telemetry/codec.ts";
import { readRegular } from "../telemetry/segments.ts";
import { assertDirectory, list, pathExists } from "../thread-records.ts";
import type { TickerState } from "../ticker.ts";
import type { RuntimeRecord, ThreadRecord } from "../types.ts";
import { checkedEvent, observation } from "./health.ts";

type Change = TelemetryEvent<"inbox.changed">;
type Mark = { seen?: number; done?: boolean; acked?: boolean };
export type InboxCursor = Record<string, Mark>;

export function sourceJson<T>(path: string): T | null {
  return readRegular(path, fd => {
    const value = JSON.parse(readFileSync(fd, "utf8"));
    if (!value || typeof value !== "object") throw new Error("观察记录格式异常");
    return value as T;
  });
}

// completionNudgePending may not have committed markSeen yet. A queued prompt or
// a claim (including one that could be reconciled) is not a delivery receipt.
function delivered(project: Project, now: number) {
  const batch = sourceJson<TickerState>(project.path(".state", "ticker.json"))?.completion_nudge;
  const result = new Map<string, number>();
  if (!batch) return result;
  if (!Array.isArray(batch.ids) || !batch.ids.every(id => typeof id === "string")
    || typeof batch.key !== "string" || !runIdPattern.test(batch.launch)) throw new Error("完工提醒记录不完整");
  for (const id of new Set([batch.launch, project.coordinator()?.launch?.id])) {
    if (!id || !runIdPattern.test(id)) continue;
    const location = locationOf(project, id);
    const sent = join(location, "sent");
    if (!pathExists(sent)) continue;
    assertDirectory(sent);
    const receipt = promptReceipt(location, batch.key, { sentOnly: true });
    if (!receipt || (receipt.state && receipt.state !== "accepted") || (receipt.key && receipt.key !== batch.key)) continue;
    const at = isUtc(receipt.accepted_at) ? Math.min(now, Date.parse(receipt.accepted_at)) : now;
    for (const item of batch.ids) result.set(item, Math.min(result.get(item) ?? now, at));
  }
  return result;
}

// Only an open request on this launch can prove a human answer is outstanding.
// "waiting-on-you" also covers failed launches, sync errors and missing reports.
function waitingSince(project: Project, thread: ThreadRecord): number | "stale" | undefined {
  const id = thread.launch?.id;
  if (!id || !runIdPattern.test(id) || thread.launch?.confirmed === false) return;
  const location = locationOf(project, id), folder = join(location, "interactions");
  const runtime = sourceJson<RuntimeRecord>(join(location, "runtime.json"));
  if (runtime?.state !== "blocked" || runtime.ended) {
    if (thread.last_state === "blocked" && runtime) return "stale";
    return;
  }
  if (!pathExists(folder)) return;
  assertDirectory(folder);
  if (owns(thread.launch)) {
    const config = sourceJson<{ id: string; binding?: { thread?: string } }>(join(location, "launch.json"));
    if (config?.id !== id || config.binding?.thread !== thread.id) throw new Error("无法核对待答请求归属");
    const current = live(project, thread.launch);
    if (current.state === "uncertain") throw new Error("无法核对待答请求状态");
    if (current.state !== "blocked" || current.turn !== runtime.turn) return "stale";
  }
  const pending = interactions.list(location).find(request => request.state === "pending"
    && interactions.methods.has(request.method) && (!request.turn || request.turn === runtime.turn));
  if (pending && isUtc(pending.at)) return Date.parse(pending.at);
}

// Use the same TP front matter grammar on both sides of the atomic move to done/.
// unhandled() alone silently skips corrupt files and cannot distinguish a move from pruning.
function* items(project: Project) {
  for (const done of [false, true]) {
    const dir = project.path("inbox", done ? "done" : "");
    assertDirectory(dir);
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith(".md")) continue;
      const split = readRegular(join(dir, file), fd => splitFront(readFileSync(fd, "utf8")));
      if (!split) throw new Error("收件箱记录不完整");
      const { id, kind, subject, event, created, silent } = parseToml(split.front);
      if (typeof id !== "string" || file !== id + ".md" || typeof kind !== "string" || typeof subject !== "string"
        || typeof event !== "string" || !isUtc(created) || (silent !== undefined && typeof silent !== "boolean")) {
        throw new Error("收件箱记录格式异常");
      }
      if (silent || kind === "watcher") continue;
      const type = kind === "thread-completion" && event === "completed" ? "completion"
        : kind === "thread-state" && event === "waiting on you" ? "waiting"
        : kind === "thread-state" && event === "report sync blocked" ? "sync_blocked"
        : kind === "cleanup" ? "cleanup" : "other";
      yield { id, kind: type, subject, created, done } as const;
    }
  }
}

function completionHash(thread: ThreadRecord | undefined, key: string | undefined) {
  // The ticker uses completed:<hash>. Never apply an acknowledgement of a newer
  // report to an earlier item, even if the two share the same thread.
  return [thread?.report_hash, thread?.acked_report_hash].find(hash => hash && /^[a-f0-9]{64}$/.test(hash)
    && (!key || key === sha256("completed:" + hash))) ?? null;
}

export function scanInbox(project: Project, now: number, previous: InboxCursor = {}, records = list(project)) {
  const byId = new Map(records.map(thread => [thread.id, thread]));
  const ids = sourceJson<string[]>(project.path(".state", "inbox-seen.json")) ?? [];
  if (!Array.isArray(ids) || !ids.every(id => typeof id === "string")) throw new Error("收件箱已读记录格式异常");
  const seen = new Set(ids), receipts = delivered(project, now);
  const events: Change[] = [], cursor: InboxCursor = {}, unseen: number[] = [];
  const summary = { seen: 0, delivered: 0, oldest_delivered: null as number | null, users: 0, oldest_user: null as number | null,
    done: 0, acked: 0, stale: 0, resolved: 0 };
  const base = observation(project.slug, new Date(now).toISOString(), "inbox");
  for (const { id, kind, subject, created, done } of items(project)) {
    const item_id = sha256(id), prior = previous[item_id];
    if (cursor[item_id] || Date.parse(created) > now) throw new Error("收件箱记录正在变化");
    const mark: Mark = cursor[item_id] = { ...prior };
    const thread = threadPattern.test(subject) ? byId.get(subject) : undefined;
    const key = /-([a-f0-9]{64})$/.exec(id)?.[1];
    const report_hash = kind === "completion" ? completionHash(thread, key) : null;
    function add(stage: Change["payload"]["stage"], at?: string) {
      events.push(checkedEvent<"inbox.changed">({
        ...base, ...(at && { ts: at, time_quality: "source" }), event: "inbox.changed", thread_id: thread?.id ?? null,
        outcome: stage === "created" ? "pending" : "ok", payload: { item_id, kind, stage, silent: false, report_hash },
      }));
    }
    if (!prior) add("created", created);
    const receipt = kind === "completion" ? receipts.get(id) : undefined;
    if (receipt !== undefined || seen.has(id)) {
      mark.seen = Math.max(Date.parse(created), Math.min(mark.seen ?? now, receipt ?? now));
      if (prior?.seen === undefined) add("seen", receipt === undefined ? undefined : new Date(mark.seen).toISOString());
    }
    if (done && !prior?.done) { mark.done = true; add("done"); }
    if (report_hash && report_hash === thread?.acked_report_hash && !prior?.acked) { mark.acked = true; add("acked"); }

    if (kind !== "completion" && kind !== "waiting") continue;
    if (done) { summary.done++; continue; }
    if (mark.acked) { summary.acked++; continue; }
    if (thread?.status === "resolved") { summary.resolved++; continue; }
    if (!thread || thread.status === "deferred" || (kind === "completion"
      ? !report_hash || report_hash !== thread.report_hash
      : thread.last_group !== "waiting-on-you" || thread.last_state === "unknown"
        || (key && key !== sha256("state:" + thread.state_sequence)))) {
      summary.stale++;
      continue;
    }
    const user = kind === "waiting" ? waitingSince(project, thread) : undefined;
    if (user === "stale") summary.stale++;
    else if (user !== undefined) {
      summary.users++;
      summary.oldest_user = Math.min(summary.oldest_user ?? now, user);
    } else if (mark.seen !== undefined) {
      summary.seen++;
      if (now - mark.seen >= 30 * 60_000) {
        summary.delivered++;
        summary.oldest_delivered = Math.min(summary.oldest_delivered ?? now, mark.seen);
      }
    } else unseen.push(Date.parse(created));
  }
  return { cursor, events, unseen, summary };
}
