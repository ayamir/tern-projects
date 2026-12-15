import * as inbox from "../../inbox.ts";
import { withLifecycleLock } from "../../lifecycle-lock.ts";
import { legacyWriters, type Project } from "../../project.ts";
import { assertDirectory } from "../../thread-records.ts";
import { finish, minute, reserve, summary, type Queue } from "./queue.ts";

export function deliverInbox(project: Project, q: Queue, now: number, save: () => void) {
  const batch = q.batches.find(b => b.channel === "inbox");
  if (!batch) return;
  q.inbox = q.inbox.filter(t => t > now - 60 * minute);
  if (q.inbox.length >= 3 || q.inbox.some(t => t > now - 15 * minute)) {
    q.counts.cooldown++;
    return;
  }
  const { count, first } = summary(batch);
  const subject = "watcher-" + project.slug;
  const fixedSummary = (first.high ? "请优先核对，" : "") + `待核 ${count} 项，请查看项目监护状态。`;
  const stableKey = JSON.stringify(batch.items.map(i => [i.key, i.episode, i.transition]).sort());

  reserve(q, batch);
  q.inbox.push(now);
  save();
  try {
    // Project.lock normally waits up to 15 seconds. Take the same reentrant lock
    // without waiting so a busy coordinator never stalls the next scan.
    withLifecycleLock({ root: project.path(".state") }, () => {
      if (legacyWriters(project.root) || project.status !== "active") throw new Error("收件箱暂不可用");
      assertDirectory(project.path("inbox"));
      assertDirectory(project.path("inbox", "done"));
      inbox.write(project, "watcher", subject, "needs attention", fixedSummary, "", stableKey, { silent: true });
    }, ".project.lock", { wait: 0 });
    finish(q, batch, "delivered");
  } catch {
    finish(q, batch, "failed");
  }
}
