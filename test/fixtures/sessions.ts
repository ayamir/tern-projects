// Shared by the session-*.test.ts files: one profile per client, and the CLI calls of one thread.
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readJson, writeJson } from "../../src/core/lib.ts";
// A namespace import keeps each case reporting its own gap on a baseline without these exports.
import { eventually, fixture } from "./runs.ts";
import type { AcpMessage, PromptParams, TranscriptEvent } from "../../src/core/acp.ts";
import type { Delivery } from "../../src/runtime/prompt-queue.ts";
import type { ThreadRow } from "../../src/core/thread.ts";
import type { LaunchConfig, LaunchRecord } from "../../src/core/types.ts";


export type Run = ReturnType<typeof fixture>;
// `thread show --json`: a board row with the current report.
export type ShownThread = ThreadRow & { report?: string; launch: LaunchRecord };

export const acpFixture = fileURLToPath(new URL("acp.ts", import.meta.url));
export const lifecycle = fileURLToPath(new URL("../../src/core/lock.ts", import.meta.url));

// One non-native profile per client, each with a model, a thinking setting and (where the client
// takes one from the profile) a mode; `expect` is what the opened session must report.
export const clients = [
  { client: "codex", profile: "fx-codex", mode: "plan", expect: { model: "another-model", mode: "plan", thinking: "high" } },
  { client: "claude", profile: "fx-claude", expect: { model: "another-model", mode: "bypassPermissions", thinking: "high" } },
  { client: "antigravity", profile: "fx-agy", mode: "default", expect: { model: "another-model", mode: "default", thinking: "high" } },
];

export function configure(root: string) {
  const file = join(root, "config.json");
  writeJson(file, { ...readJson<object>(file, {}), profiles: Object.fromEntries(clients.map(({ client, profile, mode }) =>
    [profile, { provider: `${client}/another-model`, thinking: "high", ...(mode && { mode }) }])) });
}

export function threadTools(run: Run, slug: string, id: string) {
  const { json, tp, root } = run;
  const show = () => json<ShownThread>(["thread", "show", slug, id]);
  // eventually() resolves only with the row or record once it matches.
  const state = (...wanted: string[]) => eventually(() => { const row = show(); return wanted.includes(row.live.state) && row; }) as Promise<ShownThread>;
  const delivery = (key: string) => json<Delivery | null>(["thread", "delivery", slug, id, "--request-id", key]);
  const until = (key: string, check: (record: Delivery) => unknown) => eventually(() => { const record = delivery(key); return record && check(record) && record; }) as Promise<Delivery>;
  const prompt = (key: string, text: string) => json(["thread", "prompt", slug, id, "--request-id", key, "--text", text]);
  const launchFile = (launch: string = show().launch!.id) => readJson<LaunchConfig>(join(root, slug, ".state", "runs", launch, "launch.json"))!;
  // Methods the runner's client sent in the current launch, optionally only those carrying `text`.
  const outbound = (text?: string): AcpMessage[] => json<{ events: TranscriptEvent[] }>(["thread", "events", slug, id]).events
    .filter(({ direction, message }) => direction === "out" && message.method
      && (text === undefined || (message.params as Partial<PromptParams> | undefined)?.prompt?.some((part: { text?: string }) => part.text === text)))
    .map(({ message }) => message);
  const kill = async () => {
    process.kill(-show().live.pid!, "SIGKILL");
    await state("gone");
  };
  return { show, state, delivery, until, prompt, launchFile, outbound, kill, stop: () => tp(["thread", "stop", slug, id]) };
}
