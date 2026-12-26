// The prompts one launch has in flight: which turn each belongs to, the final text and usage of
// that turn, and the queued deliveries it accepted.
import { randomUUID } from "node:crypto";
import { quotaNoticeLimit, quotaTurnError, type AcpMessage, type SessionUpdate, type TurnResult } from "../../core/acp.ts";
import { turnUsage, type TurnUsage } from "../../core/ledger.ts";
import type { Rpc } from "./dialogs.ts";

export interface PromptEntry {
  turn: string;
  session?: string;
  // Antigravity steers by a second prompt: the request this one takes over from, then the one it answers.
  replaces?: Rpc;
  replyTo?: Rpc;
  startedAt: number;
  output: { text: string | null };
}

export interface TurnOutcome { turn: string; stopReason?: string; error?: string; durationMs: number; usage: TurnUsage; files: string[] }

// `fresh`: the session starts with this launch, so its running cost starts at zero.
export function createTurns({ fresh }: { fresh: boolean }) {
  const prompts = new Map<Rpc, PromptEntry>();
  // Deliveries accepted into each turn, recorded as completed when that turn ends.
  const deliveries = new Map<string, string[]>();
  // The session's cost at the last report, and the one reported since the last turn ended, if any.
  let costBefore: number | null = fresh ? 0 : null, cost: number | null = null;

  return {
    prompts,
    get size() { return prompts.size; },
    current: (): string | undefined => prompts.values().next().value?.turn,
    start(id: Rpc, session: string): string {
      const turn = randomUUID();
      prompts.set(id, { turn, session, startedAt: Date.now(), output: { text: "" } });
      return turn;
    },
    accepted(turn: string, file: string): void { deliveries.set(turn, [...deliveries.get(turn) ?? [], file]); },

    track(message: AcpMessage): void {
      if (message.method !== "session/update") return;
      const { sessionId, update } = (message.params as SessionUpdate | undefined) ?? {};
      if (update?.sessionUpdate === "usage_update") {
        const { amount, currency } = (update.cost ?? {}) as { amount?: unknown; currency?: unknown };
        if (typeof amount === "number" && currency === "USD") cost = amount;
      }
      const output = [...prompts.values()].find((entry) => entry.session === sessionId)?.output;
      if (!output || !update) return;
      // Start a fresh text segment after tool activity so detection uses the final assistant text.
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") output.text = "";
      else if (update.sessionUpdate === "agent_message_chunk" && output.text !== null) {
        const { content } = update;
        output.text = content?.type === "text" && typeof content.text === "string" && output.text.length + content.text.length <= quotaNoticeLimit
          ? output.text + content.text : null;
      }
    },

    // The agent answered a prompt. Returns the turn's outcome once none of its prompts is left.
    finish(message: AcpMessage, interrupted: boolean): TurnOutcome | undefined {
      const entry = prompts.get(message.id)!;
      prompts.delete(message.id);
      if ([...prompts.values()].some(({ turn }) => turn === entry.turn)) return;
      const { stopReason, usage } = (message.result ?? {}) as TurnResult;
      const { error } = message;
      const files = deliveries.get(entry.turn) ?? [];
      deliveries.delete(entry.turn);
      const outcome: TurnOutcome = {
        turn: entry.turn, stopReason, durationMs: Date.now() - entry.startedAt, usage: turnUsage(usage, costBefore, cost), files,
        error: error ? error.message?.trim() || `ACP prompt failed (${error.code ?? "unspecified code"})`
          : stopReason && stopReason !== "cancelled" && !interrupted ? quotaTurnError(entry.output.text) : undefined,
      };
      // The cost of a turn without a report is part of the next report's difference.
      costBefore = cost ?? costBefore;
      cost = null;
      return outcome;
    },
  };
}
