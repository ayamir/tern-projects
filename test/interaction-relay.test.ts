// #6 at the runner (bin/acp-agent.ts) with a native frontend on its stdin and a recording agent:
// the agent receives exactly one reply per request whichever connection answers, an answer the
// agent stopped waiting for is recorded as withdrawn, and form answers meet the declared constraints.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import * as interactions from "../orchestrator/interactions.ts";
import { readJson } from "../orchestrator/lib.ts";
import { interruptTurn, queuePrompt } from "../orchestrator/prompt-queue.ts";
import { dirIdentity } from "../orchestrator/working-copy.ts";
import { eventually } from "./fixtures/runs.ts";
import type { AcpMessage, TurnResult } from "../orchestrator/acp-client.ts";
import type { FieldSchema, Interaction } from "../orchestrator/interactions.ts";
import type { RuntimeRecord } from "../orchestrator/types.ts";

const runner = fileURLToPath(new URL("../bin/acp-agent.ts", import.meta.url));
const agent = fileURLToPath(new URL("fixtures/recording-acp.ts", import.meta.url));

// The runner with a native frontend on its stdin (a Tern pane whose key input goes nowhere), or
// headless, as an independent launch whose own client takes prompts from the queue.
function relay(context: Pick<TestContext, "after">, env: Record<string, string> = {},
    { headless = false, preload }: { headless?: boolean; preload?: string } = {}) {
  const location = realpathSync(mkdtempSync(join(tmpdir(), "tp-relay-")));
  const config = join(location, "launch.json");
  for (const folder of ["queue", "sent"]) mkdirSync(join(location, folder));
  writeFileSync(config, JSON.stringify({ id: "relay", cwd: location, identity: dirIdentity(location), profile: "codex",
    adapter: { command: process.execPath, args: [agent] }, ...(headless ? { executor: "run" } : { tern: { command: "/usr/bin/true" } }) }));
  const nodeOptions: string[] = [];
  if (preload) {
    const file = join(location, "preload.mjs");
    writeFileSync(file, preload);
    nodeOptions.push("--import", file);
  }
  const child = spawn(process.execPath, [...nodeOptions, runner, config, "tp-launch-relay"], { cwd: location, env: { ...process.env, ...env, ...(!headless && { TERN_PANE: "1" }) }, stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(child, "close");
  const toFrontend: AcpMessage[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => toFrontend.push(JSON.parse(line)));
  context.after(async () => {
    // A headless runner does not read its stdin; SIGTERM stops either kind.
    child.stdin.end();
    child.kill("SIGTERM");
    await closed;
    rmSync(location, { recursive: true, force: true });
  });
  const send = (frame: AcpMessage) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
  const received = () => existsSync(join(location, "received.jsonl"))
    ? readFileSync(join(location, "received.jsonl"), "utf8").trim().split("\n").map((line): AcpMessage => JSON.parse(line)) : [];
  const ask = async (id: string, text: string) => {
    send({ id, method: "session/prompt", params: { sessionId: "fixture", prompt: [{ type: "text", text }] } });
  };
  const wire = () => existsSync(join(location, "wire.jsonl"))
    ? readFileSync(join(location, "wire.jsonl"), "utf8").trim().split("\n").map((line): AcpMessage => JSON.parse(line)) : [];
  const runtime = () => readJson<RuntimeRecord>(join(location, "runtime.json"), {});
  return { location, send, received, ask, toFrontend, wire, runtime };
}

test("#6 M1: after another connection's answer reaches the agent, a late native reply to the same request is dropped; other replies pass", async (context) => {
  const { location, send, received, ask, toFrontend } = relay(context);
  await ask("p1", "form");
  const [form] = await eventually(() => interactions.list(location).length && interactions.list(location)) as Interaction[];
  interactions.decide(location, form.id, interactions.check(form, interactions.fromFlags(form, { text: "3" })));
  await eventually(() => received().length === 1);
  // The native frontend answers the same request the opposite way, too late.
  send({ id: "form", result: { action: "decline" } });
  // A reply to an ordinary client request still reaches the agent.
  await ask("p2", "fs");
  await eventually(() => toFrontend.some(({ id }) => id === "fs-1"));
  send({ id: "fs-1", result: { content: "file text" } });
  await eventually(() => received().length >= 2);
  await sleep(500);
  assert.deepEqual(received().map(({ id, result }) => [id, result]), [
    ["form", { action: "accept", content: { rows: 3 } }],
    ["fs-1", { content: "file text" }],
  ]);
  const settled = interactions.read(location, form.id)!;
  assert.equal(settled.state, "answered");
  assert.equal(settled.delivery!.state, "delivered");
  assert.deepEqual(settled.decision!.content, { rows: 3 });
});

test("#6 M5: an answer recorded but not yet sent when the agent withdraws the request is withdrawn, and nothing reaches the agent", async (context) => {
  // The runner does not poll for recorded decisions during this test.
  const { location, send, received, ask } = relay(context, { TP_RUNNER_POLL_MS: "600000" });
  await ask("p1", "form");
  const [form] = await eventually(() => interactions.list(location).length && interactions.list(location)) as Interaction[];
  interactions.decide(location, form.id, interactions.check(form, interactions.fromFlags(form, { text: "4" })));
  assert.equal(interactions.read(location, form.id)!.state, "decided");
  send({ method: "withdraw", params: { requestId: "form" } });
  const withdrawn = await eventually(() => interactions.read(location, form.id)!.state === "withdrawn" && interactions.read(location, form.id)) as Interaction;
  assert.equal(withdrawn.delivery!.reason, "the agent withdrew it");
  assert.deepEqual(withdrawn.decision!.content, { rows: 4 }, "the first decision is kept unchanged");
  // A late native answer to the withdrawn request is dropped as well.
  send({ id: "form", result: { action: "accept", content: { rows: 2 } } });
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
  const { location, wire, received, runtime } = relay(context, {}, { headless: true });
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
  const { location, wire, runtime } = relay(context, {}, { headless: true, preload: `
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

test("#6 M2: a question arriving before the runner polled the recorded stop takes that stop first and is cancelled", async (context) => {
  // The runner does not poll: only the arriving request can take the interrupt file.
  const { location, send, received, ask, runtime, toFrontend } = relay(context, { TP_RUNNER_POLL_MS: "600000" });
  await ask("p1", "late form");
  const { turn } = await eventually(() => runtime().turn && runtime()) as RuntimeRecord;
  interactions.cancelTurn(location, turn);
  interruptTurn(location, turn);
  // The frontend's own cancel reaches the agent, whose question crosses it.
  send({ method: "session/cancel", params: { sessionId: "fixture" } });
  await eventually(() => received().length === 1);
  assert.deepEqual(received().map(({ id, result }) => [id, result]), [["late", { action: "cancel" }]]);
  assert.equal(existsSync(join(location, "interrupt.json")), false, "the arriving request took the interrupt");
  const [late] = interactions.list(location);
  assert.equal(late.state, "cancelled");
  assert.ok(!toFrontend.some(({ id }) => id === "late"), "the frontend is not asked a cancelled question");
  // The turn ends (this frontend never opened a session, so the runner reports no idle state).
  await eventually(() => toFrontend.some(({ id, result }) => id === "p1" && (result as TurnResult | undefined)?.stopReason === "cancelled") && !runtime().turn);
  await ask("p2", "form");
  await eventually(() => runtime().state === "blocked");
  assert.equal(interactions.list(location).find(({ id }) => id !== late.id)!.state, "pending");
});

test("#6 M2: a native reply arriving after the stop was recorded but before the runner polled is not delivered; the interrupt goes first", async (context) => {
  const { location, send, received, ask } = relay(context, { TP_RUNNER_POLL_MS: "600000" });
  await ask("p1", "form");
  const [form] = await eventually(() => interactions.list(location).length && interactions.list(location)) as Interaction[];
  interactions.decide(location, form.id, interactions.check(form, interactions.fromFlags(form, { text: "3" })));
  interactions.cancelTurn(location, form.turn);
  interruptTurn(location, form.turn);
  send({ id: "form", result: { action: "decline" } });
  const settled = await eventually(() => interactions.read(location, form.id)!.state === "withdrawn" && interactions.read(location, form.id)) as Interaction;
  assert.match(settled.delivery!.reason!, /its turn was interrupted before the answer was sent/);
  assert.deepEqual(received().map(({ id, result }) => [id, result]), [["form", { action: "cancel" }]]);
  assert.equal(existsSync(join(location, "interrupt.json")), false, "the reply path took the interrupt");
  // The turn ends; the next one asks again and its question stays pending.
  send({ method: "finish" });
  await ask("p2", "form");
  await eventually(() => interactions.list(location).length === 2);
  assert.equal(interactions.list(location).find(({ id }) => id !== form.id)!.state, "pending");
});

test("#6 M5: a reply whose write to the agent fails (EPIPE) is recorded as failed, never as delivered", async (context) => {
  const { location, received, ask } = relay(context);
  await ask("p1", "close");
  const [form] = await eventually(() => existsSync(join(location, "closed")) && interactions.list(location).length && interactions.list(location)) as Interaction[];
  interactions.decide(location, form.id, interactions.check(form, interactions.fromFlags(form, { text: "3" })));
  const failed = await eventually(() => ["failed", "answered"].includes(interactions.read(location, form.id)!.state) && interactions.read(location, form.id)) as Interaction;
  assert.equal(failed.state, "failed");
  assert.match(failed.delivery!.reason!, /could not be written to the agent: .*EPIPE/);
  assert.deepEqual(failed.decision!.content, { rows: 3 });
  assert.deepEqual(received(), []);
});

test("#6 S2: an ordinary request reusing the ID of a resolved question gets its reply; only late replies to the question are dropped", async (context) => {
  const { location, send, received, ask, toFrontend } = relay(context);
  await ask("p1", "form");
  const [form] = await eventually(() => interactions.list(location).length && interactions.list(location)) as Interaction[];
  interactions.decide(location, form.id, interactions.check(form, interactions.fromFlags(form, { text: "2" })));
  await eventually(() => received().length === 1);
  send({ id: "form", result: { action: "decline" } });
  await ask("p2", "echo");
  await eventually(() => toFrontend.some(({ id, method }) => id === "form" && method === "fixture/echo"));
  send({ id: "form", result: { echoed: true } });
  await eventually(() => received().length === 2);
  await sleep(300);
  assert.deepEqual(received().map(({ id, result }) => [id, result]), [["form", { action: "accept", content: { rows: 2 } }], ["form", { echoed: true }]]);
});
