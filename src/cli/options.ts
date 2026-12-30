// The options every command accepts, and the helpers that read them.
import { readFileSync } from "node:fs";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import type { Project } from "../core/project.ts";

const text = { type: "string" } as const, flag = { type: "boolean" } as const;
export const options = {
  root: text, name: text, goal: text, repo: { ...text, multiple: true }, json: flag, fresh: flag, brief: flag, active: flag,
  title: text, "task-file": text, "from-task": text, "request-id": text, kind: text, base: text,
  github: text, ref: text, revoke: flag,
  quiet: flag, "no-quiet": flag, "if-enabled": flag,
  reviews: text, role: text, profile: text, "coordinator-profile": text, "thread-profile": text, text, "text-file": text, thread: text, percent: text, activity: text, waiting: flag, "waiting-seconds": text,
  add: text, line: text, adapter: text, update: flag, all: flag, "dry-run": flag, "ignore-keep": flag, "no-ticker": flag, "ticker-token": text,
  frontend: text, settings: text, cursor: text, option: { ...text, multiple: true }, turn: text, "launch-id": text, "coordinator-only": flag,
  summary: text, behavior: text, architecture: text, risks: text, action: text, choice: text, note: text, branch: text, owner: text,
  "author-family": text,
  track: text, source: text, after: text, pr: text, done: text, hold: text, resume: flag, reason: text, revisit: text,
  "stages-file": text, status: text, gate: text, advance: flag,
  round: text, verdict: text, score: text, counts: text, head: text,
} satisfies ParseArgsOptionsConfig;

export type Args = ReturnType<typeof parseArgs<{ options: typeof options; allowPositionals: true; strict: true }>>["values"];

export const nice = (value: unknown) => console.log(JSON.stringify(value, null, 2));

export const requireOne = <T>(value: T | undefined, name: string): T => {
  if (!value) throw new Error(`${name} is required`);
  return value;
};

export const contents = (file: string) => file === "-" ? readFileSync(0, "utf8") : readFileSync(file, "utf8");

export const message = (args: Args) => args["text-file"] ? contents(args["text-file"]) : requireOne(args.text, "--text or --text-file");

// One command: `rest` holds the positional arguments after its name.
export interface Invocation {
  readonly root: string;
  readonly args: Args;
  readonly rest: readonly string[];
  openProject(slug: string | undefined): Project;
}
export type Command = (invocation: Invocation) => unknown;
