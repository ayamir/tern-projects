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

// What may stand before the verdict in the line that gives it: the round, the kind of review and a
// word for "conclusion", as in `结论：`, `R3 独立复审`, `复审结论` or `R2 结论为`. Anything else, such as
// `R1 复审进度：CI` or `上一轮结论：`, makes the line about something other than this report's verdict.
const words = String.raw`R\d{1,2}|[首一二三四五]轮|当前|本轮|最终|独立|跨家族|增量|变基|收尾|技术|复审|复核|终审|终核|审查|放行|通过|结论|判定|裁决|可靠合并程度|\d{1,3}%|[为是]|[\s:：·｜()（）]`;
const subject = new RegExp(`^(?:${words})*$`);
// What may follow it, so that `BLOCK 已关闭`, `PASS 的条件` and `BLOCK → PASS` are not taken for one.
const closed = /^\s*(?:$|[，,。.｜|·、/—]|[（(](?!\s*(?:已|待|暂))|\s(?:结论\s*[:：]|R\d{1,2}\s*独立复审))/;
const withheld = /进度|进行中|待定|暂定|草稿|未(?:能)?(?:给出|得出|形成|作出|完成)/;

// The next verdict in the same line with no more than such words and punctuation before it, as in
// `PASS / BLOCK` and `BLOCK（R1），本轮 PASS`; and each round given one, as in `R2：BLOCK` and `BLOCK（80%，R2）`.
const further = new RegExp(String.raw`^((?:\s*[（(][^（()）]*[）)])?(?:${words}|评分|[第，,、；;/|→>+—-])*)\b(PASS|APPROVE|BLOCK)\b`);
const paired = new RegExp(String.raw`\bR(\d{1,2})(?!\d)(?:${words}|评分|[，,])*?\b(?:PASS|APPROVE|BLOCK)\b|\b(?:PASS|APPROVE|BLOCK)\s*[（(][^（()）]*?\bR(\d{1,2})(?!\d)`, "g");

function verdictOf(line: string): ReviewVerdict | null {
  const [, before, word, after] = /^(.*?)\b(PASS|APPROVE|BLOCK)\b(.*)$/.exec(line) ?? [];
  return word === undefined || !subject.test(before) || !closed.test(after) || withheld.test(line.split("。", 1)[0]) ? null : normalizeVerdict(word);
}

// The latest round a line gives a verdict besides the `round` and `verdict` it opens with. Undefined when
// it gives none: a comparison with an earlier round, as in `PASS（R2，较 R1 BLOCK 提升）`, takes nothing away.
function rival(line: string, verdict: ReviewVerdict, round: number | null): number | null | undefined {
  const rounds = [...line.matchAll(paired)].filter((match) => match[2] || closed.test(line.slice(match.index + match[0].length)))
    .map((match) => Number(match[1] ?? match[2]));
  const latest = Math.max(0, round ?? 0, ...rounds) || null;
  if (latest !== round) return latest;
  const after = line.replace(/^.*?\b(?:PASS|APPROVE|BLOCK)\b/, ""), next = further.exec(after);
  const stated = next && (/[/|｜、]\s*$/.test(next[1]) || closed.test(after.slice(next[0].length)));
  return stated && normalizeVerdict(next[2]) !== verdict ? latest : undefined;
}

function conclusionAt(lines: readonly string[], at: number, verdict: ReviewVerdict): Omit<ReviewConclusion, "head"> {
  // A bare verdict on its own line is followed by the one that carries the figures.
  const scored = (line: string) => /评分|P0/.test(line);
  const figures = scored(lines[at]) ? undefined : lines.slice(at + 1).find((line) => scored(line) && (verdictOf(line) ?? verdict) === verdict);
  const text = [lines[at], figures ?? ""], clauses = text.map((line) => line.split("。", 1)[0]);
  // `R1 的问题已修复` speaks of an earlier round.
  const round = clauses.map((part) => /\bR(\d{1,2})(?!\d|\s*(?:的|\]|问题|阻塞|遗留|唯一))/.exec(part)).find(Boolean);
  const score = /(?<![\d.])(\d{1,3}(?:\.\d+)?)\s*(?:%|\/\s*100\b)/.exec(clauses.join("\n")) ?? /评分[^\d。]{0,4}(\d{1,3}(?:\.\d+)?)/.exec(text.join("\n"));
  return {
    verdict, round: Number(round?.[1]) || null, score: score && Number(score[1]) <= 100 ? Number(score[1]) : null,
    counts: countsIn(text.join("\n")),
  };
}

// The commit reviewed: the first one given as such, unless its line speaks of another round.
function headOf(text: string, round: number | null): string | null {
  const heads = text.matchAll(/(?:(?<!(?:基线|目标|主干|main|旧|原|上一?轮)[^\n，。；]{0,12})\bHEAD|(?:冻结|受审)(?:提交|头))[\s:：|*为是]{0,8}`([0-9a-f]{40})`/gi);
  for (const { index, 1: head } of heads) {
    const named = [...text.slice(text.lastIndexOf("\n", index) + 1, index).matchAll(/\bR(\d{1,2})(?!\d)/g)].map((match) => Number(match[1]));
    if (!round || !named.length || named.includes(round)) return head;
  }
  return null;
}

// The conclusion stands near the top on a line of its own: `PASS`, `**BLOCK（R1，87%）**`, `结论：APPROVE（R2）`.
// Quotations and code are not the reviewer's own words, and a table gives no conclusion. A report that
// also repeats earlier rounds closes its latest one, and one whose verdicts still disagree gives none.
export function reviewConclusion(report: string): ReviewConclusion | null {
  const own = report.replace(/第\s*(\d{1,2})\s*轮/g, "R$1").replace(/^\s*(`{3,}|~{3,})[\s\S]*?^\s*\1.*$/gm, "").split("\n").filter((line) => !/^\s*>/.test(line));
  const lines = own.filter((line) => !/^\s*\|/.test(line))
    .map((line) => line.replace(/[*`]/g, "").replace(/^[\s#-]+/, "").trim()).filter((line) => line && !/^(?:Reviewed-)?PR:/.test(line)).slice(0, 8);
  const found = lines.flatMap((line, at) => {
    const verdict = verdictOf(line);
    if (!verdict) return [];
    const conclusion = conclusionAt(lines, at, verdict), other = rival(line, verdict, conclusion.round);
    return [other === undefined ? conclusion : { ...conclusion, round: other, verdict: null }];
  });
  const latest = Math.max(0, ...found.map(({ round }) => round ?? 0)) || null;
  const current = found.filter(({ round }) => round === null || round === latest), closing = current.find(({ round }) => round === latest);
  if (!closing?.verdict || current.some(({ verdict }) => verdict !== closing.verdict)) return null;
  return { ...closing, verdict: closing.verdict, head: headOf(own.join("\n"), latest) };
}
