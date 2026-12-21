// Per-launch prompt queue and turn control files, shared by every execution backend.
// A delivery record keyed by its request ID moves queue/ → claimed/ → sent/:
//   queue/   "queued"      waiting for the runner
//   claimed/ "delivering"  one runner claimed it (an atomic rename) and persisted that before
//                          handing it to ACP; "uncertain" or "failed" once that runner is gone
//   sent/    "accepted"    the client accepted it; `completed` is added when its turn ends.
// A claim whose runner exited is settled from the launch transcript and is never sent again.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { isPrompt, promptText, readEvents, type PromptBlock, type TurnResult } from "./acp-client.ts";
import { now, readJson, sha256, writeJson } from "./lib.ts";
import { released } from "./lifecycle-lock.ts";

export type PromptFolder = "queue" | "claimed" | "sent";
export type DeliveryState = "queued" | "delivering" | "accepted" | "uncertain" | "failed";
export interface PromptOptions { steer?: boolean; prompt?: PromptBlock[] }

// A delivery record as stored under queue/, claimed/ or sent/ (<sha256(key)>.json).
export interface PromptRecord {
  key: string;
  text: string;
  // Pending content. Once accepted, the transcript retains the blocks for replay.
  prompt?: PromptBlock[];
  fingerprint: string;
  at: number;
  steer?: boolean;
  state?: DeliveryState;
  error?: string;
  claimed_at?: string;
  accepted_at?: string;
  completed?: { at: string; stopReason?: string; error?: string; [key: string]: unknown };
}

// A delivery record with its key and state resolved (delivery, deliveries).
export interface Delivery extends PromptRecord {
  state: DeliveryState;
}

interface StoredEntry {
  folder: PromptFolder;
  record: PromptRecord | null;
  kept?: boolean;
}

export const promptFiles = (dir: string): string[] => existsSync(dir) ? readdirSync(dir).filter((file) => /^[a-f0-9]{64}\.json$/.test(file)) : [];
export const bootstrapFile = `${sha256("launch")}.json`;
// JSON-RPC IDs a headless runner uses for a delivery, so its transcript links replies to the record.
export const deliveryRpc = (file: string, kind: "prompt" | "steer"): string => `tp-${kind}-${file.slice(0, 16)}`;
const fileOf = (key: string): string => `${sha256(key)}.json`;
export const stateOf = (folder: string, record: { state?: DeliveryState }): DeliveryState => folder === "queue" ? "queued" : folder === "sent" ? "accepted" : record.state ?? "delivering";
// Whether a live runner holds a claim it has not settled. It claims a prompt (queue/ → claimed/)
// before it records itself working, so an idle state with such a claim is still work in flight.
export const delivering = (location: string): boolean => promptFiles(join(location, "claimed"))
  .some((file) => stateOf("claimed", readJson<PromptRecord | Record<string, never>>(join(location, "claimed", file), {})) === "delivering");

// Carries undelivered and delivered prompts (except the launch prompt) into a new launch.
export function carryPrompts(from: string, to: string, keepQueued?: (record: PromptRecord) => boolean): void {
  reconcile(from);
  for (const folder of ["queue", "claimed", "sent"]) {
    for (const file of promptFiles(join(from, folder))) {
      if (file === bootstrapFile) continue;
      let record = readJson<PromptRecord>(join(from, folder, file))!;
      if (folder === "queue" && keepQueued && !keepQueued(record)) continue;
      // The previous runner could not be verified as stopped, so it may still deliver this claim.
      if (stateOf(folder, record) === "delivering") record = { ...record, state: "uncertain", error: "its runner was not verified as stopped" };
      mkdirSync(join(to, folder), { recursive: true, mode: 0o700 });
      writeJson(join(to, folder, file), record, true);
    }
  }
}

// The raw record at its latest stage. `sentOnly` keeps only records the client accepted.
export function promptReceipt(location: string, key: string, { sentOnly = false }: { sentOnly?: boolean } = {}): PromptRecord | null {
  for (const folder of sentOnly ? ["sent"] : ["sent", "claimed", "queue"]) {
    const record = readJson<PromptRecord>(join(location, folder, fileOf(key)));
    if (record) return record;
  }
  return null;
}

// Each stored record by file at its latest stage, with the claims of exited runners settled.
// `write` false settles them in memory only, for readers that must not change the files.
function stored(location: string, write: boolean): Map<string, StoredEntry> {
  const settled = write ? (reconcile(location), new Map<string, StoredEntry>()) : settlement(location);
  const found = new Map<string, StoredEntry>();
  for (const folder of ["queue", "claimed", "sent"] as const) {
    for (const file of promptFiles(join(location, folder))) found.set(file, { folder, record: readJson<PromptRecord>(join(location, folder, file)) });
  }
  for (const [file, entry] of settled) found.set(file, entry);
  return found;
}
const present = ({ folder, record }: StoredEntry, key?: string): Delivery => ({ ...record!, key: record!.key ?? key, state: stateOf(folder, record!) });

// Follow one delivery without reading the payloads of unrelated attachments.
export function delivery(location: string, key: string, text?: string, {
  write = true, prompt,
}: { write?: boolean; prompt?: PromptBlock[] } = {}): Delivery | null {
  if (write) reconcile(location);
  const file = fileOf(key);
  let found: StoredEntry | undefined;
  for (const folder of ["queue", "claimed", "sent"] as const) {
    const record = readJson<PromptRecord>(join(location, folder, file));
    if (record) found = { folder, record };
  }
  if (!write && found?.folder === "claimed") found = settlement(location, [file]).get(file) ?? found;
  if (!found?.record) return null;
  if (text !== undefined) {
    const clean = text.trim();
    if (found.record.text !== clean) throw new Error("prompt request ID already has different text");
    if ((found.record.fingerprint ?? sha256(clean)) !== sha256(prompt === undefined ? clean : JSON.stringify(prompt))) {
      throw new Error("prompt request ID already has different content");
    }
  }
  return present(found, key);
}

export function deliveries(location: string, { write = true }: { write?: boolean } = {}): Delivery[] {
  return [...stored(location, write).values()].filter(({ record }) => record).map((entry) => present(entry))
    .sort((first, second) => first.at - second.at);
}

const validText = (text: string) => Buffer.byteLength(text) <= 128 * 1024 && !text.includes("\0");
// The encoded budget accommodates 20 MiB of binary data after ACP base64 encoding.
const promptLimit = 28 * 1024 * 1024;

export function validatePrompt(text: string, prompt?: PromptBlock[]): string | undefined {
  const clean = text.trim();
  if (prompt === undefined) {
    if (!clean || !validText(clean)) throw new Error("prompt must be nonempty text under 128 KiB");
    return;
  }
  if (!isPrompt(prompt)) throw new Error("prompt must contain valid ACP content blocks");
  const content = promptText(prompt).trim();
  if (!validText(clean) || !validText(content)) throw new Error("prompt text must be under 128 KiB and cannot contain NUL");
  if (!content && prompt.every(({ type }) => type === "text")) throw new Error("prompt must be nonempty");
  const encoded = JSON.stringify(prompt);
  if (Buffer.byteLength(encoded) > promptLimit) throw new Error("ACP prompt content exceeds 28 MiB");
  return encoded;
}

export function queuePrompt(location: string, text: string, key: string, { steer = false, prompt }: PromptOptions = {}): void {
  const encoded = validatePrompt(text, prompt);
  const clean = text.trim();
  if (delivery(location, key, clean, { prompt })) return;
  writeJson(join(location, "queue", fileOf(key)), { key, text: clean, prompt, fingerprint: sha256(encoded ?? clean), at: Date.now(), ...(steer && { steer }) }, true);
}

// Legacy pane agents (bin/agent.ts) write the prompt and record it as accepted in one step.
export function claimPrompt(location: string, file: string): void {
  renameSync(join(location, "queue", file), join(location, "sent", file));
}

// Claims a queued prompt for one runner and persists the claim before it goes to ACP.
// Returns false when another executor already claimed it.
export function beginDelivery(location: string, file: string): boolean {
  mkdirSync(join(location, "claimed"), { recursive: true, mode: 0o700 });
  try { renameSync(join(location, "queue", file), join(location, "claimed", file)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  writeJson(join(location, "claimed", file), { ...readJson<PromptRecord>(join(location, "claimed", file)), state: "delivering", claimed_at: now() }, true);
  return true;
}

export function acceptDelivery(location: string, file: string): void {
  const claimed = join(location, "claimed", file);
  const record = readJson<PromptRecord>(claimed);
  if (!record) return;
  writeJson(join(location, "sent", file), acceptedRecord(record, now()), true);
  rmSync(claimed, { force: true });
}

function acceptedRecord({ prompt, ...record }: PromptRecord, at: string): PromptRecord {
  return { ...record, state: "accepted", accepted_at: at };
}

// `failed` when the agent certainly never received it, `uncertain` when it may have.
export function endDelivery(location: string, file: string, state: "failed" | "uncertain", error?: string): void {
  const path = join(location, "claimed", file);
  const record = readJson<PromptRecord>(path);
  if (record && (record.state ?? "delivering") === "delivering") writeJson(path, { ...record, state, error }, true);
}

// The turn that carried an accepted delivery ended; accepted and completed are kept apart.
export function completeDelivery(location: string, file: string, outcome: { stopReason?: string; error?: string; [key: string]: unknown }): void {
  const path = join(location, "sent", file);
  const record = readJson<PromptRecord>(path);
  if (record && !record.completed) writeJson(path, { ...record, completed: { at: now(), ...outcome } }, true);
}

// How claims whose runner has exited settle, from its ACP transcript: a reply to the request (or
// an accepted steer) proves receipt; an unanswered request stays uncertain; a claim never handed
// to ACP has failed. Without a complete transcript (e.g. a Tern pane) the claim stays uncertain.
// Returns file → { folder, record } as reconcile() stores it; nothing is written.
function settlement(location: string, files = promptFiles(join(location, "claimed"))): Map<string, StoredEntry> {
  const settled = new Map<string, StoredEntry>();
  const claims = files
    .map((file) => ({ file, record: readJson<PromptRecord>(join(location, "claimed", file)) }))
    .filter((claim): claim is { file: string; record: PromptRecord } => Boolean(claim.record) && stateOf("claimed", claim.record!) === "delivering");
  if (!claims.length || !released(location)) return settled;
  const transcript = existsSync(join(location, "events.jsonl")) ? readEvents(join(location, "events.jsonl")) : undefined;
  for (const { file, record } of claims) {
    // A runner that stopped between writing sent/ and removing claimed/: the acceptance stands.
    const accepted = readJson<PromptRecord>(join(location, "sent", file));
    if (accepted) {
      settled.set(file, { folder: "sent", record: accepted, kept: true });
      continue;
    }
    const ids: unknown[] = [deliveryRpc(file, "prompt"), deliveryRpc(file, "steer")];
    const frames = (transcript ?? []).filter(({ message }) => ids.includes(message.id));
    const replies = frames.filter(({ direction, message }) => direction === "in" && !message.method);
    const received = replies.find(({ message }) => message.id === ids[0] || ["injected", "startedNewTurn"].includes((message.result as TurnResult | undefined)?.outcome as string));
    if (received) {
      const at = now();
      settled.set(file, { folder: "sent", record: { ...acceptedRecord(record, at),
        ...(received.message.id === ids[0] && { completed: { at, stopReason: (received.message.result as TurnResult | undefined)?.stopReason, error: received.message.error?.message } }) } });
    } else if (transcript?.[0]?.seq === 1 && frames.length === 2 * replies.length) {
      settled.set(file, { folder: "claimed", record: { ...record, state: "failed", error: "the runner exited before the agent received it" } });
    } else settled.set(file, { folder: "claimed", record: { ...record, state: "uncertain", error: "the runner exited after handing it to ACP; no reply was recorded" } });
  }
  return settled;
}

// Records the settlement of claims whose runner has exited; each is settled once and never resent.
export function reconcile(location: string): void {
  for (const [file, { folder, record, kept }] of settlement(location)) {
    if (!kept) writeJson(join(location, folder, file), record, true);
    if (folder === "sent") rmSync(join(location, "claimed", file), { force: true });
  }
}

export function nextPrompt(location: string, { steerOnly = false }: { steerOnly?: boolean } = {}): (PromptRecord & { file: string }) | undefined {
  const queue = join(location, "queue");
  return promptFiles(queue)
    .map((file) => ({ file, ...readJson<PromptRecord | Record<string, never>>(join(queue, file), {}) }) as PromptRecord & { file: string })
    .filter((item) => (item.text || item.prompt?.length) && (!steerOnly || item.steer))
    .sort((first, second) => Number(second.file === bootstrapFile) - Number(first.file === bootstrapFile)
      || first.at - second.at || first.file.localeCompare(second.file))[0];
}

// Asks the launch's runner to end. With `ifIdle` it ends only while nothing is queued, claimed or
// running: otherwise it withdraws the request and records why, and it never claims a prompt
// between checking and accepting. Returns a check giving that reason once the runner refused.
export function requestShutdown(location: string, ifIdle = false): () => string | undefined {
  const id = randomUUID();
  writeJson(join(location, "shutdown.json"), { at: now(), ...(ifIdle && { ifIdle, id }) }, true);
  return () => {
    const refused = readJson<{ id?: string; reason?: string }>(join(location, "shutdown-refused.json"));
    return refused?.id === id ? refused.reason : undefined;
  };
}

// An idle-only request nobody answered in time: withdrawn, so it cannot end a later turn.
// The caller withdrawing an idle-only request (unlink) and the runner taking it (rename) act
// atomically on the one file, so exactly one of them wins; each reports whether it did.
const settleRequest = (act: () => void): boolean => {
  try { act(); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
};
export const withdrawShutdown = (location: string): boolean => settleRequest(() => unlinkSync(join(location, "shutdown.json")));
export const acceptShutdown = (location: string): boolean => settleRequest(() => renameSync(join(location, "shutdown.json"), join(location, "shutdown-accepted.json")));
// The runner took a close and is ending (it removes the file again if it refuses): nothing new
// may be queued for it, or the prompt would be left behind.
export const shutdownAccepted = (location: string): boolean => existsSync(join(location, "shutdown-accepted.json"));
export const stoppingError = (id: string): Error => new Error(`launch ${id} is stopping after it accepted a close; wait for it to exit, then retry or run tp recover`);

export const busyError = (id: string, reason: string): Error & { busy: boolean } => Object.assign(new Error(`launch ${id} is busy: ${reason}; it keeps running`), { busy: true });

export function interruptTurn(location: string, turn: unknown): void {
  writeJson(join(location, "interrupt.json"), { turn, at: now() });
}
