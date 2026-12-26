// A Codex app-server that only answers account/rateLimits/read, from $TP_FIXTURE_CODEX_QUOTA.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

let initialized = false;
const emit = (message: unknown): void => console.log(JSON.stringify(message));

createInterface({ input: process.stdin }).on("line", (line) => {
  const { method, id }: { method?: string; id?: number } = JSON.parse(line);
  if (method === "initialize") emit({ id, result: {} });
  if (method === "initialized") initialized = true;
  if (method !== "account/rateLimits/read") return;
  assert.equal(initialized, true);
  assert.equal(process.env.MODEL_PROVIDER, "openai");
  try { emit({ id, result: JSON.parse(readFileSync(process.env.TP_FIXTURE_CODEX_QUOTA!, "utf8")) }); }
  catch { emit({ id, error: { code: -32000, message: "Fixture quota unavailable" } }); }
});
