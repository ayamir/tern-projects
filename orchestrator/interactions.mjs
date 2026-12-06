// Requests that need a person: permission approvals and structured questions (form elicitations).
// The launch's runner records each one under <launch>/interactions/<id>.json when the agent asks,
// so it stays pending with no frontend attached and any later connection can find and answer it.
// The one decision is <id>.decision.json, created exclusively: of several connections answering,
// or the runner cancelling or expiring the request, exactly one decides, and it never changes.
// Whether an answer reached the agent is recorded apart, by the runner, after it sent the reply:
// <id>.delivery.json is "delivered" once the write to the agent completed, "failed" when that
// write failed, or "withdrawn" when the agent stopped waiting first. Only the
// decision, checked against what the request offered, reaches the agent. The Worker cannot write
// here: its sandbox gets the project directory read-only.
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { now, readJson, writeJson } from "./lib.mjs";

export const methods = new Set(["session/request_permission", "elicitation/create"]);
export const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const folder = (location) => join(location, "interactions");
const file = (location, id, suffix = "") => join(folder(location), `${id}${suffix}.json`);
const permission = (record) => record.method === "session/request_permission";

// The public view of a request: what it asks, the options or input it takes, and where it stands:
// pending, cancelled or expired (no answer will be taken), decided (answer not yet sent), answered
// (written to the agent), failed (the write to the agent failed) or withdrawn (the agent stopped
// waiting before the answer was sent).
function view({ params = {}, method, ...record }, decision, delivery) {
  const state = !decision ? "pending" : decision.outcome ?? (delivery?.state === "delivered" ? "answered" : delivery?.state ?? "decided");
  return {
    ...record, state, method, kind: method === "session/request_permission" ? "permission" : "input",
    ...(params.toolCall && { title: params.toolCall.title }), ...(params.message && { message: params.message }),
    ...(params.options && { options: params.options.map(({ optionId, name, kind }) => ({ optionId, name, kind })) }),
    ...(params.requestedSchema && { schema: params.requestedSchema }), ...(params.mode && { mode: params.mode }),
    ...(decision && { decision }), ...(delivery && { delivery }), params,
  };
}

export function open(location, record) {
  mkdirSync(folder(location), { recursive: true, mode: 0o700 });
  const id = randomUUID();
  writeJson(file(location, id), { id, ...record, at: now() }, true);
  return id;
}

export function read(location, id) {
  const record = idPattern.test(id ?? "") && readJson(file(location, id));
  return record ? view(record, readJson(file(location, id, ".decision")), readJson(file(location, id, ".delivery"))) : null;
}

export function list(location) {
  if (!existsSync(folder(location))) return [];
  return readdirSync(folder(location)).filter((name) => idPattern.test(name.slice(0, -5)) && name.endsWith(".json"))
    .map((name) => read(location, name.slice(0, -5))).filter(Boolean).sort((first, second) => first.at.localeCompare(second.at));
}

// Records `decision` unless another one was made first. Returns the decision in force.
export function decide(location, id, decision) {
  const path = file(location, id, ".decision");
  const temp = `${path}.${randomUUID()}`;
  writeJson(temp, { ...decision, at: now() }, true);
  try { linkSync(temp, path); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  finally { rmSync(temp, { force: true }); }
  return readJson(path);
}

// Claims "cancelled" for the turn's requests nobody decided yet, so an answer after the stop is refused.
export function cancelTurn(location, turn) {
  for (const record of list(location)) {
    if (record.state === "pending" && record.turn === turn) decide(location, record.id, { outcome: "cancelled", reason: "its turn was interrupted" });
  }
}

// Where a request stands given its launch's state: with no runner left, a request nobody
// decided has expired and an answer not confirmed as sent is uncertain.
export function settle(record, launchState) {
  if (["starting", "working", "blocked", "idle"].includes(launchState)) return record;
  if (record.state === "pending") return { ...record, state: "expired", reason: `its launch is ${launchState}` };
  if (record.state === "decided") return { ...record, state: "uncertain", reason: `its launch is ${launchState} and delivery was not confirmed` };
  return record;
}

// The runner's record of an answer: "delivered" once its reply was written to the agent,
// "withdrawn" when the agent no longer waited for it.
export function delivered(location, id, state, reason) {
  writeJson(file(location, id, ".delivery"), { state, ...(reason && { reason }), at: now() }, true);
}

// A decision from CLI flags: permissions take an offered option ID; questions take an action,
// or --text as the value of a single-field form or a JSON object for several fields.
export function fromFlags(record, { option, text }) {
  if ((option === undefined) === (text === undefined)) throw new Error("answer with exactly one of --option or --text");
  if (permission(record)) {
    if (text !== undefined) throw new Error("a permission request takes --option");
    return { option };
  }
  if (option !== undefined) return { action: option };
  const names = Object.keys(record.params.requestedSchema?.properties ?? {});
  if (names.length === 1) return { action: "accept", content: { [names[0]]: text } };
  let content;
  try { content = JSON.parse(text); } catch { throw new Error("--text must be a JSON object with the requested fields"); }
  return { action: "accept", content };
}

// A decision from a frontend's own ACP reply to the request.
export function fromReply(record, { result, error }) {
  if (error) return { outcome: "cancelled", reason: error.message ?? "the frontend refused it" };
  if (permission(record)) return result?.outcome?.outcome === "selected" ? { option: result.outcome.optionId } : { outcome: "cancelled", reason: "the frontend cancelled it" };
  return { action: result?.action, ...(result?.action === "accept" && { content: result.content ?? {} }) };
}

const choices = (schema) => (schema.enum ?? schema.oneOf?.map((entry) => entry.const) ?? schema.anyOf?.map((entry) => entry.const))?.map(String);

// Format checks for the string formats ACP v1 forms declare.
const formats = {
  email: (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value),
  uri: (value) => URL.canParse(value),
  date: (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && calendarDay(value),
  // RFC 3339: a real calendar date and time with a required offset (Z or ±HH:MM).
  "date-time": (value) => {
    const parts = /^(\d{4}-\d{2}-\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-](\d{2}):(\d{2}))$/.exec(value);
    if (!parts) return false;
    const [, day, hour, minute, second, offsetHour = "0", offsetMinute = "0"] = parts;
    return calendarDay(day) && Number(hour) < 24 && Number(minute) < 60 && Number(second) <= 60
      && Number(offsetHour) < 24 && Number(offsetMinute) < 60;
  },
};

// A YYYY-MM-DD date that exists in the Gregorian calendar (no rollover such as 2025-02-29).
function calendarDay(value) {
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCFullYear(year);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

// Whether `value` is a whole multiple of `step`, compared as exact decimals (0.3 is a multiple of 0.1).
function multipleOf(value, step) {
  const places = (number) => {
    const [digits, exponent = "0"] = String(number).toLowerCase().split("e");
    return Math.max(0, (digits.split(".")[1] ?? "").length - Number(exponent));
  };
  const scale = Math.max(places(value), places(step));
  if (step <= 0 || Math.abs(value) >= 1e21 || step >= 1e21 || scale > 100) return step > 0 && Number.isInteger(value / step);
  const exact = (number) => BigInt(number.toFixed(scale).replace(".", ""));
  return exact(value) % exact(step) === 0n;
}
const given = (bound) => bound !== undefined && bound !== null;

// One form field against the constraints its schema declares (ACP v1 property schemas).
function field(name, schema, value) {
  const fail = (expected) => { throw new Error(`${name} must be ${expected}`); };
  if (schema.type === "string") {
    if (typeof value !== "string") fail("text");
    const allowed = choices(schema);
    if (allowed && !allowed.includes(value)) fail(`one of: ${allowed.join(", ")}`);
    const length = [...value].length;
    if (given(schema.minLength) && length < schema.minLength) fail(`at least ${schema.minLength} characters`);
    if (given(schema.maxLength) && length > schema.maxLength) fail(`at most ${schema.maxLength} characters`);
    if (given(schema.pattern) && !new RegExp(schema.pattern, "u").test(value)) fail(`text matching ${schema.pattern}`);
    if (given(schema.format)) {
      if (!formats[schema.format]) fail(`in an unsupported format ${schema.format}`);
      if (!formats[schema.format](value)) fail(`a valid ${schema.format}`);
    }
    return value;
  }
  if (schema.type === "number" || schema.type === "integer") {
    const number = typeof value === "string" && value.trim() ? Number(value) : value;
    if (typeof number !== "number" || !Number.isFinite(number) || (schema.type === "integer" && !Number.isInteger(number))) fail(schema.type === "integer" ? "an integer" : "a number");
    if (given(schema.minimum) && number < schema.minimum) fail(`at least ${schema.minimum}`);
    if (given(schema.maximum) && number > schema.maximum) fail(`at most ${schema.maximum}`);
    if (given(schema.exclusiveMinimum) && number <= schema.exclusiveMinimum) fail(`greater than ${schema.exclusiveMinimum}`);
    if (given(schema.exclusiveMaximum) && number >= schema.exclusiveMaximum) fail(`less than ${schema.exclusiveMaximum}`);
    if (given(schema.multipleOf) && !multipleOf(number, schema.multipleOf)) fail(`a multiple of ${schema.multipleOf}`);
    return number;
  }
  if (schema.type === "boolean") {
    if (value === "true" || value === "false") return value === "true";
    if (typeof value !== "boolean") fail("true or false");
    return value;
  }
  if (schema.type === "array") {
    const items = typeof value === "string" ? value.split(",").map((item) => item.trim()).filter(Boolean) : value;
    const allowed = choices(schema.items ?? {});
    if (!Array.isArray(items) || items.some((item) => typeof item !== "string" || (allowed && !allowed.includes(item)))) {
      fail(allowed ? `a list of: ${allowed.join(", ")}` : "a list of text");
    }
    if (given(schema.minItems) && items.length < schema.minItems) fail(`at least ${schema.minItems} choices`);
    if (given(schema.maxItems) && items.length > schema.maxItems) fail(`at most ${schema.maxItems} choices`);
    if (schema.uniqueItems && new Set(items).size !== items.length) fail("distinct choices");
    return items;
  }
  throw new Error(`${name} has an unsupported type ${schema.type}`);
}

// Checks a decision against what the request offered and returns it normalized.
export function check(record, decision) {
  if (decision.outcome) return { outcome: decision.outcome, ...(decision.reason && { reason: decision.reason }) };
  if (permission(record)) {
    const offered = (record.params.options ?? []).map(({ optionId }) => optionId);
    if (!offered.includes(decision.option)) throw new Error(`--option must be one of the offered options: ${offered.join(", ")}`);
    return { option: decision.option };
  }
  if (!["accept", "decline", "cancel"].includes(decision.action)) throw new Error("--option must be accept, decline or cancel");
  if (decision.action !== "accept") return { action: decision.action };
  if (record.params.mode !== "form") return { action: "accept" };
  const schema = record.params.requestedSchema ?? {};
  const properties = schema.properties ?? {};
  const given = decision.content;
  if (!given || typeof given !== "object" || Array.isArray(given)) throw new Error("--text must be a JSON object with the requested fields");
  const content = {};
  for (const [name, value] of Object.entries(given)) {
    if (!Object.hasOwn(properties, name)) throw new Error(`${name} is not a requested field`);
    content[name] = field(name, properties[name], value);
  }
  const missing = (schema.required ?? []).filter((name) => !Object.hasOwn(content, name));
  if (missing.length) throw new Error(`missing required fields: ${missing.join(", ")}`);
  return { action: "accept", content };
}

// The ACP result the agent receives for a decision.
export function reply(record, decision) {
  if (decision.outcome) return permission(record) ? { outcome: { outcome: "cancelled" } } : { action: "cancel" };
  if (permission(record)) return { outcome: { outcome: "selected", optionId: decision.option } };
  return decision.action === "accept" && decision.content ? { action: "accept", content: decision.content } : { action: decision.action };
}

// Equal decisions, ignoring when they were made and the order of fields.
export const same = (first, second) => {
  const key = ({ option, action, content, outcome }) => JSON.stringify([option, action, content && Object.entries(content).sort(), outcome]);
  return key(first) === key(second);
};

// One line per request for text views: the options, or each form field with its type, choices and
// whether it is required.
export function line({ id, kind, title, message, options, schema }) {
  const fields = Object.entries(schema?.properties ?? {}).map(([name, property]) => {
    const allowed = choices(property) ?? choices(property.items ?? {});
    const required = schema.required?.includes(name) ? ", required" : "";
    return `${name} (${property.type}${allowed ? ` of ${allowed.join("|")}` : ""}${required})`;
  });
  const takes = options ? options.map(({ optionId, name }) => `${optionId} (${name})`).join(", ") : `--text ${fields.join(", ") || "(no fields)"} or --option accept|decline|cancel`;
  return [`interaction ${id}`, kind, title ?? message, takes].filter(Boolean).join(" · ");
}

export const describe = (decision) => decision.outcome ? decision.outcome : decision.option !== undefined ? `--option ${decision.option}`
  : decision.content ? `--text ${JSON.stringify(decision.content)}` : `--option ${decision.action}`;
