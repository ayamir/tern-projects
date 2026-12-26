import assert from "node:assert/strict";
import { test } from "node:test";
import type { ViewRef } from "../orchestrator/frontends/contract.ts";
import { readJson, writeJson } from "../orchestrator/lib.ts";
import { Project } from "../orchestrator/project.ts";
import * as runs from "../orchestrator/runs.ts";
import type { ThreadRecord } from "../orchestrator/types.ts";
import { eventually, fixture } from "./fixtures/runs.ts";
import { fakeTern } from "./fixtures/tern.ts";

const slug = "batch-open";
type Receipt = ViewRef & { reused: boolean; block?: number };
interface Opened {
  project: string;
  frontend: string;
  coordinator: { launchId: string; state: string; confirmed: boolean; block?: number };
  view: Receipt;
  threads: { id: string; launchId: string; state: string; view?: Receipt; viewError?: string }[];
}

test("open attaches current open threads, reports individual failures and returns focus to the coordinator", async (context) => {
  const s = fixture(context), tern = fakeTern(s);
  s.tp(["new", slug]);
  const start = (title: string) => s.json<ThreadRecord>([
    "thread", "start", slug, "--kind", "tab", "--title", title, "--task-file", "-", "--frontend", "cli",
  ], { input: "Fixture task." });
  const open = (...args: string[]) => s.json<Opened>(["open", slug, "--frontend", "tern", "--no-ticker", ...args]);
  const a = start("First"), b = start("Last"), ended = start("Exited");
  const project = Project.open(s.root, slug);
  runs.close(project, ended.launch);
  for (const status of ["deferred", "resolved"] as const) {
    const thread = start(status), file = project.path("threads", `${thread.id}.json`);
    writeJson(file, { ...readJson<ThreadRecord>(file), status });
  }

  const initial = open("--coordinator-only");
  assert.deepEqual(initial.threads, []);
  await eventually(() => [a, b].every(({ launch }) => runs.live(project, launch).state === "idle"));

  const opened = open();
  assert.equal(opened.coordinator.launchId, initial.coordinator.launchId);
  assert.deepEqual([opened.view.block, opened.view.reused], [initial.view.block, true]);
  assert.deepEqual(opened.threads.map(({ id, launchId, state }) => [id, launchId, state]),
    [a, b].map((thread) => [thread.id, thread.launch!.id, "idle"]));
  assert.ok(opened.threads.every(({ view }) => view?.block));
  assert.equal(tern.read().focused.at(-1), opened.coordinator.block);

  // A thread whose view cannot be created is reported with its retry; the others keep theirs.
  const c = start("Fails");
  tern.failNew(true);
  const failed = open();
  assert.deepEqual(failed.threads.map(({ view }) => view?.reused), [true, true, undefined]);
  assert.match(failed.threads[2].viewError!, /could not create the pane/);
  assert.ok(failed.threads[2].viewError!.includes(`thread attach ${slug} ${c.id} --frontend tern`));
  const human = s.exec(["open", slug, "--frontend", "tern", "--no-ticker"]);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /2 thread views attached · 1 failed/);
  assert.ok(human.stderr.includes(c.id));

  tern.failNew(false);
  assert.deepEqual(open().threads.map(({ view }) => view?.reused), [true, true, false]);
  assert.deepEqual(s.json<Opened>(["open", slug, "--frontend", "cli", "--no-ticker"]).threads, []);
});
