// project.toml: rendering, reading and single-setting edits.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULTS, editRepos, editSetting, parseSettings, renderSettings, settingValue } from "../src/core/settings.ts";

const base = { ...DEFAULTS, name: "Demo", repos: [{ id: "app", path: "/src/app", default_branch: "main" }] };

test("a rendered project.toml reads back as the same settings", () => {
  const read = (text: string) => JSON.parse(JSON.stringify(parseSettings(text)));
  assert.deepEqual(read(renderSettings(base)), base);
  const full = { ...base, frontend: "tern", worktree_root: "/trees", dispatcher_profile: "claude", notify_command: ["sh", "-c", 'echo "#"'], thread_profiles: ["codex", "claude"] };
  assert.deepEqual(read(renderSettings(full)), full);
});

test("a missing setting is added to its table, and a missing table at the end", () => {
  const text = 'schema_version = 2\nname = "Demo"\n\n[profiles]\ncoordinator = "claude" # lead\n\n[[repos]]\npath = "/src/app"\n';
  assert.equal(editSetting(text, "goal", "Ship"), text.replace('name = "Demo"\n', 'name = "Demo"\ngoal = "Ship"\n'));
  assert.equal(editSetting(text, "thread_profile", "codex"), text.replace("# lead\n", '# lead\ndefault_thread = "codex"\n'));
  assert.equal(editSetting(text, "nudge", false), `${text}\n[workflow]\nnudge = false\n`);
  assert.equal(parseSettings(editSetting(text, "nudge", false)).nudge, false);
  const added = editRepos(text, { add: { path: "/src/lib" } });
  assert.deepEqual(parseSettings(added).repos.map(({ path }) => path), ["/src/app", "/src/lib"]);
  assert.equal(editRepos(added, { remove: 1 }), text);
  assert.equal(editRepos(text, { move: 0, path: "/moved", id: "app" }), text.replace('path = "/src/app"', 'id = "app"\npath = "/moved"'));
});

test("invalid files and values are refused with the setting's place in the file", () => {
  const profiles = new Map();
  for (const [text, message] of [
    ['name = "Old"\n', /schema_version must be 2/],
    ['schema_version = 2\nworkflow = 3\n', /workflow must be a \[workflow\] table/],
    ['schema_version = 2\n[doctor]\nrules_max_bytes = 0\n', /doctor\.rules_max_bytes must be positive/],
    ['schema_version = 2\n[workflow]\nstart_threads = "later"\n', /workflow\.start_threads takes propose or auto/],
    ['schema_version = 2\n[workflow]\npolicy_id = "a b"\n', /workflow\.policy_id takes/],
    ['schema_version = 2\n[notify]\ncommand = "echo"\n', /notify\.command must be an array of strings/],
    ['schema_version = 2\n[doctor]\n[doctor]\n', /doctor is defined twice/],
    ['schema_version = 2\n[[repos]]\nid = "app"\n', /repos must be \[\[repos\]\] tables with a path/],
  ] as const) assert.throws(() => parseSettings(text), message);
  assert.equal(parseSettings("schema_version = 2\n").idle_grace_seconds, 45);
  assert.equal(settingValue("idle_grace_seconds", "0", profiles), 0);
  for (const value of ["-1", "1.5", ""]) assert.throws(() => settingValue("idle_grace_seconds", value, profiles), /invalid project setting idle_grace_seconds/);
  assert.equal(settingValue("max_parallel_threads", "4", profiles), 4);
  assert.throws(() => settingValue("max_parallel_threads", "0", profiles), /invalid project setting/);
  assert.throws(() => settingValue("nudge", "maybe", profiles), /invalid project setting nudge=maybe/);
  for (const value of ["", "mh1", "A.b_c-9", "x".repeat(64)]) assert.equal(settingValue("policy_id", value, profiles), value);
  for (const value of ["a b", "mh1\n", "策略", "x".repeat(65)]) assert.throws(() => settingValue("policy_id", value, profiles), /invalid project setting policy_id/);
});
