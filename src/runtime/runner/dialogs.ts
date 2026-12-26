// The requests of one launch that wait for a person. Each is recorded under interactions/, takes the
// first decision any connection records, and is answered to the agent exactly once.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { readJson } from "../../core/lib.ts";
import type { AcpMessage } from "../../core/acp.ts";
import * as interactions from "../interactions.ts";
import type { Decision, InteractionParams } from "../interactions.ts";

export type Rpc = AcpMessage["id"];
// What `done(error)` gets once a frame was written.
export type Written = (error?: Error | null) => void;

interface Dialog {
  session?: string;
  id: string;
  record: { launchId?: string; turn?: string; method: string; params: InteractionParams };
}

export interface DialogHost {
  launchId: string | undefined;
  location: string;
  session(): string | undefined;
  turn(): string | undefined;
  // Asks the agent to cancel its running turn.
  cancel(session: string): void;
  respond(rpc: Rpc, result: unknown, done: Written): void;
  changed(): void;
}

export function createDialogs({ launchId, location, session, turn, cancel, respond, changed }: DialogHost) {
  const interrupt = join(location, "interrupt.json");
  // Pending requests, by the agent's JSON-RPC ID.
  const dialogs = new Map<Rpc, Dialog>();
  // The turn an accepted interrupt cancelled: its requests are only ever answered as cancelled.
  let cancelledTurn: string | undefined;

  // Applies an accepted interrupt of the current turn before anything else reaches that turn: the
  // poll and a new request from the agent both take it first.
  function takeInterrupt(): void {
    const request = readJson<{ turn?: string }>(interrupt);
    if (!request) return;
    rmSync(interrupt, { force: true });
    if (request.turn === undefined || request.turn !== turn() || request.turn === cancelledTurn) return;
    cancelledTurn = request.turn;
    // ACP: after session/cancel the client answers the turn's pending requests as cancelled.
    cancel(session()!);
    for (const [rpc, dialog] of dialogs) {
      if (dialog.session === session()) settle(rpc, { outcome: "cancelled", reason: "its turn was interrupted" });
    }
  }

  // Sends the decision in force (this one unless another came first) to the agent, once. A request
  // of an interrupted turn is answered as cancelled whatever was decided.
  function settle(rpc: Rpc, decision: Decision): void {
    const dialog = dialogs.get(rpc)!;
    const final = interactions.decide(location, dialog.id, decision);
    // Stop can publish its interrupt while we read or claim the decision. Recheck before
    // writing the reply. Taking the interrupt can settle this dialog itself.
    takeInterrupt();
    if (!dialogs.delete(rpc)) return;
    let checked: Decision;
    try { checked = interactions.check(dialog.record, final!); } catch { checked = { outcome: "cancelled" }; }
    const interrupted = !checked.outcome && dialog.record.turn !== undefined && dialog.record.turn === cancelledTurn;
    // Delivery is recorded only once the write to the agent completed; a failed write is recorded
    // as failed, and a runner gone before either leaves it unconfirmed.
    respond(rpc, interactions.reply(dialog.record, interrupted ? { outcome: "cancelled" } : checked), (error) => {
      if (checked.outcome) return;
      if (interrupted) interactions.delivered(location, dialog.id, "withdrawn", "its turn was interrupted before the answer was sent");
      else if (error) interactions.delivered(location, dialog.id, "failed", `the reply could not be written to the agent: ${error.message}`);
      else interactions.delivered(location, dialog.id, "delivered");
    });
    changed();
  }

  // The agent no longer waits for this request: an undecided one is closed, an answer not yet
  // sent is recorded as withdrawn.
  function end(rpc: Rpc, outcome: string, reason: string): void {
    const dialog = dialogs.get(rpc);
    if (!dialog) return;
    dialogs.delete(rpc);
    if (!interactions.decide(location, dialog.id, { outcome, reason })!.outcome) interactions.delivered(location, dialog.id, "withdrawn", reason);
    changed();
  }

  return {
    get size() { return dialogs.size; },
    cancelled: (turn: string): boolean => turn === cancelledTurn,
    takeInterrupt, end,
    open({ id, method, params }: AcpMessage): void {
      takeInterrupt();
      const record: Dialog["record"] = { launchId, turn: turn(), method: method!, params: (params ?? {}) as InteractionParams };
      dialogs.set(id, { session: (params as { sessionId?: string } | undefined)?.sessionId, id: interactions.open(location, record), record });
      // A request of a turn already interrupted is answered as cancelled at once, never left pending.
      if (record.turn !== undefined && record.turn === cancelledTurn) settle(id, { outcome: "cancelled", reason: "its turn was interrupted" });
      else changed();
    },
    // Answers a connection recorded for pending requests.
    poll(): void {
      for (const [rpc, { id, record }] of dialogs) {
        if (record.turn !== undefined && record.turn === cancelledTurn) continue;
        const decision = interactions.read(location, id)?.decision;
        if (decision) settle(rpc, decision);
      }
    },
    endSession(session: string | undefined, reason: string): void {
      for (const [rpc, dialog] of dialogs) if (dialog.session === session) end(rpc, "expired", reason);
    },
    endAll(reason: string): void {
      for (const rpc of dialogs.keys()) end(rpc, "expired", reason);
    },
  };
}
