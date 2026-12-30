// tp track: work split into batches.
import * as tracks from "../core/track.ts";
import { listTracks } from "../core/track-view.ts";
import { prLine, prStatus, validPrUrl, type PrStatus } from "../core/pr.ts";
import type { Project } from "../core/project.ts";
import * as records from "../core/thread.ts";
import { trackLine } from "../frontends/presentation.ts";
import { live } from "../runtime/launches.ts";
import { reportText } from "../runtime/threads.ts";
import { updateStage } from "../runtime/ticker/track-stages.ts";
import { contents, nice, requireOne, type Args, type Invocation } from "./options.ts";

const usage = "请使用 tp track add|batch|stage|shelve|resume|list <slug>，参数见 tp help";

// The ticker follows open threads only, so a PR given by address or through a resolved thread is
// looked up once here, outside the project lock.
function lookUp(project: Project, batch: tracks.Batch | undefined, args: Args): { asked: boolean; prStatus?: PrStatus } {
  if (args.pr !== undefined) return { asked: true, prStatus: prStatus(args.pr) };
  if (args.thread === undefined || batch?.pr) return { asked: false };
  const thread = records.load(project, args.thread);
  if (records.isOpen(thread) || (thread.pr_state === "MERGED" && thread.pr_merge_commit)) return { asked: false };
  const url = thread.pr || prLine(reportText(project, thread)).url;
  return url ? { asked: true, prStatus: prStatus(url, thread) } : { asked: false };
}

function updateBatch(project: Project, ref: string, args: Args): tracks.Track {
  const { id, batchId } = tracks.parseRef(ref);
  if (!batchId) throw new Error("需要写明批次，例如 k-0001/A");
  if (args.pr !== undefined && !validPrUrl(args.pr)) throw new Error("--pr 需要完整的 GitHub PR 地址");
  const changes: tracks.BatchChanges = {
    title: args.title, after: args.after === undefined ? undefined : [...new Set(args.after.split(",").map((item) => item.trim()).filter(Boolean))],
    thread: args.thread, pr: args.pr, done: args.done, hold: args.hold, resume: args.resume,
    stages: args["stages-file"] === undefined ? undefined : JSON.parse(contents(args["stages-file"])),
  };
  // Refuse a bad change before asking GitHub; the write checks it again under the lock.
  const track = tracks.load(project, id);
  tracks.applyBatch(track, batchId, changes);
  const { asked, prStatus } = lookUp(project, track.batches.find((batch) => batch.id === batchId), args);
  const updated = tracks.updateBatch(project, ref, { ...changes, prStatus });
  if (asked && !prStatus) console.error("没有查到 PR 的合入信息，状态按已有记录显示。恢复网络后重新运行本命令即可补查。");
  return updated;
}

export function trackCommand({ args, rest, openProject }: Invocation) {
  const [action, slug, ref] = rest;
  const takesRef = ["batch", "stage", "shelve", "resume"].includes(action);
  if (rest.length !== (takesRef ? 3 : 2) || !(takesRef || ["add", "list"].includes(action))) throw new Error(usage);
  const project = openProject(slug);
  if (action === "list") {
    const all = listTracks(project, records.list(project).map((thread) => records.row(project, thread, (launch) => live(project, launch))));
    const shown = all.filter(({ state }) => args.all || state !== "done");
    if (args.json) nice(shown);
    else console.log(shown.map(trackLine).join("\n") || "暂无专题");
    return;
  }
  const track = action === "add" ? tracks.add(project, { title: requireOne(args.title, "--title"), goal: args.goal, source: args.source })
    : action === "batch" ? updateBatch(project, ref, args)
    : action === "stage" ? updateStage(project, ref, { status: args.status, thread: args.thread, gateId: args.gate, note: args.note, advance: args.advance })
    : action === "shelve" ? tracks.shelve(project, ref, { reason: args.reason, revisit: args.revisit })
    : tracks.resume(project, ref);
  if (args.json) nice(track);
  else console.log(action === "add" ? track.id : `${ref} 已更新`);
}
