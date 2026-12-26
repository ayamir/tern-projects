// The TOML subset TP reads and writes: strings, integers, booleans, arrays, [table] and [[table]].
function splitTop(text: string, separator = ","): { parts: string[]; depth: number; string: string | null } {
  const parts: string[] = [];
  let depth = 0, string: string | null = null, start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (string) {
      if (char === "\\" && string === '"') index++;
      else if (char === string) string = null;
    } else if (char === '"' || char === "'") string = char;
    else if (char === "[" || char === "{") depth++;
    else if (char === "]" || char === "}") depth--;
    else if (char === separator && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  return { parts: [...parts, text.slice(start)], depth, string };
}

export type TomlValue = string | number | boolean | TomlValue[];
export type TomlTable = Record<string, TomlValue | Record<string, TomlValue> | Record<string, TomlValue>[]>;

function tomlValue(raw: string, where: string): TomlValue {
  const value = raw.trim();
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  if (value === "true" || value === "false") return value === "true";
  if (/^-?\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
  if (value.startsWith("[") && value.endsWith("]")) {
    return splitTop(value.slice(1, -1)).parts.filter((part) => part.trim()).map((part) => tomlValue(part, where));
  }
  if (value.startsWith('"')) return JSON.parse(value);
  throw new Error(`${where}: unsupported value ${value}`);
}

// The part of a line before a comment that starts outside a string.
function uncommented(line: string): string {
  let string: string | null = null;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (string) {
      if (char === "\\" && string === '"') index++;
      else if (char === string) string = null;
    } else if (char === '"' || char === "'") string = char;
    else if (char === "#") return line.slice(0, index);
  }
  return line;
}

// Tables and settings in source order with their line spans [start, end), so writers can
// change one setting and keep the rest of the text, comments and layout as written.
export interface TomlTableItem { type: "table"; name: string; array: boolean; start: number; end: number }
export interface TomlPairItem { type: "pair"; table: TomlTableItem | null; key: string; raw: string; start: number; end: number }
export type TomlItem = TomlTableItem | TomlPairItem;

export function scanToml(text: string, where = "front matter"): { lines: string[]; items: TomlItem[]; comment: (index: number) => string } {
  const lines = text.split("\n"), items: TomlItem[] = [];
  let table: TomlTableItem | null = null;
  for (let index = 0; index < lines.length; index++) {
    let line = uncommented(lines[index]).trim();
    if (!line) continue;
    const header = /^(?:\[\[([A-Za-z0-9_-]+)\]\]|\[([A-Za-z0-9_-]+)\])$/.exec(line);
    if (header) {
      items.push(table = { type: "table", name: header[1] ?? header[2], array: header[1] !== undefined, start: index, end: index + 1 });
      continue;
    }
    const pair = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (!pair) throw new Error(`${where}: invalid setting on line ${index + 1}`);
    const start = index;
    line = pair[2];
    while (splitTop(line).depth > 0 && index + 1 < lines.length) line += ` ${uncommented(lines[++index]).trim()}`;
    items.push({ type: "pair", table, key: pair[1], raw: line, start, end: index + 1 });
    if (table) table.end = index + 1;
  }
  return { lines, items, comment: (index) => lines[index].slice(uncommented(lines[index]).length) };
}

export function parseToml(text: string, where = "front matter"): TomlTable {
  const out: TomlTable = Object.create(null);
  const targets = new Map<TomlTableItem | null, Record<string, TomlValue>>([[null, out as Record<string, TomlValue>]]);
  for (const item of scanToml(text, where).items) {
    if (item.type === "pair") {
      targets.get(item.table)![item.key] = tomlValue(item.raw, `${where}: ${item.key}`);
      continue;
    }
    const target: Record<string, TomlValue> = Object.create(null), known = out[item.name];
    if (known !== undefined && !(item.array && Array.isArray(known))) throw new Error(`${where}: ${item.name} is defined twice`);
    if (item.array) out[item.name] = [...(known as Record<string, TomlValue>[] | undefined ?? []), target];
    else out[item.name] = target;
    targets.set(item, target);
  }
  return out;
}

export const tomlLine = (key: string, value: unknown) => `${key} = ${JSON.stringify(value)}`;
