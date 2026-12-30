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
// What one report's text says, and the round it closes.
interface RoundReport { round: number; hash: string; pr: string | null; conclusion: ReviewConclusion | null }
interface KeptReport extends RoundReport { number: number }

const missing = sha256("");

// The round a report closes: the one it names, the one it was entered as, else `otherwise`.
function read(thread: ThreadRecord, text: string, otherwise: (hash: string) => number): RoundReport {
  const hash = sha256(text), conclusion = reviewConclusion(text);
  const round = conclusion?.round ?? thread.verdicts?.find(({ report }) => report === hash)?.round ?? otherwise(hash);
  return { round, hash, pr: reviewedPrLine(text).url, conclusion };
}

// The report-r<n>.md files beside a report, whether TP or the reviewer wrote them. A corrected report
// is kept under a number of its own, so `number` may be past `round`.
function keptReports(thread: ThreadRecord): KeptReport[] {
  if (!pathExists(thread.thread_dir)?.isDirectory()) return [];
  return readdirSync(thread.thread_dir, { withFileTypes: true }).flatMap((entry) => {
    const number = Number(/^report-r(\d{1,4})\.md$/i.exec(entry.name)?.[1]);
    return number && entry.isFile() ? [{ number, ...read(thread, readFileSync(join(thread.thread_dir, entry.name), "utf8"), () => number) }] : [];
  });
}

// The current report. One that tells no round closes the one after those kept or entered without a
// report, and none before a round already entered; `asked` may say it is a later one.
function currentReport(thread: ThreadRecord, kept: readonly KeptReport[], text: string, asked = 0): RoundReport {
  const entered = (thread.verdicts ?? []).map(({ round, report }) => report === missing ? round + 1 : round);
  return read(thread, text, (hash) => kept.find((copy) => copy.hash === hash)?.round
    ?? Math.max(1, asked, ...entered, ...kept.map(({ round }) => round + 1)));
}

// Copies the report to the next free report-r<n>.md, unless a copy with its content is there.
export function archiveReport(thread: ThreadRecord): void {
  const report = join(thread.thread_dir, "report.md");
  if (threadRole(thread) !== "reviewer" || !pathExists(report)?.isFile()) return;
  const text = readFileSync(report, "utf8"), kept = keptReports(thread), { round, hash } = currentReport(thread, kept, text);
  if (!text.trim() || kept.some((copy) => copy.hash === hash)) return;
  const number = Math.max(round, ...kept.map((copy) => copy.number + 1));
  copyFileSync(report, join(thread.thread_dir, `report-r${number}.md`), constants.COPYFILE_EXCL);
}

const recordedAs = (thread: ThreadRecord, round: number, report: string) =>
  thread.verdicts?.find((entry) => entry.round === round && entry.report === report);

// Marks a verdict as recorded only once the ledger has it. Null when it could not be written.
function enter(project: Project, thread: ThreadRecord, report: Omit<RoundReport, "conclusion">, conclusion: ReviewConclusion): ThreadRecord | null {
  const { round, hash: reportHash } = report, pr = thread.reviews || thread.reviewed_pr?.url || report.pr;
  const written = account(project, "review.verdict", { ...conclusion, thread: thread.id, pr, round, reportHash }, { threadId: thread.id, launchId: thread.launch?.id });
  return written ? save(project, thread, { verdicts: [...thread.verdicts ?? [], { round, report: reportHash, verdict: conclusion.verdict }] }) : null;
}

// Enters the verdict of a finished round once per report. A report without a clear one leaves nothing,
// and one the ledger could not take is tried again the next time.
export function recordVerdict(project: Project, thread: ThreadRecord): ThreadRecord {
  if (threadRole(thread) !== "reviewer") return thread;
  const report = currentReport(thread, keptReports(thread), reportText(project, thread));
  if (!report.conclusion || recordedAs(thread, report.round, report.hash)) return thread;
  return enter(project, thread, report, report.conclusion) ?? thread;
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
function reportOf(project: Project, thread: ThreadRecord, asked?: number): RoundReport | null {
  const kept = keptReports(thread), text = reportText(project, thread), current = currentReport(thread, kept, text, asked);
  if (text.trim() && (asked === undefined || asked === current.round)) return current;
  return kept.toSorted((a, b) => b.number - a.number).find(({ round }) => round === asked) ?? null;
}

// tp review record: enters a verdict by hand.
export function recordReview(project: Project, id: string, flags: ReviewFlags): { recorded: boolean } & Pick<Verdict, "round" | "verdict"> {
  const given = flagged(flags);
  return project.lock(() => {
    const thread = load(project, id);
    if (threadRole(thread) !== "reviewer") throw new Error(`${id} is not a reviewer thread`);
    const report = reportOf(project, thread, given.round ?? undefined), round = given.round ?? report?.round;
    if (!round) throw new Error("there is no report; name the round with --round and its verdict with --verdict");
    const verdict = given.verdict ?? report?.conclusion?.verdict;
    if (!verdict) throw new Error(`no report gives a clear verdict for round ${round}; name it with --verdict PASS|BLOCK`);
    const { hash, pr } = report ?? { hash: missing, pr: null }, prior = recordedAs(thread, round, hash);
    if (prior && prior.verdict !== verdict) throw new Error(`round ${round} of this report is already recorded as ${prior.verdict}; correct the report, then record it again`);
    if (prior) return { recorded: false, round, verdict };
    if (!enter(project, thread, { round, hash, pr }, { score: null, counts: null, head: null, ...report?.conclusion, ...given, verdict, round })) {
      throw new Error("could not write ledger.jsonl; nothing was recorded");
    }
    return { recorded: true, round, verdict };
  });
}
