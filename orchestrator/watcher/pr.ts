// Read-only PR observation (spec 2.2 and 3.3). It projects the PR fields the ticker has
// already saved in thread records onto v1 events. It never asks GitHub and never writes.
// Only the author side carries H. The reviewer side may confirm a state, but never supplies H.
import { sha256 } from "../lib.ts";
import { validPrUrl } from "../pr.ts";
import { computeEventId, factKey, validateEvent, type TelemetryEvent, type TelemetryFact } from "../telemetry/codec.ts";
import { ROLES, threadRole } from "../thread-role.ts";
import type { ThreadRecord, ThreadRole } from "../types.ts";

export type Family = "gpt" | "claude" | "gemini";
export type PrState = "OPEN" | "MERGED" | "CLOSED";
export type PrChange = "first" | "head" | "state" | "metadata" | "multiple";
export interface PrTarget { repo: string; pr: number }

// Who ran a thread: only values that match the v1 patterns are kept. Anything else is null.
export interface ThreadIdentity {
  role: ThreadRole;
  role_source: "explicit" | "inferred";
  profile: string | null;
  provider: "codex" | "claude" | "antigravity" | null;
  model: string | null;
  family: Family | null;
}

// One PR as one thread record shows it. `metadata` is a digest used only for comparison.
// It covers the review decision, failing checks and comment activity, and is never emitted.
export interface PrView extends PrTarget {
  thread: string;
  evidence: "author" | "reviewer";
  state: PrState;
  sequence: number | null;
  head_oid: string | null;
  metadata: string | null;
  identity: ThreadIdentity;
}

export const OID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const THREAD = /^t-\d{4,12}$/;
const REPO = /^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._/[\]-]{0,127}$/;
const STATES: readonly string[] = ["OPEN", "MERGED", "CLOSED"];
const CLIENTS: readonly string[] = ["codex", "claude", "antigravity"];

// Versioned exact mapping from a verified route `(client, actual model)` to its family. A model
// name prefix, the client or the profile name proves nothing: Antigravity also carries Claude.
// A route missing from this table, such as an alias or an unverified model, has no family.
export const FAMILY_MAP_VERSION = "2026-12-22.1";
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

export function identity(thread: ThreadRecord): ThreadIdentity {
  const settings = thread.agent_settings as { agent?: unknown; model?: unknown } | undefined;
  const { provider, model } = route(settings?.agent, settings?.model);
  return {
    role: threadRole(thread),
    role_source: ROLES.includes(thread.role as never) ? "explicit" : "inferred",
    profile: typeof thread.profile === "string" && NAME.test(thread.profile) ? thread.profile : null,
    provider, model, family: familyOf(provider, model),
  };
}

/** A client and model kept only when they match the v1 patterns. */
export function route(client: unknown, name: unknown): { provider: ThreadIdentity["provider"]; model: string | null } {
  return {
    provider: CLIENTS.includes(client as string) ? client as ThreadIdentity["provider"] : null,
    model: typeof name === "string" && MODEL.test(name) ? name : null,
  };
}

/** The canonical `owner/name` and number of a PR URL, using the same URL check as the ticker. */
export function prTarget(url: unknown): PrTarget | null {
  if (typeof url !== "string" || !validPrUrl(url)) return null;
  const [owner, name, , number] = url.slice("https://github.com/".length).split("/");
  const repo = `${owner}/${name}`.toLowerCase(), pr = Number(number);
  return REPO.test(repo) && pr >= 1 && pr <= 999_999_999 ? { repo, pr } : null;
}

export const sameTarget = (first: PrTarget | null, second: PrTarget | null): boolean =>
  Boolean(first && second && first.repo === second.repo && first.pr === second.pr);

/**
 * The author's PR as saved after `followOwnPr` checked the head branch and repository.
 * A failed query (`pr_unknown`), an invalid URL or an unrecognized state yields nothing.
 */
export function authorView(thread: ThreadRecord): PrView | null {
  const target = prTarget(thread.pr), summary = thread.pr_summary;
  if (!target || !THREAD.test(thread.id) || thread.pr_unknown || !summary || !STATES.includes(summary.state)) return null;
  const sequence = Number.isSafeInteger(thread.pr_sequence) && thread.pr_sequence! >= 0 ? thread.pr_sequence! : null;
  const head = typeof summary.head_oid === "string" && OID.test(summary.head_oid) ? summary.head_oid : null;
  const { review_decision, failing_checks, comment_count, commenters, activity } = summary;
  const metadata = sha256(JSON.stringify([review_decision, failing_checks, comment_count, commenters, activity]));
  return { ...target, thread: thread.id, evidence: "author", state: summary.state as PrState, sequence, head_oid: head, metadata, identity: identity(thread) };
}

/** The reviewed PR. Its state confirms a merge but never supplies the reviewed head. */
export function reviewerView(thread: ThreadRecord): PrView | null {
  const url = thread.reviews || thread.reviewed_pr?.url;
  const target = prTarget(url), state = thread.reviewed_pr?.url === url ? thread.reviewed_pr?.state : undefined;
  if (!target || !THREAD.test(thread.id) || thread.pr_unknown || !STATES.includes(state as string)) return null;
  return { ...target, thread: thread.id, evidence: "reviewer", state: state as PrState, sequence: null, head_oid: null, metadata: null, identity: identity(thread) };
}

/**
 * What changed between two views of the same PR in the same thread. Only a moved head can be
 * a revision. Comments, review decisions and checks are metadata and never count as a repair round.
 */
export function changeOf(before: PrView | null, after: PrView): { change: PrChange; head: boolean } | null {
  if (!before || before.thread !== after.thread || before.evidence !== after.evidence || !sameTarget(before, after)) {
    return { change: "first", head: false };
  }
  // Only two valid, different heads prove a move. A head that appears or disappears is a change
  // of evidence, not a revision.
  const head = Boolean(before.head_oid && after.head_oid && before.head_oid !== after.head_oid);
  const evidence = !head && before.head_oid !== after.head_oid;
  const changed = [head && "head", before.state !== after.state && "state", (evidence || before.metadata !== after.metadata) && "metadata"]
    .filter(Boolean) as PrChange[];
  if (!changed.length && before.sequence !== after.sequence) changed.push("metadata");
  if (!changed.length) return null;
  return { change: changed.length > 1 ? "multiple" : changed[0], head };
}

type Draft = Omit<TelemetryFact, "event_id">;

export function finish(fact: Draft): TelemetryEvent {
  const event = { ...fact, event_id: computeEventId(fact.project, fact.event, factKey(fact as TelemetryFact)) };
  validateEvent(event);
  return event;
}

/**
 * Events for one newly observed view. Times are local discovery times, marked `observed`.
 * The first view emits `pr.opened` only when it is OPEN: seeing MERGED first does not invent
 * an opening. `pr.merged` has the key `(repo, pr)`, so author and reviewer sightings collapse.
 */
export function prEvents(project: string, before: PrView | null, after: PrView | null, observedAt: string, backfilled = false): TelemetryEvent<"pr.observed" | "pr.opened" | "pr.updated" | "pr.merged">[] {
  if (!after) return [];
  const delta = changeOf(before, after);
  if (!delta) return [];
  const first = delta.change === "first", author = after.evidence === "author";
  const { identity: who } = after;
  const common = {
    schema_version: 1, project, ts: observedAt, observed_at: observedAt, time_quality: "observed", policy_version: null,
    thread_id: after.thread, launch_id: null, role: who.role, role_source: who.role_source, profile: who.profile,
    provider: who.provider, model: who.model, family: who.family, repo: after.repo, issue: null, pr: after.pr,
    head_oid: author ? after.head_oid : null, round: null, task_type: null, duration_ms: null, outcome: "ok", source: "ticker",
    backfilled, quality: !author ? "derived" : after.head_oid ? "exact" : "partial", missing: author && !after.head_oid ? ["head_oid"] : [],
  } as const;
  const payload = { state: after.state, sequence: after.sequence, change: delta.change, evidence: after.evidence };
  const facts: Draft[] = [{ ...common, event: "pr.observed", payload } as Draft];
  if (author && first && after.state === "OPEN") facts.push({ ...common, event: "pr.opened", payload } as Draft);
  if (author && !first && after.sequence !== null) facts.push({ ...common, event: "pr.updated", payload } as Draft);
  const wasMerged = !first && before!.state === "MERGED";
  if (after.state === "MERGED" && !wasMerged) facts.push({ ...common, event: "pr.merged", outcome: "merged", payload } as Draft);
  return facts.map(finish) as TelemetryEvent<"pr.observed" | "pr.opened" | "pr.updated" | "pr.merged">[];
}
