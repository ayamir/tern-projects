// A reviewer's rounds: its verdicts go into the ledger, and its earlier reports are kept.
import { constants, copyFileSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "../../core/lib.ts";
import { record as account, type LedgerEvents } from "../../core/ledger.ts";
import { reviewedPrLine } from "../../core/pr.ts";
import type { Project } from "../../core/project.ts";
import { normalizeVerdict, reviewConclusion, type ReviewConclusion } from "../../core/review.ts";
import { threadRole } from "../../core/roles.ts";
import { load, pathExists } from "../../core/thread.ts";
import type { ThreadRecord } from "../../core/types.ts";
import { reportText, save } from "./record.ts";

type Verdict = LedgerEvents["review.verdict"];
interface KeptReport { round: number; path: string; hash: string }

// The report-r<n>.md files beside a report, whether TP or the reviewer wrote them.
function keptReports(thread: ThreadRecord): KeptReport[] {
  if (!pathExists(thread.thread_dir)?.isDirectory()) return [];
  return readdirSync(thread.thread_dir, { withFileTypes: true }).flatMap((entry) => {
    const round = Number(/^report-r(\d{1,4})\.md$/i.exec(entry.name)?.[1]), path = join(thread.thread_dir, entry.name);
    return round && entry.isFile() ? [{ round, path, hash: sha256(readFileSync(path)) }] : [];
  });
}

const nextRound = (kept: KeptReport[]): number => Math.max(0, ...kept.map(({ round }) => round)) + 1;

// Copies the report to the next free report-r<n>.md, unless a copy with its content is there.
export function archiveReport(thread: ThreadRecord): void {
  const report = join(thread.thread_dir, "report.md");
  if (threadRole(thread) !== "reviewer" || !pathExists(report)?.isFile()) return;
  const content = readFileSync(report), kept = keptReports(thread);
  if (!content.toString().trim() || kept.some(({ hash }) => hash === sha256(content))) return;
  // A reviewer that took over from another one starts at a later round.
  const round = Math.max(nextRound(kept), reviewConclusion(content.toString())?.round ?? 0);
  copyFileSync(report, join(thread.thread_dir, `report-r${round}.md`), constants.COPYFILE_EXCL);
}

function enter(project: Project, thread: ThreadRecord, text: string, reportHash: string, round: number, conclusion: ReviewConclusion): { thread: ThreadRecord; data: Verdict } {
  const pr = thread.reviews || thread.reviewed_pr?.url || reviewedPrLine(text).url;
  const data = { ...conclusion, thread: thread.id, pr, round, reportHash };
  account(project, "review.verdict", data, { threadId: thread.id, launchId: thread.launch?.id });
  return { thread: save(project, thread, { verdicts: [...thread.verdicts ?? [], { round, report: reportHash, verdict: conclusion.verdict }] }), data };
}

// Enters the verdict of a finished round once per report. A report without a clear one leaves nothing.
export function recordVerdict(project: Project, thread: ThreadRecord): ThreadRecord {
  if (threadRole(thread) !== "reviewer") return thread;
  const text = reportText(project, thread), hash = sha256(text);
  if (thread.verdicts?.some(({ report }) => report === hash)) return thread;
  const conclusion = reviewConclusion(text);
  if (!conclusion) return thread;
  const kept = keptReports(thread);
  const round = conclusion.round ?? kept.find((copy) => copy.hash === hash)?.round ?? nextRound(kept);
  return enter(project, thread, text, hash, round, conclusion).thread;
}

export interface ReviewFlags { round?: string; verdict?: string; score?: string; counts?: string; head?: string }

function flagged({ round, verdict, score, counts, head }: ReviewFlags): Partial<ReviewConclusion> {
  if (round !== undefined && !/^[1-9]\d{0,3}$/.test(round)) throw new Error("--round takes a positive number");
  if (verdict !== undefined && !normalizeVerdict(verdict)) throw new Error("--verdict takes PASS, APPROVE or BLOCK");
  if (score !== undefined && !(/^\d{1,3}(\.\d+)?$/.test(score) && Number(score) <= 100)) throw new Error("--score takes 0..100");
  if (counts !== undefined && !/^\d+(,\d+){3}$/.test(counts)) throw new Error("--counts takes P0,P1,P2,P3, such as 0,1,2,0");
  if (head !== undefined && !/^[0-9a-f]{7,40}$/i.test(head)) throw new Error("--head takes a commit SHA");
  const [p0, p1, p2, p3] = counts?.split(",").map(Number) ?? [];
  return {
    ...(round && { round: Number(round) }), ...(verdict && { verdict: normalizeVerdict(verdict)! }), ...(score && { score: Number(score) }),
    ...(counts && { counts: { p0, p1, p2, p3 } }), ...(head && { head }),
  };
}

// tp review record: enters a verdict by hand.
export function recordReview(project: Project, id: string, flags: ReviewFlags): { recorded: boolean } & Pick<Verdict, "round" | "verdict"> {
  const given = flagged(flags);
  return project.lock(() => {
    const thread = load(project, id);
    if (threadRole(thread) !== "reviewer") throw new Error(`${id} is not a reviewer thread`);
    const kept = keptReports(thread), copy = kept.find(({ round }) => round === given.round);
    const text = copy ? readFileSync(copy.path, "utf8") : reportText(project, thread), hash = sha256(text);
    const read = reviewConclusion(text);
    const round = given.round ?? read?.round ?? kept.find((entry) => entry.hash === hash)?.round ?? nextRound(kept);
    // A report that says it closes another round is no source for this one.
    const source = read?.round && read.round !== round ? null : read;
    const verdict = given.verdict ?? source?.verdict;
    if (!verdict) throw new Error(`the report gives no clear verdict for round ${round}; name it with --verdict PASS|BLOCK`);
    const prior = thread.verdicts?.find((entry) => entry.round === round && entry.report === hash);
    if (prior && prior.verdict !== verdict) throw new Error(`round ${round} of this report is already recorded as ${prior.verdict}; correct the report, then record it again`);
    if (prior) return { recorded: false, round, verdict };
    const { data } = enter(project, thread, text, hash, round, { score: null, counts: null, head: null, ...source, ...given, verdict, round });
    return { recorded: true, ...data };
  });
}
