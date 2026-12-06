// Per-launch prompt queue and turn control files, shared by every execution backend.
// A prompt waits in queue/ until its runner hands it to the agent, then moves to sent/.
import { readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { now, readJson, sha256, writeJson } from "./lib.mjs";

export const promptFiles = (dir) => readdirSync(dir).filter((file) => /^[a-f0-9]{64}\.json$/.test(file));
export const bootstrapFile = `${sha256("launch")}.json`;

// Carries undelivered and delivered prompts (except the launch prompt) into a new launch.
export function carryPrompts(from, to) {
  for (const folder of ["queue", "sent"]) {
    for (const file of promptFiles(join(from, folder))) {
      if (file !== bootstrapFile) writeJson(join(to, folder, file), readJson(join(from, folder, file)), true);
    }
  }
}

export function promptReceipt(location, key, { sentOnly = false } = {}) {
  const file = `${sha256(key)}.json`;
  if (!sentOnly) {
    const queued = readJson(join(location, "queue", file));
    if (queued) return queued;
  }
  return readJson(join(location, "sent", file));
}

export function queuePrompt(location, text, key, { steer = false } = {}) {
  const clean = text.trim();
  if (!clean || Buffer.byteLength(clean) > 128 * 1024 || clean.includes("\0")) throw new Error("prompt must be nonempty text under 128 KiB");
  const prior = promptReceipt(location, key);
  if (prior) {
    if (prior.text !== clean) throw new Error("prompt request ID already has different text");
    return;
  }
  writeJson(join(location, "queue", `${sha256(key)}.json`), { text: clean, at: Date.now(), ...(steer && { steer }) }, true);
}

export function claimPrompt(location, file) {
  renameSync(join(location, "queue", file), join(location, "sent", file));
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
