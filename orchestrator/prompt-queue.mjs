// Per-launch prompt queue and turn control files, shared by every execution backend.
// A delivery record keyed by its request ID moves queue/ → claimed/ → sent/:
//   queue/   "queued"      waiting for the runner
//   claimed/ "delivering"  one runner claimed it (an atomic rename) and persisted that before
//                          handing it to ACP; "uncertain" or "failed" once that runner is gone
//   sent/    "accepted"    the client accepted it; `completed` is added when its turn ends.
// A claim whose runner exited is settled from the launch transcript and is never sent again.
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readEvents } from "./acp-client.mjs";
import { now, readJson, sha256, writeJson } from "./lib.mjs";
import { released } from "./lifecycle-lock.mjs";

export const promptFiles = (dir) => existsSync(dir) ? readdirSync(dir).filter((file) => /^[a-f0-9]{64}\.json$/.test(file)) : [];
export const bootstrapFile = `${sha256("launch")}.json`;
// JSON-RPC IDs a headless runner uses for a delivery, so its transcript links replies to the record.
export const deliveryRpc = (file, kind) => `tp-${kind}-${file.slice(0, 16)}`;
const fileOf = (key) => `${sha256(key)}.json`;
export const stateOf = (folder, record) => folder === "queue" ? "queued" : folder === "sent" ? "accepted" : record.state ?? "delivering";

// Carries undelivered and delivered prompts (except the launch prompt) into a new launch.
export function carryPrompts(from, to) {
  reconcile(from);
  for (const folder of ["queue", "claimed", "sent"]) {
    for (const file of promptFiles(join(from, folder))) {
      if (file === bootstrapFile) continue;
      let record = readJson(join(from, folder, file));
      // The previous runner could not be verified as stopped, so it may still deliver this claim.
      if (stateOf(folder, record) === "delivering") record = { ...record, state: "uncertain", error: "its runner was not verified as stopped" };
      mkdirSync(join(to, folder), { recursive: true, mode: 0o700 });
      writeJson(join(to, folder, file), record, true);
    }
  }
}

// The raw record at its latest stage. `sentOnly` keeps only records the client accepted.
export function promptReceipt(location, key, { sentOnly = false } = {}) {
  for (const folder of sentOnly ? ["sent"] : ["sent", "claimed", "queue"]) {
    const record = readJson(join(location, folder, fileOf(key)));
    if (record) return record;
  }
  return null;
}

// The queryable delivery record for a request ID, or null. A different text under the same ID is an error.
export function delivery(location, key, text) {
  reconcile(location);
  for (const folder of ["sent", "claimed", "queue"]) {
    const record = readJson(join(location, folder, fileOf(key)));
    if (!record) continue;
    if (text !== undefined && record.text !== text.trim()) throw new Error("prompt request ID already has different text");
    return { ...record, key: record.key ?? key, state: stateOf(folder, record) };
  }
  return null;
}

export function deliveries(location) {
  reconcile(location);
  return ["queue", "claimed", "sent"].flatMap((folder) => promptFiles(join(location, folder))
    .map((file) => ({ ...readJson(join(location, folder, file)), folder })))
    .map(({ folder, ...record }) => ({ ...record, state: stateOf(folder, record) }))
    .sort((first, second) => first.at - second.at);
}

export function queuePrompt(location, text, key, { steer = false } = {}) {
  const clean = text.trim();
  if (!clean || Buffer.byteLength(clean) > 128 * 1024 || clean.includes("\0")) throw new Error("prompt must be nonempty text under 128 KiB");
  if (delivery(location, key, clean)) return;
  writeJson(join(location, "queue", fileOf(key)), { key, text: clean, fingerprint: sha256(clean), at: Date.now(), ...(steer && { steer }) }, true);
}

// Legacy pane agents (bin/agent.mjs) write the prompt and record it as accepted in one step.
export function claimPrompt(location, file) {
  renameSync(join(location, "queue", file), join(location, "sent", file));
}

// Claims a queued prompt for one runner and persists the claim before it goes to ACP.
// Returns false when another executor already claimed it.
export function beginDelivery(location, file) {
  mkdirSync(join(location, "claimed"), { recursive: true, mode: 0o700 });
  try { renameSync(join(location, "queue", file), join(location, "claimed", file)); }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
  writeJson(join(location, "claimed", file), { ...readJson(join(location, "claimed", file)), state: "delivering", claimed_at: now() }, true);
  return true;
}

export function acceptDelivery(location, file) {
  const claimed = join(location, "claimed", file);
  const record = readJson(claimed);
  if (!record) return;
  writeJson(join(location, "sent", file), { ...record, state: "accepted", accepted_at: now() }, true);
  rmSync(claimed, { force: true });
}

// `failed` when the agent certainly never received it, `uncertain` when it may have.
export function endDelivery(location, file, state, error) {
  const path = join(location, "claimed", file);
  const record = readJson(path);
  if (record && (record.state ?? "delivering") === "delivering") writeJson(path, { ...record, state, error }, true);
}

// The turn that carried an accepted delivery ended; accepted and completed are kept apart.
export function completeDelivery(location, file, outcome) {
  const path = join(location, "sent", file);
  const record = readJson(path);
  if (record && !record.completed) writeJson(path, { ...record, completed: { at: now(), ...outcome } }, true);
}

// Settles claims whose runner has exited from its ACP transcript: a reply to the request (or an
// accepted steer) proves receipt; an unanswered request stays uncertain; a claim never handed to
// ACP has failed. Without a complete transcript (e.g. a Tern pane) the claim stays uncertain.
export function reconcile(location) {
  const claims = promptFiles(join(location, "claimed"))
    .filter((file) => stateOf("claimed", readJson(join(location, "claimed", file)) ?? {}) === "delivering");
  if (!claims.length || !released(location)) return;
  const transcript = existsSync(join(location, "events.jsonl")) ? readEvents(join(location, "events.jsonl")) : undefined;
  for (const file of claims) {
    const ids = [deliveryRpc(file, "prompt"), deliveryRpc(file, "steer")];
    const frames = (transcript ?? []).filter(({ message }) => ids.includes(message.id));
    const replies = frames.filter(({ direction, message }) => direction === "in" && !message.method);
    const received = replies.find(({ message }) => message.id === ids[0] || ["injected", "startedNewTurn"].includes(message.result?.outcome));
    if (received) {
      acceptDelivery(location, file);
      if (received.message.id === ids[0]) {
        completeDelivery(location, file, { stopReason: received.message.result?.stopReason, error: received.message.error?.message });
      }
    } else if (transcript?.[0]?.seq === 1 && frames.length === 2 * replies.length) {
      endDelivery(location, file, "failed", "the runner exited before the agent received it");
    } else endDelivery(location, file, "uncertain", "the runner exited after handing it to ACP; no reply was recorded");
  }
}

export function nextPrompt(location, { steerOnly = false } = {}) {
  const queue = join(location, "queue");
  return promptFiles(queue)
    .map((file) => ({ file, ...readJson(join(queue, file), {}) }))
    .filter((item) => item.text && (!steerOnly || item.steer))
    .sort((first, second) => Number(second.file === bootstrapFile) - Number(first.file === bootstrapFile)
      || first.at - second.at || first.file.localeCompare(second.file))[0];
}

export function interruptTurn(location, turn) {
  writeJson(join(location, "interrupt.json"), { turn, at: now() });
}
