import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ViewRef } from "../orchestrator/frontends/contract.ts";
import { writeJson } from "../orchestrator/lib.ts";
import { Project } from "../orchestrator/project.ts";
import * as runs from "../orchestrator/runs.ts";
import type { ThreadRecord } from "../orchestrator/types.ts";
import { mockHerdr } from "./fixtures/herdr.ts";
import { mockPaseo } from "./fixtures/paseo.ts";
import { eventually, fixture, type BackgroundResult } from "./fixtures/runs.ts";
import { fakeTern } from "./fixtures/tern.ts";

const slug = "batch-open";
type Fixture = ReturnType<typeof fixture>;
type Receipt = ViewRef & { reused: boolean; block?: number };
interface Opened {
  project: string;
  frontend: string;
  coordinator: { launchId: string; state: string; confirmed: boolean; block?: number };
  view: Receipt;
  threads: { id: string; launchId: string; state: string; view?: Receipt; viewError?: string }[];
}

const start = (s: Fixture, title: string) => s.json<ThreadRecord>([
  "thread", "start", slug, "--kind", "tab", "--title", title, "--task-file", "-", "--frontend", "cli",
], { input: "Fixture task." });

const parse = (result: BackgroundResult): Opened => {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
};

test("open attaches current independent open threads, reports individual failures and returns focus to the coordinator", async (context) => {
  const s = fixture(context), host = await mockHerdr(context, s);
  s.tp(["new", slug]);
  s.tp(["frontend", "add", "spaces", "--adapter", "herdr", "--settings", JSON.stringify({ socket: host.socket })]);
  const a = start(s, "First"), b = start(s, "Fails"), c = start(s, "Last"), ended = start(s, "Exited");
  const project = Project.open(s.root, slug);
  runs.close(project, ended.launch);
  const deferred = start(s, "Deferred"), resolved = start(s, "Resolved");
  for (const [thread, status] of [[deferred, "deferred"], [resolved, "resolved"]] as const) {
    writeJson(project.path("threads", thread.id + ".json"), { ...thread, status });
  }
  writeJson(project.path("threads", "t-0100.json"), { ...a, id: "t-0100", launch: { ...a.launch, ui: "acp" } });

  const open = (...args: string[]) => s.background(["open", slug, "--frontend", "spaces", "--no-ticker", ...args]);
  const attempts = () => host.calls.filter(({ method }) => method === "plugin.pane.open").map(({ params }) => params.env.TP_HERDR_OWNER);
  const initial = parse(await open("--coordinator-only", "--json"));
  assert.deepEqual(initial.threads, []);
  assert.deepEqual(attempts(), ["coordinator"]);
  await eventually(() => [a, b, c].every(({ launch }) => runs.live(project, launch).state === "idle"));

  host.beforeRequest = ({ method, params }) =>
    method === "plugin.pane.open" && params.env.TP_HERDR_OWNER === b.id ? "reject" : undefined;
  const opened = parse(await open("--json"));
  assert.equal(opened.coordinator.launchId, initial.coordinator.launchId);
  assert.equal(opened.coordinator.confirmed, initial.coordinator.confirmed);
  assert.equal(opened.view.viewId, initial.view.viewId);
  assert.equal(opened.view.reused, true);
  assert.deepEqual(attempts(), ["coordinator", a.id, b.id, c.id]);
  assert.deepEqual(opened.threads.map(({ id, launchId, state }) => [id, launchId, state]),
    [a, b, c].map((thread) => [thread.id, thread.launch!.id, "idle"]));
  assert.ok(opened.threads[0].view && opened.threads[2].view);
  assert.equal(opened.threads[1].view, undefined);
  assert.match(opened.threads[1].viewError!, /fixture_error/);
  assert.ok(opened.threads[1].viewError!.includes(`thread attach ${slug} ${b.id} --frontend spaces`));
  assert.equal(host.focused.at(-1), opened.view.locator.pane);

  const human = await open();
  assert.equal(human.status, 0, human.stdout + human.stderr);
  assert.match(human.stdout, /2 thread views attached/);
  assert.ok(human.stderr.includes(`${b.id} · Herdr plugin.pane.open: fixture_error`));

  host.beforeRequest = () => {};
  const retried = parse(await open("--json"));
  assert.deepEqual(retried.threads.map(({ view }) => view?.reused), [true, false, true]);
  assert.equal(host.focused.at(-1), opened.view.locator.pane);
  assert.deepEqual(parse(await s.background(["open", slug, "--frontend", "cli", "--no-ticker", "--json"])).threads, []);
});

test("open attaches the same active launch on Tern and Paseo", async (context) => {
  const s = fixture(context), tern = fakeTern(s), paseo = await mockPaseo(context);
  const paseoHome = join(s.temp, "paseo-home");
  mkdirSync(paseoHome);
  s.env.PASEO_HOME = paseoHome;
  writeJson(join(paseoHome, "paseo.pid"), { listen: paseo.address, serverId: paseo.serverId, pid: process.pid, startedAt: String(paseo.instance) });
  s.tp(["new", slug]);
  s.tp(["frontend", "add", "paseo", "--adapter", "paseo", "--settings", JSON.stringify({ url: paseo.url })]);
  const thread = start(s, "Attach on two hosts");
  const open = (frontend: string) => s.background(["open", slug, "--frontend", frontend, "--no-ticker", "--json"]).then(parse);

  const onTern = await open("tern");
  assert.equal(onTern.threads[0].launchId, thread.launch!.id);
  assert.ok(onTern.threads[0].view?.block);
  assert.equal(tern.read()?.focused.at(-1), onTern.coordinator.block);
  assert.equal(onTern.coordinator.block, onTern.view.block);
  const onPaseo = await open("paseo");
  assert.equal(onPaseo.coordinator.launchId, onTern.coordinator.launchId);
  assert.equal(onPaseo.threads[0].launchId, thread.launch!.id);
  assert.ok(onPaseo.view && paseo.terminals.has(onPaseo.view.viewId));
  assert.ok(onPaseo.threads[0].view && paseo.terminals.has(onPaseo.threads[0].view.viewId));
});
