// Guards the shape of the source tree: which layer may import which, no project-specific names, no
// business classes, no oversized files (AGENTS.md).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SyntaxKind } from "typescript/unstable/ast";
import { createScanner, tokenIsIdentifierOrKeyword } from "typescript/unstable/ast/scanner";

const base = fileURLToPath(new URL("..", import.meta.url));
const files = (dir: string): string[] => readdirSync(join(base, dir), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile()).map((entry) => relative(base, join(entry.parentPath, entry.name))).sort();
const text = (file: string) => readFileSync(join(base, file), "utf8");
const sources = files("src").filter((file) => file.endsWith(".ts"));

const maxLines = 500;
// Classes that are not errors. Add one only when plain data and functions cannot do the job.
const classes = ["Project"];
const layers: Record<string, string[]> = {
  core: ["core"],
  runtime: ["core", "runtime"],
  frontends: ["core", "runtime", "frontends"],
  cli: ["core", "runtime", "frontends", "cli"],
};
const layerOf = (file: string) => relative("src", file).split("/")[0];

// Relative modules a source file loads, read from TypeScript's tokens so that strings, comments,
// template text and regular expressions are never taken for code: import and export-from
// declarations (type-only included), bare imports and require() calls, with or without
// semicolons. `dynamic` counts import() calls and computed require() calls that cannot be followed.
// TypeScript 7 exposes its scanner only under typescript/unstable; the version is pinned in package-lock.json.
function relativeImports(text: string): { specs: string[]; requires: string[]; dynamic: number } {
  const scanner = createScanner(true, undefined, text);
  // Keywords after which a slash starts a regular expression rather than a division.
  const beforeExpression = new Set([SyntaxKind.ReturnKeyword, SyntaxKind.TypeOfKeyword, SyntaxKind.InstanceOfKeyword, SyntaxKind.InKeyword,
    SyntaxKind.OfKeyword, SyntaxKind.NewKeyword, SyntaxKind.DeleteKeyword, SyntaxKind.VoidKeyword, SyntaxKind.ThrowKeyword,
    SyntaxKind.CaseKeyword, SyntaxKind.DoKeyword, SyntaxKind.ElseKeyword, SyntaxKind.YieldKeyword, SyntaxKind.AwaitKeyword]);
  // Keywords whose parenthesized head a statement follows, so a slash after its `)` starts a regular expression.
  const controlHeads = new Set([SyntaxKind.IfKeyword, SyntaxKind.WhileKeyword, SyntaxKind.ForKeyword, SyntaxKind.WithKeyword]);
  const endsOperand = (kind: SyntaxKind) => kind === SyntaxKind.CloseParenToken || kind === SyntaxKind.CloseBracketToken
    || kind === SyntaxKind.CloseBraceToken || kind === SyntaxKind.StringLiteral || kind === SyntaxKind.NumericLiteral
    || kind === SyntaxKind.BigIntLiteral || kind === SyntaxKind.RegularExpressionLiteral || kind === SyntaxKind.NoSubstitutionTemplateLiteral
    || kind === SyntaxKind.TemplateTail || kind === SyntaxKind.PlusPlusToken || kind === SyntaxKind.MinusMinusToken
    || (tokenIsIdentifierOrKeyword(kind) && !beforeExpression.has(kind));
  const tokens: { kind: SyntaxKind; value: string; closesHead?: boolean }[] = [];
  const braces: boolean[] = []; // true where a template substitution opened
  const parens: boolean[] = []; // true where a control statement's head opened
  for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
    const previous = tokens.at(-1);
    if ((kind === SyntaxKind.SlashToken || kind === SyntaxKind.SlashEqualsToken) && !(previous && endsOperand(previous.kind) && !previous.closesHead)) kind = scanner.reScanSlashToken();
    if (kind === SyntaxKind.OpenParenToken) parens.push(previous !== undefined && controlHeads.has(previous.kind));
    const closesHead = kind === SyntaxKind.CloseParenToken && parens.pop() === true;
    if (kind === SyntaxKind.TemplateHead || kind === SyntaxKind.OpenBraceToken) braces.push(kind === SyntaxKind.TemplateHead);
    else if (kind === SyntaxKind.CloseBraceToken && braces.pop()) {
      kind = scanner.reScanTemplateToken(false);
      if (kind === SyntaxKind.TemplateMiddle) braces.push(true);
    }
    tokens.push({ kind, value: scanner.getTokenValue(), closesHead });
  }
  const specs: string[] = [], requires: string[] = [];
  let dynamic = 0;
  const relative = (token: { kind: SyntaxKind; value: string } | undefined, into = specs) => {
    if (token?.kind === SyntaxKind.StringLiteral && token.value.startsWith(".")) into.push(token.value);
  };
  // The module of an import or export-from declaration starting at `start`: the string after its
  // `from`, looked for until the declaration ends (a semicolon or the next import or export).
  const fromClause = (start: number) => {
    for (let i = start; i < tokens.length; i++) {
      const { kind } = tokens[i];
      if (kind === SyntaxKind.SemicolonToken || kind === SyntaxKind.ImportKeyword || kind === SyntaxKind.ExportKeyword) return;
      if (kind === SyntaxKind.FromKeyword && tokens[i + 1]?.kind === SyntaxKind.StringLiteral) return relative(tokens[i + 1]);
    }
  };
  tokens.forEach(({ kind, value }, i) => {
    const next = tokens[i + 1]?.kind, previous = tokens[i - 1]?.kind;
    if (previous === SyntaxKind.DotToken || previous === SyntaxKind.QuestionDotToken) return;
    if (kind === SyntaxKind.ImportKeyword) {
      if (next === SyntaxKind.OpenParenToken) dynamic++;
      else if (next === SyntaxKind.StringLiteral) relative(tokens[i + 1]);
      else if (next !== SyntaxKind.DotToken) fromClause(i + 1);
    } else if (kind === SyntaxKind.ExportKeyword) {
      const at = tokens[i + 1]?.kind === SyntaxKind.TypeKeyword ? i + 2 : i + 1;
      if (tokens[at]?.kind === SyntaxKind.OpenBraceToken || tokens[at]?.kind === SyntaxKind.AsteriskToken) fromClause(at);
    } else if (tokenIsIdentifierOrKeyword(kind) && value === "require" && next === SyntaxKind.OpenParenToken) {
      const argument = tokens[i + 2], end = tokens[i + 3]?.kind;
      const literal = argument?.kind === SyntaxKind.StringLiteral || argument?.kind === SyntaxKind.NoSubstitutionTemplateLiteral;
      if (literal && (end === SyntaxKind.CloseParenToken || (end === SyntaxKind.CommaToken && tokens[i + 4]?.kind === SyntaxKind.CloseParenToken))) {
        if (argument.value.startsWith(".")) requires.push(argument.value);
      } else dynamic++;
    }
  });
  return { specs, requires, dynamic };
}

test("the static import scan reads declarations from tokens, not from strings, comments or regular expressions", () => {
  const scan = (...lines: string[]) => relativeImports(lines.join("\n"));
  assert.deepEqual(scan(
    'import { a } from "./single.ts";',
    "import {",
    "  b,",
    "  c,",
    '} from "./multi.ts";',
    'import type { D } from "./types.ts";',
    'import "./bare.ts";',
    "  import './indented.ts';",
    'export { e } from "./reexport.ts";',
    'export * from "./all.ts";',
    'export type { F } from "./type-reexport.ts";',
    'const f = require("./required.cjs");',
    'import { readFileSync } from "node:fs";',
    'export const label = "./not-a-module";',
  ), { specs: ["./single.ts", "./multi.ts", "./types.ts", "./bare.ts", "./indented.ts", "./reexport.ts", "./all.ts", "./type-reexport.ts"], requires: ["./required.cjs"], dynamic: 0 });
  // Without semicolons a bare import ends at the next declaration.
  assert.deepEqual(scan('import "./tern.ts"', 'import { x } from "./lib.ts"', 'export { y } from "./more.ts"', 'import "./last.ts"'),
    { specs: ["./tern.ts", "./lib.ts", "./more.ts", "./last.ts"], requires: [], dynamic: 0 });
  // Code-like text in strings, template text, comments and regular expressions is not code.
  assert.deepEqual(scan(
    'const a = "require(\'./in-string\')";',
    "const b = `import x from './in-template' ${require(\"./in-substitution\")} require('./after')`;",
    '// import "./in-line-comment";',
    '/* import { z } from "./in-block-comment"; require("./also") */',
    'const c = /["\']require\\("\\.\\/in-regex"\\)/.test(a) ? 1 : 2 / 3;',
    'const d = { from: "./object-value" };',
    'obj.require("./member");',
    // A slash after a control statement's head starts a regular expression; `?.import(` is a member call.
    'if (ok) /import("\.\/in-if-regex")/.test(text);',
    'while (more) /require\("\.\/in-while-regex"\)/.test(text);',
    'api?.import("config");',
    'const e = (a) / 2 / (b);',
  ), { specs: [], requires: ["./in-substitution"], dynamic: 0 });
  assert.deepEqual(scan('const m = await import("./dynamic.ts");', "const n = import.meta.url;"), { specs: [], requires: [], dynamic: 1 });
  assert.deepEqual(scan(
    'require(moduleName);',
    'require("./" + moduleName);',
    'require(`./${moduleName}`);',
    'require(`./fixed.ts`);',
    'require("./trailing.ts",);',
    'require("node:fs");',
  ), { specs: [], requires: ["./fixed.ts", "./trailing.ts"], dynamic: 3 });
});

test("each layer imports only the layers below it", () => {
  const broken: string[] = [];
  for (const file of sources) {
    const { specs, requires, dynamic } = relativeImports(text(file));
    assert.equal(dynamic, 0, `${file} has an import or require() the scan cannot follow`);
    for (const spec of [...specs, ...requires]) {
      const target = join(dirname(file), spec);
      if (!sources.includes(target) || !layers[layerOf(file)]?.includes(layerOf(target))) broken.push(`${file} -> ${target}`);
    }
  }
  assert.deepEqual(broken, []);
  // The scan sees real edges, including imports over several lines.
  assert.ok(relativeImports(text("src/runtime/runs.ts")).specs.includes("./prompt-queue.ts"));
});

test("only the frontend and command-line layers use the Tern library, and no functional framework is installed", () => {
  assert.deepEqual(sources.filter((file) => ["core", "runtime"].includes(layerOf(file)) && /["']@stencil-hq\/tern(?:["'/])/.test(text(file))), []);
  const { dependencies = {}, devDependencies = {} } = JSON.parse(text("package.json")) as Record<string, Record<string, string>>;
  assert.deepEqual(Object.keys({ ...dependencies, ...devDependencies }).filter((name) => /^(fp-ts|effect|@effect\/.*|ramda|rxjs)$/.test(name)), []);
});

test("the product names no project, machine or retired feature", () => {
  const coupled = /chipos|ide-dsh|target_mcp|safehouse|tp-ide-test|tp-release-pack|internal-server|paseo|herdr|lark/i;
  assert.deepEqual(["src", "bin", "tern-plugin", "prompts"].flatMap(files).flatMap((file) => [
    ...(coupled.test(file) ? [file] : []),
    ...text(file).split("\n").flatMap((line, index) => coupled.test(line) ? [`${file}:${index + 1}: ${line.trim()}`] : []),
  ]), []);
});

test("source files stay small, and state lives in data rather than classes or module variables", () => {
  assert.deepEqual(sources.map((file) => [file, text(file).trimEnd().split("\n").length] as const).filter(([, lines]) => lines > maxLines), []);
  const declared = sources.flatMap((file) => [...text(file).matchAll(/^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+(\w+)(?:\s+extends\s+(\w+))?|=\s*(class)\b/gm)]
    .filter(([, , parent]) => !parent?.endsWith("Error")).map(([, name, , anonymous]) => name ?? anonymous));
  assert.deepEqual(declared, classes);
  assert.deepEqual(sources.filter((file) => layerOf(file) === "core" && /^(?:export\s+)?(?:let|var)\s/m.test(text(file))), []);
});
