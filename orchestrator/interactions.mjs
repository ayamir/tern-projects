// Requests that need a person: permission approvals and structured questions (form elicitations).
// The launch's runner records each one under <launch>/interactions/<id>.json when the agent asks,
// so it stays pending with no frontend attached and any later connection can find and answer it.
// The one decision is <id>.decision.json, created exclusively: of several connections answering,
// or the runner cancelling or expiring the request, exactly one decides. Only that decision, checked
// against what the request offered, reaches the agent. The Worker cannot write here: its sandbox
// gets the project directory read-only.
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { now, readJson, writeJson } from "./lib.mjs";

export const methods = new Set(["session/request_permission", "elicitation/create"]);
export const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const folder = (location) => join(location, "interactions");
const file = (location, id, suffix = "") => join(folder(location), `${id}${suffix}.json`);
const permission = (record) => record.method === "session/request_permission";

// The public view of a request: what it asks and the options or input it takes.
function view({ params = {}, method, ...record }, decision) {
  const state = !decision ? "pending" : decision.outcome ?? (record.answered_at ? "answered" : "decided");
  return {
    ...record, state, method, kind: method === "session/request_permission" ? "permission" : "input",
    ...(params.toolCall && { title: params.toolCall.title }), ...(params.message && { message: params.message }),
    ...(params.options && { options: params.options.map(({ optionId, name, kind }) => ({ optionId, name, kind })) }),
    ...(params.requestedSchema && { schema: params.requestedSchema }), ...(params.mode && { mode: params.mode }),
    ...(decision && { decision }), params,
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
  return record ? view(record, readJson(file(location, id, ".decision"))) : null;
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

export function answered(location, id) {
  const path = file(location, id);
  writeJson(path, { ...readJson(path), answered_at: now() }, true);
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

function field(name, schema, value) {
  const fail = (expected) => { throw new Error(`${name} must be ${expected}`); };
  if (schema.type === "string") {
    if (typeof value !== "string") fail("text");
    const allowed = choices(schema);
    if (allowed && !allowed.includes(value)) fail(`one of: ${allowed.join(", ")}`);
    return value;
  }
  if (schema.type === "number" || schema.type === "integer") {
    const number = typeof value === "string" && value.trim() ? Number(value) : value;
    if (typeof number !== "number" || !Number.isFinite(number) || (schema.type === "integer" && !Number.isInteger(number))) fail(`a ${schema.type}`);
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

export const describe = (decision) => decision.option !== undefined ? `--option ${decision.option}`
  : decision.content ? `--text ${JSON.stringify(decision.content)}` : `--option ${decision.action}`;
