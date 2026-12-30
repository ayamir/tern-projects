// What a reviewer's report concludes, read from its text (prompts/REVIEWER.md).
export type ReviewVerdict = "PASS" | "BLOCK";
// Null where the report gives no number for that level.
export type FindingCounts = Readonly<Record<"p0" | "p1" | "p2" | "p3", number | null>>;

// `round` is null when the conclusion does not say which round it closes.
export interface ReviewConclusion {
  readonly verdict: ReviewVerdict;
  readonly round: number | null;
  readonly score: number | null;
  readonly counts: FindingCounts | null;
  readonly head: string | null;
}

export function normalizeVerdict(word: string | undefined): ReviewVerdict | null {
  const name = word?.toUpperCase();
  return name === "BLOCK" ? "BLOCK" : name === "PASS" || name === "APPROVE" ? "PASS" : null;
}

const digits = "零一二三四五六七八九十";
const amount = (text: string): number => text === "两" ? 2 : digits.includes(text) ? digits.indexOf(text) : Number(text);

// `P0:0, P1:2(-12)`, `P0 0 项，P1 两项各扣 7 分` and `P0、P1、P2 均为 0 项`; the first number given for a level counts.
function countsIn(text: string): FindingCounts | null {
  const counts: Record<string, number> = {};
  for (const [, levels, found] of text.matchAll(/((?:P[0-3]\s*[、，,/]\s*)*P[0-3])\s*(?:[:：=]|均为|均|各为|各|共)?\s*(\d+|[零一二两三四五六七八九十])/g)) {
    for (const [level] of levels.matchAll(/P[0-3]/g)) counts[level] ??= amount(found);
  }
  const { P0 = null, P1 = null, P2 = null, P3 = null } = counts;
  return Object.keys(counts).length ? { p0: P0, p1: P1, p2: P2, p3: P3 } : null;
}

// The conclusion stands near the top, as the line's own subject: `PASS`, `**BLOCK（R1，87%）**`,
// `结论：APPROVE（R2）`, `R3 独立复审 PASS`. Prose that only mentions a verdict, one withheld, or a
// line offering both, is no conclusion. Neither is `R1 BLOCK 已关闭`, which speaks of an earlier one.
function verdictOf(line: string): { verdict: ReviewVerdict; clause: string } | null {
  const [, before, word, after] = /^(.*?)\b(PASS|APPROVE|BLOCK)\b(.*)$/.exec(line) ?? [];
  if (word === undefined || !(before === "" || /结论|判定|裁决|复审|复核|终审|R\d/.test(before))) return null;
  if (/[。；;！!？?]|未|没有|无法|不|待|若|如果|上轮|的\s*$/.test(before) || /^\s*(?:项|问题|已|的|→|->)/.test(after)) return null;
  const verdict = normalizeVerdict(word)!;
  const alternative = /^\s*(?:[/|｜、]|或者?|or)\s*(PASS|APPROVE|BLOCK)\b/i.exec(after)?.[1];
  if (alternative && normalizeVerdict(alternative) !== verdict) return null;
  return { verdict, clause: line.split("。", 1)[0] };
}

export function reviewConclusion(report: string): ReviewConclusion | null {
  const lines = report.replace(/^\s*(`{3,}|~{3,})[\s\S]*?^\s*\1.*$/gm, "").split("\n").map((line) => line.replace(/[*`]/g, "").replace(/^[\s#>-]+/, "").trim())
    .filter((line) => line && !line.startsWith("|") && !/^(?:Reviewed-)?PR:/.test(line)).slice(0, 8);
  const at = lines.findIndex((line) => verdictOf(line));
  if (at < 0) return null;
  const { verdict, clause } = verdictOf(lines[at])!;
  // A bare verdict on its own line is followed by the one that carries the figures.
  const scored = (line: string) => /评分|P0/.test(line);
  const figures = scored(lines[at]) ? undefined : lines.slice(at + 1).find(scored);
  const clauses = [clause, figures?.split("。", 1)[0] ?? ""], text = [lines[at], figures ?? ""].join("\n");
  // `R1 的问题已修复` speaks of an earlier round.
  const round = clauses.map((part) => /\bR(\d{1,2})(?!\d|\s*(?:的|\]|问题|阻塞|遗留|唯一))|第\s*(\d{1,2})\s*轮/.exec(part)).find(Boolean);
  const score = /(?<![\d.])(\d{1,3}(?:\.\d+)?)\s*(?:%|\/\s*100\b)/.exec(clauses.join("\n")) ?? /评分[^\d。]{0,4}(\d{1,3}(?:\.\d+)?)/.exec(text);
  const head = /(?:(?<!(?:基线|目标|主干|main|旧|原)[^\n，。；]{0,12})\bHEAD|(?:冻结|受审)(?:提交|头))[\s:：|*为是]{0,8}`([0-9a-f]{40})`/i.exec(report);
  return {
    verdict, round: Number(round?.[1] ?? round?.[2]) || null, score: score && Number(score[1]) <= 100 ? Number(score[1]) : null,
    counts: countsIn(text), head: head?.[1] ?? null,
  };
}
