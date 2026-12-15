// Report snapshots and review verdicts (spec 2.2, 3.3 and 3.4). It reads only the report versions
// the activity archive has fully committed: the archive directory, the index and the snapshot must
// be real files of the expected type, and the snapshot's SHA-256 must equal the entry. Notes,
// conclusions, excerpts and pins never prove a verdict. Events carry enums, numbers, IDs and hashes
// only, never report text.
import { closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { sha256 } from "../lib.ts";
import { reviewedPrLine } from "../pr.ts";
import type { Project } from "../project.ts";
import { isUtc, validateEvent, type TelemetryEvent } from "../telemetry/codec.ts";
import { load } from "../thread-records.ts";
import type { ThreadRecord } from "../types.ts";
import { OID, familyOf, finish, identity, prTarget, route, sameTarget, type Family, type PrTarget, type ThreadIdentity } from "./pr.ts";

export interface ReportVersion { thread: string; hash: string; at: string | null; text: string }
export type ParseStatus = "not_review" | "parsed" | "insufficient" | "conflict" | "invalid";

export interface ParsedReport {
  verdict: "pass" | "reject" | null;
  revoked: boolean;
  score_pct: number | null;
  head_oid: string | null;
  round: number | null;
  round_source: "explicit" | "derived" | null;
  p0: number | null; p1: number | null; p2: number | null; p3: number | null;
  attributed_p1: number | null;
  blocking_p01: number | null;
  rule_ids: string[];
  conflicts: ("verdict" | "score" | "head" | "round" | "blocking")[];
}

const HASH = /^[a-f0-9]{64}$/;
const THREAD = /^t-\d{4,12}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const kindOf = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const regular = (path: string): boolean => kindOf(path)?.isFile() === true;

// A directory that is neither a link nor reached through one (as thread-records.ts assertDirectory).
function realDirectory(path: string): boolean {
  try { return kindOf(path)?.isDirectory() === true && realpathSync(path) === join(realpathSync(dirname(path)), basename(path)); }
  catch { return false; }
}

/**
 * Committed report versions of one thread, oldest first. An abnormal archive directory, index or
 * snapshot (a link, a wrong type, unreadable or a hash mismatch) is a gap. Each entry fails alone.
 */
export function reportVersions(project: Project, thread: string): { versions: ReportVersion[]; gaps: number } {
  const versions: ReportVersion[] = [];
  if (!THREAD.test(thread)) return { versions, gaps: 1 };
  let gaps = 0;
  try {
    const root = project.path("activity");
    if (!kindOf(root)) return { versions, gaps };
    if (!realDirectory(root)) return { versions, gaps: 1 };
    const index = join(root, `${thread}.json`), stat = kindOf(index);
    if (!stat) return { versions, gaps };
    if (!stat.isFile()) return { versions, gaps: 1 };
    const entries = (JSON.parse(readFileSync(index, "utf8")) as { entries?: unknown } | null)?.entries;
    if (!Array.isArray(entries)) return { versions, gaps: 1 };
    const folder = join(root, thread), folderOk = realDirectory(folder), seen = new Set<string>();
    for (const entry of entries as { id?: unknown; kind?: unknown; at?: unknown }[]) {
      try {
        if (entry?.kind !== "report") continue;
        if (typeof entry.id !== "string" || !HASH.test(entry.id)) { gaps++; continue; }
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
        const path = join(folder, `${entry.id}.md`);
        const bytes = folderOk && regular(path) ? readFileSync(path) : null;
        if (!bytes || sha256(bytes) !== entry.id) { gaps++; continue; }
        const time = typeof entry.at === "string" ? Date.parse(entry.at) : NaN;
        versions.push({ thread, hash: entry.id, at: Number.isFinite(time) ? new Date(time).toISOString() : null, text: bytes.toString("utf8") });
      } catch { gaps++; }
    }
  } catch { return { versions: [], gaps: gaps + 1 }; }
  versions.sort((first, second) => (first.at ?? "").localeCompare(second.at ?? "") || first.hash.localeCompare(second.hash));
  return { versions, gaps };
}

// ---- Which model produced a report or a head ---------------------------------------------------

/** The model bound to one side of a review. `config` is the configured fallback and is marked derived. */
export interface Binding { provider: ThreadIdentity["provider"]; model: string | null; family: Family | null; source: "runtime" | "config" | null }
export type ModelBinder = (thread: ThreadRecord, at: string | null, side: "author" | "reviewer") => Binding;
export interface LaunchModel { start: string | null; provider: ThreadIdentity["provider"]; model: string | null; family: Family | null; verified: boolean }

function firstLine(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(64 * 1024), length = readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.toString("utf8", 0, length);
    return text.slice(0, text.indexOf("\n") >>> 0);
  } finally { closeSync(fd); }
}

/**
 * Launch records per thread. The model the runner reported (`runtime.json` session_config) is
 * verified; the launch configuration is only derived. A start time is known only when the
 * transcript still begins at sequence 1. Unreadable records give no evidence.
 */
export function launchModels(project: Project): Map<string, LaunchModel[]> {
  const result = new Map<string, LaunchModel[]>(), runs = project.path(".state", "runs");
  if (!realDirectory(runs)) return result;
  for (const id of readdirSync(runs).sort()) {
    try {
      const dir = join(runs, id);
      if (!kindOf(dir)?.isDirectory() || !regular(join(dir, "launch.json"))) continue;
      const launch = JSON.parse(readFileSync(join(dir, "launch.json"), "utf8")) as { binding?: { thread?: unknown }; profile?: unknown; model?: unknown };
      const thread = launch?.binding?.thread;
      if (typeof thread !== "string" || !THREAD.test(thread)) continue;
      const runtime = regular(join(dir, "runtime.json"))
        ? (JSON.parse(readFileSync(join(dir, "runtime.json"), "utf8")) as { session_config?: { model?: unknown } } | null)?.session_config?.model : undefined;
      const verified = typeof runtime === "string";
      const { provider, model } = route(launch.profile, verified ? runtime : launch.model);
      let start: string | null = null;
      if (regular(join(dir, "events.jsonl"))) {
        try {
          const first = JSON.parse(firstLine(join(dir, "events.jsonl"))) as { seq?: unknown; at?: unknown };
          if (first?.seq === 1 && isUtc(first.at)) start = first.at;
        } catch { /* no verifiable start */ }
      }
      result.set(thread, [...result.get(thread) ?? [], { start, provider, model, family: familyOf(provider, model), verified: verified && model !== null }]);
    } catch { /* an unreadable launch gives no evidence */ }
  }
  return result;
}

/**
 * Bind the reviewer to the launch active when the report version was captured, and the author to
 * the launch that produced H. Without a time window for H, the author's family is known only when
 * every launch agrees. With no launch record, the thread's configuration is the derived fallback.
 */
export function launchBinder(launches: ReadonlyMap<string, readonly LaunchModel[]>): ModelBinder {
  const unknown: Binding = { provider: null, model: null, family: null, source: null };
  return (thread, at, side) => {
    const own = launches.get(thread.id) ?? [];
    if (!own.length) {
      const who = identity(thread);
      return who.family ? { provider: who.provider, model: who.model, family: who.family, source: "config" } : { ...unknown, provider: who.provider, model: who.model };
    }
    if (side === "reviewer" && at && own.every(({ start }) => start)) {
      const active = own.filter(({ start }) => start! <= at).sort((first, second) => first.start!.localeCompare(second.start!)).at(-1);
      if (active) return active.family ? { provider: active.provider, model: active.model, family: active.family, source: active.verified ? "runtime" : "config" } : unknown;
    }
    const same = <T>(pick: (launch: LaunchModel) => T) => new Set(own.map(pick)).size === 1;
    if (!same(({ family }) => family) || !own[0].family) return unknown;
    return {
      provider: same(({ provider }) => provider) ? own[0].provider : null, model: same(({ model }) => model) ? own[0].model : null,
      family: own[0].family, source: own.every(({ verified }) => verified) ? "runtime" : "config",
    };
  };
}

// ---- Parsing the current verdict block ---------------------------------------------------------

type Kind = "blocking" | "suggest" | "existing" | "list";
interface Section { kind: Kind; items: number; content: number; round: number | null }
interface Entry { text: string; table: boolean; kind: Kind | null; section: Section | null; round: number | null; item: RegExpExecArray | null }
interface Finding { level: number; key: string; kind: Kind | null }

// Headings whose subtree belongs to an earlier round, and headings that only list findings
// already resolved. Both are left out of the current verdict block.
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
const HEADING_ITEM = /^【?\s*P([0-3])(?:-(\d{1,3}))?(?![0-9A-Za-z])(.*)$/;
const RETOLD = /^[^】\]]{0,12}(?:已修复|已核销|已解决|已处理)|^\s*[】\]]?\s*[·:\-—]?\s*(?:已修复|已核销|已解决|此前)/;
const SCORE = /(?:可靠合并程度|(?:当前)?放行置信度)\s*[:为]?\s*(\d{1,3}(?:\.\d+)?)\s*%/g;
const REJECT = /暂不放行|不予放行|不放行|不通过|未通过|退回|打回(?:修改)?|驳回|(?<![无不毋免])需(?:要)?(?:修改|返修)|不予合并|暂缓合并|Request(?:ed)?\s*Changes|Changes\s+Requested/gi;
const PASS = /(?<=^|[\s:|(（【[,，。;；>#]|结论为|结论是|判定为)(?:放行合并|放行|通过|批准合并|Approved?|LGTM)(?=$|[\s|)）】\],，。;；:(（!！])/gimu;
// Clauses about earlier rounds, test results or a withdrawal never carry the current verdict.
const HISTORY = /此前|之前|先前|以前|上一?轮|上次|前一轮|前轮|曾|原先|原来|旧版|历史|已由|取代/;
const TESTING = /单测|单元测试|测试|用例|门禁|\bCI\b|检查|构建|复测|回归|lint|typecheck|编译/i;
const REVOKE = /撤销|撤回|收回|作废/;
const REVIEW_WORD = /复审|评审|审查|review/i;
const ROUND = /(?<![A-Za-z0-9])R([1-9]\d?)(?![0-9])|第([一二三四五六七八九十]|[1-9]\d?)轮|(首)轮/;
const SUBMITTED = /(?:已|已经)(?:提交|发布|发出)了?\s*(?:第(?:[一二三四五六七八九十]|[1-9]\d?)轮|首轮|R[1-9]\d?)|(?:第(?:[一二三四五六七八九十]|[1-9]\d?)轮|首轮|R[1-9]\d?)[^,，]{0,10}(?:已|已经)(?:提交|发布)/;
const NUMERALS = "一二三四五六七八九十";
const H_LABEL = /(?:^|[^A-Za-z])(?:H|Head)(?:[^A-Za-z]|$)|受审提交|受审版本/i;
const NOT_H = /tree|树|base|基线|祖先|pin|merge|合并|parent|父/i;
const SHAS = /(?<![a-f0-9])(?:[a-f0-9]{64}|[a-f0-9]{40})(?![a-f0-9])/g;
const H_FIELD = /^(?:[-*]\s+)?(?:H|受审\s*H|Head)\s*[:=]\s*`?([a-f0-9]{40}(?:[a-f0-9]{24})?)`?$/i;
const ZERO = [
  /(?:没有|无|零|不存在)\s*((?:P[0-3]\s*(?:[/、,，或和与及]\s*)?)+)/g,
  /((?:P[0-3]\s*(?:[/、,，或和与及]\s*)?)+)(?:均|都|皆)?\s*(?:为|是|=)\s*0\s*(?:项|个|条)?/g,
];
const ZERO_EACH = /(?<![\d.])0\s*(?:个|项|条)?\s*P([0-3])(?![0-9-])/g;
const RULES = /(?:规则|[Rr]ules?)\s*(?:ID|编号)?\s*[:：]?\s*((?:`?[A-Z][A-Z0-9]{1,15}-\d{1,4}`?\s*(?:[、,，/和与及]\s*)?)+)/g;

const plain = (text: string): string => text.replace(/\*\*|__|`/g, "");
const clauses = (lines: readonly string[]): string[] => plain(lines.join("\n")).split(/[。；;!！?？\n,，]+/).map((clause) => clause.trim()).filter(Boolean);

function roundOf(text: string): number | null {
  const match = ROUND.exec(text);
  if (!match) return null;
  if (match[3]) return 1;
  const value = match[1] ?? match[2];
  return NUMERALS.includes(value) ? NUMERALS.indexOf(value) + 1 : Number(value);
}

function tokens(clause: string): { reject: boolean; pass: boolean; revoke: boolean } {
  const revoke = REVOKE.test(clause) && /放行|通过|批准|结论|approve/i.test(clause);
  if (revoke || HISTORY.test(clause) || TESTING.test(clause)) return { reject: false, pass: false, revoke };
  return { reject: clause.search(REJECT) >= 0, pass: clause.replace(REJECT, " ").search(PASS) >= 0, revoke };
}

// Split the report by Markdown structure: the preamble and first paragraph that state the verdict,
// the lead paragraphs, and the remaining current lines with their finding kind and round. Fences,
// indented code, quotes, superseded rounds and resolved lists are dropped here.
function blocks(text: string) {
  const lines = text.normalize("NFKC").replace(/\r\n?/g, "\n").split("\n");
  const heading = (line: string) => /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
  const hasReport = lines.some((line) => /^report$/i.test(heading(line.trim())?.[2] ?? ""));
  const pre: string[] = [], top: string[] = [], lead: string[] = [], body: Entry[] = [], sections: Section[] = [];
  const stack: { level: number; kind: Kind | null; section: Section | null; round: number | null }[] = [];
  let verdictHeading: string | null = null, phase = hasReport ? "pre" : "report", fence: string | undefined;
  let topState: "start" | "para" | "closed" = "start", leading = true, blank = true, code = false, list = false;
  let excluded: { level: number; until: "lower" | "same"; round: number | null } | null = null;
  for (const raw of lines) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(raw)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      continue;
    }
    if (fence) continue;
    if (!raw.trim()) { blank = true; if (topState === "para") topState = "closed"; continue; }
    // Indented code starts after a blank line outside a list and continues while indented.
    const indented = /^(?: {4,}|\t)/.test(raw);
    if (indented && !list && (blank || code)) { code = true; blank = false; continue; }
    code = blank = false;
    const line = raw.trim();
    if (/^(?:[-*+]|\d{1,3}[.)])\s/.test(line)) list = true;
    else if (!indented) list = false;
    if (line.startsWith(">") || /^<!--.*-->$/.test(line)) continue;
    const title = heading(line);
    if (phase === "pre") {
      if (title && /^report$/i.test(title[2])) phase = "report";
      else if (!/^(?:Reviewed-)?PR:/i.test(line)) pre.push(line);
      continue;
    }
    if (phase === "done") break;
    if (/^(?:Reviewed-)?PR:/i.test(line)) continue;
    if (title && title[1].length <= 2 && (hasReport || END.test(title[2]))) { phase = "done"; continue; }
    if (title) {
      const level = title[1].length, name = plain(title[2]), round = roundOf(name);
      if (excluded && (level < excluded.level || (level === excluded.level && (excluded.until === "same"
          || (round !== null && round !== excluded.round))))) excluded = null;
      if (excluded) continue;
      leading = false;
      if (SUPERSEDED.test(name) || RESOLVED.test(name)) {
        excluded = { level, until: SUPERSEDED.test(name) ? "lower" : "same", round };
        if (topState === "para") topState = "closed";
        continue;
      }
      const isVerdict = topState === "start" && verdictHeading === null;
      if (isVerdict) verdictHeading = line;
      else topState = "closed";
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      const parent = stack[stack.length - 1];
      const scope = round ?? parent?.round ?? null;
      const item = isVerdict ? null : HEADING_ITEM.exec(name);
      if (item) body.push({ text: name, table: false, kind: parent?.kind ?? null, section: parent?.section ?? null, round: scope, item });
      // The verdict heading may name the blocking count ("1 项必须改"); it is not a finding section.
      const kind = isVerdict || item ? undefined : KINDS.find(([pattern]) => pattern.test(name))?.[1];
      const section = kind ? { kind, items: 0, content: 0, round: scope } : parent?.section ?? null;
      if (kind) sections.push(section!);
      stack.push({ level, kind: kind ?? parent?.kind ?? null, section, round: scope });
      continue;
    }
    if (excluded) continue;
    const table = line.startsWith("|");
    if (!table && topState !== "closed") { top.push(line); topState = "para"; }
    else if (table && topState === "para") topState = "closed";
    if (leading && !table) lead.push(line);
    const parent = stack[stack.length - 1];
    body.push({ text: line, table, kind: parent?.kind ?? null, section: parent?.section ?? null, round: parent?.round ?? null, item: table ? null : ITEM.exec(line) });
  }
  return { pre, verdictHeading, top, lead, body, sections };
}

function unique<T>(values: T[], conflicts: ParsedReport["conflicts"], field: ParsedReport["conflicts"][number]): T | null {
  const distinct = [...new Set(values)];
  if (distinct.length > 1) conflicts.push(field);
  return distinct.length === 1 ? distinct[0] : null;
}

/** Parse the current verdict block of a graded Chinese review report. Missing facts stay null. */
export function parseReport(text: string): ParsedReport {
  const { pre, verdictHeading, top, lead, body, sections } = blocks(text);
  const conflicts: ParsedReport["conflicts"] = [];

  // The verdict and its round come only from current declarations: the preamble, the verdict
  // heading and the first paragraph, clause by clause.
  const declared = clauses([...pre, ...(verdictHeading ? [verdictHeading] : []), ...top]);
  let rejected = false, passed = false, revoked = false;
  const rounds: number[] = [];
  for (const clause of declared) {
    const found = tokens(clause);
    rejected ||= found.reject;
    passed ||= found.pass;
    revoked ||= found.revoke;
    const round = roundOf(clause);
    if (round && (found.reject || found.pass || found.revoke)) rounds.push(round);
  }
  if (verdictHeading && REVIEW_WORD.test(verdictHeading) && roundOf(plain(verdictHeading))) rounds.push(roundOf(plain(verdictHeading))!);
  if (rejected && passed) conflicts.push("verdict");
  const verdict = rejected === passed ? null : rejected ? "reject" : "pass";
  let round = unique(rounds, conflicts, "round"), roundSource: ParsedReport["round_source"] = round ? "explicit" : null;
  // A lead paragraph can name the round only as a submitted review, as in "已提交第一轮分级复审".
  if (!round && !conflicts.includes("round")) {
    const submitted = clauses(lead).filter((clause) => !HISTORY.test(clause) && SUBMITTED.test(clause)).map(roundOf);
    if ((round = unique(submitted.filter((value): value is number => value !== null), conflicts, "round"))) roundSource = "derived";
  }

  // Sections of another round, or of any round when the current one is unknown, are out of scope.
  const inScope = (value: number | null) => value === null || value === round;
  const scoped = body.filter((entry) => inScope(entry.round));
  const current = [...declared, ...clauses(scoped.filter(({ table }) => !table).map(({ text }) => text))].filter((clause) => !HISTORY.test(clause));

  const scores = current.flatMap((clause) => [...clause.matchAll(SCORE)].map((match) => Number(match[1])));
  if (scores.some((value) => !(value >= 0 && value <= 100))) conflicts.push("score");
  const score = unique(scores.filter((value) => value >= 0 && value <= 100), conflicts, "score");

  const heads: string[] = [];
  for (const entry of scoped) {
    const field = H_FIELD.exec(plain(entry.text));
    if (field) { heads.push(field[1]); continue; }
    if (!entry.table) continue;
    const cells = entry.text.split("|").slice(1, -1).map((cell) => plain(cell).trim());
    const label = cells[0] ?? "";
    if (!H_LABEL.test(label) || NOT_H.test(label)) continue;
    const rowRound = roundOf(label) ?? entry.round;
    if (rowRound !== null && rowRound !== round) continue;
    const shas = [...new Set(cells.slice(1).join(" ").match(SHAS) ?? [])];
    if (shas.length > 1) conflicts.push("head");
    else if (shas.length) heads.push(shas[0]);
  }
  const head = conflicts.includes("head") ? null : unique(heads, conflicts, "head");

  const findings = new Map<string, Finding>();
  for (const { table, kind, section, item } of scoped) {
    if (!item) { if (section && !table) section.content++; continue; }
    if (section) section.items++;
    const rest = plain(item[3]);
    if (RETOLD.test(rest)) continue;
    const key = item[2] ? `P${item[1]}-${item[2]}` : `P${item[1]}:${rest.replace(/[\s*]/g, "").slice(0, 48)}`;
    if (!findings.has(key)) findings.set(key, { level: Number(item[1]), key, kind });
  }
  const zero = new Set<number>();
  const stated = current.join("\n");
  for (const pattern of ZERO) for (const match of stated.matchAll(pattern)) for (const level of match[1].matchAll(/P([0-3])/g)) zero.add(Number(level[1]));
  for (const match of stated.matchAll(ZERO_EACH)) zero.add(Number(match[1]));

  // The list is complete only with a graded list, or with both a blocking and a suggestion
  // section, and when no finding section holds ungraded text. Otherwise an absent level stays
  // null unless the report states zero; "no P0/P1" says nothing of P2/P3.
  const own = sections.filter(({ round: value }) => inScope(value));
  const filled = ({ items, content }: Section) => items > 0 || content === 0;
  const has = (kind: Kind) => own.some((section) => section.kind === kind);
  const complete = (has("list") || (has("blocking") && has("suggest"))) && own.every(filled);
  const all = [...findings.values()];
  const count = (level: number, keep: (finding: Finding) => boolean = () => true) => all.filter((finding) => finding.level === level && keep(finding)).length;
  const levels = [0, 1, 2, 3].map((level) => count(level) || (complete || zero.has(level) ? 0 : null));
  const attributed = levels[1] === null ? null : count(1, ({ kind }) => kind !== "existing");
  const blockingSections = own.filter(({ kind }) => kind === "blocking");
  const open = ({ kind }: Finding) => kind !== "existing" && kind !== "suggest";
  const blocking = blockingSections.length && blockingSections.every(filled)
    ? count(0, ({ kind }) => kind === "blocking") + count(1, ({ kind }) => kind === "blocking")
    : levels[0] === null || levels[1] === null ? (count(0, open) + count(1, open) || null) : count(0, open) + count(1, open);
  if (verdict === "pass" && blocking) conflicts.push("blocking");

  const rules = new Set<string>();
  for (const match of plain(scoped.map(({ text: line }) => line).join("\n")).matchAll(RULES)) {
    for (const id of match[1].matchAll(/[A-Z][A-Z0-9]{1,15}-\d{1,4}/g)) {
      if (!/^(?:P[0-3]|R\d+|SHA|UTF|ISO)-/.test(id[0]) && NAME.test(id[0]) && rules.size < 24) rules.add(id[0]);
    }
  }
  return {
    verdict, revoked, score_pct: score, head_oid: head && OID.test(head) ? head : null, round, round_source: roundSource,
    p0: levels[0], p1: levels[1], p2: levels[2], p3: levels[3], attributed_p1: attributed, blocking_p01: blocking,
    rule_ids: [...rules].sort(), conflicts,
  };
}

// ---- Events -----------------------------------------------------------------------------------

export interface CaptureContext {
  project: string;
  threads: readonly ThreadRecord[];
  observedAt: string;
  backfilled?: boolean;
  /** Binds each side to its launch; defaults to the configured fallback. */
  models?: ModelBinder;
}

const configured = launchBinder(new Map());

/**
 * `report.captured` for one committed version and, when the review is bound and has a clear
 * verdict, `review.submitted`. A reviewer's capture keeps the bound PR, H and round so that a
 * later withdrawal or contradiction stays visible. The author is found by repository and number.
 */
export function reviewEvents(thread: ThreadRecord, version: ReportVersion, context: CaptureContext): TelemetryEvent[] {
  const who = identity(thread), { text } = version, models = context.models ?? configured;
  const declaredLine = reviewedPrLine(text), declared = prTarget(declaredLine.url);
  // A mirrored binding that is present but not a valid PR URL is an anomaly, not a missing field.
  const mirrors = [thread.reviews, thread.reviewed_pr?.url];
  const anomaly = mirrors.some((value) => value !== undefined && value !== null && value !== "" && !prTarget(value));
  const targets: PrTarget[] = [];
  for (const target of [declared, ...mirrors.map(prTarget)]) {
    if (target && !targets.some((known) => sameTarget(known, target))) targets.push(target);
  }
  const parsed = parseReport(text);
  let parse: ParseStatus;
  if (!text.trim() || text.includes("\u0000") || declaredLine.note) parse = "invalid";
  else if (who.role !== "reviewer" && !declared) parse = "not_review";
  else if (targets.length > 1 || anomaly || parsed.conflicts.includes("verdict")) parse = "conflict";
  else if (who.role !== "reviewer" || !targets.length || !parsed.verdict) parse = "insufficient";
  else parse = parsed.conflicts.length ? "conflict" : "parsed";
  const bound = who.role === "reviewer" && targets.length === 1 && !anomaly && parse !== "invalid" ? targets[0] : null;

  const timed = version.at !== null && version.at <= context.observedAt;
  const reviewer = models(thread, timed ? version.at : null, "reviewer");
  const profile = reviewer.source === "config" ? who.profile : null;
  const facts = { profile, provider: reviewer.provider, model: reviewer.model, family: reviewer.family };
  const common = {
    schema_version: 1, project: context.project, ts: timed ? version.at : null, observed_at: context.observedAt,
    time_quality: timed ? "source" : "unknown", policy_version: null, thread_id: thread.id, launch_id: null,
    role: who.role, role_source: who.role_source, ...facts, repo: bound?.repo ?? null, issue: null, pr: bound?.pr ?? null,
    head_oid: bound ? parsed.head_oid : null, round: bound ? parsed.round : null, task_type: null, duration_ms: null, outcome: "ok",
    source: "activity", backfilled: context.backfilled ?? false,
    quality: parse === "conflict" ? "conflict" : parse === "insufficient" ? "partial" : "exact",
    missing: [...(timed ? [] : ["ts" as const]), ...(["profile", "provider", "model", "family"] as const).filter((field) => facts[field] === null)],
  } as const;
  const events = [finish({ ...common, event: "report.captured", payload: { report_hash: version.hash, parse } } as never)];
  if (!bound || !parsed.verdict || parse === "insufficient" || parse === "not_review") return events;

  const authors = context.threads.filter((record) => record.id !== thread.id && sameTarget(prTarget(record.pr), bound));
  const author = authors.length === 1 ? authors[0] : null;
  const writer = author ? models(author, timed ? version.at : null, "author") : null;
  const authorFamily = writer?.family ?? null;
  const crossFamily = authorFamily && reviewer.family ? authorFamily !== reviewer.family : null;
  const counts = [parsed.p0, parsed.p1, parsed.p2, parsed.p3, parsed.attributed_p1, parsed.blocking_p01, parsed.score_pct];
  const missing = [...common.missing, ...(parsed.head_oid ? [] : ["head_oid" as const]), ...(parsed.round ? [] : ["round" as const])];
  const quality = parsed.conflicts.length ? "conflict"
    : !parsed.head_oid || !parsed.round || counts.includes(null) || crossFamily === null ? "partial"
    : parsed.round_source === "derived" || reviewer.source === "config" || writer?.source === "config" ? "derived" : "exact";
  events.push(finish({
    ...common, event: "review.submitted", role: "reviewer", outcome: parsed.verdict, head_oid: parsed.head_oid, round: parsed.round, quality, missing,
    payload: {
      report_hash: version.hash, author_thread: author?.id ?? null, author_family: authorFamily, cross_family: crossFamily,
      verdict: parsed.verdict, score_pct: parsed.score_pct, p0: parsed.p0, p1: parsed.p1, p2: parsed.p2, p3: parsed.p3,
      attributed_p1: parsed.attributed_p1, blocking_p01: parsed.blocking_p01, rule_ids: parsed.rule_ids,
      evidence: "parsed", receipt_id: null,
    },
  } as never));
  return events;
}

/** Read-only pass over every thread's committed report versions. Each bad record is one gap. */
export function scanReviews(project: Project, observedAt: string, backfilled = false): { events: TelemetryEvent[]; gaps: number } {
  const threads: ThreadRecord[] = [], events: TelemetryEvent[] = [];
  let gaps = 0;
  try {
    for (const name of readdirSync(project.path("threads")).sort()) {
      const id = /^(t-\d{4,})\.json$/.exec(name)?.[1];
      if (!id) continue;
      try { threads.push(load(project, id)); } catch { gaps++; }
    }
  } catch { return { events, gaps: gaps + 1 }; }
  const models = launchBinder(launchModels(project));
  for (const thread of threads) {
    const found = reportVersions(project, thread.id);
    gaps += found.gaps;
    for (const version of found.versions) {
      try { events.push(...reviewEvents(thread, version, { project: project.slug, threads, observedAt, backfilled, models })); }
      catch { gaps++; }
    }
  }
  return { events: order(collapse(events)), gaps };
}

// ---- Merging ---------------------------------------------------------------------------------

const stable = (value: unknown): string => Array.isArray(value) ? `[${value.map(stable).join(",")}]`
  : value && typeof value === "object" ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(",")}}`
  : JSON.stringify(value);
const RANK = { exact: 0, derived: 1, partial: 2, conflict: 3 } as const;
const OPTIONAL = ["profile", "provider", "model", "family", "head_oid", "round"] as const;

/**
 * Fold events that share an event ID. Copies that differ only in observation time are one fact.
 * Otherwise the strongest evidence (exact, derived, partial) wins; equally strong copies that still
 * differ become one conflict whose disputed fields are unknown. The result does not depend on order.
 */
export function collapse<T extends TelemetryEvent>(events: readonly T[]): T[] {
  const groups = new Map<string, T[]>();
  for (const event of events) groups.set(event.event_id, [...groups.get(event.event_id) ?? [], event]);
  return [...groups.values()].map((group) => {
    const best = Math.min(...group.map((event) => RANK[event.quality]));
    const variants = new Map<string, T>();
    for (const event of group.filter((candidate) => RANK[candidate.quality] === best)) {
      const key = stable({ ...event, observed_at: null }), known = variants.get(key);
      if (!known || event.observed_at < known.observed_at) variants.set(key, event);
    }
    const keys = [...variants.keys()].sort(), base = variants.get(keys[0])!;
    return keys.length === 1 ? base : conflicted(base, [...variants.values()]);
  });
}

function conflicted<T extends TelemetryEvent>(base: T, variants: T[]): T {
  const differs = (pick: (event: T) => unknown) => new Set(variants.map((event) => stable(pick(event)))).size > 1;
  const event = structuredClone(base) as T & Record<string, unknown>;
  const missing = new Set<string>(event.missing);
  for (const field of OPTIONAL) if (differs((candidate) => candidate[field])) { event[field] = null; missing.add(field); }
  event.missing = [...missing].filter((field) => event[field as keyof T] === null) as T["missing"];
  event.quality = "conflict";
  if (event.event === "review.submitted") {
    const payload = event.payload as TelemetryEvent<"review.submitted">["payload"];
    for (const field of ["author_thread", "author_family", "cross_family"] as const) {
      if (differs((candidate) => (candidate.payload as typeof payload)[field])) payload[field] = null;
    }
    if (event.family === null || payload.author_family === null) payload.cross_family = null;
  }
  if (event.event === "report.captured" && differs((candidate) => (candidate.payload as { parse: string }).parse)) {
    (event.payload as { parse: ParseStatus }).parse = "conflict";
  }
  try { validateEvent(event); return event; }
  catch { return { ...base, quality: "conflict" }; }
}

const order = <T extends TelemetryEvent>(events: T[]): T[] => [...events]
  .sort((first, second) => (first.ts ?? "").localeCompare(second.ts ?? "") || first.event_id.localeCompare(second.event_id));

export interface ReviewRound {
  repo: string; pr: number; head_oid: string | null; reviewer: string; round: number | null;
  verdict: "pass" | "reject" | "conflict"; score_pct: number | null; reports: string[];
  blocking: boolean; conflict: boolean;
  author_thread: string | null; cross_family: boolean | null;
}

type Review = TelemetryEvent<"review.submitted">;
type Capture = TelemetryEvent<"report.captured">;
const isReview = (event: TelemetryEvent): event is Review => event.event === "review.submitted";
const isCapture = (event: TelemetryEvent): event is Capture => event.event === "report.captured";

/**
 * Merge review versions by `(repo, pr, H, reviewer, round)`. Versions that only differ in layout
 * keep the last consistent result; a changed verdict in the same round is a conflict. Blocking
 * findings and conflicting evidence of any version stay visible.
 */
export function reviewRounds(events: readonly TelemetryEvent[]): ReviewRound[] {
  const groups = new Map<string, Review[]>();
  for (const event of order(collapse(events.filter(isReview)))) {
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
      blocking: versions.some((event) => (event.payload.blocking_p01 ?? 0) > 0),
      conflict: versions.some((event) => event.quality === "conflict"),
      author_thread: same((event) => event.payload.author_thread), cross_family: same((event) => event.payload.cross_family),
    };
  }).sort((first, second) => first.repo.localeCompare(second.repo) || first.pr - second.pr
    || first.reviewer.localeCompare(second.reviewer) || (first.round ?? 0) - (second.round ?? 0) || String(first.head_oid).localeCompare(String(second.head_oid)));
}

type State = "pass" | "reject" | "conflict" | "pending";
interface Version { ts: string; hash: string; head: string | null; round: number | null; parse: ParseStatus; review: Review | undefined }

/**
 * The review state of one exact head (spec 3.4 item 5).
 *
 * Each reviewer's statement on this H is its latest bound report version. A blocking finding or a
 * reject is a valid block. A changed verdict in the same round, a contradiction, a conflicting
 * score or a withdrawal is never covered by an earlier pass. A pass needs an explicit round, a
 * single bound author, and no later unbound statement from the same reviewer. Only the latest
 * round's set of reviewers decides: any block rejects, then conflict, then pending; a pass is
 * cross-family only when a passing reviewer in that same set has both families known and
 * different. An unsigned self-reported receipt is only a lead. A pass on an older head never
 * covers a newer one.
 */
export function clearance(events: readonly TelemetryEvent[], target: PrTarget & { head_oid: string | null }) {
  const none = { status: "pending" as State, cross_family_pass: false, rounds: [] as ReviewRound[] };
  if (!target.head_oid || !OID.test(target.head_oid)) return none;
  const all = collapse(events.filter((event) => isReview(event) || isCapture(event)));
  const key = (thread: string, hash: string) => `${thread}\n${hash}`;
  const reviews = new Map<string, Review>();
  for (const event of all) {
    if (isReview(event) && sameTarget(event, target) && event.payload.evidence !== "structured") reviews.set(key(event.thread_id, event.payload.report_hash), event);
  }
  const byReviewer = new Map<string, Map<string, Version>>();
  const add = (thread: string, hash: string, version: Version) => {
    const own = byReviewer.get(thread) ?? new Map<string, Version>();
    if (!own.has(hash)) own.set(hash, version);
    byReviewer.set(thread, own);
  };
  for (const event of all) {
    if (!isCapture(event) || !event.thread_id || event.repo !== target.repo || event.pr !== target.pr) continue;
    const hash = event.payload.report_hash;
    add(event.thread_id, hash, { ts: event.ts ?? "", hash, head: event.head_oid, round: event.round, parse: event.payload.parse, review: reviews.get(key(event.thread_id, hash)) });
  }
  for (const review of reviews.values()) {
    add(review.thread_id, review.payload.report_hash, { ts: review.ts ?? "", hash: review.payload.report_hash, head: review.head_oid, round: review.round, parse: "parsed", review });
  }

  const stateOf = ({ review, parse, round }: Version): State => {
    if (!review) return parse === "conflict" ? "conflict" : "pending";
    if (review.payload.verdict === "reject" || (review.payload.blocking_p01 ?? 0) > 0) return "reject";
    if (review.quality === "conflict") return "conflict";
    return round === null || review.payload.author_thread === null ? "pending" : "pass";
  };
  const states: { round: number | null; state: State; cross: boolean }[] = [];
  for (const own of byReviewer.values()) {
    const versions = [...own.values()].sort((first, second) => first.ts.localeCompare(second.ts) || first.hash.localeCompare(second.hash));
    const bound = versions.filter(({ head }) => head === target.head_oid);
    if (!bound.length) continue;
    // Versions captured at the same time (or with no time) cannot be ordered: they must agree.
    const latest = bound[bound.length - 1], tied = new Set(bound.filter(({ ts }) => ts === latest.ts).map(stateOf));
    const later = versions.slice(versions.indexOf(latest) + 1).some(({ head }) => head === null);
    const verdicts = new Set(bound.filter(({ round }) => round === latest.round).flatMap(({ review }) => review ? [review.payload.verdict] : []));
    let state: State = verdicts.size > 1 || tied.size > 1 ? "conflict" : [...tied][0];
    if (state === "pass" && later) state = "pending";
    states.push({ round: latest.round, state, cross: state === "pass" && latest.review?.payload.cross_family === true });
  }
  if (!states.length) return none;
  const current = Math.max(...states.map(({ round }) => round ?? 0));
  const set = states.filter(({ round }) => round === null || round === current);
  const status: State = (["reject", "conflict", "pending"] as const).find((state) => set.some((entry) => entry.state === state)) ?? "pass";
  const rounds = reviewRounds([...reviews.values()].filter((review) => review.head_oid === target.head_oid));
  return { status, cross_family_pass: status === "pass" && set.some(({ cross }) => cross), rounds };
}
