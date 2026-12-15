import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { sha256 } from "../../lib.ts";
import type { Project } from "../../project.ts";
import { readRegular } from "../../telemetry/segments.ts";
import { current, finish, maxBatches, minute, reserve, summary, type Batch, type Queue } from "./queue.ts";
import { rates, transaction } from "./state.ts";

// Grants are supplied by the operator, never by the sampled project or the incident.
export interface LarkGrant {
  project: string;
  group: string;
  webhooks: ReadonlyMap<string, string>; // group alias -> absolute local webhook file
}

export function destination(project: Project, grant?: LarkGrant) {
  if (grant?.project !== project.slug) return;
  try {
    const file = grant.group.trim() && grant.webhooks.get(grant.group);
    if (!file || !isAbsolute(file)) return;
    const url = webhook(file);
    if (!url) return;
    // Bind both retries and recoveries to this exact destination. Keep the
    // address in the sender closure, including if the file changes mid-send.
    const target = sha256(JSON.stringify([project.slug, grant.group, url.href]));
    return { target, send: (batch: Batch) => post(url, project.slug, batch) };
  } catch { return; }
}

function webhook(file: string) {
  const raw = readRegular(file, (fd, st) => st.size <= 4096 ? readFileSync(fd, "utf8").trim() : "", true);
  if (!raw) return;
  const url = new URL(raw);
  if (url.username || url.password || url.hash) return;
  if (url.protocol === "http:" && url.hostname === "127.0.0.1") return url;
  if (url.protocol === "https:" && ["open.feishu.cn", "open.larksuite.com"].includes(url.hostname)
    && !url.port && url.pathname.startsWith("/open-apis/bot/v2/hook/")) return url;
}

function card(project: string, batch: Batch) {
  const { count, first } = summary(batch);
  const recovered = first.transition === "recover";
  const rules = [...new Set(batch.items.map(i => i.rule))].join("、");
  const minutes = batch.items.reduce((max, item) => Math.max(max, item.minutes ?? -1), -1);
  const duration = minutes < 0 ? "持续时间暂不可用" : `最长持续 ${minutes} 分钟`;
  const subject = batch.items.length === 1 ? `对象 ${first.subject}，共 ${count} 项` : `共 ${count} 项`;
  const action = recovered ? "请核对项目是否已恢复正常。" : "请优先核对项目监护状态。";
  const content = [`规则 ${rules}`, subject, duration, action].join("\n");
  return {
    msg_type: "interactive",
    card: {
      header: { template: recovered ? "green" : "red",
        title: { tag: "plain_text", content: `${project} · ${recovered ? "已恢复" : "紧急"}` } },
      elements: [{ tag: "div", text: { tag: "plain_text", content } }],
    },
  };
}

type Result = "delivered" | "rejected" | "uncertain";

async function post(url: URL, project: string, batch: Batch): Promise<Result> {
  try {
    const response = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(card(project, batch)),
      redirect: "manual", signal: AbortSignal.timeout(5000),
    });
    if (response.status >= 400 && response.status < 500 && response.status !== 408) {
      await response.body?.cancel();
      return "rejected";
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return "uncertain";
    }
    let text = "";
    for await (const bytes of response.body) {
      if (text.length + bytes.length > 8192) return "uncertain";
      text += Buffer.from(bytes).toString();
    }
    const { code, StatusCode } = JSON.parse(text);
    const codes = [code, StatusCode].filter(c => c !== undefined);
    if (!codes.length || !codes.every(c => Number.isInteger(c) && c === codes[0])) return "uncertain";
    return codes[0] === 0 ? "delivered" : "rejected";
  } catch (error) {
    // A connection refused before transfer differs from a reset after sending.
    // Never propagate response text or the URL in fetch errors.
    const cause = (error as Error).cause as NodeJS.ErrnoException | undefined;
    return cause?.code === "ECONNREFUSED" || cause?.code === "ENOTFOUND" ? "rejected" : "uncertain";
  }
}

export function reserveCard(project: Project, q: Queue, now: number) {
  const due = q.batches.filter(b => b.channel === "lark" && b.due <= now);
  const batch = due.find(b => b.attempts > 0) ?? due[0];
  if (!batch) return;
  const window = rates(project);
  // A rejected card keeps its slot. Its bounded retries renew that same slot,
  // so a failing endpoint cannot open the floodgates for fresh batches.
  const recent = window.value.filter(s => s.at > now - 60 * minute && s.id !== batch.slot);
  if (recent.length >= 10 || recent.filter(s => s.project === project.slug && s.at > now - 10 * minute).length >= 2) {
    q.counts.cooldown++;
    return;
  }
  batch.slot ??= randomUUID();
  window.value.splice(0, window.value.length, ...recent, { id: batch.slot, project: project.slug, at: now });
  // A crash between the two durable writes may cost a slot but cannot cause an extra send.
  window.save();
  reserve(q, batch);
  return batch;
}

export async function deliverCard(project: Project, send: (batch: Batch) => Promise<Result>,
  batch: Batch, clock: () => number) {
  const result = await send(batch);
  if (result === "uncertain") return;
  transaction(project, (q, save) => {
    if (result === "delivered") {
      finish(q, batch, "delivered");
    } else {
      batch.items = batch.items.filter(i => current(q, i));
      if (batch.attempts <= 2 && batch.items.length && q.batches.length < maxBatches) {
        batch.due = clock() + (batch.attempts === 1 ? 1 : 5) * minute;
        q.batches.push(batch);
        finish(q, batch, "queued");
      } else finish(q, batch, "failed");
    }
    save();
  });
}
