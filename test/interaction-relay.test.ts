// #6 at the runner (acp-agent) with a recording agent: the agent receives exactly one reply per
// request, an answer the agent stopped waiting for is recorded as withdrawn, and form answers
// meet the declared constraints.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import * as interactions from "../orchestrator/interactions.ts";
import { readJson } from "../orchestrator/lib.ts";
import { interruptTurn, queuePrompt } from "../orchestrator/prompt-queue.ts";
import { dirIdentity } from "../orchestrator/working-copy.ts";
import { eventually } from "./fixtures/runs.ts";
import type { AcpMessage } from "../orchestrator/acp-client.ts";
import type { FieldSchema, Interaction } from "../orchestrator/interactions.ts";
import type { RuntimeRecord } from "../orchestrator/types.ts";

const runner = fileURLToPath(new URL("../bin/acp-agent.ts", import.meta.url));
const agent = fileURLToPath(new URL("fixtures/recording-acp.ts", import.meta.url));

// The headless runner takes prompts from the queue and decisions from the interaction store.
function relay(context: Pick<TestContext, "after">, env: Record<string, string> = {}, { preload }: { preload?: string } = {}) {
  const location = realpathSync(mkdtempSync(join(tmpdir(), "tp-relay-")));
  const config = join(location, "launch.json");
  for (const folder of ["queue", "sent"]) mkdirSync(join(location, folder));
  writeFileSync(config, JSON.stringify({ id: "relay", cwd: location, identity: dirIdentity(location), profile: "codex",
    adapter: { command: process.execPath, args: [agent] } }));
  const nodeOptions: string[] = [];
  if (preload) {
    const file = join(location, "preload.mjs");
    writeFileSync(file, preload);
    nodeOptions.push("--import", file);
  }
  const child = spawn(process.execPath, [...nodeOptions, runner, config, "tp-launch-relay"], { cwd: location, env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "inherit"] });
  const closed = once(child, "close");
  context.after(async () => {
    child.kill("SIGTERM");
    await closed;
    rmSync(location, { recursive: true, force: true });
  });
  const received = () => existsSync(join(location, "received.jsonl"))
    ? readFileSync(join(location, "received.jsonl"), "utf8").trim().split("\n").map((line): AcpMessage => JSON.parse(line)) : [];
  const ask = async (text: string) => {
    await eventually(() => runtime().state === "idle");
    queuePrompt(location, text, text);
  };
  const wire = () => existsSync(join(location, "wire.jsonl"))
    ? readFileSync(join(location, "wire.jsonl"), "utf8").trim().split("\n").map((line): AcpMessage => JSON.parse(line)) : [];
  const runtime = () => readJson<RuntimeRecord>(join(location, "runtime.json"), {});
  return { location, received, ask, wire, runtime };
}

test("#6 M5: an answer recorded but not yet sent when the agent withdraws the request is withdrawn, and nothing reaches the agent", async (context) => {
  // The next poll for recorded decisions comes well after the agent withdrew the request.
  const { location, received, ask } = relay(context, { TP_RUNNER_POLL_MS: "5000" });
  await ask("form");
  const [form] = await eventually(() => interactions.list(location).length && interactions.list(location)) as Interaction[];
  interactions.decide(location, form.id, interactions.check(form, interactions.fromFlags(form, { text: "4" })));
  assert.equal(interactions.read(location, form.id)!.state, "decided");
  writeFileSync(join(location, "withdraw"), "");
  const withdrawn = await eventually(() => interactions.read(location, form.id)!.state === "withdrawn" && interactions.read(location, form.id)) as Interaction;
  assert.equal(withdrawn.delivery!.reason, "the agent withdrew it");
  assert.deepEqual(withdrawn.decision!.content, { rows: 4 }, "the first decision is kept unchanged");
  await sleep(500);
  assert.deepEqual(received(), []);
});

test("#6 M4: form answers must meet every constraint the request declares; a refused answer leaves it pending", () => {
  const form = (property: FieldSchema, required = ["v"]) => ({ method: "elicitation/create", params: { mode: "form", requestedSchema: { type: "object", required, properties: { v: property } } } }) as Partial<Interaction> as Interaction;
  const answer = (property: FieldSchema, text: string) => interactions.check(form(property), interactions.fromFlags(form(property), { text }));
  const refused: [FieldSchema, string, RegExp][] = [
    [{ type: "integer", minimum: 1, maximum: 5 }, "6", /v must be at most 5/],
    [{ type: "integer", minimum: 1, maximum: 5 }, "0", /v must be at least 1/],
    [{ type: "integer" }, "2.5", /v must be an integer/],
    [{ type: "number", exclusiveMinimum: 0 }, "0", /v must be greater than 0/],
    [{ type: "number", exclusiveMaximum: 1 }, "1", /v must be less than 1/],
    [{ type: "number", multipleOf: 0.5 }, "0.3", /v must be a multiple of 0.5/],
    [{ type: "string", minLength: 3 }, "ab", /v must be at least 3 characters/],
    [{ type: "string", maxLength: 2 }, "abc", /v must be at most 2 characters/],
    [{ type: "string", pattern: "^[A-Z]+$" }, "abc", /v must be text matching/],
    [{ type: "string", format: "email" }, "nobody", /v must be a valid email/],
    [{ type: "string", format: "uri" }, "not a uri", /v must be a valid uri/],
    [{ type: "string", format: "date" }, "2026-13-45", /v must be a valid date/],
    [{ type: "string", format: "date-time" }, "yesterday", /v must be a valid date-time/],
    [{ type: "string", enum: ["a", "b"] }, "c", /v must be one of: a, b/],
    [{ type: "array", minItems: 2, items: { type: "string", enum: ["a", "b", "c"] } }, "a", /v must be at least 2 choices/],
    [{ type: "array", maxItems: 1, items: { type: "string", enum: ["a", "b"] } }, "a, b", /v must be at most 1 choices/],
    [{ type: "array", uniqueItems: true, items: { type: "string", enum: ["a", "b"] } }, "a, a", /v must be distinct choices/],
    [{ type: "array", items: { anyOf: [{ const: "a", title: "A" }] } }, "z", /v must be a list of: a/],
    [{ type: "boolean" }, "maybe", /v must be true or false/],
  ];
  for (const [property, text, error] of refused) assert.throws(() => answer(property, text), error, `${JSON.stringify(property)} took ${text}`);
  // Calendar dates, RFC 3339 offsets and decimal steps, through the CLI flags and a native reply.
  const native = (property: FieldSchema, value: unknown) => interactions.check(form(property), interactions.fromReply(form(property), { result: { action: "accept", content: { v: value } } }));
  for (const [property, text, error] of [
    [{ type: "string", format: "date" }, "2025-02-29", /valid date/],
    [{ type: "string", format: "date-time" }, "2025-01-01T09:00:00", /valid date-time/],
    [{ type: "string", format: "date-time" }, "2025-02-30T09:00:00Z", /valid date-time/],
    [{ type: "string", format: "date-time" }, "2025-01-01T24:00:00Z", /valid date-time/],
    [{ type: "number", multipleOf: 0.1 }, "0.35", /multiple of 0.1/],
  ] as [FieldSchema, string, RegExp][]) {
    assert.throws(() => answer(property, text), error, `CLI took ${text}`);
    assert.throws(() => native(property, property.type === "number" ? Number(text) : text), error, `native reply took ${text}`);
  }
  for (const [property, text] of [
    [{ type: "string", format: "date" }, "2024-02-29"],
    [{ type: "string", format: "date-time" }, "2025-01-01T09:00:00Z"],
    [{ type: "string", format: "date-time" }, "2025-01-01T09:00:00.250+08:00"],
    [{ type: "number", multipleOf: 0.1 }, "0.3"],
    [{ type: "number", multipleOf: 0.01 }, "1.15"],
  ] as [FieldSchema, string][]) {
    const value = property.type === "number" ? Number(text) : text;
    assert.deepEqual(answer(property, text), { action: "accept", content: { v: value } }, `CLI refused ${text}`);
    assert.deepEqual(native(property, value), { action: "accept", content: { v: value } }, `native reply refused ${text}`);
  }
  assert.deepEqual(answer({ type: "integer", minimum: 1, maximum: 5 }, "5"), { action: "accept", content: { v: 5 } });
  assert.deepEqual(answer({ type: "string", minLength: 3, pattern: "^[A-Z]+$" }, "ABC"), { action: "accept", content: { v: "ABC" } });
  assert.deepEqual(answer({ type: "string", format: "date" }, "2026-12-07"), { action: "accept", content: { v: "2026-12-07" } });
  assert.deepEqual(answer({ type: "array", minItems: 2, items: { type: "string", enum: ["a", "b"] } }, "a, b"), { action: "accept", content: { v: ["a", "b"] } });
  assert.deepEqual(answer({ type: "number", multipleOf: 0.5, exclusiveMinimum: 0 }, "1.5"), { action: "accept", content: { v: 1.5 } });
  // A native frontend's reply goes through the same check.
  const record = form({ type: "integer", maximum: 5 });
  assert.throws(() => interactions.check(record, interactions.fromReply(record, { result: { action: "accept", content: { v: 9 } } })), /at most 5/);
  // Missing a required field, or answering one that was not asked, is refused.
  const two = { method: "elicitation/create", params: { mode: "form", requestedSchema: { required: ["a"], properties: { a: { type: "string" }, b: { type: "string" } } } } } as Partial<Interaction> as Interaction;
  assert.throws(() => interactions.check(two, interactions.fromFlags(two, { text: "{\"b\":\"x\"}" })), /missing required fields: a/);
  assert.throws(() => interactions.check(two, interactions.fromFlags(two, { text: "{\"a\":\"x\",\"c\":1}" })), /c is not a requested field/);
});

test("#6 M2: a question the agent sends after the stop of its turn is answered as cancelled at once, and the session takes the next turn", async (context) => {
  const { location, wire, received, runtime } = relay(context);
  await eventually(() => runtime().state === "idle");
  queuePrompt(location, "late form", "late");
  const { turn } = await eventually(() => runtime().state === "working" && runtime().turn && runtime()) as RuntimeRecord;
  // thread stop --turn publishes the interrupt before deciding the turn's pending requests.
  interruptTurn(location, turn);
  interactions.cancelTurn(location, turn);
  // The agent's question crosses the cancel; the runner answers it as cancelled and the turn ends.
  await eventually(() => runtime().state === "idle");
  const [late] = interactions.list(location);
  assert.equal(late.state, "cancelled");
  assert.equal(late.turn, turn);
  assert.deepEqual(wire().filter(({ method, result }) => method === "session/cancel" || result).map(({ method, id, result }) => method ?? [id, result]),
    ["session/cancel", ["late", { action: "cancel" }]]);
  // The next turn uses the same session and its question waits for a person.
  queuePrompt(location, "form", "next");
  await eventually(() => runtime().state === "blocked");
  const next = interactions.list(location).find(({ id }) => id !== late.id)!;
  assert.equal(next.state, "pending");
  assert.notEqual(next.turn, turn);
  assert.equal(runtime().session, "fixture");
  assert.equal(received().length, 1);
});

test("a stop published between the runner's interrupt check and decision read sends cancel first", async (context) => {
  const { location, wire, runtime } = relay(context, {}, { preload: `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
const interrupt = join(process.cwd(), "interrupt.json"), read = fs.readFileSync;
fs.readFileSync = (file, ...args) => {
  try { return read(file, ...args); }
  catch (error) {
    if (file === interrupt && error.code === "ENOENT" && fs.existsSync("arm-interrupt-read")) {
      fs.unlinkSync("arm-interrupt-read");
      fs.writeFileSync("interrupt-read", "");
      const lock = new Int32Array(new SharedArrayBuffer(4)), deadline = Date.now() + 45_000;
      while (!fs.existsSync("release-interrupt-read")) {
        if (Date.now() >= deadline) throw new Error("timed out waiting to release the interrupt read");
        Atomics.wait(lock, 0, 0, 10);
      }
    }
    throw error;
  }
};
syncBuiltinESMExports();
` });
  await eventually(() => runtime().state === "idle");
  queuePrompt(location, "form", "race");
  await eventually(() => runtime().state === "blocked");
  const { turn } = runtime();
  assert.ok(turn);
  writeFileSync(join(location, "arm-interrupt-read"), "");
  try {
    await eventually(() => existsSync(join(location, "interrupt-read")));
    interruptTurn(location, turn);
    interactions.cancelTurn(location, turn);
  } finally { writeFileSync(join(location, "release-interrupt-read"), ""); }
  await eventually(() => runtime().state === "idle" && wire().some(({ id, result }) => id === "form" && result));
  assert.deepEqual(wire().filter(({ method, id }) => method === "session/cancel" || id === "form").map(({ method, result }) => method ?? result),
    ["session/cancel", { action: "cancel" }]);
});

test("#6 M5: a reply whose write to the agent fails (EPIPE) is recorded as failed, never as delivered", async (context) => {
  const { location, received, ask } = relay(context);
  await ask("close");
  const [form] = await eventually(() => existsSync(join(location, "closed")) && interactions.list(location).length && interactions.list(location)) as Interaction[];
  interactions.decide(location, form.id, interactions.check(form, interactions.fromFlags(form, { text: "3" })));
  const failed = await eventually(() => ["failed", "answered"].includes(interactions.read(location, form.id)!.state) && interactions.read(location, form.id)) as Interaction;
  assert.equal(failed.state, "failed");
  assert.match(failed.delivery!.reason!, /could not be written to the agent: .*EPIPE/);
  assert.deepEqual(failed.decision!.content, { rows: 3 });
  assert.deepEqual(received(), []);
});

