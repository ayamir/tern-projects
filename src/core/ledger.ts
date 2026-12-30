// Append-only account of what happened in a project: <project>/ledger.jsonl, one JSON object per
// line. The core only writes facts. Reading, scoring and recommending belong to external tools,
// which act through the ordinary CLI and gates (docs/v2-architecture.md).
import { closeSync, constants, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { readProjectSettings } from "./project.ts";
import type { ReviewConclusion } from "./review.ts";

// Counters the agent reported for one turn; null when it reported none.
export interface TurnUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cachedTokens: number | null;
  readonly costUsd: number | null;
}

// Why a thread was sent back to work, as tp thread prompt --reason names it.
export const REWORK_REASONS = ["review-block", "rebase", "stall", "user", "sync", "quota"] as const;
export type ReworkReason = typeof REWORK_REASONS[number] | "prompt" | "restart" | "recheck";

export interface LedgerEvents {
  "thread.started": { role: string; profile: string; agent: string; model: string | null; repo: string | null; title: string; base: string | null; reviews: string | null };
  "turn.completed": { profile: string; agent: string; model: string | null; durationMs: number; stopReason: string | null; error: boolean; usage: TurnUsage };
  "thread.reworked": { round: number; profile: string; model: string | null; reason: ReworkReason };
  // `reportHash` is the SHA-256 of the report it was read from, that of empty text when the round's report is gone. A later record of the same round replaces an earlier one.
  "review.verdict": { thread: string; pr: string | null; round: number; reportHash: string } & Omit<ReviewConclusion, "round">;
  "gate.resolved": { gateId: string; kind: string; decision: string; waitMs: number | null };
  "thread.resolved": { role: string; profile: string; model: string | null; totalDurationMs: number | null; reworkCount: number; prMerged: boolean | null; pr: string | null; reviews: string | null };
}

export interface LedgerContext {
  threadId?: string;
  // Names .state/runs/<launchId>/, whose events.jsonl is the full transcript while it is retained.
  launchId?: string;
  policyId?: string;
  meta?: Readonly<Record<string, unknown>>;
}

export type LedgerEntry<E extends keyof LedgerEvents = keyof LedgerEvents> = Readonly<{
  v: 1; ts: string; project: string; event: E; data: Readonly<LedgerEvents[E]>;
}> & Readonly<LedgerContext>;

export function ledgerEntry<E extends keyof LedgerEvents>(project: string, event: E, data: LedgerEvents[E],
  { threadId, launchId, policyId, meta }: LedgerContext = {}, ts = new Date().toISOString()): LedgerEntry<E> {
  return { v: 1, ts, project, event, ...(threadId && { threadId }), ...(launchId && { launchId }), ...(policyId && { policyId }), data, ...(meta && { meta }) };
}

const count = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

// `usage` is ACP's session/prompt usage. Cost arrives as a running total for the session, so a
// turn's cost is the difference; an unknown or restarted total leaves it null.
export function turnUsage(usage: unknown, costBefore?: number | null, costAfter?: number | null): TurnUsage {
  const { inputTokens, outputTokens, cachedReadTokens } = (usage ?? {}) as Record<string, unknown>;
  const before = count(costBefore), after = count(costAfter);
  return {
    inputTokens: count(inputTokens), outputTokens: count(outputTokens), cachedTokens: count(cachedReadTokens),
    costUsd: before !== null && after !== null && after >= before ? after - before : null,
  };
}

// The milliseconds between two timestamps, or null when either is missing or unreadable.
export function elapsed(from: string | undefined, to: string | undefined): number | null {
  const ms = Date.parse(to ?? "") - Date.parse(from ?? "");
  return Number.isFinite(ms) ? Math.max(0, ms) : null;
}

// Read for each record: the writers are separate processes that share no environment.
function projectPolicyId(dir: string): string | undefined {
  try { return readProjectSettings(dir).settings.policy_id; }
  catch { return undefined; }
}

// Best effort: a ledger that cannot be written never delays or fails the operation it describes.
// O_NONBLOCK keeps a FIFO or a stalled device at this path from blocking the caller.
// Returns whether the whole record was written.
export function record<E extends keyof LedgerEvents>(project: { dir: string; slug: string }, event: E, data: LedgerEvents[E], context: LedgerContext = {}): boolean {
  try {
    // An empty label counts as unset.
    const policyId = context.policyId || process.env.TP_POLICY_ID || projectPolicyId(project.dir);
    const line = `${JSON.stringify(ledgerEntry(project.slug, event, data, { ...context, policyId }))}\n`;
    const { O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_WRONLY } = constants;
    const fd = openSync(join(project.dir, "ledger.jsonl"), O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
    try { return writeSync(fd, line) === Buffer.byteLength(line); } finally { closeSync(fd); }
  } catch { return false; /* The ledger is an observation, never a condition. */ }
}
