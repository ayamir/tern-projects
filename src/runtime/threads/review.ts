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

const recordedAs = (thread: ThreadRecord, round: number, report: string) =>
  thread.verdicts?.find((entry) => entry.round === round && entry.report === report);

// The round a report closes: the one it names, the one it was entered or kept as, else the next,
// or a later one that `asked` says it is.
function roundOf(thread: ThreadRecord, kept: KeptReport[], hash: string, named: number | null | undefined, asked = 0): number {
  return named ?? thread.verdicts?.find(({ report }) => report === hash)?.round ?? kept.find((copy) => copy.hash === hash)?.round ?? Math.max(nextRound(kept), asked);
}

// Marks a verdict as recorded only once the ledger has it. Null when it could not be written.
function enter(project: Project, thread: ThreadRecord, reportHash: string, round: number, conclusion: ReviewConclusion): ThreadRecord | null {
  const pr = thread.reviews || thread.reviewed_pr?.url || reviewedPrLine(reportText(project, thread)).url;
  const written = account(project, "review.verdict", { ...conclusion, thread: thread.id, pr, round, reportHash }, { threadId: thread.id, launchId: thread.launch?.id });
  return written ? save(project, thread, { verdicts: [...thread.verdicts ?? [], { round, report: reportHash, verdict: conclusion.verdict }] }) : null;
}

// Enters the verdict of a finished round once per report. A report without a clear one leaves nothing,
// and one the ledger could not take is tried again the next time.
export function recordVerdict(project: Project, thread: ThreadRecord): ThreadRecord {
  if (threadRole(thread) !== "reviewer") return thread;
  const text = reportText(project, thread), conclusion = reviewConclusion(text);
  if (!conclusion) return thread;
  const hash = sha256(text), round = roundOf(thread, keptReports(thread), hash, conclusion.round);
  return recordedAs(thread, round, hash) ? thread : enter(project, thread, hash, round, conclusion) ?? thread;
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

// The report of the round asked for, or the current one. Null when no report at hand is that round's:
// another round's text is never taken for it.
function reportOf(project: Project, thread: ThreadRecord, asked?: number): { round: number; hash: string; conclusion: ReviewConclusion | null } | null {
  const kept = keptReports(thread), text = reportText(project, thread), hash = sha256(text), conclusion = reviewConclusion(text);
  const round = roundOf(thread, kept, hash, conclusion?.round, asked);
  if (text.trim() && (asked === undefined || asked === round)) return { round, hash, conclusion };
  for (const copy of kept.toSorted((a, b) => b.round - a.round)) {
    const conclusion = reviewConclusion(readFileSync(copy.path, "utf8"));
    if ((conclusion?.round ?? copy.round) === asked) return { round: asked, hash: copy.hash, conclusion };
  }
  return null;
}

// tp review record: enters a verdict by hand.
export function recordReview(project: Project, id: string, flags: ReviewFlags): { recorded: boolean } & Pick<Verdict, "round" | "verdict"> {
  const given = flagged(flags);
  return project.lock(() => {
    const thread = load(project, id);
    if (threadRole(thread) !== "reviewer") throw new Error(`${id} is not a reviewer thread`);
    const report = reportOf(project, thread, given.round ?? undefined), round = given.round ?? report?.round, hash = report?.hash ?? sha256("");
    if (!round) throw new Error("there is no report; name the round with --round and its verdict with --verdict");
    const verdict = given.verdict ?? report?.conclusion?.verdict;
    if (!verdict) throw new Error(`no report gives a clear verdict for round ${round}; name it with --verdict PASS|BLOCK`);
    const prior = recordedAs(thread, round, hash);
    if (prior && prior.verdict !== verdict) throw new Error(`round ${round} of this report is already recorded as ${prior.verdict}; correct the report, then record it again`);
    if (prior) return { recorded: false, round, verdict };
    if (!enter(project, thread, hash, round, { score: null, counts: null, head: null, ...report?.conclusion, ...given, verdict, round })) {
      throw new Error("could not write ledger.jsonl; nothing was recorded");
    }
    return { recorded: true, round, verdict };
  });
}
