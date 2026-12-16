import assert from "node:assert/strict";
import { test } from "node:test";
import { HEAD_MARK } from "../orchestrator/frontends/herdr-agent-reporter.ts";
import { sidebarConfig } from "../orchestrator/frontends/herdr-sidebar.ts";
import { HOME_MARK } from "../orchestrator/frontends/herdr-workspaces.ts";

test("sidebar config adds compact defaults and one dim sub-line", () => {
  const configured = sidebarConfig("");
  assert.ok(configured.includes(`contains = "${HEAD_MARK}", bold = true`));
  assert.ok(configured.includes(`contains = "${HOME_MARK}", bold = true`));
  assert.equal(configured.split("$tp_sub").length, 2);
  assert.ok(configured.includes('{ token = "$tp_sub", dim = true }'));
  assert.equal(sidebarConfig(configured), configured);
});

test("sidebar config keeps custom rows, other agent overrides, and multiline settings", () => {
  const unrelated = `
[keys]
prefix = "ctrl+a"
[[keys.command]]
key = 'prefix+k'
command = '''
echo 'preserved'
[ui.sidebar.agents]
rows = [["fake"]]
'''
`;
  const source = `[ui.sidebar.agents] # preserve this comment
row_gap = 1
rows = [
  ["tab", { token = "agent", fg = "#abc", rules = [{ contains = "example", bold = true }] }], # user row
  ["$user"],
]
[ui.sidebar.agents.rows_by_agent]
"tp" = [["agent"], [{ token = "$tp_sub", dim = false, fg = "#aaa" }]]
codex = [["terminal_title"]]
[ui.sidebar.spaces]
rows = [[{ token = "workspace", rules = [{ contains = "\\u2800", bold = false }] }, "branch"]]
${unrelated}`;
  const configured = sidebarConfig(source);
  assert.ok(configured.endsWith(unrelated));
  assert.ok(configured.includes("[ui.sidebar.agents] # preserve this comment\nrow_gap = 1"));
  assert.ok(configured.includes('# user row\n  ["$user"],'));
  assert.ok(configured.includes(`fg = "#abc", rules = [{ contains = "example", bold = true }, { contains = "${HEAD_MARK}", bold = true }]`));
  assert.ok(configured.includes('codex = [["terminal_title"]]'));
  assert.ok(configured.includes('token = "$tp_sub", dim = true, fg = "#aaa"'));
  assert.ok(configured.includes('contains = "\\u2800", bold = true'));
  assert.equal(configured.split("$tp_sub").length, 3);
  assert.equal(sidebarConfig(configured), configured);
});

test("sidebar config handles inline and dotted settings without adding duplicate tables", () => {
  const source = '[ui]\r\nsidebar.spaces.row_gap = 2\r\nsidebar.agents = { rows = [["machine", "agent"]] }\r\n';
  const configured = sidebarConfig(source);
  assert.ok(configured.includes('sidebar.agents = { rows = [["machine", { token = "agent"'));
  assert.ok(configured.includes("sidebar.spaces.rows = "));
  assert.ok(configured.includes("sidebar.spaces.row_gap = 2\r\n"));
  assert.equal(configured.replaceAll("\r\n", "").includes("\n"), false);
  assert.equal(sidebarConfig(configured), configured);
});
