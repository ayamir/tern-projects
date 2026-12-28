// Pull request follow-up. Everything read from GitHub is attacker-chosen text:
// only a fixed set of fields is kept, names are sanitised, bodies never copied.
import { sh } from "./lib.ts";

// The fields TP keeps from `gh pr view`; everything else GitHub returns is dropped.
export interface PrSummary {
  state: string;
  review_decision: string;
  failing_checks: string[];
  comment_count: number;
  commenters: string[];
  activity: Record<string, number>;
  head_oid: string;
  // Present only once merged, so summaries recorded before these fields still compare equal.
  merge_commit?: string;
  merged_at?: string;
}

// What GitHub said about one PR, and whether and how it merged.
export interface PrStatus {
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  mergeCommit?: string;
  mergedAt?: string;
}

export type PrLine = { url: string; note?: undefined } | { url: null; note?: string };

// The subset of `gh pr view --json` output reduce() reads; all of it is untrusted.
interface GhPrView {
  headRefName?: unknown;
  headRefOid?: unknown;
  headRepositoryOwner?: { login?: unknown };
  headRepository?: { name?: unknown };
  statusCheckRollup?: { conclusion?: unknown; state?: unknown; name?: unknown; context?: unknown }[];
  comments?: { author?: { login?: unknown } }[];
  reviews?: { author?: { login?: unknown } }[];
  state?: unknown;
  reviewDecision?: unknown;
  mergeCommit?: { oid?: unknown } | null;
  mergedAt?: unknown;
}

const GH_TIMEOUT = 10_000;
const NAME_LIMIT = 80;

export function validPrUrl(url: string | null | undefined): boolean {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d{1,9})$/.exec(url ?? "");
  const nameOk = (s: string) => s !== "." && s !== ".." && /^[A-Za-z0-9._-]+$/.test(s);
  return Boolean(m && nameOk(m[1]) && nameOk(m[2]));
}

function parsePrLine(line: string | undefined, label: string): PrLine {
  if (!line?.startsWith(label)) return { url: null };
  const value = line.slice(label.length).trim();
  return validPrUrl(value) ? { url: value } : { url: null, note: `the report's \`${label}\` line is not a https://github.com/<owner>/<repo>/pull/<number> URL and was ignored` };
}

/** The author's PR stays on the first line; the reviewed PR can share the first paragraph. */
export const prLine = (report: string): PrLine => parsePrLine(report.split("\n", 1)[0], "PR:");
export function reviewedPrLine(report: string): PrLine {
  const first = report.replace(/^(?:[ \t\r]*\n)+/, "").split(/\n[ \t\r]*\n/, 1)[0];
  return parsePrLine(first.split("\n").find((line) => line.startsWith("Reviewed-PR:")), "Reviewed-PR:");
}

/** `{ host, repo }` (lower-cased) of a GitHub remote URL; null off GitHub. */
export function parseRemote(origin: unknown): { host: string; repo: string } | null {
  const o = String(origin ?? "").trim();
  let host: string, rest: string, m;
  if ((m = /^https?:\/\/([^/]+)\/(.*)$/.exec(o))) { host = m[1].split("@").pop()!; rest = m[2]; }
  else if ((m = /^ssh:\/\/([^/]+)\/(.*)$/.exec(o))) { host = m[1].split("@").pop()!.split(":")[0]; rest = m[2]; }
  else if ((m = /^[^@:/]+@([^:]+):(.*)$/.exec(o))) { host = m[1]; rest = m[2]; }
  else return null;
  host = host.toLowerCase();
  if (!host.split(/[.:]/).includes("github")) return null;
  rest = rest.replace(/\/+$/, "").replace(/\.git$/, "").replace(/\/+$/, "");
  const parts = rest.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return { host, repo: `${parts[0]}/${parts[1]}`.toLowerCase() };
}
export const normalizeOrigin = (o: unknown): string | null => parseRemote(o)?.repo ?? null;
export const hostOf = (o: unknown): string => parseRemote(o)?.host ?? "github.com";

function gh(host: string | undefined, args: string[]) {
  const env = host && host !== "github.com" ? { GH_HOST: host } : undefined;
  return sh(["gh", ...args], undefined, undefined, { timeout: GH_TIMEOUT, env });
}

export const sanitize = (s: unknown): string => [...String(s ?? "")].filter((c) => !/[\u0000-\u001f\u007f-\u009f]/.test(c)).slice(0, NAME_LIMIT).join("").trim();

function mergeFacts(v: GhPrView): Pick<PrSummary, "merge_commit" | "merged_at"> {
  if (sanitize(v.state).toUpperCase() !== "MERGED") return {};
  const oid = sanitize(v.mergeCommit?.oid), at = Date.parse(sanitize(v.mergedAt));
  return { ...(/^[0-9a-f]{40,64}$/i.test(oid) && { merge_commit: oid }), ...(at && { merged_at: new Date(at).toISOString() }) };
}

const FAILED = ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"];

/**
 * Reduces `gh pr view --json …` to a summary, or `{ ignored }` when the head
 * branch or head repository is not the thread's (matching the head repo, not
 * the URL, keeps fork workflows working).
 */
export function reduce(json: string, branch: string | undefined, origin: unknown): { ignored: string; summary?: undefined } | { summary: PrSummary; ignored?: undefined } {
  const v: GhPrView = JSON.parse(json);
  if (!branch) return { ignored: "the thread has no branch" };
  if (v.headRefName !== branch) return { ignored: "its head branch is not the thread's branch" };
  const head = `${v.headRepositoryOwner?.login ?? ""}/${v.headRepository?.name ?? ""}`.toLowerCase();
  if (normalizeOrigin(origin) !== head) return { ignored: "its head repository is not the thread's `origin`" };
  const failing = [...new Set((v.statusCheckRollup ?? [])
    .filter((c) => FAILED.includes(String(c.conclusion || c.state || "").toUpperCase()))
    .map((c) => sanitize(c.name || c.context)).filter(Boolean))].sort();
  const comments = v.comments ?? [];
  const commenters = [...new Set(comments.map((c) => sanitize(c.author?.login)).filter(Boolean))].sort();
  const activity: Record<string, number> = {};
  for (const c of [...comments, ...(v.reviews ?? [])]) {
    const login = sanitize(c.author?.login);
    if (login) activity[login] = (activity[login] ?? 0) + 1;
  }
  return {
    summary: {
      state: sanitize(v.state).toUpperCase(), review_decision: sanitize(v.reviewDecision).toUpperCase(),
      failing_checks: failing, comment_count: comments.length, commenters, activity, head_oid: sanitize(v.headRefOid),
      ...mergeFacts(v),
    },
  };
}

const FIELDS = "state,reviewDecision,statusCheckRollup,comments,reviews,headRefName,headRefOid,headRepository,headRepositoryOwner,mergeCommit,mergedAt";

export function view(url: string, origin: unknown, fields = FIELDS): string {
  if (!validPrUrl(url)) throw new Error("not a pull request URL");
  const host = hostOf(origin);
  const parts = url.slice("https://github.com/".length).split("/");
  const args = host === "github.com" ? ["pr", "view", "--json", fields, "--", url] : ["pr", "view", "--json", fields, "--repo", `${parts[0]}/${parts[1]}`, "--", parts[3]];
  const r = gh(host, args);
  if (!r.ok) throw new Error(`gh pr view: ${r.out}`);
  return r.stdout;
}

/**
 * One PR's state and merge, or undefined when GitHub cannot say (offline, timed out, unreadable).
 * With `owner`, the PR must also come from that branch and repository, as in reduce().
 */
export function prStatus(url: string, owner?: { branch: string; origin: unknown }, gh = view): PrStatus | undefined {
  try {
    const fields = "state,mergeCommit,mergedAt";
    const json = gh(url, owner?.origin, owner ? `${fields},headRefName,headRepository,headRepositoryOwner` : fields);
    const v: GhPrView = JSON.parse(json);
    if (owner && reduce(json, owner.branch, owner.origin).ignored) return;
    const state = (["OPEN", "CLOSED", "MERGED"] as const).find((known) => known === sanitize(v.state).toUpperCase());
    const { merge_commit, merged_at } = mergeFacts(v);
    if (state) return { url, state, ...(merge_commit && { mergeCommit: merge_commit }), ...(merged_at && { mergedAt: merged_at }) };
  } catch { /* Unknown. */ }
}

/** GitHub names are case-insensitive. */
export const samePr = (a: string | undefined, b: string | undefined): boolean => Boolean(a && b) && a!.toLowerCase() === b!.toLowerCase();

/** Whether `text` holds this PR's address; pull/34 is not found in pull/347. */
export function mentionsPr(text: string | undefined, url: string): boolean {
  const [, ...rest] = (text ?? "").toLowerCase().split(url.toLowerCase());
  return rest.some((after) => !/^\d/.test(after));
}

export function reviewedState(url: string): "OPEN" | "CLOSED" | "MERGED" {
  const { state } = JSON.parse(view(url, undefined, "state"));
  if (!["OPEN", "CLOSED", "MERGED"].includes(state)) throw new Error("gh pr view: unrecognized reviewed PR state");
  return state;
}

/** The login `gh` acts as: comments by it are the threads' own replies. */
export function ownLogin(origin: unknown): string | null {
  const r = gh(hostOf(origin), ["api", "user", "--jq", ".login"]);
  return r.ok ? sanitize(r.stdout.trim()) || null : null;
}

/** The PR whose head is `branch` in `origin`: open, then merged, then closed, newest first. */
export function findByBranch(origin: unknown, branch: string | undefined): string | null {
  const remote = parseRemote(origin);
  if (!remote || !branch) return null;
  const r = gh(remote.host, ["pr", "list", "--repo", remote.repo, `--head=${branch}`, "--state", "all", "--limit", "20", "--json", "url,state,createdAt"]);
  if (!r.ok) throw new Error(`gh pr list: ${r.out}`);
  const rank = (s: unknown) => ({ OPEN: 0, MERGED: 1 } as Record<string, number>)[String(s).toUpperCase()] ?? 2;
  const listed: { url: string; state?: unknown; createdAt?: unknown }[] = JSON.parse(r.stdout).filter((p: { url?: string }) => validPrUrl(p.url));
  listed.sort((a, b) => rank(a.state) - rank(b.state) || String(b.createdAt).localeCompare(String(a.createdAt)));
  return listed[0]?.url ?? null;
}

/** With `pr_checks = false` CI results are left out, so a check-only change is no change at all. */
export const withChecks = (s: PrSummary, on = true): PrSummary => (on ? s : { ...s, failing_checks: [] });

/** One line of what changed between two summaries; fields only. */
export function describeChange(old: PrSummary | null | undefined, s: PrSummary): string {
  const parts = [`state ${s.state}`];
  if (s.review_decision) parts.push(`review ${s.review_decision}`);
  if (s.failing_checks.length) parts.push(`failing checks: ${s.failing_checks.join(", ")}`);
  parts.push(`${s.comment_count} comment(s)`);
  const fresh = s.commenters.filter((c) => !(old?.commenters ?? []).includes(c));
  if (fresh.length) parts.push(`new commenters: ${fresh.join(", ")}`);
  return parts.join("; ");
}

/** What happened between two polls, in the words `pr` routines use. */
export function prEvents(old: PrSummary | null | undefined, s: PrSummary, ownLoginName: string | null | undefined): string[] {
  const events: string[] = [];
  if (!old && s.state === "OPEN") events.push("opened");
  if (s.failing_checks.length && (!old || JSON.stringify(old.failing_checks) !== JSON.stringify(s.failing_checks))) events.push("checks-failed");
  const othersGrew = Object.entries(s.activity).some(([login, n]) => login !== ownLoginName && n > (old?.activity?.[login] ?? 0));
  const decisionChanged = (!old || old.review_decision !== s.review_decision) && s.review_decision && s.review_decision !== "REVIEW_REQUIRED";
  if (othersGrew || decisionChanged) events.push("review");
  if (s.state === "MERGED" && (!old || old.state !== "MERGED")) events.push("merged");
  return events;
}

export function prEventPhrase(events: string[], s: PrSummary): string {
  if (events.includes("merged")) return "PR merged";
  if (s.state === "CLOSED") return "PR closed";
  if (events.includes("checks-failed")) return "PR checks failing";
  if (events.includes("review")) return "PR review activity";
  if (events.includes("opened")) return "PR opened";
  return "PR updated";
}

/** The prompt a `pr` routine sends: its text plus facts this program generated. */
export function prRoutinePrompt(name: string, body: string, url: string, events: string[], s: PrSummary): string {
  const facts: string[] = [];
  if (events.includes("checks-failed")) facts.push(`${s.failing_checks.length} check(s) fail (\`gh pr checks ${url}\`)`);
  if (events.includes("review")) facts.push(`${s.comment_count} comment(s), review ${s.review_decision ? s.review_decision.toLowerCase() : "none"} (\`gh pr view ${url} --comments\`)`);
  if (events.includes("opened")) facts.push("it was opened");
  if (events.includes("merged")) facts.push("it was merged");
  return `[tp routine ${name}] Your pull request ${url} changed: ${facts.join("; ")}.\n\n${body.trim()}`;
}

/** PRs a report names per `owner/repo`, except the tracked one. */
export function reportRefs(report: string, origin: unknown, ...except: (string | null | undefined)[]): Map<string, Set<number>> {
  const refs = new Map<string, Set<number>>();
  const add = (repo: string, n: number) => { if (!refs.has(repo)) refs.set(repo, new Set()); refs.get(repo)!.add(n); };
  const own = normalizeOrigin(origin);
  for (const m of report.matchAll(/(^|[^A-Za-z0-9/_.&-])#(\d+)/g)) if (own) add(own, Number(m[2]));
  for (const word of report.split(/[\s()<>[\]`,;"]+/)) {
    const url = word.replace(/[.:!?]+$/, "");
    if (!validPrUrl(url)) continue;
    const p = url.slice(19).split("/");
    add(`${p[0]}/${p[1]}`.toLowerCase(), Number(p[3]));
  }
  for (const url of except.filter(validPrUrl) as string[]) {
    const p = url.slice(19).split("/");
    refs.get(`${p[0]}/${p[1]}`.toLowerCase())?.delete(Number(p[3]));
  }
  for (const [k, v] of refs) if (!v.size) refs.delete(k);
  return refs;
}

/** Numbers of the open PRs in `repo` the `gh` user opened. */
export function openOwnNumbers(repo: string, host: string | undefined): Set<number> {
  const r = gh(host, ["pr", "list", "--repo", repo, "--state", "open", "--author", "@me", "--limit", "100", "--json", "number"]);
  if (!r.ok) throw new Error(`gh pr list: ${r.out}`);
  return new Set(JSON.parse(r.stdout).map((p: { number: number }) => p.number));
}

export type Family = "gpt" | "claude" | "gemini";

// Exact mapping from a verified route `(client, actual model)` to its family. A model
// name prefix, the client or the profile name proves nothing: Antigravity also carries Claude.
// A route missing from this table, such as an alias or an unverified model, has no family.
const ROUTES: Readonly<Record<string, Family>> = {
  "claude/claude-opus-5-5": "claude", "claude/claude-opus-5-5[1m]": "claude",
  "claude/claude-opus-5-6": "claude", "claude/claude-opus-5-6[1m]": "claude",
  "claude/claude-fable-5-2": "claude", "claude/claude-fable-5-2[1m]": "claude",
  "claude/claude-sonnet-5-5": "claude", "claude/claude-sonnet-5-5[1m]": "claude",
  "claude/claude-sonnet-5-6": "claude", "claude/claude-sonnet-5-6[1m]": "claude",
  "claude/claude-haiku-5-5": "claude", "antigravity/claude-opus-5-5": "claude",
  "antigravity/gemini-4-neon": "gemini", "antigravity/gemini-4-carbon": "gemini", "antigravity/gemini-4-hydrogen": "gemini",
  "antigravity/gemini-helium": "gemini",
  "codex/gpt-6.1-terra": "gpt", "codex/gpt-6.1-sol": "gpt", "codex/gpt-6.2-sol": "gpt", "codex/gpt-6.2-astra": "gpt", "codex/gpt-6.3-astra": "gpt",
};
export const familyOf = (provider: string | null | undefined, model: string | null | undefined): Family | null =>
  provider && model && Object.hasOwn(ROUTES, `${provider}/${model}`) ? ROUTES[`${provider}/${model}`] : null;
