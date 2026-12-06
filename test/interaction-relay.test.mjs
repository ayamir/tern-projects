// #6 at the runner (bin/acp-agent.mjs) with a native frontend on its stdin and a recording agent:
// the agent receives exactly one reply per request whichever connection answers, an answer the
// agent stopped waiting for is recorded as withdrawn, and form answers meet the declared constraints.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as interactions from "../orchestrator/interactions.mjs";
import { dirIdentity } from "../orchestrator/working-copy.mjs";
import { eventually } from "./fixtures/runs.mjs";

const runner = fileURLToPath(new URL("../bin/acp-agent.mjs", import.meta.url));
const agent = fileURLToPath(new URL("fixtures/recording-acp.mjs", import.meta.url));

function relay(context, env = {}) {
  const location = realpathSync(mkdtempSync(join(tmpdir(), "tp-relay-")));
  const config = join(location, "launch.json");
  writeFileSync(config, JSON.stringify({ id: "relay", cwd: location, identity: dirIdentity(location), profile: "codex",
    adapter: { command: process.execPath, args: [agent] } }));
  const child = spawn(process.execPath, [runner, config, "tp-launch-relay"], { cwd: location, env: { ...process.env, ...env, TERN_PANE: "1" }, stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(child, "close");
  const toFrontend = [];
  createInterface({ input: child.stdout }).on("line", (line) => toFrontend.push(JSON.parse(line)));
  context.after(async () => {
    child.stdin.end();
    await closed;
    rmSync(location, { recursive: true, force: true });
  });
  const send = (frame) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
  const received = () => existsSync(join(location, "received.jsonl"))
    ? readFileSync(join(location, "received.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  const ask = async (id, text) => {
    send({ id, method: "session/prompt", params: { sessionId: "fixture", prompt: [{ type: "text", text }] } });
  };
  return { location, send, received, ask, toFrontend };
}

test("#6 M1: after another connection's answer reaches the agent, a late native reply to the same request is dropped; other replies pass", async (context) => {
  const { location, send, received, ask, toFrontend } = relay(context);
  await ask("p1", "form");
  const [form] = await eventually(() => interactions.list(location).length && interactions.list(location));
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
  const settled = interactions.read(location, form.id);
  assert.equal(settled.state, "answered");
  assert.equal(settled.delivery.state, "delivered");
  assert.deepEqual(settled.decision.content, { rows: 3 });
});

test("#6 M5: an answer recorded but not yet sent when the agent withdraws the request is withdrawn, and nothing reaches the agent", async (context) => {
  // The runner does not poll for recorded decisions during this test.
  const { location, send, received, ask } = relay(context, { TP_RUNNER_POLL_MS: "600000" });
  await ask("p1", "form");
  const [form] = await eventually(() => interactions.list(location).length && interactions.list(location));
  interactions.decide(location, form.id, interactions.check(form, interactions.fromFlags(form, { text: "4" })));
  assert.equal(interactions.read(location, form.id).state, "decided");
  send({ method: "withdraw", params: { requestId: "form" } });
  const withdrawn = await eventually(() => interactions.read(location, form.id).state === "withdrawn" && interactions.read(location, form.id));
  assert.equal(withdrawn.delivery.reason, "the agent withdrew it");
  assert.deepEqual(withdrawn.decision.content, { rows: 4 }, "the first decision is kept unchanged");
  // A late native answer to the withdrawn request is dropped as well.
  send({ id: "form", result: { action: "accept", content: { rows: 2 } } });
  await sleep(500);
  assert.deepEqual(received(), []);
});

test("#6 M4: form answers must meet every constraint the request declares; a refused answer leaves it pending", () => {
  const form = (property, required = ["v"]) => ({ method: "elicitation/create", params: { mode: "form", requestedSchema: { type: "object", required, properties: { v: property } } } });
  const answer = (property, text) => interactions.check(form(property), interactions.fromFlags(form(property), { text }));
  const refused = [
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
  assert.deepEqual(answer({ type: "integer", minimum: 1, maximum: 5 }, "5"), { action: "accept", content: { v: 5 } });
  assert.deepEqual(answer({ type: "string", minLength: 3, pattern: "^[A-Z]+$" }, "ABC"), { action: "accept", content: { v: "ABC" } });
  assert.deepEqual(answer({ type: "string", format: "date" }, "2026-12-07"), { action: "accept", content: { v: "2026-12-07" } });
  assert.deepEqual(answer({ type: "array", minItems: 2, items: { type: "string", enum: ["a", "b"] } }, "a, b"), { action: "accept", content: { v: ["a", "b"] } });
  assert.deepEqual(answer({ type: "number", multipleOf: 0.5, exclusiveMinimum: 0 }, "1.5"), { action: "accept", content: { v: 1.5 } });
  // A native frontend's reply goes through the same check.
  const record = form({ type: "integer", maximum: 5 });
  assert.throws(() => interactions.check(record, interactions.fromReply(record, { result: { action: "accept", content: { v: 9 } } })), /at most 5/);
  // Missing a required field, or answering one that was not asked, is refused.
  const two = { method: "elicitation/create", params: { mode: "form", requestedSchema: { required: ["a"], properties: { a: { type: "string" }, b: { type: "string" } } } } };
  assert.throws(() => interactions.check(two, interactions.fromFlags(two, { text: "{\"b\":\"x\"}" })), /missing required fields: a/);
  assert.throws(() => interactions.check(two, interactions.fromFlags(two, { text: "{\"a\":\"x\",\"c\":1}" })), /c is not a requested field/);
});
