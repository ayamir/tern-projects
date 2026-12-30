import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { readJson, writeJson } from "../src/core/lib.ts";
import { fakeTern, openView } from "./fixtures/tern.ts";
import { eventually, fixture, startArgs } from "./fixtures/runs.ts";
import type { TernPane } from "../src/frontends/tern-host.ts";

test("Tern inspect preserves hibernated true/false and defaults missing hibernation to false", (context) => {
  const run = fixture(context);
  fakeTern(run);
  writeJson(join(run.temp, "tern-state.json"), {
    panes: [{ pane: 1, hibernated: true }, { pane: 2, hibernated: false }, { pane: 3 }], sessions: [],
  });
  const host = new URL("../src/frontends/tern-host.ts", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { inspect } from ${JSON.stringify(host)}; console.log(JSON.stringify(inspect()));`,
  ], { env: run.env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const { panes } = JSON.parse(result.stdout) as { panes: TernPane[] };
  assert.deepEqual(panes.map(({ hibernated }) => hibernated), [true, false, false]);
});

for (const action of ["attach", "focus"] as const) {
  test(`Tern ${action} replaces a hibernated view and resumes the same live launch`, async (context) => {
    const run = fixture(context), ternd = fakeTern(run);
    const { root, tools, tp, json, repo, runDirs } = run;
    const slug = "hibernation", source = repo("source");
    tp(["init", slug, "--repo", source]);
    const thread = json([...startArgs(slug, source, action), "--frontend", "tern"], {
      input: "Wait for approval.", env: { TP_CODEX_ACP: join(tools, "acp-wait") },
    });
    const show = () => json(["thread", "show", slug, thread.id]);
    await eventually(() => show().live.state === "blocked");
    const before = show(), runs = runDirs(slug);
    const runtime = join(root, slug, ".state", "runs", thread.launch.id, "runtime.json");
    const recordedRuntime = readFileSync(runtime, "utf8");
    const oldBlock = thread.view.block;
    ternd.hibernate(oldBlock);

    let block: number;
    if (action === "attach") {
      const attached = json(["thread", "attach", slug, thread.id, "--frontend", "tern"]);
      assert.equal(attached.view.reused, false);
      block = attached.view.block;
    } else {
      const focused = tp(["thread", "focus", slug, thread.id, "--frontend", "tern"]);
      assert.match(focused, /^Tern block \d+$/);
      block = Number(focused.split(" ").at(-1));
      assert.deepEqual(ternd.read().focused, [block]);
    }
    assert.notEqual(block, oldBlock, "the broken hibernated block must be replaced");
    assert.deepEqual(ternd.read().closed, [oldBlock]);
    const [pane] = ternd.read().panes.filter(({ args }) => args.includes(`tp-launch-${thread.launch.id}`));
    assert.equal(pane.pane, block, "only the new view shows this launch");
    assert.deepEqual(pane.args.slice(pane.args.indexOf("--resume")), ["--resume", before.live.session]);
    const native = pane.args.find((arg) => arg.startsWith("TERN_CONFIG_DIR="))!.slice("TERN_CONFIG_DIR=".length);
    const settings = readJson<{ agents: { custom: { command: string; args: string[] }[] } }>(join(native, "settings.json"))!;
    const [agent] = settings.agents.custom;
    assert.ok(agent.command);
    assert.ok(agent.args.includes(join(root, slug, ".state", "runs", thread.launch.id, "launch.json")));
    assert.equal(agent.args.at(-1), `tp-launch-${thread.launch.id}`);
    assert.equal(readJson<{ block: number }>(join(dirname(native), "view.json"))!.block, block);
    const after = show();
    assert.deepEqual([after.launch.id, after.live.pid, after.live.session, after.live.state, after.live.turn],
      [before.launch.id, before.live.pid, before.live.session, before.live.state, before.live.turn]);
    assert.equal(readFileSync(runtime, "utf8"), recordedRuntime, "view recovery must not rewrite runtime state");
    assert.deepEqual(runDirs(slug), runs);
    process.kill(before.live.pid, 0);

    // The replacement's real ACP bridge replays and completes the pending permission.
    const view = openView(context, root, slug, thread.launch.id);
    const loaded = await view.load(before.live.session);
    assert.equal(loaded.error, undefined, view.errors());
    const [request] = await eventually(() => view.requests("session/request_permission").length && view.requests("session/request_permission"));
    view.send({ id: request.id, result: { outcome: { outcome: "selected", optionId: "allow" } } });
    await eventually(() => show().live.state === "idle");
    assert.match(show().report, /Approved in fixture/);

    // An explicitly awake view keeps its block on both operations.
    ternd.hibernate(block, false);
    assert.equal(json(["thread", "attach", slug, thread.id, "--frontend", "tern"]).view.reused, true);
    assert.equal(tp(["thread", "focus", slug, thread.id, "--frontend", "tern"]), `Tern block ${block}`);
    assert.deepEqual(ternd.read().closed, [oldBlock]);
    assert.equal(ternd.read().panes.length, 1);
  });
}
