// Report snapshots and review verdicts (spec 2.2, 3.3 and 3.4). It reads only the report versions
// the activity archive has fully committed: the index entry and the snapshot file must both exist,
// and the snapshot's SHA-256 must equal the entry. Notes, conclusions, excerpts and pins never prove
// a verdict. The parser emits enums, numbers, IDs and hashes only, never report text.
import { lstatSync, readFileSync } from "node:fs";
import { sha256 } from "../lib.ts";
import { reviewedPrLine } from "../pr.ts";
import type { Project } from "../project.ts";
import type { TelemetryEvent } from "../telemetry/codec.ts";
import { list } from "../thread-records.ts";
import type { ThreadRecord } from "../types.ts";
import { OID, finish, identity, prTarget, sameTarget, type PrTarget } from "./pr.ts";

export interface ReportVersion { thread: string; hash: string; at: string | null; text: string }
export type ParseStatus = "not_review" | "parsed" | "insufficient" | "conflict" | "invalid";

export interface ParsedReport {
  verdict: "pass" | "reject" | null;
  score_pct: number | null;
  head_oid: string | null;
  round: number | null;
  round_source: "explicit" | "derived" | null;
  p0: number | null; p1: number | null; p2: number | null; p3: number | null;
  attributed_p1: number | null;
  blocking_p01: number | null;
  rule_ids: string[];
  conflicts: ("verdict" | "score" | "head")[];
}

const HASH = /^[a-f0-9]{64}$/;
const THREAD = /^t-\d{4,12}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const regular = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;

/** Committed report versions of one thread, oldest first, and how many index entries could not be verified. */
export function reportVersions(project: Project, thread: string): { versions: ReportVersion[]; gaps: number } {
  if (!THREAD.test(thread)) return { versions: [], gaps: 1 };
  const index = project.path("activity", `${thread}.json`);
  if (!regular(index)) return { versions: [], gaps: 0 };
  let entries: unknown;
  try { entries = (JSON.parse(readFileSync(index, "utf8")) as { entries?: unknown } | null)?.entries; }
  catch { return { versions: [], gaps: 1 }; }
  if (!Array.isArray(entries)) return { versions: [], gaps: 1 };
  const versions: ReportVersion[] = [], seen = new Set<string>();
  let gaps = 0;
  for (const entry of entries as { id?: unknown; kind?: unknown; at?: unknown }[]) {
    if (entry?.kind !== "report") continue;
    if (typeof entry.id !== "string" || !HASH.test(entry.id)) { gaps++; continue; }
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    const path = project.path("activity", thread, `${entry.id}.md`);
    const bytes = regular(path) ? readFileSync(path) : null;
    if (!bytes || sha256(bytes) !== entry.id) { gaps++; continue; }
    const time = typeof entry.at === "string" ? Date.parse(entry.at) : NaN;
    versions.push({ thread, hash: entry.id, at: Number.isFinite(time) ? new Date(time).toISOString() : null, text: bytes.toString("utf8") });
  }
  versions.sort((first, second) => (first.at ?? "").localeCompare(second.at ?? "") || first.hash.localeCompare(second.hash));
  return { versions, gaps };
}

type Kind = "blocking" | "suggest" | "existing" | "list";
interface Section { kind: Kind; items: number; content: number }
interface Finding { level: number; key: string; kind: Kind | null }

// Headings whose whole subtree belongs to an earlier round, and headings that only list
// findings already resolved. Both are left out of the current verdict block.
const SUPERSEDED = /已[由被]\s*\S{0,8}\s*取代|复审记录|既往轮次|历史轮次|上一?轮(?:复审)?(?:记录|报告|结论)|旧轮/;
const RESOLVED = /核销|处理结果|已修复|修复情况|附录|appendix/i;
const END = /^(?:next|remember|附录|appendix|下一步)/i;
const KINDS: [RegExp, Kind][] = [
  [/既有问题|既有缺陷|存量问题|不计作者/, "existing"],
  [/建议改|不阻塞|非阻塞|可选改|建议修改|优化建议|nit/i, "suggest"],
  [/必须改|必改|阻塞问题|阻塞项|blocking|must/i, "blocking"],
  [/问题清单|分级问题|发现清单|分级意见|findings/i, "list"],
];
const ITEM = /^(?:(?:[-*+]|\d{1,3}[.)])\s+(?:\*\*|__)?|\*\*|__)\s*【?\s*P([0-3])(?:-(\d{1,3}))?(?![0-9A-Za-z])(.*)$/;
const RETOLD = /^[^】\]]{0,12}(?:已修复|已核销|已解决|已处理)|^\s*[】\]]?\s*[·:\-—]?\s*(?:已修复|已核销|已解决|此前)/;
const SCORE = /(?:可靠合并程度|(?:当前)?放行置信度)\s*[:为]?\s*(\d{1,3}(?:\.\d+)?)\s*%/g;
const REJECT = /暂不放行|不予放行|不放行|不通过|未通过|退回|打回(?:修改)?|驳回|Request(?:ed)?\s*Changes|Changes\s+Requested/gi;
const PASS = /(?<=^|[\s:|(（【[,，。;；>#]|结论为|结论是|判定为)(?:放行合并|放行|通过|批准合并|Approved?|LGTM)(?=$|[\s|)）】\],，。;；:(（!！])/gimu;
const ROUND = /(?<![A-Za-z0-9])R([1-9]\d?)(?![0-9])|第([一二三四五六七八九十]|[1-9]\d?)轮|(首)轮/;
const NUMERALS = "一二三四五六七八九十";
const H_LABEL = /(?:^|[^A-Za-z])(?:H|Head)(?:[^A-Za-z]|$)|受审提交|受审版本/i;
const NOT_H = /tree|树|base|基线|祖先|pin|merge|合并|parent|父/i;
const SHA = /(?<![a-f0-9])([a-f0-9]{64}|[a-f0-9]{40})(?![a-f0-9])/;
const H_FIELD = /^(?:[-*]\s+)?(?:H|受审\s*H|Head)\s*[:=]\s*`?([a-f0-9]{40}(?:[a-f0-9]{24})?)`?$/i;
const ZERO = [
  /(?:没有|无|零|不存在)\s*((?:P[0-3]\s*(?:[/、,，或和与及]\s*)?)+)/g,
  /((?:P[0-3]\s*(?:[/、,，或和与及]\s*)?)+)(?:均|都|皆)?\s*(?:为|是|=)\s*0\s*(?:项|个|条)?/g,
];
const ZERO_EACH = /(?<![\d.])0\s*(?:个|项|条)?\s*P([0-3])(?![0-9-])/g;
const RULES = /(?:规则|[Rr]ules?)\s*(?:ID|编号)?\s*[:：]?\s*((?:`?[A-Z][A-Z0-9]{1,15}-\d{1,4}`?\s*(?:[、,，/和与及]\s*)?)+)/g;

const plain = (text: string): string => text.replace(/\*\*|__|`/g, "");

function roundOf(text: string): number | null {
  const match = ROUND.exec(text);
  if (!match) return null;
  if (match[3]) return 1;
  const value = match[1] ?? match[2];
  return NUMERALS.includes(value) ? NUMERALS.indexOf(value) + 1 : Number(value);
}

// Split the report into the preamble and first paragraph that state the verdict, the lead
// paragraphs of the Report section, and the remaining current lines with their finding kind.
function blocks(text: string) {
  const lines = text.normalize("NFKC").replace(/\r\n?/g, "\n").split("\n");
  const heading = (line: string) => /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
  const hasReport = lines.some((line) => /^report$/i.test(heading(line.trim())?.[2] ?? ""));
  const top: string[] = [], lead: string[] = [], body: { line: string; kind: Kind | null; section: Section | null }[] = [];
  const stack: { level: number; kind: Kind | null; section: Section | null }[] = [];
  const sections: Section[] = [];
  let phase = hasReport ? "pre" : "report", fence: string | undefined;
  let topState: "start" | "para" | "closed" = "start", leading = true;
  let excluded: { level: number; until: "lower" | "same" } | null = null;
  for (const raw of lines) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(raw)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      continue;
    }
    const line = raw.trim();
    if (fence || line.startsWith(">") || /^<!--.*-->$/.test(line)) continue;
    const title = heading(line);
    if (phase === "pre") {
      if (title && /^report$/i.test(title[2])) phase = "report";
      else if (line && !/^(?:Reviewed-)?PR:/i.test(line)) top.push(line);
      continue;
    }
    if (phase === "done") break;
    if (/^(?:Reviewed-)?PR:/i.test(line)) continue;
    if (title && title[1].length <= 2 && (hasReport || END.test(title[2]))) { phase = "done"; continue; }
    if (title) {
      const level = title[1].length;
      if (excluded && (excluded.until === "lower" ? level < excluded.level : level <= excluded.level)) excluded = null;
      if (excluded) continue;
      if (SUPERSEDED.test(title[2]) || RESOLVED.test(title[2])) {
        excluded = { level, until: SUPERSEDED.test(title[2]) ? "lower" : "same" };
        topState = topState === "start" ? "start" : "closed";
        leading = false;
        continue;
      }
      leading = false;
      const verdictHeading = topState === "start" && !top.some((entry) => heading(entry));
      if (verdictHeading) top.push(line);
      else topState = "closed";
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      // The verdict heading may name the blocking count ("1 项必须改"); it is not a finding section.
      const kind = verdictHeading ? undefined : KINDS.find(([pattern]) => pattern.test(title[2]))?.[1];
      const parent = stack[stack.length - 1];
      const section = kind ? { kind, items: 0, content: 0 } : parent?.section ?? null;
      if (kind) sections.push(section!);
      stack.push({ level, kind: kind ?? parent?.kind ?? null, section });
      continue;
    }
    if (excluded) continue;
    const table = line.startsWith("|");
    if (!line) { if (topState === "para") topState = "closed"; }
    else if (!table && topState !== "closed") { top.push(line); topState = "para"; }
    else if (table && topState === "para") topState = "closed";
    if (leading && line) lead.push(line);
    if (line) body.push({ line, kind: stack[stack.length - 1]?.kind ?? null, section: stack[stack.length - 1]?.section ?? null });
  }
  return { top, lead, body, sections };
}

function unique<T>(values: T[], conflicts: ParsedReport["conflicts"], field: ParsedReport["conflicts"][number]): T | null {
  const distinct = [...new Set(values)];
  if (distinct.length > 1) conflicts.push(field);
  return distinct.length === 1 ? distinct[0] : null;
}

/** Parse the current verdict block of a graded Chinese review report. Missing facts stay null. */
export function parseReport(text: string): ParsedReport {
  const { top, lead, body, sections } = blocks(text);
  const conflicts: ParsedReport["conflicts"] = [];
  const topText = plain(top.join("\n"));

  const scores = (source: string) => [...source.matchAll(SCORE)].map((match) => Number(match[1]));
  let candidates = scores(topText);
  if (!candidates.length) candidates = scores(plain(body.map(({ line }) => line).join("\n")));
  if (candidates.some((value) => !(value >= 0 && value <= 100))) conflicts.push("score");
  const score = unique(candidates.filter((value) => value >= 0 && value <= 100), conflicts, "score");

  // Reject phrases are consumed first so that "不通过" never reads as a standalone "通过".
  const rejected = topText.search(REJECT) >= 0;
  const passed = topText.replace(REJECT, " ").search(PASS) >= 0;
  if (rejected && passed) conflicts.push("verdict");
  const verdict = rejected === passed ? null : rejected ? "reject" : "pass";

  let round = roundOf(topText), roundSource: ParsedReport["round_source"] = round ? "explicit" : null;
  if (!round && (round = roundOf(plain(lead.join("\n"))))) roundSource = "derived";

  const heads: string[] = [];
  for (const { line } of body) {
    const field = H_FIELD.exec(plain(line));
    if (field) { heads.push(field[1]); continue; }
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1).map((cell) => plain(cell).trim());
    const label = cells[0] ?? "", sha = SHA.exec(cells.slice(1).join(" "))?.[1];
    if (!sha || !H_LABEL.test(label) || NOT_H.test(label)) continue;
    const labelRound = roundOf(label);
    if (labelRound && round && labelRound !== round) continue;
    heads.push(sha);
  }
  const head = unique(heads, conflicts, "head");

  const findings = new Map<string, Finding>();
  for (const { line, kind, section } of body) {
    const item = ITEM.exec(line);
    if (!item) { if (section && !line.startsWith("|")) section.content++; continue; }
    if (section) section.items++;
    const rest = plain(item[3]);
    if (RETOLD.test(rest)) continue;
    const key = item[2] ? `P${item[1]}-${item[2]}` : `P${item[1]}:${rest.replace(/[\s*]/g, "").slice(0, 48)}`;
    if (!findings.has(key)) findings.set(key, { level: Number(item[1]), key, kind });
  }
  const zero = new Set<number>();
  const stated = plain([...top, ...body.map(({ line }) => line)].join("\n"));
  for (const pattern of ZERO) for (const match of stated.matchAll(pattern)) for (const level of match[1].matchAll(/P([0-3])/g)) zero.add(Number(level[1]));
  for (const match of stated.matchAll(ZERO_EACH)) zero.add(Number(match[1]));

  // A finding section with text but no graded item makes the list incomplete. Zero is only
  // reported for a complete list or an explicit statement; "no P0/P1" says nothing of P2/P3.
  const complete = sections.length > 0 && sections.every(({ items, content }) => items > 0 || content === 0);
  const all = [...findings.values()];
  const count = (level: number, keep: (finding: Finding) => boolean = () => true) => all.filter((finding) => finding.level === level && keep(finding)).length;
  const levels = [0, 1, 2, 3].map((level) => count(level) || (complete || zero.has(level) ? 0 : null));
  const attributed = levels[1] === null ? null : count(1, ({ kind }) => kind !== "existing");
  const blockingSections = sections.filter(({ kind }) => kind === "blocking");
  const open = ({ kind }: Finding) => kind !== "existing" && kind !== "suggest";
  const blocking = blockingSections.length && blockingSections.every(({ items, content }) => items > 0 || content === 0)
    ? count(0, ({ kind }) => kind === "blocking") + count(1, ({ kind }) => kind === "blocking")
    : levels[0] === null || levels[1] === null ? null : count(0, open) + count(1, open);

  const rules = new Set<string>();
  for (const match of plain(body.map(({ line }) => line).join("\n")).matchAll(RULES)) {
    for (const id of match[1].matchAll(/[A-Z][A-Z0-9]{1,15}-\d{1,4}/g)) {
      if (!/^(?:P[0-3]|R\d+|SHA|UTF|ISO)-/.test(id[0]) && NAME.test(id[0]) && rules.size < 24) rules.add(id[0]);
    }
  }
  return {
    verdict, score_pct: score, head_oid: head && OID.test(head) ? head : null, round, round_source: roundSource,
    p0: levels[0], p1: levels[1], p2: levels[2], p3: levels[3], attributed_p1: attributed, blocking_p01: blocking,
    rule_ids: [...rules].sort(), conflicts,
  };
}

export interface CaptureContext {
  project: string;
  threads: readonly ThreadRecord[];
  observedAt: string;
  backfilled?: boolean;
}

/**
 * `report.captured` for one committed version and, when the review is bound and has a clear
 * verdict, `review.submitted`. The author is found by target repository and number only.
 */
export function reviewEvents(thread: ThreadRecord, version: ReportVersion, context: CaptureContext): TelemetryEvent[] {
  const who = identity(thread), { text } = version;
  const declaredLine = reviewedPrLine(text), declared = prTarget(declaredLine.url);
  const targets: PrTarget[] = [];
  for (const target of [declared, prTarget(thread.reviews), prTarget(thread.reviewed_pr?.url)]) {
    if (target && !targets.some((known) => sameTarget(known, target))) targets.push(target);
  }
  const parsed = parseReport(text);
  let parse: ParseStatus;
  if (!text.trim() || text.includes("\u0000") || declaredLine.note) parse = "invalid";
  else if (who.role !== "reviewer" && !declared) parse = "not_review";
  else if (targets.length > 1 || parsed.conflicts.includes("verdict")) parse = "conflict";
  else if (who.role !== "reviewer" || !targets.length || !parsed.verdict) parse = "insufficient";
  else parse = parsed.conflicts.length ? "conflict" : "parsed";

  const timed = version.at !== null && version.at <= context.observedAt;
  const common = {
    schema_version: 1, project: context.project, ts: timed ? version.at : null, observed_at: context.observedAt,
    time_quality: timed ? "source" : "unknown", policy_version: null, thread_id: thread.id, launch_id: null,
    role: who.role, role_source: who.role_source, profile: who.profile, provider: who.provider, model: who.model, family: who.family,
    repo: null, issue: null, pr: null, head_oid: null, round: null, task_type: null, duration_ms: null, outcome: "ok",
    source: "activity", backfilled: context.backfilled ?? false, quality: "exact", missing: timed ? [] : ["ts"],
  } as const;
  const events = [finish({ ...common, event: "report.captured", payload: { report_hash: version.hash, parse } } as never)];
  if (parse === "invalid" || parse === "not_review" || !parsed.verdict || targets.length !== 1 || who.role !== "reviewer") return events;

  const [target] = targets;
  const authors = context.threads.filter((record) => record.id !== thread.id && sameTarget(prTarget(record.pr), target));
  const author = authors.length === 1 ? authors[0] : null;
  const authorFamily = author ? identity(author).family : null;
  const crossFamily = authorFamily && who.family ? authorFamily !== who.family : null;
  const counts = [parsed.p0, parsed.p1, parsed.p2, parsed.p3, parsed.attributed_p1, parsed.blocking_p01, parsed.score_pct];
  const missing = [
    ...common.missing,
    ...(["profile", "provider", "model", "family"] as const).filter((field) => who[field] === null),
    ...(parsed.head_oid ? [] : ["head_oid" as const]), ...(parsed.round ? [] : ["round" as const]),
  ];
  const quality = parsed.conflicts.length ? "conflict"
    : !parsed.head_oid || !parsed.round || counts.includes(null) ? "partial" : parsed.round_source === "derived" ? "derived" : "exact";
  events.push(finish({
    ...common, event: "review.submitted", role: "reviewer", outcome: parsed.verdict, repo: target.repo, pr: target.pr,
    head_oid: parsed.head_oid, round: parsed.round, quality, missing,
    payload: {
      report_hash: version.hash, author_thread: author?.id ?? null, author_family: authorFamily, cross_family: crossFamily,
      verdict: parsed.verdict, score_pct: parsed.score_pct, p0: parsed.p0, p1: parsed.p1, p2: parsed.p2, p3: parsed.p3,
      attributed_p1: parsed.attributed_p1, blocking_p01: parsed.blocking_p01, rule_ids: parsed.rule_ids,
      evidence: "parsed", receipt_id: null,
    },
  } as never));
  return events;
}

/** Read-only pass over every thread's committed report versions. */
export function scanReviews(project: Project, observedAt: string, backfilled = false): { events: TelemetryEvent[]; gaps: number } {
  const threads = list(project), events: TelemetryEvent[] = [];
  let gaps = 0;
  for (const thread of threads) {
    const found = reportVersions(project, thread.id);
    gaps += found.gaps;
    for (const version of found.versions) events.push(...reviewEvents(thread, version, { project: project.slug, threads, observedAt, backfilled }));
  }
  return { events: order(events), gaps };
}

const order = <T extends TelemetryEvent>(events: T[]): T[] => [...new Map(events.map((event) => [event.event_id, event])).values()]
  .sort((first, second) => (first.ts ?? "").localeCompare(second.ts ?? "") || first.event_id.localeCompare(second.event_id));

export interface ReviewRound {
  repo: string; pr: number; head_oid: string | null; reviewer: string; round: number | null;
  verdict: "pass" | "reject" | "conflict"; score_pct: number | null; reports: string[];
  author_thread: string | null; cross_family: boolean | null;
}

type Review = TelemetryEvent<"review.submitted">;
const isReview = (event: TelemetryEvent): event is Review => event.event === "review.submitted";

/**
 * Merge review versions by `(repo, pr, H, reviewer, round)`. Versions that only differ in layout
 * or evidence keep the last consistent result; a changed verdict in the same round is a conflict.
 */
export function reviewRounds(events: readonly TelemetryEvent[]): ReviewRound[] {
  const groups = new Map<string, Review[]>();
  for (const event of order(events.filter(isReview))) {
    const key = JSON.stringify([event.repo, event.pr, event.head_oid, event.thread_id, event.round]);
    groups.set(key, [...groups.get(key) ?? [], event]);
  }
  return [...groups.values()].map((versions): ReviewRound => {
    const last = versions[versions.length - 1];
    const same = <T>(pick: (event: Review) => T): T | null => new Set(versions.map(pick)).size === 1 ? pick(last) : null;
    const verdict = same((event) => event.payload.verdict) ?? "conflict";
    return {
      repo: last.repo, pr: last.pr, head_oid: last.head_oid, reviewer: last.thread_id, round: last.round, verdict,
      score_pct: verdict === "conflict" ? null : last.payload.score_pct, reports: versions.map((event) => event.payload.report_hash),
      author_thread: same((event) => event.payload.author_thread), cross_family: same((event) => event.payload.cross_family),
    };
  }).sort((first, second) => first.repo.localeCompare(second.repo) || first.pr - second.pr
    || first.reviewer.localeCompare(second.reviewer) || (first.round ?? 0) - (second.round ?? 0) || String(first.head_oid).localeCompare(String(second.head_oid)));
}

/**
 * The review state of one exact head. Only reviews bound to this H and to a single author count.
 * A pass on an older head never covers a newer one. An unsigned self-reported receipt is only a
 * lead. Any valid block rejects. A cross-family pass needs both families known and different.
 */
export function clearance(events: readonly TelemetryEvent[], target: PrTarget & { head_oid: string | null }) {
  const none = { status: "pending" as const, cross_family_pass: false, rounds: [] as ReviewRound[] };
  if (!target.head_oid || !OID.test(target.head_oid)) return none;
  const rounds = reviewRounds(events.filter((event) => isReview(event) && sameTarget(event, target) && event.head_oid === target.head_oid
    && event.payload.evidence !== "structured" && event.payload.author_thread !== null));
  if (!rounds.length) return none;
  const latest: ReviewRound[] = [];
  let conflict = rounds.some(({ verdict }) => verdict === "conflict");
  for (const reviewer of new Set(rounds.map((round) => round.reviewer))) {
    const own = rounds.filter((round) => round.reviewer === reviewer);
    if (own.length > 1 && own.some(({ round }) => round === null)) conflict = true;
    latest.push(own.reduce((best, round) => (round.round ?? 0) > (best.round ?? 0) ? round : best));
  }
  if (conflict) return { status: "conflict" as const, cross_family_pass: false, rounds };
  const status = latest.some(({ verdict }) => verdict === "reject") ? "reject" as const : "pass" as const;
  return { status, cross_family_pass: status === "pass" && latest.some(({ cross_family }) => cross_family === true), rounds };
}
