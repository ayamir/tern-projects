import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const archiveHeading = /^(?:archive(?:d)?\b|histor(?:y|ical)\b|历史(?:记录|归档)?|归档)/iu;
const inlineCode = /(?<![`\\])(`+)(?!`)(.*?)\1(?!`)/g;

export function* markdownLines(source: string, skipArchive = true): Generator<{ text: string; code: boolean }> {
  let archiveLevel = 0, fence = "";
  const lines = source.replace(/<!--[\s\S]*?(?:-->|$)/g, "").split(/\r?\n/);
  for (const [index, text] of lines.entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = "";
      else if (!archiveLevel) yield { text, code: true };
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+)$/.exec(text);
    const underline = /^ {0,3}[^ \t#>*+\d~`-]/.test(text) && /^ {0,3}(=+|-+)\s*$/.exec(lines[index + 1] ?? "");
    if (skipArchive && (heading || underline)) {
      const level = heading ? heading[1].length : underline && underline[1][0] === "=" ? 1 : 2;
      if (archiveLevel && level <= archiveLevel) archiveLevel = 0;
      if (!archiveLevel && archiveHeading.test((heading ? heading[2] : text).trim())) archiveLevel = level;
    }
    if (!archiveLevel) yield { text, code: false };
  }
}

// Ordinary inline links, reference definitions and file URL autolinks. Angle-bracket
// destinations may contain spaces; a bare path may have escaped or balanced parentheses.
const destination = String.raw`(<[^<>]+>|(?:\\.|[^\\\s()]|\((?:\\.|[^\\\s()])*\))+)`;
const label = String.raw`(?:\\.|[^\\[\]]|\[(?:\\.|[^\\[\]])*\])*`;
const inlineLink = new RegExp(String.raw`(?<!\\)\[${label}\]\(\s*${destination}(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)`, "g");
const definition = new RegExp(String.raw`^ {0,3}\[(?!\^)${label}\]:\s*${destination}(?=\s|$)`);

function fileTarget(raw: string, sourcePath: string): string | undefined {
  const link = raw.replace(/^<|>$/g, "").replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1");
  if (!link || /^[#?]|^\/\//.test(link)) return;
  let path: string;
  try {
    if (/^file:/i.test(link)) path = fileURLToPath(link);
    else if (/^[a-z][a-z0-9+.-]*:/i.test(link)) return;
    else {
      path = link.split(/[?#]/, 1)[0];
      try { path = decodeURIComponent(path); } catch { /* literal percent signs are valid file names */ }
    }
  } catch { return; }
  if (!/\.(?:md|markdown)$/i.test(path)) return;
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(dirname(sourcePath), path);
}

export function markdownTargets(text: string, sourcePath: string): string[] {
  const prose = text.replace(inlineCode, " ");
  const ref = definition.exec(prose);
  const links = ref ? [ref[1]] : [
    ...Array.from(prose.matchAll(inlineLink), match => match[1]),
    ...Array.from(prose.matchAll(/<(file:\/\/[^<>]+)>/gi), match => match[1]),
  ];
  return links.flatMap(link => fileTarget(link, sourcePath) ?? []);
}

const id = "[a-z][a-z0-9_-]{0,47}";
const profileId = new RegExp("^" + id + "$", "i");
const explicitProfile = new RegExp("(?:\\b(?:coordinator_profile|thread_profile|profile)[\"']?\\s*[:=]\\s*"
  + "|(?:^|[\\s(`])--profile(?:=|\\s+))([`\"']?)(" + id + ")(?![\\w-])", "gi");
const profileList = /\b(?:coordinator_profiles|thread_profiles)["']?\s*[:=]\s*\[([^\]]*)\]/gi;
const namedProfile = new RegExp("(?:\\bprofiles?\\b|档位)\\s*[:：]?\\s*[`\"'“](" + id + ")[`\"'”]"
  + "|[`\"'“](" + id + ")[`\"'”]\\s*(?:档位|profiles?\\b)", "gi");
const namespaceOf = (name: string) => /^([a-z][a-z0-9]*)[-_]/i.exec(name)?.[1];

export function profileNamespaces(names: Iterable<string>): Set<string> {
  return new Set(Array.from(names).flatMap(name => namespaceOf(name) ?? []));
}

export function* profileReferences({ text, code }: { text: string; code: boolean }, namespaces: Set<string>): Generator<string> {
  for (const [, quote, name] of text.matchAll(explicitProfile)) {
    if (quote || !/^[A-Z][A-Z0-9_]*$/.test(name)) yield name;
  }
  for (const [, values] of text.matchAll(profileList)) {
    for (const [, name] of values.matchAll(/["'`]([^"'`]+)["'`]/g)) if (profileId.test(name)) yield name;
  }
  for (const [, before, after] of text.matchAll(namedProfile)) yield before ?? after;
  if (code) return;
  for (const [, , value] of text.matchAll(inlineCode)) {
    if (profileId.test(value) && namespaces.has(namespaceOf(value) ?? "")) yield value;
  }
}
