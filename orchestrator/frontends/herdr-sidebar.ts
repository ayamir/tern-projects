import { HEAD_MARK } from "./herdr-agent-reporter.ts";
import { HOME_MARK } from "./herdr-workspaces.ts";

interface Token { text: string; start: number; end: number }
interface Entry { key: string[]; value: Token[] }
interface Edit { start: number; end: number; text: string }

// Track the locations of TOML values. Herdr validates the complete edited file.
function tokens(source: string): Token[] {
  const pattern = /"""(?:\\[\s\S]|(?!""")[^\\])*"{3,5}|'''(?:(?!''')[\s\S])*'{3,5}|"(?:\\[^\r\n]|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*|\n|[.\[\]{},=]|[^\s.\[\]{},=#"']+/gu;
  return [...source.matchAll(pattern)].filter(([text]) => !text.startsWith("#"))
    .map(({ 0: text, index }) => ({ text, start: index, end: index + text.length }));
}

function split(input: Token[], separator: string): Token[][] {
  const groups: Token[][] = [];
  let depth = 0, current: Token[] = [];
  for (const token of input) {
    if (token.text === separator && depth === 0) {
      if (current.length) groups.push(current);
      current = [];
      continue;
    }
    if (token.text === "[" || token.text === "{") depth++;
    if (token.text === "]" || token.text === "}") depth--;
    if (token.text !== "\n") current.push(token);
  }
  if (current.length) groups.push(current);
  return groups;
}

function unquote(text: string): string {
  if (text.startsWith("'")) return text.slice(1, -1);
  if (!text.startsWith('"')) return text;
  try { return JSON.parse(text.replace(/(?<!\\)\\U0000([a-fA-F0-9]{4})/g, "\\u$1")); }
  catch { return text; }
}

const keyOf = (input: Token[]) => input.filter(({ text }) => text !== ".").map(({ text }) => unquote(text));
const startsWith = (key: string[], prefix: string[]) => prefix.length <= key.length && prefix.every((part, index) => key[index] === part);
const equal = (a: string[], b: string[]) => a.length === b.length && startsWith(a, b);
const entries = (table: Token[]) => split(table.slice(1, -1), ",").map(field);
const get = (table: Token[], key: string) => entries(table).find((entry) => equal(entry.key, [key]))?.value;

function field(statement: Token[]): Entry {
  const at = statement.findIndex(({ text }) => text === "=");
  if (at < 1 || at === statement.length - 1) throw new Error("Cannot locate a TOML setting in the Herdr configuration");
  return { key: keyOf(statement.slice(0, at)), value: statement.slice(at + 1) };
}

function settings(source: string, target: string[]) {
  const assigned: Entry[] = [], headers: { key: string[]; end: number }[] = [];
  let section: string[] = [];
  const add = ({ key, value }: Entry) => {
    assigned.push({ key, value });
    if (key.length < target.length && startsWith(target, key) && value[0]?.text === "{") {
      for (const entry of entries(value)) add({ key: [...key, ...entry.key], value: entry.value });
    }
  };
  for (const statement of split(tokens(source), "\n")) {
    if (statement[0].text === "[") {
      const arrayTable = statement[1]?.text === "[";
      section = arrayTable ? ["", ...keyOf(statement.slice(2, -2))] : keyOf(statement.slice(1, -1));
      if (!arrayTable) headers.push({ key: section, end: statement.at(-1)!.end });
    } else {
      const { key, value } = field(statement);
      add({ key: [...section, ...key], value });
    }
  }
  return { assigned, headers };
}

const ruleFor = (mark: string) => `{ contains = ${JSON.stringify(mark)}, bold = true }`;
const styledName = (token: string, mark: string) => `{ token = "${token}", ${token === "agent" ? "bold = false, dim = false, " : ""}rules = [${ruleFor(mark)}] }`;
const sub = '{ token = "$tp_sub", dim = true }';

function editCard(source: string, target: string[], kind: "agents" | "spaces", override = false): string {
  const { assigned, headers } = settings(source, target), edits: Edit[] = [];
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const agent = kind === "agents";
  const name = agent ? "agent" : "workspace", mark = agent ? HEAD_MARK : HOME_MARK;
  const existing = assigned.find(({ key }) => equal(key, target))?.value;
  const insert = (start: number, text: string) => edits.push({ start, end: start, text });
  const replace = (input: Token[], text: string) => edits.push({ start: input[0].start, end: input.at(-1)!.end, text });
  const append = (input: Token[], text: string) => {
    const close = input.at(-1)!, previous = input.at(-2)!;
    const populated = input.length > 2, comma = populated && previous.text !== ",";
    const line = source.lastIndexOf("\n", close.start - 1) + 1;
    const indentation = source.slice(line, close.start);
    if (input[0].text === "[" && line > previous.end && /^[ \t]*$/.test(indentation)) {
      if (comma) insert(previous.end, ",");
      insert(line, `${indentation}  ${text},${eol}`);
    } else insert(previous.end, `${comma ? ", " : populated ? " " : ""}${text}`);
  };
  const setTrue = (table: Token[], name: string) => {
    const found = get(table, name);
    if (!found) append(table, `${name} = true`);
    else if (found[0].text !== "true") replace(found, "true");
  };

  if (existing) {
    if (existing[0].text !== "[") throw new Error(`Herdr ${target.join(".")} must be a row array`);
    let hasName = false, hasSub = false;
    for (const row of split(existing.slice(1, -1), ",")) {
      for (const token of split(row.slice(1, -1), ",")) {
        const styled = token[0].text === "{", value = unquote(styled ? get(token, "token")?.[0].text ?? "" : token[0].text);
        if (value === name) {
          hasName = true;
          if (!styled) replace(token, styledName(name, mark));
          else {
            const rules = get(token, "rules");
            if (!rules) append(token, `rules = [${ruleFor(mark)}]`);
            else {
              const rule = split(rules.slice(1, -1), ",").find((rule) => unquote(get(rule, "contains")?.[0].text ?? "") === mark);
              if (rule) setTrue(rule, "bold");
              else append(rules, ruleFor(mark));
            }
          }
        } else if (agent && value === "$tp_sub") {
          hasSub = true;
          if (styled) setTrue(token, "dim");
          else replace(token, sub);
        }
      }
    }
    const moreRows = [...(!hasName ? [`[${styledName(name, mark)}]`] : []), ...(agent && !hasSub ? [`[${sub}]`] : [])];
    if (moreRows.length) append(existing, moreRows.join(", "));
  } else if (!override) {
    const rows = agent ? `[["state_icon", ${styledName(name, mark)}, "state_text"], [${sub}]]`
      : `[["state_icon", ${styledName(name, mark)}, { token = "branch", dim = true }, "git_status"]]`;
    const parent = assigned.filter(({ key, value }) => key.length < target.length && startsWith(target, key) && value[0].text === "{")
      .sort((a, b) => b.key.length - a.key.length)[0];
    const section = target.slice(0, -1);
    const header = headers.filter(({ key }) => startsWith(section, key)).sort((a, b) => b.key.length - a.key.length)[0];
    if (parent) append(parent.value, `${target.slice(parent.key.length).join(".")} = ${rows}`);
    else if ((header && equal(header.key, section)) || assigned.some(({ key }) => startsWith(key, section))) {
      const end = header ? source.indexOf("\n", header.end) : -1;
      const at = header ? end < 0 ? source.length : end + 1 : source.startsWith("\uFEFF") ? 1 : 0;
      const leading = header && end < 0 ? eol : "";
      insert(at, `${leading}${target.slice(header?.key.length ?? 0).join(".")} = ${rows}${eol}`);
    } else {
      const separator = source ? (source.endsWith(eol) ? eol : eol + eol) : "";
      insert(source.length, `${separator}[${section.join(".")}]${eol}rows = ${rows}${eol}`);
    }
  }
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
    source = source.slice(0, start) + text + source.slice(end);
  }
  return source;
}

export function sidebarConfig(source: string): string {
  const base = ["ui", "sidebar"];
  const agents = editCard(source, [...base, "agents", "rows"], "agents");
  const overridden = editCard(agents, [...base, "agents", "rows_by_agent", "tp"], "agents", true);
  return editCard(overridden, [...base, "spaces", "rows"], "spaces");
}
