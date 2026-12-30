import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import contract from "./fixtures/dashboard/v1.json" with { type: "json" };

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const PLUGIN_DIR = join(REPO, "tern-plugin");
const TERN_BIN = process.env.TP_REAL_TERN_BIN
  || (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, "tern")).find((path) => existsSync(path));

function parseFlatToml(source: string): Map<string, string> {
  const entries = new Map<string, string>();
  let section = "";
  for (const [index, rawLine] of source.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const header = line.match(/^\[([A-Za-z0-9_.-]+)\]$/);
    if (header) {
      section = header[1];
      continue;
    }
    const pair = line.match(/^([A-Za-z0-9_-]+)\s*=\s*"((?:\\.|[^"\\])*)"$/);
    assert.ok(pair, `unexpected TOML syntax at line ${index + 1}: ${line}`);
    const key = section ? `${section}.${pair[1]}` : pair[1];
    assert.equal(entries.has(key), false, `duplicate TOML key: ${key}`);
    entries.set(key, pair[2]);
  }
  return entries;
}

function placeholders(value: string): string[] {
  return [...value.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((match) => match[1]).sort();
}

async function withIsolatedTernDaemon(
  context: TestContext,
  pluginName: string,
  pluginPath: string,
  opts?: { sharedPluginDataDir?: string },
) {
  assert.ok(TERN_BIN, "tern binary is required");
  const work = realpathSync(mkdtempSync(join(tmpdir(), "tp-plug-")));
  const configDir = join(work, "cfg");
  const socket = join(work, "d.sock");
  mkdirSync(join(configDir, "plugins"), { recursive: true });
  writeFileSync(join(configDir, "plugins", `${pluginName}.path`), pluginPath);
  if (opts?.sharedPluginDataDir) {
    mkdirSync(join(configDir, "plugin-data"), { recursive: true });
    symlinkSync(opts.sharedPluginDataDir, join(configDir, "plugin-data", pluginName));
  }
  const env = { ...process.env, TERN_CONFIG_DIR: configDir, TERN_DAEMON_SOCKET: socket };
  const daemon = spawn(TERN_BIN, ["daemon", "--socket", socket], { env, stdio: "ignore" });
  let closed = false;
  let spawnError: Error | null = null;
  const getSpawnError = (): Error | null => spawnError;
  const closePromise = new Promise<void>((resolve) => {
    const finish = () => {
      if (closed) return;
      closed = true;
      resolve();
    };
    daemon.once("error", (error) => {
      spawnError = error;
      if (daemon.pid === undefined) {
        finish();
      }
    });
    daemon.once("close", finish);
    daemon.once("exit", finish);
  });
  const terminated = () => closed || daemon.exitCode !== null || daemon.signalCode !== null;
  const waitClose = async (ms: number) => {
    const controller = new AbortController();
    try {
      await Promise.race([closePromise, sleep(ms, undefined, { signal: controller.signal }).catch(() => {})]);
    } finally {
      controller.abort();
    }
  };
  context.after(async () => {
    if (!terminated()) {
      daemon.kill("SIGTERM");
      await waitClose(5000);
      if (!terminated()) {
        daemon.kill("SIGKILL");
        await waitClose(5000);
      }
    }
    assert.equal(
      terminated(),
      true,
      `tern daemon (pid ${daemon.pid ?? "unknown"}) failed to exit; preserved ${work} for diagnostics`,
    );
    rmSync(work, { recursive: true, force: true });
  });
  const deadline = Date.now() + 8000;
  while (!existsSync(socket) && Date.now() < deadline) {
    const err = getSpawnError();
    assert.equal(err, null, `tern daemon failed to spawn: ${err?.message ?? ""}`);
    assert.equal(terminated(), false, "tern daemon exited before creating socket");
    await sleep(50);
  }
  const err = getSpawnError();
  assert.equal(err, null, `tern daemon spawn error: ${err?.message ?? ""}`);
  assert.ok(existsSync(socket), "tern daemon socket did not appear");
  return { work, configDir, socket, env };
}

function readLatestChannelJson<T>(dir: string): T | null {
  if (!existsSync(dir)) return null;
  const entries = readdirSync(dir)
    .map((name) => {
      const m = name.match(/^(\d+)-([0-9a-f]+)-(\d+)\.json$/);
      return m ? { name, seq: Number(m[1]), tag: m[2], counter: Number(m[3]) } : null;
    })
    .filter((item): item is { name: string; seq: number; tag: string; counter: number } => item !== null)
    .sort((a, b) => (a.seq - b.seq) || a.tag.localeCompare(b.tag) || (a.counter - b.counter) || a.name.localeCompare(b.name));
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(readFileSync(join(dir, entries[i].name), "utf8")) as T;
    } catch {
      // Skip any partial file
    }
  }
  return null;
}

test("tern-plugin locales have identical key sets and placeholders", () => {
  const en = parseFlatToml(readFileSync(join(PLUGIN_DIR, "locales", "en.toml"), "utf8"));
  const zh = parseFlatToml(readFileSync(join(PLUGIN_DIR, "locales", "zh-Hans.toml"), "utf8"));
  assert.equal(en.get("role.triager"), "Triager");
  assert.equal(zh.get("role.triager"), "排查员");
  assert.deepEqual([...en.keys()].sort(), [...zh.keys()].sort());
  for (const [key, enValue] of en) {
    const zhValue = zh.get(key);
    assert.ok(zhValue !== undefined, `missing zh-Hans key: ${key}`);
    assert.deepEqual(placeholders(zhValue), placeholders(enValue), `placeholder mismatch for ${key}`);
  }
  for (const file of readdirSync(PLUGIN_DIR).filter((name) => name.endsWith(".luau"))) {
    const source = readFileSync(join(PLUGIN_DIR, file), "utf8");
    for (const [, key] of source.matchAll(/\b(?:t|translate)\s*\(\s*["']([\w.-]+)["']\s*(?=[,)])/g)) {
      assert.ok(en.has(key), `${file} uses an untranslated key: ${key}`);
    }
  }
});

test("tern-plugin manifest references existing entrypoints and styles", () => {
  const manifest = readFileSync(join(PLUGIN_DIR, "plugin.toml"), "utf8");
  const host = manifest.match(/^host\s*=\s*"([^"]+)"/m)?.[1];
  const windowEntry = manifest.match(/^window\s*=\s*"([^"]+)"/m)?.[1];
  const stylesBlock = manifest.match(/^styles\s*=\s*\[([^\]]+)\]/m)?.[1] ?? "";
  const styles = [...stylesBlock.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  assert.equal(host, "host.luau");
  assert.equal(windowEntry, "window.luau");
  assert.ok(styles.length > 0);
  for (const file of [host, windowEntry, ...styles]) {
    assert.ok(existsSync(join(PLUGIN_DIR, file)), `missing plugin asset: ${file}`);
  }
  const board = manifest.split(/^\[\[blocks\]\]$/m).slice(1).find((entry) => /^id\s*=\s*"board"$/m.test(entry));
  assert.ok(board, "board block is registered");
  assert.match(board, /^palette\s*=\s*true$/m);
  assert.match(board, /^fullscreen\s*=\s*true$/m);
  // Tern owns the side tab column: a plugin rule here overrides its default width and, in Rail, blocks drag resize.
  const css = styles.map((file) => readFileSync(join(PLUGIN_DIR, file), "utf8")).join("\n");
  assert.doesNotMatch(css, /--vt-w\b|#(?:tabbar|sidebar|panel)\b/);
});

test("quota ring sizing outranks Tern's scoped large-meter defaults", () => {
  const css = readFileSync(join(PLUGIN_DIR, "quota.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const specificity = (selector: string): number => {
    const simpleSelectors = /\[[^\]]+\]|\.[\w-]+/g;
    const count = [...selector.matchAll(simpleSelectors)].length;
    assert.equal(selector.replace(simpleSelectors, "").trim(), "", `unsupported selector syntax: ${selector}`);
    return count;
  };
  const builtin = ".sf-meter[data-size='lg'] .sf-mt-ring";
  const builtinSpecificity = specificity(builtin);
  assert.equal(builtinSpecificity, 3);
  const ringRules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, selectors, declarations]) =>
    selectors.includes(".sf-mt-ring") && /(?:^|;)\s*(?:width|height)\s*:/.test(declarations),
  );
  assert.ok(ringRules.length > 0, "quota.css must override ring dimensions");
  const dimensions = new Set<string>();
  for (const [, selectors, declarations] of ringRules) {
    assert.doesNotMatch(declarations, /!important\b/i);
    for (const [, property] of declarations.matchAll(/(?:^|;)\s*(width|height)\s*:/g)) {
      dimensions.add(property);
    }
    for (const selector of selectors.split(",")) {
      assert.ok(specificity(selector) > builtinSpecificity, `${selector.trim()} must outrank ${builtin} (0, 3, 0)`);
    }
  }
  assert.deepEqual([...dimensions].sort(), ["height", "width"]);
});

test("real Luau quota cards show compact local resets and retain full tooltips", { skip: !TERN_BIN }, async (context) => {
  const harness = realpathSync(mkdtempSync(join(tmpdir(), "tp-quota-view-")));
  context.after(() => rmSync(harness, { recursive: true, force: true }));
  for (const name of ["snapshot", "quota"]) {
    writeFileSync(join(harness, `wrapped_${name}.luau`),
      `return function(tern, require, os)\n${readFileSync(join(PLUGIN_DIR, `${name}.luau`), "utf8")}\nend\n`);
  }
  const translations = Object.fromEntries(["en", "zh-Hans"].map((language) => [language,
    Object.fromEntries(parseFlatToml(readFileSync(join(PLUGIN_DIR, "locales", `${language}.toml`), "utf8"))),
  ]));
  const cases = [
    { resetsAt: "2026-12-14T19:35:00.000Z", compact: "01:05", full: "2026-12-15 01:05" },
    { resetsAt: "2026-12-20T01:29:00Z", compact: "12-20 06:59", full: "2026-12-20 06:59" },
    { resetsAt: "2026-12-31T20:29:00Z", compact: "2027-01-01 01:59", full: "2027-01-01 01:59" },
    {},
    { resetsAt: "not-a-date" },
    { resetsAt: "2026-02-30T12:00:00Z" },
    { resetsAt: "2026-12-15T25:00:00Z" },
  ];
  const resultPath = join(harness, "result.json");
  writeFileSync(join(harness, "plugin.toml"), `schema = 1\nid = "tp-quota-view"\nname = "TP quota view test"\nversion = "0.1.0"\nhost = "runner.luau"\n`);
  writeFileSync(join(harness, "runner.luau"), `
local translations = tern.json.decode([====[${JSON.stringify(translations)}]====])
local cases = tern.json.decode([====[${JSON.stringify(cases)}]====])
local fake_os = {
  time = os.time,
  date = function(format, seconds)
    -- A fixed local clock at UTC+05:30 also exercises UTC/local date and year boundaries.
    return os.date("!" .. format, (seconds or ${Date.parse("2026-12-14T19:00:00Z") / 1000}) + 19800)
  end,
}
local function collect(node, role, result)
  if node.p and node.p.role == role then table.insert(result, node) end
  for _, child in node.c or {} do collect(child, role, result) end
  return result
end
for language, entries in translations do
  local fake_tern = table.clone(tern)
  fake_tern.i18n = { t = function(key, values)
    return (assert(entries[key], key):gsub("{([%w_]+)}", function(name) return tostring(values[name]) end))
  end }
  fake_tern.ui = {
    node = function(k, p, c) return { k = k, p = p, c = c } end,
    text = function(value) return { k = "text", p = type(value) == "string" and { text = value } or { spans = value } } end,
    span = function(t, s) return { t = t, s = s } end,
  }
  local snapshot = require("./wrapped_snapshot")(fake_tern, nil, fake_os)
  local quota = require("./wrapped_quota")(fake_tern, function(name)
    assert(name == "./snapshot")
    return snapshot
  end, fake_os)
  local windows = {}
  for _, case in cases do
    table.insert(windows, { name = "5 hours · Fable", remaining = 64, resetsAt = case.resetsAt })
  end
  local nodes = {}
  quota.view({ quota_data = { sources = { { id = "claude", subscriptions = {
    { provider = "claude", windows = windows },
  } } } } }, nodes)
  local cards = collect({ c = nodes }, "tp.quota.window", {})
  assert(#cards == #cases)
  for index, case in cases do
    local card = cards[index]
    local resets = collect(card, "tp.quota.reset", {})
    local tooltip = collect(card, "tp.quota.meter", {})[1].p.title
    if case.compact then
      assert(#resets == 1, language .. " missing reset at " .. index)
      assert(resets[1].k == "text" and resets[1].p.spans[1].s == "muted")
      assert(resets[1].p.spans[1].t == fake_tern.i18n.t("quota.resets", { time = case.compact }))
      assert(card.c[#card.c] == resets[1] and card.c[#card.c - 1].p.spans[1].t == "Fable")
      assert(tooltip:find(fake_tern.i18n.t("quota.resets", { time = case.full }), 1, true))
    else
      assert(#resets == 0, language .. " unexpected reset at " .. index)
      assert(not tooltip:find(language == "en" and "Resets" or "重置", 1, true))
    end
  end
end
tern.fs.write(${JSON.stringify(resultPath)}, tern.json.encode({ ok = true }))
`);
  const { env } = await withIsolatedTernDaemon(context, "tp-quota-view", harness);
  const reload = spawnSync(TERN_BIN!, ["plugin", "reload", "--json"], { env, encoding: "utf8", timeout: 15_000 });
  assert.equal(reload.status, 0, reload.stderr || reload.stdout);
  assert.ok(existsSync(resultPath), reload.stdout + reload.stderr);
  assert.deepEqual(JSON.parse(readFileSync(resultPath, "utf8")), { ok: true });
});

test("real Luau dashboard and quota projections accept the versioned frontend contract", { skip: !TERN_BIN }, async (context) => {
  const harness = realpathSync(mkdtempSync(join(tmpdir(), "tp-luau-dto-")));
  context.after(() => rmSync(harness, { recursive: true, force: true }));
  const module = readFileSync(join(PLUGIN_DIR, "snapshot.luau"), "utf8");
  writeFileSync(join(harness, "snapshot.luau"), module);
  writeFileSync(join(harness, "plugin.toml"), `schema = 1\nid = "tp-dashboard-contract"\nname = "TP dashboard contract"\nversion = "0.1.0"\nhost = "runner.luau"\n`);
  const resultPath = join(harness, "result.json");
  writeFileSync(join(harness, "runner.luau"), `
local snapshot = require("./snapshot")
local fixture = tern.json.decode([====[${JSON.stringify(contract)}]====])
local coexisting = assert(snapshot.dashboard_project(fixture.coexisting))
local one_offline = assert(snapshot.dashboard_project(fixture.oneOffline))
assert(snapshot.focus_block(coexisting, coexisting.threads[1]) == 21)
assert(snapshot.focus_block(one_offline, { block = 21 }) == nil)
assert(coexisting.threads[1].role == "reviewer" and coexisting.threads[1].group == "waiting-on-you")
assert(#coexisting.threads[1].views == 4 and #one_offline.threads[1].views == 3)
assert(one_offline.viewErrors[1].frontendId == "tern" and one_offline.viewErrors[1].message == one_offline.ternError)
assert(one_offline.warning == one_offline.ternError)
assert(coexisting.coordinator.interactions[1].schema.properties.format.enum[2] == "csv")
assert(coexisting.threads[1].interactions[1].options[2].optionId == "reject")
assert(coexisting.activity[1].pinned and coexisting.inbox[1].summary == "Review is ready")
assert(fixture.coexisting.snapshotVersion == 1 and fixture.quota.snapshotVersion == 1)
assert(snapshot.quota_data(fixture.quota).sources[1].subscriptions[1].windows[1].remaining == 64)
assert(snapshot.dashboard_project({ snapshotVersion = 2, project = coexisting }) == nil)
assert(snapshot.quota_data({ snapshotVersion = 2, sources = {} }) == nil)
assert(snapshot.dashboard_project({ project = coexisting }) == coexisting)
tern.fs.write(${JSON.stringify(resultPath)}, tern.json.encode({ ok = true }))
`);
  const { env } = await withIsolatedTernDaemon(context, "tp-dashboard-contract", harness);
  const reload = spawnSync(TERN_BIN!, ["plugin", "reload", "--json"], { env, encoding: "utf8", timeout: 15_000 });
  assert.equal(reload.status, 0, reload.stderr || reload.stdout);
  assert.ok(existsSync(resultPath), reload.stdout + reload.stderr);
  assert.deepEqual(JSON.parse(readFileSync(resultPath, "utf8")), { ok: true });
});

test("tern-plugin loads cleanly in a real Tern daemon", { skip: !TERN_BIN }, async (context) => {
  const { env } = await withIsolatedTernDaemon(context, "tp-dashboard", PLUGIN_DIR);
  const reload = spawnSync(TERN_BIN!, ["plugin", "reload", "--json"], { env, encoding: "utf8", timeout: 15_000 });
  assert.equal(reload.status, 0, reload.stderr || reload.stdout);
  const catalog = JSON.parse(reload.stdout) as {
    plugins: { id: string; host: boolean; window: boolean; status: string; blocks: { id: string; titles?: Record<string, string> }[] }[];
    problems: unknown[];
  };
  assert.deepEqual(catalog.problems, []);
  const plugin = catalog.plugins.find((entry) => entry.id === "tp-dashboard");
  assert.ok(plugin, "tp-dashboard should be listed in catalog");
  assert.equal(plugin.status, "ready");
  assert.equal(plugin.host, true);
  assert.equal(plugin.window, true);
  const board = plugin.blocks.find((entry) => entry.id === "board");
  assert.ok(board, "board block should be registered");
  assert.equal(board.titles?.en, "TP Project Dashboard");
  assert.equal(board.titles?.["zh-Hans"], "TP 项目看板");
});

test("two real Tern daemons sharing plugin storage never lose concurrent active-project or Quick writes", { skip: !TERN_BIN }, async (context) => {
  const shared = realpathSync(mkdtempSync(join(tmpdir(), "tp-shared-")));
  context.after(() => rmSync(shared, { recursive: true, force: true }));
  const snapshotSource = readFileSync(join(PLUGIN_DIR, "snapshot.luau"), "utf8");

  const makePlugin = (role: "main" | "quick") => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), `tp-conc-${role}-`)));
    context.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "plugin.toml"), [
      "schema = 1",
      'id = "tp-conc"',
      'name = "TP Concurrent"',
      'version = "0.1.0"',
      'host = "host.luau"',
      "",
    ].join("\n"));
    writeFileSync(join(dir, "snapshot.luau"), snapshotSource);
    const action = role === "main"
      ? `local ok1 = snapshot.write_active_project_record({ root = "/review", slug = "p" .. i, publish_id = "pub-" .. i, rev = i }, "main")
		local ok2 = snapshot.set_board_window({ root = "/review" }, "p" .. i, "win-" .. i)
		assert(ok1 and ok2, "main channel writes failed at round " .. i)`
      : `local ok1 = snapshot.write_quick_board_panes({ [tostring(i)] = true }, { ["42"] = "inst-" .. i })
		local ok2 = snapshot.write_quick_board_target(42, { slug = "q" .. i, root = "/review", explicit = true, seq = i, follow_publish_id = "pub-" .. i })
		local ok3 = snapshot.set_board_display(42, { root = "/review", slug = "d" .. i, cwd = "/review/d" .. i, pane = 42 })
		assert(ok1 and ok2 and ok3, "quick/host channel writes failed at round " .. i)`;
    writeFileSync(join(dir, "host.luau"), `
local snapshot = require("./snapshot")
local i = 1
local function tick()
	if tern.fs.exists(tern.plugin.data .. "/go" .. i) then
		${action}
		tern.fs.write(tern.plugin.data .. "/${role}" .. i, "ok")
		i += 1
	end
	tern.timer(2, tick)
end
tern.timer(2, tick)
`);
    return dir;
  };

  const mainPlugin = makePlugin("main");
  const quickPlugin = makePlugin("quick");
  const mainDaemon = await withIsolatedTernDaemon(context, "tp-conc", mainPlugin, { sharedPluginDataDir: shared });
  const quickDaemon = await withIsolatedTernDaemon(context, "tp-conc", quickPlugin, { sharedPluginDataDir: shared });

  for (const daemon of [mainDaemon, quickDaemon]) {
    const reload = spawnSync(TERN_BIN!, ["plugin", "reload", "--json"], { env: daemon.env, encoding: "utf8", timeout: 15_000 });
    assert.equal(reload.status, 0, reload.stderr || reload.stdout);
  }

  const reviewRootHash = createHash("sha256").update("/review").digest("hex").slice(0, 12);
  const rounds = 80;
  let lostMain = 0;
  let lostBoardWindow = 0;
  let lostQuickPanes = 0;
  let lostQuickTargets = 0;
  let lostBoardDisplay = 0;
  for (let i = 1; i <= rounds; i += 1) {
    writeFileSync(join(shared, `go${i}`), "go");
    const deadline = Date.now() + 5000;
    while ((!existsSync(join(shared, `main${i}`)) || !existsSync(join(shared, `quick${i}`))) && Date.now() < deadline) {
      await sleep(2);
    }
    assert.ok(existsSync(join(shared, `main${i}`)), `main daemon timed out at round ${i}`);
    assert.ok(existsSync(join(shared, `quick${i}`)), `quick daemon timed out at round ${i}`);

    const active = readLatestChannelJson<{ rev: number; slug: string }>(join(shared, "state", "active-project"));
    const boardWin = readLatestChannelJson<{ slug: string; window: string }>(
      join(shared, "state", "board-window", `${reviewRootHash}-p${i}`),
    );
    const panes = readLatestChannelJson<{ panes: Record<string, boolean>; instances?: Record<string, string> }>(
      join(shared, "state", "quick-panes"),
    );
    const target = readLatestChannelJson<{ seq: number; slug: string }>(join(shared, "state", "quick-targets", "42"));
    const display = readLatestChannelJson<{ slug: string; pane: number }>(join(shared, "state", "board-display", "42"));
    if (active?.rev !== i || active?.slug !== `p${i}`) lostMain += 1;
    if (boardWin?.slug !== `p${i}` || boardWin?.window !== `win-${i}`) lostBoardWindow += 1;
    if (panes?.panes?.[String(i)] !== true || panes?.instances?.["42"] !== `inst-${i}`) lostQuickPanes += 1;
    if (target?.seq !== i || target?.slug !== `q${i}`) lostQuickTargets += 1;
    if (display?.slug !== `d${i}` || display?.pane !== 42) lostBoardDisplay += 1;
  }

  assert.equal(lostMain, 0, `lost ${lostMain} active_project writes across ${rounds} concurrent rounds`);
  assert.equal(lostBoardWindow, 0, `lost ${lostBoardWindow} board_window writes across ${rounds} concurrent rounds`);
  assert.equal(lostQuickPanes, 0, `lost ${lostQuickPanes} quick_board_panes writes across ${rounds} concurrent rounds`);
  assert.equal(lostQuickTargets, 0, `lost ${lostQuickTargets} quick_board_targets writes across ${rounds} concurrent rounds`);
  assert.equal(lostBoardDisplay, 0, `lost ${lostBoardDisplay} board_display writes across ${rounds} concurrent rounds`);
});

async function runBoardLuau(context: TestContext, checks: string) {
  const harnessDir = realpathSync(mkdtempSync(join(tmpdir(), "tp-luau-suite-")));
  context.after(() => rmSync(harnessDir, { recursive: true, force: true }));

  const modules = readdirSync(PLUGIN_DIR).filter(name => name.endsWith(".luau")).map(name => name.slice(0, -5));
  for (const name of modules) {
    const source = readFileSync(join(PLUGIN_DIR, `${name}.luau`), "utf8");
    const wrapped = `return function(tern, require)\n${source}\nend\n`;
    writeFileSync(join(harnessDir, `wrapped_${name}.luau`), wrapped);
  }

  const resultPath = join(harnessDir, "result.json");
  writeFileSync(join(harnessDir, "plugin.toml"), [
    "schema = 1",
    'id = "tp-dashboard-test"',
    'name = "TP Dashboard Test"',
    'version = "0.1.0"',
    'host = "runner.luau"',
    "",
  ].join("\n"));

  const runnerLuau = `
local real_tern = tern
local wrapped = {
	${modules.map(name => `[${JSON.stringify(name)}] = require("./wrapped_${name}"),`).join("\n\t")}
}

local function assert_eq(actual, expected, label)
	if actual ~= expected then
		error((label or "assert_eq") .. ": expected " .. tostring(expected) .. ", got " .. tostring(actual), 0)
	end
end

local function assert_ok(value, label)
	if not value then
		error((label or "assert_ok") .. ": expected truthy value", 0)
	end
end

local root = "/tmp/tp-test-root"
local plugin_data = "/tmp/tp-plugin-data"
local config_path = plugin_data .. "/tp.json"
local state_root = plugin_data .. "/state"
local kv_store = {}
local files = {}
local dirs = {}

local function norm(path)
	if type(path) ~= "string" then return "" end
	local trimmed = path:gsub("/+$", "")
	return trimmed ~= "" and trimmed or "/"
end

local function ensure_dir(path)
	local p = norm(path)
	if p == "" then return end
	local acc = ""
	for part in p:gmatch("[^/]+") do
		acc = acc .. "/" .. part
		dirs[acc] = true
	end
end

local function vfs_write(path, content)
	local p = norm(path)
	local parent = p:match("^(.*)/[^/]+$")
	if parent and parent ~= "" then
		ensure_dir(parent)
	end
	files[p] = content
end

local function vfs_exists(path)
	local p = norm(path)
	return files[p] ~= nil or dirs[p] == true
end

local function vfs_list(path)
	local p = norm(path)
	if not dirs[p] then
		error("missing dir: " .. p, 0)
	end
	local prefix = p .. "/"
	local seen = {}
	local names = {}
	for fpath in files do
		if fpath:sub(1, #prefix) == prefix then
			local rest = fpath:sub(#prefix + 1)
			local child = rest:match("^([^/]+)")
			if child and not seen[child] then
				seen[child] = true
				table.insert(names, child)
			end
		end
	end
	for dpath in dirs do
		if dpath:sub(1, #prefix) == prefix then
			local rest = dpath:sub(#prefix + 1)
			local child = rest:match("^([^/]+)")
			if child and not seen[child] then
				seen[child] = true
				table.insert(names, child)
			end
		end
	end
	table.sort(names)
	return names
end

local function vfs_remove(path)
	local p = norm(path)
	local prefix = p .. "/"
	files[p] = nil
	dirs[p] = nil
	for fpath in files do
		if fpath:sub(1, #prefix) == prefix then
			files[fpath] = nil
		end
	end
	for dpath in dirs do
		if dpath:sub(1, #prefix) == prefix then
			dirs[dpath] = nil
		end
	end
end

local function read_state_channel(rel)
	local dir = state_root .. "/" .. rel
	if not vfs_exists(dir) then return nil end
	local names = vfs_list(dir)
	local parsed = {}
	for _, n in names do
		local s, t, c = n:match("^(%d+)%-([0-9a-f]+)%-(%d+)%.json$")
		if s then
			table.insert(parsed, { name = n, seq = tonumber(s), tag = t, counter = tonumber(c) })
		end
	end
	table.sort(parsed, function(a, b)
		if a.seq ~= b.seq then return a.seq < b.seq end
		if a.tag ~= b.tag then return a.tag < b.tag end
		if a.counter ~= b.counter then return a.counter < b.counter end
		return a.name < b.name
	end)
	for i = #parsed, 1, -1 do
		local ok, decoded = pcall(real_tern.json.decode, files[dir .. "/" .. parsed[i].name])
		if ok and type(decoded) == "table" then
			return decoded
		end
	end
	return nil
end

local channel_inject_seq = 100
local function write_state_channel(rel, payload)
	channel_inject_seq += 1
	local dir = state_root .. "/" .. rel
	ensure_dir(dir)
	local name = string.format("%012.0f-deadbeef-%d.json", channel_inject_seq, channel_inject_seq)
	vfs_write(dir .. "/" .. name, real_tern.json.encode(payload))
end

local function project_session_name(slug, override_root)
	local base = override_root or root
	local cwd = base .. "/" .. slug
	return "tp-" .. slug .. "-" .. real_tern.sha256(cwd):sub(1, 10)
end

local function board_window_channel(slug, override_root)
	local base = override_root or root
	return "board-window/" .. real_tern.sha256(base):sub(1, 12) .. "-" .. slug
end

local function active_record(slug, publish_id, override_root, rev)
	return {
		root = override_root or root,
		slug = slug,
		publish_id = publish_id,
		rev = rev or 1,
	}
end

local function reset_env(config_table)
	kv_store = {}
	files = {}
	dirs = {}
	channel_inject_seq = 100
	vfs_write(config_path, real_tern.json.encode(config_table or {
		tp = "/usr/local/bin/tp",
		tern = "/usr/local/bin/tern",
		root = root,
		quickProject = { dir = root .. "/fallback-proj", sessions = { project_session_name("fallback-proj") } },
	}))
end

local function make_ui()
	local ui = {}
	function ui.span(t, s) return { t = t, s = s } end
	function ui.link(t, href, s) return { t = t, href = href, s = s } end
	function ui.path(p) return { t = p, href = "file://" .. p } end
	function ui.text(spans) return { k = "text", p = { spans = spans } } end
	function ui.col(children) return { k = "col", p = {}, c = children } end
	function ui.row(children) return { k = "row", p = {}, c = children } end
	function ui.badge(t, tone) return { k = "badge", p = { text = t, tone = tone } } end
	function ui.button(text, props) return { k = "button", p = props or { text = text } } end
	function ui.stats(items) return { k = "stats", p = { items = items } } end
	function ui.table(cols, rows, opts) return { k = "table", p = { cols = cols, rows = rows, opts = opts } } end
	function ui.progress(val, label) return { k = "progress", p = { value = val, label = label } } end
	function ui.rule() return { k = "rule", p = {} } end
	function ui.node(k, p, c) return { k = k, p = p or {}, c = c } end
	return ui
end

local function make_vm(opts)
	local timers = {}
	local next_timer = 0
	local pending_procs = {}
	local events = {}
	local commands = {}
	local block_defs = {}
	local open_routes = {}
	local link_routes = {}
	local tab_title_handler
	local now_ms = 1000
	local host_panes = opts.host_panes or {}
	local counters = { config_reads = 0, pane_lists = 0 }

	local fake_tern = {
		context = opts.context,
		plugin = { id = "tp-dashboard", name = "Tern Projects", dir = "/tmp/plugin", data = plugin_data },
		i18n = {
			t = function(key) return key end,
			has = function() return true end,
		},
		json = real_tern.json,
		sha256 = real_tern.sha256,
		ui = make_ui(),
		now = function() return now_ms end,
		fs = {
			exists = function(path) return vfs_exists(path) end,
			read = function(path)
				local p = norm(path)
				if p == config_path then
					counters.config_reads += 1
				end
				if files[p] == nil then error("missing file: " .. p, 0) end
				return files[p]
			end,
			write = function(path, text) vfs_write(path, text) end,
			list = function(path) return vfs_list(path) end,
			mkdir = function(path) ensure_dir(path) end,
			remove = function(path) vfs_remove(path) end,
		},
		kv = {
			get = function(key)
				local val = kv_store[key]
				if type(val) == "table" then
					return real_tern.json.decode(real_tern.json.encode(val))
				end
				return val
			end,
			set = function(key, value)
				if value == nil then
					kv_store[key] = nil
				elseif type(value) == "table" then
					kv_store[key] = real_tern.json.decode(real_tern.json.encode(value))
				else
					kv_store[key] = value
				end
			end,
		},
		timer = function(ms, fn)
			next_timer += 1
			local id = next_timer
			local entry = { id = id, ms = ms, fn = fn, cancelled = false, fired = false }
			timers[id] = entry
			return {
				cancel = function()
					entry.cancelled = true
					timers[id] = nil
				end,
			}
		end,
		process = {
			run = function(argv, proc_opts, cb)
				table.insert(pending_procs, { argv = argv, opts = proc_opts, cb = cb })
			end,
		},
		on = function(name, fn)
			events[name] = events[name] or {}
			table.insert(events[name], fn)
		end,
		command = function(def)
			commands[def.id] = def
		end,
		route = {
			open = function(fn) table.insert(open_routes, fn) end,
			link = function(fn) table.insert(link_routes, fn) end,
		},
		chrome = {
			tab_title = function(fn) tab_title_handler = fn end,
			refresh = function() end,
		},
		block = {
			define = function(id, def)
				block_defs[id] = def
			end,
		},
		pane = {
			list = function()
				counters.pane_lists += 1
				return host_panes
			end,
		},
	}

	local module_cache = {}
	local function fake_require(path)
		local name = path:match("^%./(.+)$")
		assert_ok(name and wrapped[name], "unknown module " .. tostring(path))
		if module_cache[name] == nil then
			module_cache[name] = wrapped[name](fake_tern, fake_require) or true
		end
		return module_cache[name]
	end

	local function active_timer_count()
		local count = 0
		for _, entry in timers do
			if not entry.cancelled and not entry.fired then
				count += 1
			end
		end
		return count
	end

	local function fire_timers(cx, filter_ms)
		local list = {}
		for _, entry in timers do
			if not entry.cancelled and not entry.fired and (filter_ms == nil or entry.ms == filter_ms) then
				table.insert(list, entry)
			end
		end
		table.sort(list, function(a, b) return a.id < b.id end)
		for _, entry in list do
			if not entry.cancelled and not entry.fired then
				entry.fired = true
				timers[entry.id] = nil
				entry.fn(cx)
			end
		end
	end

	return {
		tern = fake_tern,
		require = fake_require,
		events = events,
		commands = commands,
		block_defs = block_defs,
		open_routes = open_routes,
		link_routes = link_routes,
		pending_procs = pending_procs,
		timers = timers,
		active_timer_count = active_timer_count,
		fire_timers = fire_timers,
		tab_title = function(tab) return assert(tab_title_handler)(tab) end,
		counters = counters,
	}
end

local function make_window_cx(state)
	local cx = {}
	function cx:window_key() return state.window_key end
	function cx:toast(level, text, sub)
		table.insert(state.toasts, { level = level, text = text, sub = sub })
	end
	-- Like Tern: nothing posts while it is the active app.
	function cx:notify(opts)
		if state.tern_active then return false end
		table.insert(state.notifications, opts)
		return true
	end
	function cx:remove_notification(id)
		table.insert(state.withdrawn, id)
	end
	cx.sessions = {
		current = function()
			return state.session_name and { id = state.session_id or 1, name = state.session_name, current = true } or nil
		end,
		list = function()
			return state.sessions_list or {}
		end,
		switch = function(_, target)
			table.insert(state.switched_sessions, target)
			if type(target) == "number" and state.sessions_list then
				for _, info in state.sessions_list do
					if info.id == target then
						state.session_name = info.name
						return
					end
				end
			else
				state.session_name = target
			end
		end,
	}
	cx.session = {
		panes = function() return state.panes end,
		tabs = function()
			local tabs = {}
			for _, pane in state.panes do
				if pane.tab then table.insert(tabs, { id = pane.tab, session = pane.session }) end
			end
			return tabs
		end,
		tab_of = function(_, id)
			for _, pane in state.panes do
				if pane.pane == id then return pane.tab end
			end
		end,
		sessions = function() return state.sessions_list or {} end,
		pane = function(_, target)
			if target == "@focused" then
				return state.focused
			end
			for _, p in state.panes do
				if p.pane == target then return p end
			end
			return nil
		end,
		find_session = function(_, name)
			if state.sessions_list then
				local needle = string.lower(name)
				for _, info in state.sessions_list do
					if string.lower(info.name) == needle then
						return info.id
					end
				end
			end
			return state.known_sessions and state.known_sessions[name] or nil
		end,
		event = function(_, pane_id, ev)
			table.insert(state.sent_events, { pane = pane_id, ev = ev })
		end,
	}
	cx.layout = {
		focus = function(_, pane_id)
			table.insert(state.focused_history, pane_id)
			for _, p in state.panes do
				if p.pane == pane_id then
					state.focused = p
					break
				end
			end
		end,
		new_tab = function(_, launch, reveal)
			state.next_pane = (state.next_pane or 100) + 1
			local created = {
				pane = state.next_pane, tab = state.next_pane, session = state.session_id or 1,
				block = launch.block, cwd = launch.cwd, args = launch.args,
			}
			table.insert(state.panes, created)
			table.insert(state.created_tabs, created)
			if not reveal or reveal.focus ~= false then state.focused = created end
			return created.pane
		end,
		color_tab = function() end,
	}
	return cx
end

local function make_project_payload(slug, name, coord_block, thread_block)
	return real_tern.json.encode({
		updated = "2026-12-08T08:00:00Z",
		project = {
			slug = slug,
			name = name,
			status = "active",
			repos = { { path = "/repo/" .. slug } },
			coordinator = { state = "idle", profile = "codex", block = coord_block },
			threads = {
				{
					id = "t-0001",
					title = "Thread for " .. slug,
					role = "worker",
					group = "working",
					state = "working",
					block = thread_block,
					progress = { percent = 50, activity = "Working on " .. slug },
				},
			},
			inbox = {},
			activity = {
				{ id = "t-0001", title = "Thread for " .. slug, role = "worker", updated = "2026-12-08T08:00:00Z" },
			},
		},
	})
end

local function open_project_board(vm, def, cx, saved)
	local state = def.init(cx, {}, saved)
	local request = vm.pending_procs[1]
	if request and request.argv[4] == "list" then
		local slug = assert(cx.cwd:match("/([^/]+)$"))
		table.remove(vm.pending_procs, 1)
		request.cb({ status = 0, stdout = real_tern.json.encode({ { slug = slug } }) })
	end
	return state
end

${checks}
real_tern.fs.write(${JSON.stringify(resultPath)}, real_tern.json.encode({ ok = true }))
`;
  writeFileSync(join(harnessDir, "runner.luau"), runnerLuau);
  const { env } = await withIsolatedTernDaemon(context, "tp-dashboard-test", harnessDir);
  const reload = spawnSync(TERN_BIN!, ["plugin", "reload", "--json"], { env, encoding: "utf8", timeout: 15_000 });
  assert.equal(reload.status, 0, reload.stderr || reload.stdout);
  assert.ok(existsSync(resultPath), `Luau test runner did not write result: ${reload.stdout}`);
  const result = JSON.parse(readFileSync(resultPath, "utf8")) as { ok: boolean };
  assert.equal(result.ok, true);
}

test("Triager 看板徽章标黄，独立标签页标黄，共享标签页沿用协调者红色", { skip: !TERN_BIN }, async (context) => {
  await runBoardLuau(context, `
reset_env()
local vm = make_vm({ context = "window" })
local snapshot = vm.require("./snapshot")
local badge = snapshot.role_badge("triager")
assert_eq(badge.text, "role.triager")
assert_eq(badge.tone, "warning")

local cx = make_window_cx({ window_key = "", panes = {} })
local tabs = { { id = 1 }, { id = 2 } }
local tabs_by_block = { [10] = 1, [11] = 1, [12] = 2, [13] = 2 }
cx.session.tabs = function() return tabs end
cx.session.tab_of = function(_, block) return tabs_by_block[block] end
cx.layout.color_tab = function(_, id, color) tabs[id].color = color end
vm.require("./window")
vm.fire_timers(cx, 0)
local request = table.remove(vm.pending_procs, 1)
request.cb({ status = 0, stdout = real_tern.json.encode({ projects = { {
	coordinator = { block = 10 },
	threads = {
		{ id = "t-0001", role = "triager", block = 11 },
		{ id = "t-0002", role = "triager", block = 12 },
		{ id = "t-0003", role = "worker", block = 13 },
	},
} } }) }, cx)
assert_eq(tabs[1].color, "red")
assert_eq(tabs[2].color, "yellow")
`);
});

test("看板采用快照下发的角色配色、优先级和新角色，未下发的角色沿用内建值", { skip: !TERN_BIN }, async (context) => {
  await runBoardLuau(context, `
reset_env()
local vm = make_vm({ context = "window" })
local snapshot = vm.require("./snapshot")
local cx = make_window_cx({ window_key = "", panes = {} })
local tabs = { { id = 1 }, { id = 2 } }
local tabs_by_block = { [10] = 1, [11] = 1, [12] = 2 }
cx.session.tabs = function() return tabs end
cx.session.tab_of = function(_, block) return tabs_by_block[block] end
cx.layout.color_tab = function(_, id, color) tabs[id].color = color end
vm.require("./window")
vm.fire_timers(cx, 0)
local request = table.remove(vm.pending_procs, 1)
request.cb({ status = 0, stdout = real_tern.json.encode({
	roles = {
		{ id = "worker", color = "orange", priority = 9, tone = "warning" },
		{ id = "auditor", color = "pink", priority = 2, tone = "error" },
		{ id = "broken", color = 7 },
	},
	projects = { { coordinator = { block = 10 }, threads = {
		{ id = "t-0001", role = "worker", block = 11 },
		{ id = "t-0002", role = "auditor", block = 12 },
	} } },
}) }, cx)
assert_eq(tabs[1].color, "orange")
assert_eq(tabs[2].color, "pink")
assert_eq(snapshot.role_badge("auditor").tone, "error")
assert_eq(snapshot.role_color("coordinator"), "red")
assert_eq(snapshot.role_color("broken"), "orange")
`);
});

test("Dispatcher 看板徽章标青，独立与共享执行者标签页标青，与协调者共享沿用红色", { skip: !TERN_BIN }, async (context) => {
  await runBoardLuau(context, `
reset_env()
local vm = make_vm({ context = "window" })
local snapshot = vm.require("./snapshot")
local badge = snapshot.role_badge("dispatcher")
assert_eq(badge.text, "role.dispatcher")
assert_eq(badge.tone, "info")

local cx = make_window_cx({ window_key = "", panes = {} })
local tabs = { { id = 1 }, { id = 2 }, { id = 3 }, { id = 4 } }
local tabs_by_block = { [10] = 1, [11] = 1, [12] = 2, [13] = 3, [14] = 3, [15] = 4 }
cx.session.tabs = function() return tabs end
cx.session.tab_of = function(_, block) return tabs_by_block[block] end
cx.layout.color_tab = function(_, id, color) tabs[id].color = color end
vm.require("./window")
vm.fire_timers(cx, 0)
local request = table.remove(vm.pending_procs, 1)
request.cb({ status = 0, stdout = real_tern.json.encode({ projects = {
	{
		coordinator = { block = 10 },
		dispatcher = { enabled = true, block = 11 },
		threads = {},
	},
	{
		dispatcher = { enabled = true, block = 12 },
		threads = {},
	},
	{
		dispatcher = { enabled = true, block = 13 },
		threads = {
			{ id = "t-0001", role = "worker", block = 14 },
		},
	},
	{
		dispatcher = { enabled = false, block = 15 },
		threads = {},
	},
} }) }, cx)
assert_eq(tabs[1].color, "red")
assert_eq(tabs[2].color, "teal")
assert_eq(tabs[3].color, "teal")
assert_eq(tabs[4].color, nil)
`);
});

test("线程动态标题保留默认名称并尊重自定义标签名", { skip: !TERN_BIN }, async (context) => {
  await runBoardLuau(context, `
reset_env()
local vm = make_vm({ context = "window" })
local cx = make_window_cx({ window_key = "", panes = {} })
vm.require("./window")
assert_eq(vm.tab_title({ pane = 11 }), nil, "before first snapshot")
vm.fire_timers(cx, 0)
local request = table.remove(vm.pending_procs, 1)
request.cb({ status = 0, stdout = real_tern.json.encode({ projects = { {
	coordinator = { block = 10 },
	threads = {
		{ id = "t-0786", role = "triager", block = 11, progress = { percent = 100 } },
		{ id = "t-0793", role = "worker", block = 12, progress = { percent = 50 } },
	},
} } }) }, cx)
assert_eq(vm.tab_title({ pane = 11 }), "t-0786 100%", "nil name")
assert_eq(vm.tab_title({ pane = 11, name = "" }), "t-0786 100%", "empty name")
assert_eq(vm.tab_title({ pane = 11, name = "t-0786" }), "t-0786 100%", "default name")
assert_eq(vm.tab_title({ pane = 11, name = "Triager" }), nil, "user rename")
assert_eq(vm.tab_title({ pane = 11, name = "Coordinator" }), nil, "shared coordinator tab")
assert_eq(vm.tab_title({ pane = 12, name = "t-0793" }), "t-0793 50%", "each pane keeps its own id")
assert_eq(vm.tab_title({ pane = 12, name = "t-0786" }), nil, "another thread id is a custom name")
assert_eq(vm.tab_title({ pane = 10, name = "Coordinator" }), nil, "non-thread pane")
assert_eq(vm.tab_title({ pane = 99 }), nil, "unknown pane")

local tab = { pane = 11, name = "Triager" }
assert_eq(vm.tab_title(tab), nil)
tab.name = ""
assert_eq(vm.tab_title(tab), "t-0786 100%", "clearing a rename restores the dynamic title")
tab.name = "t-0786"
assert_eq(vm.tab_title(tab), "t-0786 100%", "restoring the default restores the dynamic title")
`);
});

test("未结案线程表默认按更新时间倒序，点击列头切换排序并保存偏好", { skip: !TERN_BIN }, async (context) => {
  await runBoardLuau(context, `
reset_env()
local vm = make_vm({ context = "host", host_panes = { { pane = 42 } } })
-- Real builders: ui.table turns cells into a map by column id and drops unknown column fields.
vm.tern.ui = real_tern.ui
vm.require("./host")
local board = vm.block_defs.board
local cx = { pane = 42, cwd = root .. "/demo", cols = 120, rows = 40, render = function() end, save = function() end, open = function() end, frame = function() end }

local function thread(id, group, day)
	return { id = id, title = "Title " .. id, role = "worker", group = group, state = "idle",
		updated = day and "2026-12-" .. day .. "T08:00:00.000Z" }
end
local manual = thread("t-0007", "idle", "19")
manual.interactive, manual.repo, manual.branch = true, "/work/app", "fix"
local payload = real_tern.json.encode({ project = {
	slug = "demo", name = "Demo", status = "active", coordinator = { state = "idle", profile = "codex" }, inbox = {}, activity = {},
	threads = {
		thread("t-0932", "ready-for-review", "20"), thread("t-9999", "working", "22"), thread("t-10000", "working", "21"),
		manual, thread("t-0008", "idle", "19"), thread("t-0001", "waiting-on-you"),
	},
} })

local state
local function open(saved)
	state = open_project_board(vm, board, cx, saved)
	table.remove(vm.pending_procs).cb({ status = 0, stdout = payload, stderr = "", timed_out = false })
end
local function find(node)
	if node.k == "table" and node.p.role == "tp.thread.table" then return node end
	for _, child in node.c or {} do
		local found = find(child)
		if found then return found end
	end
end
local function expect(sort, order, label)
	local node = assert(find(board.view(state).main), "thread table")
	local ids = {}
	for _, row in node.p.rows do table.insert(ids, row.id) end
	assert_eq(node.p.sort.col .. " " .. node.p.sort.dir, sort, label)
	assert_eq(table.concat(ids, " "), order, label)
end
local function send(value)
	board.event(state, { ev = "action", id = "main.threads", act = "sort", value = value }, cx)
end
-- Tern asks for ascending on a new column and the opposite direction on the sorted one.
local function click(col)
	local current = find(board.view(state).main).p.sort
	send({ col = col, dir = current.col == col and current.dir == "asc" and "desc" or "asc" })
end

local newest = "t-9999 t-10000 t-0932 t-0008 t-0007 t-0001"
open()
expect("updated desc", newest, "default")

local node = find(board.view(state).main)
local sortable = {}
for _, col in node.p.cols do
	if col.sortable then table.insert(sortable, col.id) end
	for _, row in node.p.rows do assert_ok(row.cells[col.id], row.id .. " has a cell for " .. col.id) end
end
assert_eq(table.concat(sortable, " "), "thread group updated", "sortable columns")
-- Ties hide the rightmost first, so the last column at the lowest priority is the first to go.
local last = node.p.cols[#node.p.cols]
assert_eq(last.id .. " " .. last.priority, "updated 1", "updated hides before the older columns")
local dated, undated = node.p.rows[1].cells.updated, node.p.rows[6].cells.updated
assert_ok(dated.text[1].t:match("^2026%-12%-2%d %d%d:%d%d$"), "updated cell")
assert_ok(dated.title:match("UTC"), "updated cell title carries the zone")
assert_eq(undated[1].t, "—", "missing time")
assert_eq(node.p.rows[5].cells.workspace.text[1].t, "app · fix", "workspace column stays aligned")

click("updated")
expect("updated asc", "t-0001 t-0008 t-0007 t-0932 t-10000 t-9999", "updated again")
click("thread")
expect("thread desc", "t-10000 t-9999 t-0932 t-0008 t-0007 t-0001", "first click on thread")
click("thread")
expect("thread asc", "t-0001 t-0007 t-0008 t-0932 t-9999 t-10000", "thread again")
click("group")
expect("group asc", "t-0001 t-0932 t-9999 t-10000 t-0008 t-0007", "first click on status")
click("group")
expect("group desc", "t-0008 t-0007 t-9999 t-10000 t-0932 t-0001", "status again")
click("updated")
expect("updated desc", newest, "first click on updated")

click("thread")
for _, value in { false, "thread", {}, { col = "pr", dir = "asc" }, { col = "thread", dir = "sideways" } } do
	send(value or nil)
end
expect("thread desc", "t-10000 t-9999 t-0932 t-0008 t-0007 t-0001", "invalid sort events are ignored")
for _, page in { "tracks", "activity", "repositories", "quota" } do
	state.page = page
	send({ col = "updated", dir = "asc" })
	assert_eq(state.thread_sort.col .. " " .. state.thread_sort.dir, "thread desc", "sort event on " .. page)
end
state.page = "overview"

local saved = real_tern.json.decode(real_tern.json.encode(board.save(state)))
open(saved)
expect("thread desc", "t-10000 t-9999 t-0932 t-0008 t-0007 t-0001", "restored")
for _, broken in { false, "thread", {}, { col = "pr", dir = "desc" }, { col = "thread", dir = "up" } } do
	saved.thread_sort = broken or nil
	open(saved)
	expect("updated desc", newest, "fallback for a broken preference")
end
`);
});

test("命令面板看板从非项目目录打开时依次使用活跃、配置和唯一项目，并保存选择", { skip: !TERN_BIN }, async (context) => {
  await runBoardLuau(context, `
local function check(label, entry, active, quick, catalog, expected, saved)
	reset_env({ tp = "/usr/bin/tp", tern = "/usr/bin/tern", root = root,
		quickProject = quick and { dir = root .. "/" .. quick } })
	if active then write_state_channel("active-project", active_record(active, "pub")) end
	local vm = make_vm({ context = "host", host_panes = { { pane = 82 } } })
	vm.require("./host")
	local def = vm.block_defs.board
	local saves = 0
	local cx = { pane = 82, cwd = entry, cols = 55, rows = 40, render = function() end,
		save = function() saves += 1 end, open = function() end, frame = function() end }
	local state = def.init(cx, {}, saved)
	if not saved or next(saved) == nil then
		local lookup = assert(table.remove(vm.pending_procs, 1), label .. ": lookup")
		assert_eq(table.concat(lookup.argv, " ", 4), "list --all --json", label .. ": TP lists registered projects")
		local projects = {}
		for _, slug in catalog do table.insert(projects, { slug = slug }) end
		lookup.cb({ status = 0, stdout = real_tern.json.encode(projects) })
	end
	if not expected then
		assert_eq(#vm.pending_procs, 0, label .. ": no arbitrary project loaded")
		assert_eq(state.error, "error.project_session", label .. ": clear error")
		return
	end
	local function finish_refresh()
		local job = assert(table.remove(vm.pending_procs, 1), label .. ": dashboard load")
		assert_eq(table.concat(job.argv, " ", 4), "dashboard " .. expected .. " --json", label .. ": dashboard target")
		job.cb({ status = 0, stdout = make_project_payload(expected, "Loaded", 1, 2) })
		assert_eq(state.data and state.data.name, "Loaded", label .. ": snapshot shown")
	end
	finish_refresh()
	local stored = def.save(state)
	assert_eq(stored.home_slug, expected, label .. ": saved home slug")
	assert_eq(stored.slug, expected, label .. ": saved display slug")
	assert_eq(stored.home_cwd, root .. "/" .. expected, label .. ": saved home directory")
	assert_eq(stored.cwd, stored.home_cwd, label .. ": saved display directory")
	if not saved or next(saved) == nil then assert_ok(saves > 0, label .. ": persists resolved project") end
	def.event(state, { ev = "action", act = "refresh" }, cx)
	finish_refresh()
	return stored
end

local restored = check("active above config", "/worktree", "active", "quick", { "active", "quick" }, "active")
check("restored even after active changes", "/worktree", "quick", "quick", { "active", "quick" }, "active", restored)
check("config without active", nil, nil, "quick", { "quick", "other" }, "quick", {})
check("unique when active/config are stale", root .. "/unregistered", "stale", "gone", { "sole" }, "sole")
check("registered working directory wins", root .. "/other/nested", "active", "active", { "active", "other" }, "other")
check("ambiguous without a preference", "/worktree", nil, nil, { "first", "second" }, nil)
`);
});

test("项目会话后台挂载看板，尊重手动关闭，并能用当前会话命令重新打开", { skip: !TERN_BIN }, async (context) => {
  await runBoardLuau(context, `
reset_env()
local home = { pane = 10, tab = 10, session = 1, cwd = "/worktree" }
local outside_board = { pane = 20, tab = 20, session = 2, block = "tp-dashboard.board", cwd = root .. "/alpha" }
local state = { window_key = "", session_name = "Default", session_id = 1, focused = home,
	panes = { home, outside_board }, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {} }
local vm = make_vm({ context = "window" })
vm.require("./window")
local cx = make_window_cx(state)
local function fire(event, payload)
	for _, fn in vm.events[event] do fn(payload, cx) end
end
local function focus() fire("focus", { pane = home.pane, tab = home.tab }) end

focus()
assert_eq(#state.created_tabs, 0, "ordinary session has no automatic board")
state.session_name = project_session_name("alpha")
focus()
local first = assert(state.created_tabs[1], "project session gets a board")
assert_eq(first.cwd, root .. "/alpha", "new tab uses project directory")
assert_eq(first.session, 1, "board in another session does not count")
assert_eq(state.focused, home, "background creation leaves the original pane focused")
assert_eq(#state.focused_history, 0, "background creation needs no focus round trip")
focus()
vm.fire_timers(cx, 0)
vm.fire_timers(cx, 1000)
assert_eq(#state.created_tabs, 1, "focus and polling keep one board")

assert_eq(vm.commands.open.title, "commands.open_quick", "Quick command has a distinct title")
local open_tab = assert(vm.commands["open-tab"]).run
open_tab(cx)
assert_eq(state.focused, first, "explicit command focuses the existing board")
assert_eq(#state.created_tabs, 1, "explicit command reuses the board")

table.remove(state.panes, table.find(state.panes, first))
state.focused = home
fire("tab_closed", { tab = first.tab })
focus()
fire("pane_closed", { pane = first.pane })
focus()
vm.fire_timers(cx, 1000)
state.session_name = "Default"
focus()
state.session_name = project_session_name("alpha")
focus()
assert_eq(#state.created_tabs, 1, "closing the tab suppresses recreation on polling and re-entry")

open_tab(cx)
local reopened = assert(state.created_tabs[2], "explicit command overrides the close")
assert_eq(state.focused, reopened, "reopened board gets focus")
open_tab(cx)
assert_eq(#state.created_tabs, 2, "reopened board is also reused")

local palette_board = { pane = 30, tab = 30, session = 3, block = "tp-dashboard.board", cwd = "/worktree" }
table.insert(state.panes, palette_board)
write_state_channel("board-display/30", { root = root, slug = "beta", cwd = root .. "/beta", pane = 30 })
state.session_id = 3
state.session_name = project_session_name("beta")
focus()
open_tab(cx)
assert_eq(#state.created_tabs, 2, "existing palette board is matched by its resolved project")
assert_eq(state.focused, palette_board, "explicit command focuses the palette board too")

state.window_key = "quick"
focus()
open_tab(cx)
assert_eq(#state.created_tabs, 2, "Quick is excluded from the session tab path")
`);
});

test("看板在主窗口和 Quick 中先续接视图，再聚焦返回的窗格；失败保留当前焦点", { skip: !TERN_BIN }, async (context) => {
  await runBoardLuau(context, `
for _, window in { "", "quick" } do
  for _, owner in { "thread", "coordinator", "dispatcher" } do
    for _, replaced in { false, true } do
      reset_env()
      local slug = "acme"
      write_state_channel(board_window_channel(slug), { root = root, slug = slug, window = "main" })
      local old = owner == "thread" and 11 or owner == "coordinator" and 10 or 12
      local board = { pane = 42, block = "tp-dashboard.board", cwd = root .. "/" .. slug }
      local state = { window_key = window, session_name = project_session_name(slug), panes = { board, { pane = old } }, focused = board, toasts = {}, focused_history = {} }
      local cx, vm = make_window_cx(state), make_vm({ context = "window" })
      vm.require("./window")
      vm.link_routes[1]({ url = "tern://tp-dashboard/focus/" .. old .. "?project=" .. slug, pane = 42 }, cx)
      assert_eq(#state.focused_history, 0, "do not wake the old pane before attach")
      local lookup = assert(table.remove(vm.pending_procs, 1), "focus must resolve the live view through TP")
      assert_eq(lookup.argv[4], "dashboard", "read the current target")
      local payload = real_tern.json.decode(make_project_payload(slug, "Acme", 10, 11))
      payload.project.dispatcher = { enabled = true, state = "idle", block = 12 }
      lookup.cb({ status = 0, stdout = real_tern.json.encode(payload), stderr = "" }, cx)
      local attach = assert(table.remove(vm.pending_procs, 1))
      assert_eq(attach.argv[4], owner, "attach the clicked owner")
      assert_eq(attach.argv[5], "attach", "reuse TP's view recovery")
      assert_eq(attach.argv[6], slug, "keep the selected project")
      local replacement = replaced and 77 or old
      attach.cb({ status = 0, stdout = real_tern.json.encode({ view = { block = replacement } }), stderr = "" }, cx)
      if window == "quick" then
        local focus = assert(table.remove(vm.pending_procs, 1))
        assert_eq(focus.argv[7], tostring(replacement), "Quick focuses the returned block")
        assert_eq(focus.argv[9], "main", "Quick keeps the owning window")
      else
        assert_eq(state.focused_history[1], replacement, "main window focuses the returned block")
      end
    end
  end
end
reset_env()
local board = { pane = 42, block = "tp-dashboard.board", cwd = root .. "/acme" }
local state = { window_key = "", session_name = project_session_name("acme"), panes = { board, { pane = 11 } }, focused = board, toasts = {}, focused_history = {} }
local cx, vm = make_window_cx(state), make_vm({ context = "window" })
vm.require("./window")
vm.link_routes[1]({ url = "tern://tp-dashboard/focus/11?project=acme", pane = 42 }, cx)
table.remove(vm.pending_procs, 1).cb({ status = 0, stdout = make_project_payload("acme", "Acme", 10, 11), stderr = "" }, cx)
table.remove(vm.pending_procs, 1).cb({ status = 1, stderr = "fixture: attach failed" }, cx)
assert_eq(#state.focused_history, 0, "a failed attach never wakes the broken view")
assert_eq(state.toasts[1].sub, "fixture: attach failed", "surface the actual recovery error")
`);
});

test("已结束 Agent 的线程、协调者和调度员仍可从看板聚焦原窗格", { skip: !TERN_BIN }, async (context) => {
  await runBoardLuau(context, `
for _, window in { "", "quick" } do
  for _, owner in { "thread", "coordinator", "dispatcher" } do
    for _, ended in { "gone", "exited", "error" } do
      reset_env()
      local slug, old = "acme", owner == "thread" and 11 or owner == "coordinator" and 10 or 12
      write_state_channel(board_window_channel(slug), { root = root, slug = slug, window = "main" })
      local board = { pane = 42, block = "tp-dashboard.board", cwd = root .. "/" .. slug }
      local state = { window_key = window, session_name = project_session_name(slug), panes = { board, { pane = old } }, focused = board, toasts = {}, focused_history = {} }
      local cx, vm = make_window_cx(state), make_vm({ context = "window" })
      vm.require("./window")
      vm.link_routes[1]({ url = "tern://tp-dashboard/focus/" .. old .. "?project=" .. slug, pane = 42 }, cx)
      local payload = real_tern.json.decode(make_project_payload(slug, "Acme", 10, 11))
      payload.project.coordinator.state = ended
      payload.project.threads[1].state = ended
      payload.project.dispatcher = { enabled = true, state = ended, block = 12 }
      table.remove(vm.pending_procs, 1).cb({ status = 0, stdout = real_tern.json.encode(payload), stderr = "" }, cx)
      local pending = table.remove(vm.pending_procs, 1)
      if pending and pending.argv[5] == "attach" then
        if owner == "dispatcher" then pending.cb({ status = 1, stderr = "start the dispatcher with tp dispatcher start acme" }, cx)
        else pending.cb({ status = 0, stdout = real_tern.json.encode({ state = ended }), stderr = "" }, cx) end
        pending = table.remove(vm.pending_procs, 1)
      end
      if window == "quick" then
        assert_ok(pending, "ended " .. owner .. " still focuses from Quick")
        assert_eq(pending.argv[7], tostring(old), "keep the original block")
        assert_eq(pending.argv[9], "main", "keep the owning window")
      else
        assert_eq(state.focused_history[1], old, "ended " .. owner .. " still focuses from main")
      end
      assert_eq(#state.toasts, 0, "ended Agent is not a focus error")
    end
  end
end
-- A successful attach without view/viewError still permits inspecting its existing block.
reset_env()
local focused
local vm = make_vm({ context = "window" })
local snapshot = vm.require("./snapshot")
snapshot.load_project = function(_, done) done({ slug = "acme", threads = { { id = "t-0001", block = 11, state = "idle" } } }) end
snapshot.attach_block(root .. "/acme", 11, function(block) focused = block end)
table.remove(vm.pending_procs, 1).cb({ status = 0, stdout = "{}", stderr = "" })
assert_eq(focused, 11, "a launch ending during attach retains the old block")
`);
});

test("无项目标识时主窗口直接聚焦原窗格，Quick 明确提示所属项目缺失", { skip: !TERN_BIN }, async (context) => {
  await runBoardLuau(context, `
for _, window in { "", "quick" } do
  reset_env({ root = root, tp = "/tp", tern = "/tern" })
  local board = { pane = 42, block = "tp-dashboard.board", cwd = "/unrelated" }
  local state = { window_key = window, session_name = "Default", panes = { board, { pane = 11 } }, focused = board, toasts = {}, focused_history = {} }
  local cx, vm = make_window_cx(state), make_vm({ context = "window" })
  vm.require("./window")
  vm.link_routes[1]({ url = "tern://tp-dashboard/focus/11", pane = 42 }, cx)
  assert_eq(#vm.pending_procs, 0, "missing project never starts an attach CLI")
  if window == "" then
    assert_eq(state.focused_history[1], 11, "main window can inspect the existing pane without a slug")
    assert_eq(#state.toasts, 0, "a missing slug does not prevent local focus")
  else
    assert_eq(#state.focused_history, 0, "Quick cannot guess the owner window")
    assert_eq(state.toasts[1].sub, vm.tern.i18n.t("error.switch_to_project"), "explain the missing project")
  end
end
`);
});

test("tern-plugin Luau session sync, Quick auto-follow, focus routing, and race protection", { skip: !TERN_BIN }, async (context) => {
  await runBoardLuau(context, `
-- Test 1: Main window session sync, M1 (background startup/session_ended isolation & write-failure retry), M2 (ordinary open + source fallback), M3 (reload reuses publish_id)
do
	reset_env()
	local win1_state = {
		window_key = "",
		session_name = project_session_name("chipos-fullstack"),
		panes = {}, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {},
	}
	local win1_cx = make_window_cx(win1_state)
	local win1_vm = make_vm({ context = "window" })
	win1_vm.require("./window")
	win1_vm.fire_timers(win1_cx, 0)

	local act = read_state_channel("active-project")
	assert_eq(type(act), "table", "initial active-project channel written")
	assert_eq(act.slug, "chipos-fullstack", "initial active slug")
	assert_eq(act.root, root, "initial active root")
	assert_eq(read_state_channel(board_window_channel("chipos-fullstack")).window, "", "initial board-window recorded")
	local pub1 = act.publish_id

	-- Switch session in main window via focus
	win1_state.session_name = project_session_name("tern-projects")
	for _, fn in win1_vm.events.focus do fn({ pane = 2, tab = 1 }, win1_cx) end
	act = read_state_channel("active-project")
	assert_eq(act.slug, "tern-projects", "switched to tern-projects")
	assert_ok(act.publish_id ~= pub1, "publish_id updated on switch")
	local pub2 = act.publish_id

	-- Switch to Default preserves active_project
	win1_state.session_name = "Default"
	for _, fn in win1_vm.events.focus do fn({ pane = 3, tab = 1 }, win1_cx) end
	assert_eq(read_state_channel("active-project").publish_id, pub2, "Default does not change active_project")

	-- Foreign root TP session is ignored and open_dashboard toasts error
	win1_state.session_name = project_session_name("foreign-proj", "/tmp/other-root")
	for _, fn in win1_vm.events.focus do fn({ pane = 4, tab = 1 }, win1_cx) end
	assert_eq(read_state_channel("active-project").slug, "tern-projects", "foreign root ignored")
	win1_vm.commands.open.run(win1_cx)
	assert_eq(#win1_state.toasts, 1, "foreign root open_dashboard toasts error")

	-- M1: Background window cold start (window_start & timer 0) MUST NOT steal active_project or overwrite existing board_window
	local win2_state = {
		window_key = "2",
		session_name = project_session_name("chipos-fullstack"),
		panes = {}, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {},
	}
	local win2_cx = make_window_cx(win2_state)
	local win2_vm = make_vm({ context = "window" })
	win2_vm.require("./window")
	win2_vm.fire_timers(win2_cx, 0)
	for _, fn in win2_vm.events.window_start do fn(win2_cx) end
	assert_eq(read_state_channel("active-project").slug, "tern-projects", "M1: background window startup does not steal active_project")
	assert_eq(read_state_channel(board_window_channel("chipos-fullstack")).window, "", "M1: background cold start does not overwrite existing board_window")

	-- M1: Background window session_ended (real Tern order: tab_closed -> pane_closed -> session_ended) MUST NOT steal active_project
	win2_state.session_name = project_session_name("bg-fallback")
	for _, fn in win2_vm.events.tab_closed do fn({ tab = 1 }, win2_cx) end
	for _, fn in win2_vm.events.pane_closed do fn({ pane = 1 }, win2_cx) end
	assert_eq(read_state_channel("active-project").slug, "tern-projects", "M1: background tab_closed/pane_closed before session_ended does not steal active_project")
	for _, fn in win2_vm.events.session_ended do
		fn({ session = 9, name = project_session_name("chipos-fullstack"), shown = true }, win2_cx)
	end
	assert_eq(read_state_channel("active-project").slug, "tern-projects", "M1: background session_ended does not steal active_project")
	win2_vm.fire_timers(win2_cx, 1000)
	assert_eq(read_state_channel("active-project").slug, "tern-projects", "M1: subsequent background poll does not steal active_project")

	-- M1: Foreground active window session_ended (ev.shown=true for the active project itself) transitions active_project cleanly
	win1_state.session_name = project_session_name("after-ended")
	for _, fn in win1_vm.events.session_ended do
		fn({ session = 1, name = project_session_name("tern-projects"), shown = true }, win1_cx)
	end
	assert_eq(read_state_channel("active-project").slug, "after-ended", "M1: active window session_ended transitions to newly shown TP session")
	-- Restore tern-projects on win1 for remaining checks
	win1_state.session_name = project_session_name("tern-projects")
	for _, fn in win1_vm.events.focus do fn({ pane = 5, tab = 1 }, win1_cx) end

	-- M1: Foreground user focus in win2 DOES reclaim active_project; non-focus pane/tab events in win1 do NOT steal it
	assert_eq(win1_vm.events.command_started, nil, "M1: command_started is not subscribed")
	for _, fn in win2_vm.events.focus do fn({ pane = 9, tab = 1 }, win2_cx) end
	assert_eq(read_state_channel("active-project").slug, "bg-fallback", "win2 user focus claims active_project")
	win1_state.session_name = project_session_name("tern-projects")
	-- First sync win1 to tern-projects via focus, then win2 focuses again
	for _, fn in win1_vm.events.focus do fn({ pane = 5, tab = 1 }, win1_cx) end
	for _, fn in win2_vm.events.focus do fn({ pane = 9, tab = 1 }, win2_cx) end
	assert_eq(read_state_channel("active-project").slug, "bg-fallback", "win2 is foreground")
	for _, fn in win1_vm.events.pane_created do fn({ pane = 999 }, win1_cx) end
	for _, fn in win1_vm.events.tab_created do fn({ tab = 99 }, win1_cx) end
	assert_eq(read_state_channel("active-project").slug, "bg-fallback", "M1: background pane/tab created does not steal active_project")

	-- M3: Reloading main window VM on same active session MUST reuse publish_id (not invalidate explicit locks!)
	local before_reload = read_state_channel("active-project")
	local reloaded_win2 = make_vm({ context = "window" })
	reloaded_win2.require("./window")
	reloaded_win2.fire_timers(win2_cx, 0)
	assert_eq(read_state_channel("active-project").publish_id, before_reload.publish_id, "M3: window reload reuses publish_id")

	-- M1: Transient active-project write failure MUST NOT advance last_session_name; next tick retries and succeeds
	local orig_write = reloaded_win2.tern.fs.write
	local fail_active_write = true
	reloaded_win2.tern.fs.write = function(p, txt)
		if fail_active_write and p:find("/state/active-project/", 1, true) then
			error("temporary write failure", 0)
		end
		orig_write(p, txt)
	end
	win2_state.session_name = project_session_name("lost-publish")
	reloaded_win2.fire_timers(win2_cx, 1000)
	assert_eq(read_state_channel("active-project").slug, "bg-fallback", "write failure did not publish")
	fail_active_write = false
	reloaded_win2.fire_timers(win2_cx, 1000)
	assert_eq(read_state_channel("active-project").slug, "lost-publish", "M1: next poll retried and published lost-publish")

	-- M2: Delayed ordinary open_dashboard racing with session switch A -> B follows B
	win1_state.session_name = project_session_name("tern-projects")
	for _, fn in win1_vm.events.focus do fn({ pane = 5, tab = 1 }, win1_cx) end
	win1_vm.commands.open.run(win1_cx)
	local quick_start = win1_vm.pending_procs[#win1_vm.pending_procs]
	quick_start.cb({ status = 0 }, win1_cx)
	win1_state.session_name = project_session_name("new-project")
	for _, fn in win1_vm.events.focus do fn({ pane = 8, tab = 1 }, win1_cx) end
	local quick_inspect = win1_vm.pending_procs[#win1_vm.pending_procs]
	quick_inspect.cb({ status = 0, stdout = real_tern.json.encode({ clients = { { kind = "window", window = "quick" } } }) }, win1_cx)
	local quick_open = win1_vm.pending_procs[#win1_vm.pending_procs]
	assert_eq(quick_open.argv[#quick_open.argv], plugin_data .. "/open-board/@active/tern-projects", "M2: ordinary open encodes @active with fallback")
	quick_open.cb({ status = 0 }, win1_cx)
	local q_pane = { pane = 50, block = "tp-dashboard.board", cwd = root .. "/chipos-fullstack" }
	local q_state = { window_key = "quick", session_name = "Default", panes = { q_pane }, focused = q_pane, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {} }
	local q_cx = make_window_cx(q_state)
	local q_vm = make_vm({ context = "window" })
	q_vm.require("./window")
	q_vm.open_routes[1]({ origin = "cli", path = quick_open.argv[#quick_open.argv] }, q_cx)
	local q_host_vm = make_vm({ context = "host", host_panes = { { pane = 50, cwd = root .. "/chipos-fullstack", program = "tp-dashboard.board", title = "", busy = false } } })
	q_host_vm.require("./host")
	local q_bc = { pane = 50, cwd = root .. "/chipos-fullstack", cols = 120, rows = 40, render = function() end, save = function() end, open = function() end, frame = function() end }
	local q_st = q_host_vm.block_defs.board.init(q_bc, { "--follow" }, nil)
	assert_eq(q_st.slug, "new-project", "M2: latest active_project new-project beats fallback tern-projects")

	for _, vm in { win1_vm, win2_vm, reloaded_win2, q_vm, q_host_vm } do
		for _, fn in vm.events.unload do fn() end
		assert_eq(vm.active_timer_count(), 0, "unload clears all timers")
	end
end

-- Test 2: Full reload (M3), M4 displayed-project legacy link + missing owner error, B1 concurrent multi-window, rapid switch race protection
do
	reset_env()
	write_state_channel(board_window_channel("chipos-fullstack"), { root = root, slug = "chipos-fullstack", window = "" })
	write_state_channel(board_window_channel("tern-projects"), { root = root, slug = "tern-projects", window = "2" })
	write_state_channel("active-project", active_record("tern-projects", "5:2:1:1000:tern-projects", root, 5))

	local legacy_pane = { pane = 42, block = "tp-dashboard.board", cwd = root .. "/chipos-fullstack" }
	local quick_state = { window_key = "quick", session_name = "Default", panes = { legacy_pane }, focused = legacy_pane, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {} }
	local quick_cx = make_window_cx(quick_state)
	local quick_vm = make_vm({ context = "window" })
	quick_vm.require("./window")
	quick_vm.require("./snapshot").attach_block = function(_, pane, done) done(pane) end
	quick_vm.fire_timers(quick_cx, 0)
	assert_eq(read_state_channel("quick-panes").panes["42"], true, "legacy Quick board pane registered")

	local host_panes = { { pane = 42, cwd = root .. "/chipos-fullstack", program = "tp-dashboard.board", title = "", busy = false } }
	local host_vm = make_vm({ context = "host", host_panes = host_panes })
	host_vm.require("./host")
	local board_def = host_vm.block_defs.board
	local renders, opened_urls = 0, {}
	local block_cx = {
		pane = 42, cwd = root .. "/chipos-fullstack", cols = 120, rows = 40,
		render = function() renders += 1 end, save = function() end,
		open = function(_, url) table.insert(opened_urls, url) end, frame = function() end,
	}
	local state = board_def.init(block_cx, {}, { page = "overview" })
	assert_eq(state.slug, "tern-projects", "legacy pane adopts active_project")
	assert_eq(read_state_channel("board-display/42").slug, "tern-projects", "host wrote board-display/42")

	local req1 = table.remove(host_vm.pending_procs, 1)
	req1.cb({ status = 0, stdout = make_project_payload("tern-projects", "Tern Projects", 88, 99), stderr = "", timed_out = false })
	do
		local original = state.data
		local partial = real_tern.json.decode(make_project_payload("tern-projects", "Tern Projects", 88, 99)).project
		partial.ternFrontend = "tern"
		partial.frontends = { { id = "tern", available = true, nativeChat = { "text", {} } }, { operations = {} }, false }
		partial.viewErrors = { { frontendId = "tern" }, { message = "Endpoint offline" }, "invalid" }
		partial.coordinator.views = { {}, { frontendId = "tern", kind = "native-chat" }, "invalid" }
		partial.coordinator.interactions = { {}, { title = "Approval missing its kind" }, false }
		state.data = partial
		assert_eq(type(board_def.view(state).main), "table", "overview tolerates partial endpoint and launch details")
		state.data = original
	end

	-- Explicit open chipos-fullstack locks board on chipos-fullstack
	quick_vm.open_routes[1]({ origin = "cli", path = plugin_data .. "/open-board/chipos-fullstack" }, quick_cx)
	host_vm.fire_timers(nil, 500)
	assert_eq(state.slug, "chipos-fullstack", "switched to explicit chipos-fullstack")
	assert_eq(read_state_channel("board-display/42").slug, "chipos-fullstack", "board-display updated to chipos-fullstack")

	-- M4: Main window publishes a NEW project B BEFORE host's next 500ms tick runs;
	-- clicking legacy URL without ?project= while host still displays chipos-fullstack MUST route to chipos-fullstack window ""!
	local saved_active = read_state_channel("active-project")
	write_state_channel("active-project", active_record("tern-projects", "6:2:2:1000:tern-projects", root, 6))
	quick_vm.link_routes[1]({ url = "tern://tp-dashboard/focus/11", pane = 42 }, quick_cx)
	assert_eq(state.slug, "chipos-fullstack", "host has not polled new publication yet")
	assert_eq(quick_vm.pending_procs[#quick_vm.pending_procs].argv[9], "", "M4: legacy click routes to displayed chipos-fullstack window, not newly published tern-projects")

	-- M4: Missing board_window ownership MUST NOT fall back to "" (first window); must toast error instead
	vfs_remove(state_root .. "/" .. board_window_channel("chipos-fullstack"))
	local procs_before_missing = #quick_vm.pending_procs
	local toasts_before_missing = #quick_state.toasts
	quick_vm.link_routes[1]({ url = "tern://tp-dashboard/focus/11", pane = 42 }, quick_cx)
	assert_eq(#quick_vm.pending_procs, procs_before_missing, "M4: missing board_window spawns no tern focus")
	assert_eq(#quick_state.toasts, toasts_before_missing + 1, "M4: missing board_window toasts explicit error")
	write_state_channel(board_window_channel("chipos-fullstack"), { root = root, slug = "chipos-fullstack", window = "" })
	write_state_channel("active-project", saved_active)

	-- M3: Full reload (BOTH main window VM AND host VM rebuild simultaneously) MUST preserve explicit lock on chipos-fullstack!
	local reload_main_vm = make_vm({ context = "window" })
	local reload_main_cx = make_window_cx({ window_key = "2", session_name = project_session_name("tern-projects"), panes = {}, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {} })
	reload_main_vm.require("./window")
	reload_main_vm.fire_timers(reload_main_cx, 0)
	local reload_host_vm = make_vm({ context = "host", host_panes = host_panes })
	reload_host_vm.require("./host")
	local reloaded_state = reload_host_vm.block_defs.board.init(block_cx, { "--follow", "--publish-id", "1::1:1000:stale" }, board_def.save(state))
	assert_eq(reloaded_state.slug, "chipos-fullstack", "M3: full window + host reload preserves explicit lock")
	for _, fn in reload_main_vm.events.unload do fn() end
	for _, fn in reload_host_vm.events.unload do fn() end

	-- Rapid switching race test + stale repo/activity callback protection
	while #host_vm.pending_procs > 0 do table.remove(host_vm.pending_procs, 1) end
	write_state_channel("active-project", active_record("proj-a", "8::1:1000:proj-a", root, 8))
	host_vm.fire_timers(nil, 500)
	local stale_a = table.remove(host_vm.pending_procs, 1)
	write_state_channel("active-project", active_record("proj-b", "9::1:1000:proj-b", root, 9))
	host_vm.fire_timers(nil, 500)
	local stale_b = table.remove(host_vm.pending_procs, 1)
	write_state_channel("active-project", active_record("proj-c", "10::1:1000:proj-c", root, 10))
	host_vm.fire_timers(nil, 500)
	local latest_c = table.remove(host_vm.pending_procs, 1)
	latest_c.cb({ status = 0, stdout = make_project_payload("proj-c", "Project C", 301, 302), stderr = "", timed_out = false })
	stale_a.cb({ status = 0, stdout = make_project_payload("proj-a", "Project A", 10, 11), stderr = "", timed_out = false })
	stale_b.cb({ status = 0, stdout = make_project_payload("proj-b", "Project B", 20, 21), stderr = "", timed_out = false })
	assert_eq(state.data.slug, "proj-c", "stale callbacks did not overwrite proj-c")
	assert_eq(host_vm.active_timer_count(), 2, "exactly 2 timers live")

	-- M4: board-display MUST update AFTER render() completes so a legacy click arriving at render entry still routes to previous displayed project C
	write_state_channel(board_window_channel("proj-c"), { root = root, slug = "proj-c", window = "C" })
	write_state_channel(board_window_channel("not-painted"), { root = root, slug = "not-painted", window = "N" })
	write_state_channel("active-project", active_record("not-painted", "14::1:1000:not-painted", root, 14))
	local orig_render = block_cx.render
	local routed_during_render = nil
	block_cx.render = function()
		quick_vm.link_routes[1]({ url = "tern://tp-dashboard/focus/302", pane = 42 }, quick_cx)
		routed_during_render = quick_vm.pending_procs[#quick_vm.pending_procs].argv[9]
		orig_render()
	end
	host_vm.fire_timers(nil, 500)
	block_cx.render = orig_render
	assert_eq(routed_during_render, "C", "M4: legacy click at render entry still routes to previous displayed project C")
	assert_eq(read_state_channel("board-display/42").slug, "not-painted", "M4: board-display advances after render returns")
	for _, r in host_vm.pending_procs do
		if r.argv[5] == "not-painted" then
			r.cb({ status = 0, stdout = make_project_payload("not-painted", "N", 401, 402), stderr = "", timed_out = false })
		end
	end
	while #host_vm.pending_procs > 0 do table.remove(host_vm.pending_procs, 1) end

	-- Minor #1: Activity & repositories in-flight race protection when project switches mid-request
	board_def.event(state, { ev = "action", act = "repositories" }, block_cx)
	board_def.event(state, { ev = "action", act = "repo-add" }, block_cx)
	state.repo_editor.text = "/repo/extra"
	board_def.event(state, { ev = "action", act = "repo-save" }, block_cx)
	local stale_repo_req = table.remove(host_vm.pending_procs, 1)
	assert_eq(stale_repo_req.argv[4], "set", "repo save in flight")

	write_state_channel("active-project", active_record("proj-d", "15::1:1000:proj-d", root, 15))
	host_vm.fire_timers(nil, 500)
	assert_eq(state.slug, "proj-d", "switched to proj-d while repo save in flight")
	assert_eq(state.repo_editor, nil, "repo_editor cleared on project switch")
	local proj_d_req = table.remove(host_vm.pending_procs, 1)
	proj_d_req.cb({ status = 0, stdout = make_project_payload("proj-d", "Project D", 401, 402), stderr = "", timed_out = false })
	stale_repo_req.cb({ status = 0, stdout = real_tern.json.encode({ repos = { { path = "/repo/stale" } } }), stderr = "", timed_out = false })
	assert_eq(state.data.repos[1].path, "/repo/proj-d", "Minor #1: stale repo save callback did not overwrite proj-d repos")

	board_def.event(state, { ev = "action", act = "activity" }, block_cx)
	board_def.event(state, { ev = "action", act = "activity:t-0001" }, block_cx)
	local stale_activity_req = table.remove(host_vm.pending_procs, 1)
	local prev_selection = state.activity_selection
	write_state_channel("active-project", active_record("proj-e", "16::1:1000:proj-e", root, 16))
	host_vm.fire_timers(nil, 500)
	local renders_before = renders
	stale_activity_req.cb({ status = 1, stderr = "late error" })
	assert_eq(prev_selection.error, nil, "Minor #1: stale activity callback did not mutate cleared selection")
	assert_eq(renders, renders_before, "Minor #1: stale activity callback did not trigger render")

	-- M4: board-display write failure sets display_dirty and retries on next follow tick
	local orig_host_write = host_vm.tern.fs.write
	local fail_display_write = true
	host_vm.tern.fs.write = function(p, txt)
		if fail_display_write and p:find("/state/board-display/42/", 1, true) then
			error("simulated display write error", 0)
		end
		orig_host_write(p, txt)
	end
	write_state_channel("active-project", active_record("proj-f", "17::1:1000:proj-f", root, 17))
	host_vm.fire_timers(nil, 500)
	assert_eq(state.display_dirty, true, "M4: display write failure marks display_dirty")
	fail_display_write = false
	host_vm.fire_timers(nil, 500)
	assert_eq(state.display_dirty, false, "M4: display_dirty cleared after retry")
	assert_eq(read_state_channel("board-display/42").slug, "proj-f", "M4: board-display updated after retry")
	host_vm.tern.fs.write = orig_host_write

	-- Closing pane cleans up timers and board-display channel
	table.remove(host_panes, 1)
	host_vm.fire_timers(nil, 500)
	assert_eq(host_vm.active_timer_count(), 0, "closed pane cancelled all timers")
	assert_eq(read_state_channel("board-display/42"), nil, "closed pane cleaned up board-display")
	for _, fn in quick_vm.events.unload do fn() end
end

-- Test 3: M6 (revocation restores home project + target cleanup retry), M3 (v1 legacy upgrade + string KV fallback),
-- Item #6 (new pane init race: first -> second before init), M2 (Default fixed-board source fallback), Minor M5 (case-insensitive fallback switch by id), Minor m1
do
	reset_env()
	-- M3: Legacy string active_project in tern.kv with matching root is read smoothly when channel absent
	kv_store.active_project = "legacy-proj"
	kv_store.active_project_root = root
	kv_store.active_project_seq = 3
	local snap_vm = make_vm({ context = "host" })
	local snap = snap_vm.require("./snapshot")
	local lslug, lcwd, lpub = snap.active_project(snap.config())
	assert_eq(lslug, "legacy-proj", "M3: legacy string active_project migrated on read")
	assert_eq(lcwd, root .. "/legacy-proj", "M3: legacy cwd resolved")
	assert_eq(lpub, "legacy-seq:3", "M3: legacy seq mapped to publish_id")

	-- M6 & m1: Fixed non-Quick board skips tp.json on idle tick, and RESTORES home_slug when inferred follow is revoked
	reset_env()
	write_state_channel("active-project", active_record("active-one", "1::1:1000:active-one", root, 1))
	local host_panes = { { pane = 77, cwd = root .. "/pinned-proj", program = "tp-dashboard.board", title = "", busy = false } }
	local host_vm = make_vm({ context = "host", host_panes = host_panes })
	host_vm.require("./host")
	local non_quick_cx = { pane = 77, cwd = root .. "/pinned-proj", cols = 120, rows = 40, render = function() end, save = function() end, open = function() end, frame = function() end }
	local pinned = host_vm.block_defs.board.init(non_quick_cx, {}, nil)
	assert_eq(pinned.slug, "pinned-proj", "non-quick starts on home project")
	local reads0, scans0 = host_vm.counters.config_reads, host_vm.counters.pane_lists
	host_vm.fire_timers(nil, 2000)
	assert_eq(host_vm.counters.config_reads, reads0, "m1: idle non-quick tick skips tp.json read")
	assert_eq(host_vm.counters.pane_lists - scans0, 1, "m1: idle tick scans panes once")

	-- Transient stale quick_board_panes drifts pane 77 to active-one; clearing quick_board_panes MUST restore pinned-proj!
	write_state_channel("quick-panes", { panes = { ["77"] = true } })
	host_vm.fire_timers(nil, 2000)
	assert_eq(pinned.slug, "active-one", "drifted under stale quick-panes")
	write_state_channel("quick-panes", { panes = {} })
	host_vm.fire_timers(nil, 500)
	assert_eq(pinned.slug, "pinned-proj", "M6: revoking inferred follow restores home project pinned-proj")
	local reloaded_pinned = host_vm.block_defs.board.init(non_quick_cx, {}, host_vm.block_defs.board.save(pinned))
	assert_eq(reloaded_pinned.slug, "pinned-proj", "M6: restored home project persists across reload")
	for _, fn in host_vm.events.unload do fn() end

	-- Item #6 & M3 v1 upgrade: new pane init race (first -> second before init) AND v1 saved explicit lock + seq=1 non-collision
	reset_env()
	write_state_channel("active-project", active_record("a", "p1", root, 1))
	local q_state = { window_key = "quick", session_name = "Default", panes = {}, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {} }
	local q_vm = make_vm({ context = "window" }); q_vm.require("./window")
	local q_cx = make_window_cx(q_state)
	local function open_explicit(slug)
		q_vm.open_routes[1]({ origin = "cli", path = plugin_data .. "/open-board/" .. slug }, q_cx)
	end
	open_explicit("first")
	local created_pane = q_state.created_tabs[1]
	open_explicit("second")
	local h_vm = make_vm({ context = "host", host_panes = { created_pane } }); h_vm.require("./host")
	local b_def = h_vm.block_defs.board
	local bc = { pane = created_pane.pane, cwd = created_pane.cwd, cols = 120, rows = 40, render = function() end, save = function() end, open = function() end, frame = function() end }
	local st = b_def.init(bc, created_pane.args, nil)
	h_vm.fire_timers(nil, 500)
	assert_eq(st.slug, "second", "#6: init applies second explicit target arrived before init")
	assert_eq(read_state_channel("board-display/" .. tostring(created_pane.pane)).slug, "second", "#6: display matches second")

	-- Major #4: Quick window VM reloads between create X and reuse Y -> instance_id persisted on disk, Y STILL consumed!
	local q_reloaded = make_vm({ context = "window" }); q_reloaded.require("./window")
	q_reloaded.open_routes[1]({ origin = "cli", path = plugin_data .. "/open-board/after-window-reload" }, q_cx)
	local st_after_q_reload = b_def.init(bc, created_pane.args, nil)
	assert_eq(st_after_q_reload.slug, "after-window-reload", "Major #4: reuse after Quick window VM reload still consumed by fresh host init")
	for _, fn in q_reloaded.events.unload do fn() end

	-- Major #4: set_quick_board_target write failure toasts error and retries on next Quick sync tick
	local q_fail_vm = make_vm({ context = "window" })
	local orig_qf_write = q_fail_vm.tern.fs.write
	local fail_target_write = true
	q_fail_vm.tern.fs.write = function(p, txt)
		if fail_target_write and p:find("/state/quick-targets/", 1, true) then
			error("transient target write error", 0)
		end
		orig_qf_write(p, txt)
	end
	q_fail_vm.require("./window")
	local toasts_before_tf = #q_state.toasts
	q_fail_vm.open_routes[1]({ origin = "cli", path = plugin_data .. "/open-board/retry-target" }, q_cx)
	assert_eq(#q_state.toasts, toasts_before_tf + 1, "Major #4: failed set_quick_board_target toasts error")
	fail_target_write = false
	q_fail_vm.fire_timers(q_cx, 0)
	assert_eq(read_state_channel("quick-targets/" .. tostring(created_pane.pane)).slug, "retry-target", "Major #4: pending quick target retried and persisted")
	for _, fn in q_fail_vm.events.unload do fn() end

	-- Stale target from a DIFFERENT dead pane instance IS still skipped on brand-new pane init
	write_state_channel("quick-targets/888", { slug = "dead-stale", root = root, explicit = true, seq = 9, follow_publish_id = "p1", instance_id = "dead-inst", initial = false })
	local fresh_bc = { pane = 888, cwd = root .. "/fresh-proj", cols = 120, rows = 40, render = function() end, save = function() end, open = function() end, frame = function() end }
	local fresh_st = b_def.init(fresh_bc, { "--follow", "--publish-id", "p1", "--instance", "live-inst" }, nil)
	assert_eq(fresh_st.slug, "fresh-proj", "#6: stale target from dead instance skipped")

	-- M3 v1 upgrade: old --seq 1 / followed_seq 1 / target_seq 1 preserves old-lock AND accepts first v2 target (seq 1)
	vfs_remove(state_root .. "/quick-targets/" .. tostring(created_pane.pane))
	local old_st = b_def.init(bc, { "--follow", "--seq", "1" }, { page = "overview", cwd = root .. "/old-lock", slug = "old-lock", follow = true, followed_seq = 1, target_seq = 1 })
	assert_eq(old_st.slug, "old-lock", "M3: pre-upgrade explicit lock preserved when rev matches")
	open_explicit("after-upgrade")
	h_vm.fire_timers(nil, 500)
	assert_eq(old_st.slug, "after-upgrade", "M3: first v2 explicit target (seq 1) not swallowed by v1 target_seq")
	for _, fn in q_vm.events.unload do fn() end
	for _, fn in h_vm.events.unload do fn() end

	-- M2: Default window with focused fixed board P (no active_project, no quickProject) preserves P through @active/P
	reset_env({ tp = "tp", tern = "tern", root = root })
	local fixed_pane = { pane = 10, block = "tp-dashboard.board", cwd = root .. "/pinned" }
	local dw_state = { window_key = "1", session_name = "Default", focused = fixed_pane, panes = { fixed_pane }, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {} }
	local dw_cx = make_window_cx(dw_state)
	local dw_vm = make_vm({ context = "window" }); dw_vm.require("./window")
	dw_vm.commands.open.run(dw_cx)
	dw_vm.pending_procs[#dw_vm.pending_procs].cb({ status = 0 }, dw_cx)
	dw_vm.pending_procs[#dw_vm.pending_procs].cb({ status = 0, stdout = real_tern.json.encode({ clients = { { kind = "window", window = "quick" } } }) }, dw_cx)
	local open_cmd = dw_vm.pending_procs[#dw_vm.pending_procs]
	assert_eq(open_cmd.argv[#open_cmd.argv], plugin_data .. "/open-board/@active/pinned", "M2: preserves source fallback pinned")
	local q2_state = { window_key = "quick", session_name = "Default", panes = {}, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {} }
	local q2_cx = make_window_cx(q2_state)
	local q2_vm = make_vm({ context = "window" }); q2_vm.require("./window")
	q2_vm.open_routes[1]({ origin = "cli", path = open_cmd.argv[#open_cmd.argv] }, q2_cx)
	assert_eq(#q2_state.created_tabs, 1, "M2: Quick created tab from source fallback")
	assert_eq(q2_state.created_tabs[1].cwd, root .. "/pinned", "M2: Quick opened pinned project without explicit lock")
	for _, fn in dw_vm.events.unload do fn() end
	for _, fn in q2_vm.events.unload do fn() end

	-- M6: prune_quick_board_targets failure prevents caching last_quick_panes_key so next tick retries,
	-- and a read failure on one pane's target never overwrites another pane's target
	reset_env()
	write_state_channel("quick-targets/43", { slug = "keep-me", root = root, explicit = true, seq = 3, follow_publish_id = "p1" })
	write_state_channel("quick-targets/99", { slug = "stale-closed", root = root, explicit = true, seq = 1, follow_publish_id = "p1" })
	local pq_pane = { pane = 43, block = "tp-dashboard.board", cwd = root .. "/keep-me" }
	local pq_state = { window_key = "quick", session_name = "Default", panes = { pq_pane }, focused = pq_pane, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {} }
	local pq_cx = make_window_cx(pq_state)
	local pq_vm = make_vm({ context = "window" })
	local orig_remove = pq_vm.tern.fs.remove
	local fail_remove = true
	pq_vm.tern.fs.remove = function(p)
		if fail_remove and p:find("/quick-targets/99", 1, true) then
			error("transient remove error", 0)
		end
		orig_remove(p)
	end
	pq_vm.require("./window")
	pq_vm.fire_timers(pq_cx, 0)
	assert_ok(read_state_channel("quick-targets/99") ~= nil, "failed prune kept target 99 on disk")
	fail_remove = false
	pq_vm.fire_timers(pq_cx, 500)
	assert_eq(read_state_channel("quick-targets/99"), nil, "M6: next tick retried prune and removed closed target 99")
	assert_eq(read_state_channel("quick-targets/43").slug, "keep-me", "M6: live pane 43 target preserved")
	-- Simulate partial/corrupt newest JSON file in active-project channel: reader falls back to previous complete file and recovers once repaired
	write_state_channel("active-project", active_record("good-prev", "pub-good", root, 1))
	local partial_path = state_root .. "/active-project/999999999999-cafe0001-1.json"
	vfs_write(partial_path, "{truncated")
	local partial_vm = make_vm({ context = "host" })
	local partial_snap = partial_vm.require("./snapshot")
	local p_slug = partial_snap.active_project(partial_snap.config())
	assert_eq(p_slug, "good-prev", "partial newest file falls back to previous complete JSON")
	vfs_write(partial_path, real_tern.json.encode(active_record("completed-next", "pub-next", root, 2)))
	local next_slug = partial_snap.active_project(partial_snap.config())
	assert_eq(next_slug, "completed-next", "next read picks up completed newest file without stale cache")
	for _, fn in pq_vm.events.unload do fn() end

	-- Minor M5: fallback_sessions case-insensitive lookup validates actual session name and switches by numeric session id
	local real_fallback_name = project_session_name("fallback-proj")
	reset_env({
		tp = "tp", tern = "tern", root = root,
		quickProject = { dir = root .. "/fallback-proj", sessions = { string.upper(real_fallback_name) } },
	})
	local ci_state = {
		window_key = "4",
		session_name = "Default",
		sessions_list = { { id = 42, name = real_fallback_name } },
		panes = {}, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {},
	}
	local ci_cx = make_window_cx(ci_state)
	local ci_vm = make_vm({ context = "window" }); ci_vm.require("./window")
	ci_vm.commands.open.run(ci_cx)
	assert_eq(ci_state.switched_sessions[1], 42, "Minor M5: switched using numeric session id from matched session")
	assert_eq(read_state_channel(board_window_channel("fallback-proj")).window, "4", "Minor M5: verified session recorded board_window")
	for _, fn in ci_vm.events.unload do fn() end

	-- Minor #3: fallback_sessions with empty sessions_list MUST NOT switch blindly using config string
	local empty_list_state = {
		window_key = "5",
		session_name = "Default",
		sessions_list = {},
		known_sessions = { [string.upper(real_fallback_name)] = 42 },
		panes = {}, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {},
	}
	local empty_list_cx = make_window_cx(empty_list_state)
	local empty_list_vm = make_vm({ context = "window" }); empty_list_vm.require("./window")
	empty_list_vm.commands.open.run(empty_list_cx)
	assert_eq(#empty_list_state.switched_sessions, 0, "Minor #3: empty session list does not switch blindly")
	for _, fn in empty_list_vm.events.unload do fn() end
end

-- Test 4: Round-3 B1 (corrupted first/only channel file self-healing + legacy KV fallback),
-- M1 (same-session focus retry), M3 (9f86567 intermediate saved state + legacy quick_board_targets KV + --seq without saved),
-- Major #5 (numeric rollover 999999999999 -> 1000000000000, 65536-byte oversize rejection, hashed tag uniqueness, non-channel file preservation)
do
	-- B1: Truncated first/only active-project file allows fallback to legacy KV AND self-healing on publish
	reset_env()
	kv_store.active_project = active_record("kv-fallback", "kv-pub", root, 2)
	vfs_write(state_root .. "/active-project/000000000001-deadbeef-1.json", "{")
	local snap_b1 = make_vm({ context = "host" }).require("./snapshot")
	assert_eq(snap_b1.active_project(snap_b1.config()), "kv-fallback", "B1: corrupted-only channel falls back to valid legacy KV")

	reset_env()
	vfs_write(state_root .. "/active-project/000000000001-deadbeef-1.json", "{")
	vfs_write(state_root .. "/quick-panes/000000000001-deadbeef-1.json", "{")
	vfs_write(state_root .. "/quick-targets/42/000000000001-deadbeef-1.json", "{")
	local b1_win_state = { window_key = "1", session_name = project_session_name("a"), panes = {}, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {} }
	local b1_cx = make_window_cx(b1_win_state)
	local b1_vm = make_vm({ context = "window" }); b1_vm.require("./window")
	b1_vm.fire_timers(b1_cx, 0)
	assert_eq(read_state_channel("active-project").slug, "a", "B1: active-project self-healed past truncated first file")
	b1_win_state.session_name = project_session_name("b")
	for _, fn in b1_vm.events.focus do fn({}, b1_cx) end
	assert_eq(read_state_channel("active-project").slug, "b", "B1: subsequent publish succeeds after self-heal")

	local b1_q_pane = { pane = 42, block = "tp-dashboard.board", cwd = root .. "/a" }
	local b1_q_state = { window_key = "quick", session_name = "Default", panes = { b1_q_pane }, focused = b1_q_pane, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {} }
	local b1_q_cx = make_window_cx(b1_q_state)
	local b1_q_vm = make_vm({ context = "window" }); b1_q_vm.require("./window")
	b1_q_vm.fire_timers(b1_q_cx, 0)
	assert_eq(read_state_channel("quick-panes").panes["42"], true, "B1: quick-panes self-healed past truncated first file")
	b1_q_vm.open_routes[1]({ origin = "cli", path = plugin_data .. "/open-board/healed" }, b1_q_cx)
	assert_eq(read_state_channel("quick-targets/42").slug, "healed", "B1: quick-targets self-healed past truncated first file")
	for _, fn in b1_vm.events.unload do fn() end
	for _, fn in b1_q_vm.events.unload do fn() end

	-- M1: Same-session focus write failure retries on next 1s poll and succeeds when writes recover
	reset_env()
	local r_state = { window_key = "1", session_name = project_session_name("a"), panes = {}, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {} }
	local r_cx = make_window_cx(r_state)
	local r_vm = make_vm({ context = "window" }); r_vm.require("./window")
	r_vm.fire_timers(r_cx, 0)
	write_state_channel("active-project", active_record("foreground", "fg-pub", root, 2))
	local orig_r_write = r_vm.tern.fs.write
	r_vm.tern.fs.write = function(p, t)
		if p:find("/state/active-project/", 1, true) then error("one write failed", 0) end
		orig_r_write(p, t)
	end
	for _, fn in r_vm.events.focus do fn({}, r_cx) end
	assert_eq(read_state_channel("active-project").slug, "foreground", "failed focus did not write")
	r_vm.tern.fs.write = orig_r_write
	r_vm.fire_timers(r_cx, 1000)
	assert_eq(read_state_channel("active-project").slug, "a", "M1: same-session focus write failure retried on next poll")
	for _, fn in r_vm.events.unload do fn() end

	-- M3: 9f86567 intermediate saved state (initialized=true, no schema) preserves explicit lock + reads legacy quick_board_targets KV + accepts first v2 seq=1
	reset_env()
	kv_store.active_project = active_record("active", "current", root, 4)
	kv_store.quick_board_targets = {
		["31"] = { slug = "locked", root = root, explicit = true, seq = 1, follow_publish_id = "current" },
	}
	local h_m3 = make_vm({ context = "host", host_panes = { { pane = 31 } } }); h_m3.require("./host")
	local cx_m3 = { pane = 31, cwd = root .. "/born", cols = 120, rows = 40, save = function() end, render = function() end, frame = function() end }
	local old_9f86567 = { page = "overview", cwd = root .. "/locked", slug = "locked", explicit_follow = true, followed_publish_id = "current", target_seq = 1, initialized = true }
	local st_m3 = h_m3.block_defs.board.init(cx_m3, { "--follow", "--publish-id", "birth" }, old_9f86567)
	assert_eq(st_m3.slug, "locked", "M3: 9f86567 intermediate saved state preserves explicit lock")
	-- First v2 target (seq 1) is NOT swallowed by legacy target_seq=1
	write_state_channel("quick-targets/31", { slug = "v2-first", root = root, explicit = true, seq = 1, follow_publish_id = "current" })
	h_m3.fire_timers(nil, 500)
	assert_eq(st_m3.slug, "v2-first", "M3: first v2 target (seq 1) applied after 9f86567 migration")
	-- Brand-new pane (saved == nil) with legacy --seq 4 arg migrates to active_record rev=4 publish_id
	local cx_seq = { pane = 32, cwd = root .. "/seq-lock", cols = 120, rows = 40, save = function() end, render = function() end, frame = function() end }
	local st_seq = h_m3.block_defs.board.init(cx_seq, { "--follow", "--seq", "4" }, nil)
	assert_eq(st_seq.slug, "seq-lock", "M3: brand-new pane with legacy --seq preserves lock against matching rev")
	for _, fn in h_m3.events.unload do fn() end

	-- Major #5: Real filesystem rollover (999999999999 -> 1000000000000), oversize (>65536B) rejection,
	-- hashed tag uniqueness (tag/a vs tag_a), and non-channel file/subdir preservation on prune
	local rfs = real_tern.fs
	local rs = wrapped.snapshot(real_tern, nil)
	local rbase = real_tern.plugin.data .. "/state/"
	rs.remove_channel("roll")
	rfs.mkdir(rbase .. "roll")
	rfs.write(rbase .. "roll/999999999999-aabbccdd-1.json", real_tern.json.encode({ value = "old" }))
	rfs.write(rbase .. "roll/unrelated.txt", "keep")
	rfs.mkdir(rbase .. "roll/subdir")
	local ok_roll = rs.write_channel("roll", { value = "new" }, "x")
	assert_ok(ok_roll, "Major #5: rollover write succeeds")
	local _, roll_same = rs.read_channel_status("roll")
	local _, roll_fresh = wrapped.snapshot(real_tern, nil).read_channel_status("roll")
	assert_eq(roll_same.value, "new", "Major #5: same VM reads rolled-over seq 1000000000000")
	assert_eq(roll_fresh.value, "new", "Major #5: fresh VM reads rolled-over seq 1000000000000 numerically")
	-- Write one more generation to trigger prune and verify unrelated file + subdir are preserved
	assert_ok(rs.write_channel("roll", { value = "third" }, "x"), "Major #5: third write succeeds")
	assert_ok(rfs.exists(rbase .. "roll/unrelated.txt"), "Major #5: prune preserves non-channel file")
	assert_ok(rfs.exists(rbase .. "roll/subdir"), "Major #5: prune preserves unrelated subdirectory")
	rs.remove_channel("roll")

	rs.remove_channel("limit")
	local ok_over = rs.write_channel("limit", { value = string.rep("p", 65536) }, "writer")
	assert_eq(ok_over, false, "Major #5: payload exceeding 65536 bytes rejected before writing")
	local ok_lim, val_lim = rs.read_channel_status("limit")
	assert_eq(ok_lim, true, "Major #5: rejected oversize write left channel readable")
	assert_eq(val_lim, nil, "Major #5: rejected oversize write did not pollute writer cache")
	rs.remove_channel("limit")

	-- Hashed tag + VM nonce prevents same-filename collision for tags that sanitize identically
	reset_env()
	local va_vm = make_vm({ context = "window" }); local vb_vm = make_vm({ context = "window" })
	local sa = va_vm.require("./snapshot"); local sb = vb_vm.require("./snapshot")
	local dest = state_root .. "/active-project"
	local orig_list = va_vm.tern.fs.list
	va_vm.tern.fs.list = function(p)
		local before = orig_list(p)
		if p == dest then
			assert_ok(sb.write_channel("active-project", { slug = "B" }, "tag_a"))
		end
		return before
	end
	assert_ok(sa.write_channel("active-project", { slug = "A" }, "tag/a"))
	va_vm.tern.fs.list = orig_list
	assert_eq(#vfs_list(dest), 2, "Major #5: tag/a and tag_a produce distinct hashed filenames (no overwrite)")
	local _, seen_a = sa.read_channel_status("active-project")
	local _, seen_b = sb.read_channel_status("active-project")
	assert_eq(seen_a.slug, seen_b.slug, "Major #5: both VMs agree on deterministic winner with no stale same-name cache")
end

-- Test 5: Round-4 final 4 surgical regressions (R4 Major 1, Major 2, Major 4, Major 5)
do
	-- R4 Major 1: stale failed-focus retry MUST be dropped if another window published a newer active_project before poll
	reset_env()
	local w1_state = { window_key = "1", session_name = project_session_name("a"), panes = {}, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {} }
	local w1_cx = make_window_cx(w1_state)
	local w1_vm = make_vm({ context = "window" }); w1_vm.require("./window")
	w1_vm.fire_timers(w1_cx, 0)
	write_state_channel("active-project", active_record("fg-1", "pub-1", root, 2))
	local orig_w1_write = w1_vm.tern.fs.write
	w1_vm.tern.fs.write = function(p, t)
		if p:find("/state/active-project/", 1, true) then error("transient write failure", 0) end
		orig_w1_write(p, t)
	end
	for _, fn in w1_vm.events.focus do fn({}, w1_cx) end
	w1_vm.tern.fs.write = orig_w1_write
	-- Another foreground window publishes a newer project before w1's next 1s poll
	write_state_channel("active-project", active_record("newer-fg", "pub-2", root, 3))
	w1_vm.fire_timers(w1_cx, 1000)
	assert_eq(read_state_channel("active-project").slug, "newer-fg", "R4 M1: stale focus retry dropped after newer foreground publish")
	assert_eq(read_state_channel("active-project").publish_id, "pub-2", "R4 M1: newer foreground publish_id preserved")
	for _, fn in w1_vm.events.unload do fn() end

	-- R4 Major 2: reused Quick pane target write retry MUST keep request-time follow_publish_id (not re-read newer active_project)
	reset_env()
	write_state_channel("active-project", active_record("proj-1", "pub-1", root, 1))
	local r4_pane = { pane = 101, block = "tp-dashboard.board", cwd = root .. "/proj-1" }
	local r4_q_state = { window_key = "quick", session_name = "Default", panes = { r4_pane }, focused = r4_pane, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {} }
	local r4_q_cx = make_window_cx(r4_q_state)
	local r4_q_vm = make_vm({ context = "window" })
	local orig_r4_write = r4_q_vm.tern.fs.write
	local fail_r4_target = true
	r4_q_vm.tern.fs.write = function(p, t)
		if fail_r4_target and p:find("/state/quick-targets/101/", 1, true) then error("transient target write error", 0) end
		orig_r4_write(p, t)
	end
	r4_q_vm.require("./window")
	r4_q_vm.fire_timers(r4_q_cx, 0)
	r4_q_vm.open_routes[1]({ origin = "cli", path = plugin_data .. "/open-board/pinned-x" }, r4_q_cx)
	-- Before retry tick, main window switches to proj-2 (pub-2)
	write_state_channel("active-project", active_record("proj-2", "pub-2", root, 2))
	fail_r4_target = false
	r4_q_vm.fire_timers(r4_q_cx, 500)
	local retried_target = read_state_channel("quick-targets/101")
	assert_eq(retried_target.slug, "pinned-x", "R4 M2: retried target wrote pinned-x")
	assert_eq(retried_target.follow_publish_id, "pub-1", "R4 M2: retried target preserved request-time follow_publish_id pub-1")
	-- Host sees pub-2 ~= pub-1 and converges to proj-2 instead of falsely locking pinned-x onto pub-2
	local r4_h_vm = make_vm({ context = "host", host_panes = { r4_pane } }); r4_h_vm.require("./host")
	local r4_bc = { pane = 101, cwd = root .. "/proj-1", cols = 120, rows = 40, render = function() end, save = function() end, frame = function() end }
	local r4_st = r4_h_vm.block_defs.board.init(r4_bc, { "--follow" }, { schema = 2, initialized = true, page = "overview", cwd = root .. "/proj-1", slug = "proj-1", explicit_follow = true, followed_publish_id = "pub-1" })
	assert_eq(r4_st.slug, "proj-2", "R4 M2: host follows newer proj-2 instead of locking pinned-x onto pub-2")
	for _, fn in r4_q_vm.events.unload do fn() end
	for _, fn in r4_h_vm.events.unload do fn() end

	-- R4 Major 4: legacy KV target with seq=1 MUST NOT be skipped when state.target_seq==1 and state.legacy_target_seq==nil
	reset_env()
	kv_store.active_project = active_record("active-p", "pub-p", root, 1)
	kv_store.quick_board_targets = {
		["55"] = { slug = "legacy-explicit", root = root, explicit = true, seq = 1, follow_publish_id = "pub-p" },
	}
	local m4_h_vm = make_vm({ context = "host", host_panes = { { pane = 55 } } }); m4_h_vm.require("./host")
	local m4_bc = { pane = 55, cwd = root .. "/active-p", cols = 120, rows = 40, render = function() end, save = function() end, frame = function() end }
	local m4_st = m4_h_vm.block_defs.board.init(m4_bc, { "--follow" }, {
		schema = 2, initialized = true, page = "overview", cwd = root .. "/active-p", slug = "active-p",
		explicit_follow = true, followed_publish_id = "pub-p", target_seq = 1, legacy_target_seq = nil,
	})
	assert_eq(m4_st.slug, "legacy-explicit", "R4 M4: legacy KV target seq=1 consumed when legacy_target_seq is nil despite target_seq=1")
	assert_eq(m4_st.legacy_target_seq, 1, "R4 M4: legacy_target_seq advanced to 1")
	for _, fn in m4_h_vm.events.unload do fn() end

	-- R4 Major 5: transient fs.read I/O error on valid channel file MUST return ok=false (NOT ok=true corrupted=true, NOT legacy KV fallback)
	reset_env()
	kv_store.active_project = active_record("stale-kv", "kv-pub", root, 1)
	write_state_channel("active-project", active_record("real-channel", "ch-pub", root, 2))
	local io_vm = make_vm({ context = "host" })
	local orig_io_read = io_vm.tern.fs.read
	io_vm.tern.fs.read = function(p, limit)
		if p:find("/state/active-project/", 1, true) then error("EACCES transient read error", 0) end
		return orig_io_read(p, limit)
	end
	local io_snap = io_vm.require("./snapshot")
	local ok_ch, val_ch, _, corrupt_ch = io_snap.read_channel_status("active-project")
	assert_eq(ok_ch, false, "R4 M5: transient fs.read error returns ok=false")
	assert_eq(val_ch, nil, "R4 M5: transient fs.read error returns nil value")
	assert_eq(corrupt_ch, false, "R4 M5: transient fs.read error is not misclassified as corrupted")
	local ok_act, rec_act = io_snap.read_active_project_record_status()
	assert_eq(ok_act, false, "R4 M5: read_active_project_record_status propagates ok=false without falling back to stale KV")
	assert_eq(rec_act, nil, "R4 M5: stale KV is not returned on transient fs.read error")
end

`);
});

test("Tern 治理告警单条、全部发送，防重入，离线先就绪及失败反馈", { skip: !TERN_BIN }, async context => {
  await runBoardLuau(context, `
reset_env()
local slug = "governance"
local cx = { pane = 7, cwd = root .. "/" .. slug, render = function() end, save = function() end }
local vm = make_vm({ context = "host", host_panes = { { pane = cx.pane } } })
vm.tern.i18n.t = function(key, args)
	return key .. (args and args.detail and (" " .. args.detail) or "")
end
vm.require("./host")
local def = vm.block_defs.board
local state = open_project_board(vm, def, cx)
local function reply(proc, value)
	proc.cb({ status = 0, stdout = real_tern.json.encode(value), stderr = "", timed_out = false })
end
local function request(...)
	local expected = { "/usr/local/bin/tp", "--root", root, ... }
	local next = assert(table.remove(vm.pending_procs, 1), "CLI command expected: " .. table.concat(expected, " "))
	assert_eq(table.concat(next.argv, " "), table.concat(expected, " "), "CLI command")
	return next
end
local board = real_tern.json.decode(make_project_payload(slug, "Governance Demo", nil, nil))
board.project.governanceAlerts = {
	{ id = "B1-one", rule = "B1", title = "Repository missing", path = "PROJECT.md", detail = "/var/fixture", prompt = "[B1] PROJECT.md repo missing; check registration" },
	{ id = "B4-two", rule = "B4", title = "Link broken", path = "MEMORY.md", detail = "old.md", prompt = "[B4] MEMORY.md old.md missing; check the link" },
}
reply(request("dashboard", slug, "--json"), board)
assert_eq(#vm.pending_procs, 0, "reading governance alerts never sends a prompt")

local function find(node, predicate)
	if predicate(node) then return node end
	for _, child in node.c or {} do
		local matched = find(child, predicate)
		if matched then return matched end
	end
end
local function button(suffix)
	return assert(find(def.view(state).main, function(node)
		local action = node.k == "button" and node.p.actions and node.p.actions.click
		return action and action:sub(-#suffix) == suffix
	end), "missing governance button " .. suffix).p
end
local function status(expected)
	return assert(find(def.view(state).main, function(node)
		for _, span in node.p and node.p.spans or {} do
			if span.t:find(expected, 1, true) then return true end
		end
	end), "missing send status " .. expected)
end
local function click(action)
	def.event(state, { ev = "action", act = action }, cx)
end
local one, all = button(":B1-one").actions.click, button(":all").actions.click
click(one)
assert_eq(button(":B1-one").disabled, true, "clicked button immediately disabled")
assert_eq(button(":all").disabled, true, "all disabled while single send is pending")
click(one)
click(all)
assert_eq(#vm.pending_procs, 1, "repeated clicks coalesce")
reply(request("view", "snapshot", slug, "coordinator", "--json"), { state = "working" })
local prompt = request("coordinator", "prompt", slug, "--text-file", "-", "--json")
assert_ok(prompt.opts.stdin:find(board.project.governanceAlerts[1].prompt, 1, true), "single structured alert sent")
assert_ok(not prompt.opts.stdin:find(board.project.governanceAlerts[2].prompt, 1, true), "single click leaves other alerts out")
reply(prompt, { state = "queued" })
status("governance.sent")
assert_ok(not button(":all").disabled, "buttons available after sending")
assert_ok(button(":B4-two"), "sending keeps the alert visible")

click(all)
reply(request("view", "snapshot", slug, "coordinator", "--json"), { state = "unstarted" })
local open = request("open", slug, "--coordinator-only", "--frontend", "cli", "--no-ticker", "--json")
assert_eq(#vm.pending_procs, 0, "no prompt while the coordinator is starting")
reply(open, { coordinator = { state = "idle" } })
local batch = request("coordinator", "prompt", slug, "--text-file", "-", "--json")
for _, alert in board.project.governanceAlerts do
	assert_ok(batch.opts.stdin:find(alert.prompt, 1, true), "batch includes " .. alert.rule)
end
batch.cb({ status = 1, stdout = "", stderr = "fixture prompt failed\\n" })
status("governance.failed fixture prompt failed")
assert_ok(not button(":all").disabled, "buttons available after failure")

click(all)
reply(request("view", "snapshot", slug, "coordinator", "--json"), { state = "exited" })
local failed = request("open", slug, "--coordinator-only", "--frontend", "cli", "--no-ticker", "--json")
failed.cb({ status = 1, stdout = "", stderr = "fixture launch failed" })
status("governance.failed fixture launch failed")
assert_eq(#vm.pending_procs, 0, "failed launch never prompts")

board.project.governanceAlerts = {}
click("refresh")
reply(request("dashboard", slug, "--json"), board)
assert_ok(not find(def.view(state).main, function(node)
	return node.k == "button" and node.p.actions and node.p.actions.click == all
end), "fixed alerts disappear on refresh")
`);
});

const gateQueueSetup = `
reset_env()
local slug = "gate-queue"
local cwd = root .. "/" .. slug
local renders, focus_url = 0, nil
local cx = { pane = 7, cwd = cwd, render = function() renders += 1 end, save = function() end,
  open = function(_, url) focus_url = url end }
local vm = make_vm({ context = "host", host_panes = { { pane = cx.pane } } })
vm.tern.i18n.t = function(key, args) return key .. (args and args.detail and (": " .. args.detail) or "") end
vm.require("./host")
local def = vm.block_defs.board
local state = open_project_board(vm, def, cx)
local board = real_tern.json.decode(make_project_payload(slug, "Gate Queue", nil, nil))
local a = { id = "g-0001", kind = "merge", title = "A", summary = "A summary", options = { "批准", "打回" }, status = "pending" }
local b = { id = "g-0002", kind = "merge", title = "B", summary = "B summary", options = { "批准", "打回" }, status = "pending" }
local c = { id = "g-0003", kind = "merge", title = "C", summary = "C summary", options = { "批准", "打回" }, status = "pending" }
board.project.pendingGates = { a, b }
board.project.dispatcher = { enabled = true, state = "idle" }
local function reply(proc, value)
  proc.cb({ status = 0, stdout = real_tern.json.encode(value), stderr = "", timed_out = false })
end
local function request(...)
  local expected = { "/usr/local/bin/tp", "--root", root, ... }
  local proc = assert(table.remove(vm.pending_procs, 1), "CLI command expected: " .. table.concat(expected, " "))
  assert_eq(table.concat(proc.argv, " "), table.concat(expected, " "), "CLI command")
  return proc
end
local function action(id, verb) return "gate:" .. slug .. ":" .. id .. ":" .. (verb or "approve") end
local function find(node, predicate)
  if predicate(node) then return node end
  for _, child in node.c or {} do
    local matched = find(child, predicate)
    if matched then return matched end
  end
end
local function button(id, verb)
  local node = find(def.view(state).main, function(node)
    return node.k == "button" and node.p.actions and node.p.actions.click == action(id, verb)
  end)
  return node and node.p
end
local function click(id, verb) def.event(state, { ev = "action", act = action(id, verb) }, cx) end
local function deliver(gate, verb, backend)
  backend = backend or "dispatcher"
  if backend == "dispatcher" then
    reply(request("dispatcher", "status", slug, "--json"), { enabled = true, state = "idle" })
  else
    reply(request("view", "snapshot", slug, "coordinator", "--json"), { state = "idle" })
  end
  if verb == "discuss" then
    reply(request("coordinator", "prompt", slug, "--text-file", "-", "--json"), { state = "queued" })
    reply(request("coordinator", "attach", slug, "--frontend", "tern", "--json"), { view = { block = 44 } })
  else
    reply(request(backend, "prompt", slug, "--text-file", "-", "--request-id", "gate:" .. gate.id .. ":" .. verb, "--json"), { state = "queued" })
  end
end
local function complete(gate, verb, backend)
  verb = verb or "approve"
  if verb ~= "discuss" then
    reply(request("gate", "resolve", slug, gate.id, "--action", verb, "--json"),
      { id = gate.id, status = ({ approve = "approved", reject = "rejected", defer = "deferred" })[verb], title = gate.title })
  end
  if verb ~= "defer" then deliver(gate, verb, backend) end
end
local function refresh() reply(request("dashboard", slug, "--json"), board) end
refresh()
`;

test("Tern 闸门连续点击：仅锁单卡，按 FIFO 完成并移除", { skip: !TERN_BIN }, async context => {
  await runBoardLuau(context, `${gateQueueSetup}
click(b.id, "alternatives")
assert_ok(button(b.id, "reject"), "the alternatives menu opens")
click(a.id)
assert_eq(state.gate_menu, nil, "submission closes the open menu")
assert_eq(button(a.id).disabled, true, "A is disabled while resolving")
assert_ok(not button(b.id).disabled, "B must remain clickable while A resolve is pending")
click(b.id)
click(a.id)
click(b.id)
assert_eq(button(b.id).disabled, true, "B is locked while queued")
assert_ok(find(def.view(state).main, function(node)
  for _, span in node.p.spans or {} do if span.t == "gates.sending (2)" then return true end end
  return false
end), "the heading shows the number of in-flight and queued submissions")
assert_eq(#vm.pending_procs, 1, "only A may start; duplicate clicks do not enqueue")
for _, gate in { a, b } do
  complete(gate)
  assert_ok(not button(gate.id), "completed card disappears immediately")
  assert_eq(#state.data.pendingGates, gate == a and 1 or 0, "completed card removed from state immediately")
end
board.project.pendingGates = {}
refresh()
assert_eq(state.error, nil, "the final snapshot is valid")
assert_eq(#vm.pending_procs, 0, "exactly one final refresh after the queue drains")
`);
});

test("Tern 闸门队列：单卡记录、投递、讨论失败均释放锁并继续，重试保持原动作", { skip: !TERN_BIN }, async context => {
  await runBoardLuau(context, `
local function scenario(failure)
${gateQueueSetup}
local backend = failure == "coordinator" and "coordinator" or "dispatcher"
if backend == "coordinator" then state.data.dispatcher = nil board.project.dispatcher = nil end
local verb = failure == "discuss" and "discuss" or "approve"
click(a.id, verb)
click(b.id)
local failed
if verb == "discuss" then
  reply(request("view", "snapshot", slug, "coordinator", "--json"), { state = "idle" })
  failed = request("coordinator", "prompt", slug, "--text-file", "-", "--json")
else
  local resolve = request("gate", "resolve", slug, a.id, "--action", "approve", "--json")
  if failure == "resolve" then failed = resolve
  else
    reply(resolve, { id = a.id, status = "approved", title = a.title })
    if backend == "coordinator" then
      reply(request("view", "snapshot", slug, "coordinator", "--json"), { state = "idle" })
    else
      local status = request("dispatcher", "status", slug, "--json")
      if failure == "status" then failed = status
      elseif failure == "start" then
        reply(status, { enabled = true, state = "gone" })
        failed = request("dispatcher", "start", slug, "--if-enabled", "--json")
      else reply(status, { enabled = true, state = "idle" }) end
    end
    if not failed then failed = request(backend, "prompt", slug, "--text-file", "-", "--request-id", "gate:" .. a.id .. ":approve", "--json") end
  end
end
failed.cb({ status = 1, stdout = "", stderr = "fixture " .. failure .. " failed" })
local activity = state.gate_activity[cwd]
assert_ok(activity.retries[a.id].message:find("gates.", 1, true), "only A has a retry error")
assert_ok(button(a.id, "retry") and not button(a.id, "retry").disabled, "A retry is available while B runs")
assert_eq(activity.retries[b.id], nil, "B has no error")
assert_eq(button(b.id).disabled, true, "B automatically advances and stays locked")
complete(b, "approve", backend)
board.project.pendingGates = (failure == "resolve" or failure == "discuss") and { a } or {}
refresh()
click(a.id, "retry")
click(a.id, "retry")
assert_eq(#vm.pending_procs, 1, "retry also prevents duplicate enqueue")
complete(a, verb, verb == "discuss" and "coordinator" or backend)
board.project.pendingGates = verb == "discuss" and { a } or {}
refresh()
assert_eq(activity.retries[a.id], nil, "successful retry clears the error")
if verb == "discuss" then assert_ok(button(a.id) and not button(a.id).disabled, "discussion releases A and leaves it pending") end
assert_eq(#vm.pending_procs, 0, "the queue drains after a failure and retry")
end
for _, failure in { "resolve", "status", "start", "prompt", "coordinator", "discuss" } do scenario(failure) end
`);
});

test("Tern 闸门队列：外部快照不复活已完成卡片，不解锁或丢失排队卡片", { skip: !TERN_BIN }, async context => {
  await runBoardLuau(context, `${gateQueueSetup}
click(a.id)
click(b.id)
local resolving_a = request("gate", "resolve", slug, a.id, "--action", "approve", "--json")
board.project.pendingGates = { a, c }
def.event(state, { ev = "action", act = "refresh" }, cx)
refresh()
assert_eq(button(a.id).disabled, true, "A remains locked after an external snapshot")
assert_eq(button(b.id).disabled, true, "a queued card absent from the snapshot stays visible and locked")
reply(resolving_a, { id = a.id, status = "approved", title = a.title })
deliver(a, "approve")
assert_ok(not button(a.id), "A disappears before B finishes")
board.project.pendingGates = { a, b, c }
def.event(state, { ev = "action", act = "refresh" }, cx)
local resolving_b = request("gate", "resolve", slug, b.id, "--action", "approve", "--json")
refresh()
assert_ok(not button(a.id), "stale snapshots cannot resurrect A")
assert_eq(button(b.id).disabled, true, "B is still locked")
click(a.id)
click(b.id)
assert_eq(#vm.pending_procs, 0, "stale and duplicate clicks are ignored")
reply(resolving_b, { id = b.id, status = "approved", title = b.title })
deliver(b, "approve")
refresh()
assert_ok(not button(a.id) and not button(b.id), "the final stale snapshot also cannot restore completed actions")
assert_ok(button(c.id) and not button(c.id).disabled, "remaining cards are unlocked")
click(c.id)
complete(c)
board.project.pendingGates = {}
refresh()
assert_eq(#vm.pending_procs, 0, "a new queue starts and drains normally")
`);
});

test("Tern 闸门队列：切项目或关闭视图仍完成原队列，项目间互不加锁", { skip: !TERN_BIN }, async context => {
  await runBoardLuau(context, `
local function scenario(close)
${gateQueueSetup}
click(a.id)
click(b.id)
local old_resolve = request("gate", "resolve", slug, a.id, "--action", "approve", "--json")
local old_slug = slug
local other = real_tern.json.decode(make_project_payload("other", "Other", nil, nil)).project
other.pendingGates = { a }
other.dispatcher = { enabled = true, state = "idle" }
state.cwd, state.slug, state.data = root .. "/other", "other", other
if close then vm.tern.pane.list = function() return {} end
else
  def.event(state, { ev = "action", act = "gate:other:" .. a.id .. ":approve" }, cx)
end
local other_resolve = not close and request("gate", "resolve", "other", a.id, "--action", "approve", "--json")
local before = renders
reply(old_resolve, { id = a.id, status = "approved", title = a.title })
deliver(a, "approve")
complete(b)
assert_eq(renders, before, "old callbacks do not render a switched or closed view")
assert_eq(#vm.pending_procs, 0, "the inactive queue drains without refreshing another project")
assert_eq(#other.pendingGates, 1, "old completion does not remove the other project's same-ID card")
if not close then
  reply(other_resolve, { id = a.id, status = "approved", title = a.title })
  slug = "other"
  deliver(a, "approve")
  board.project = other
  refresh()
  assert_eq(#other.pendingGates, 0, "the second project independently completes")
  slug = old_slug
  state.cwd, state.slug = cwd, slug
  state.data = real_tern.json.decode(make_project_payload(slug, "Gate Queue", nil, nil)).project
  state.data.pendingGates = { a, b, c }
  state.data.dispatcher = { enabled = true, state = "idle" }
  assert_ok(not button(a.id) and not button(b.id), "returning to the project does not restore completed cards")
  click(c.id, "alternatives")
  click(c.id, "defer")
  complete(c, "defer")
  board.project = state.data
  refresh()
else
  vm.tern.pane.list = function() return { { pane = cx.pane } } end
  state = open_project_board(vm, def, cx)
  board.project.pendingGates = { c }
  refresh()
  click(c.id)
  complete(c)
  board.project.pendingGates = {}
  refresh()
end
assert_eq(#vm.pending_procs, 0, "all locks release and subsequent decisions work")
end
scenario(false)
scenario(true)
`);
});

test("Tern 闸门引用与摘要中的每个链接均可点击且保留精确 URL", { skip: !TERN_BIN }, async context => {
  await runBoardLuau(context, `
reset_env()
local vm = make_vm({ context = "host" })
local gates = vm.require("./gates")
local urls = {
  "https://github.com/example/repo/pull/1",
  "https://github.com/example/repo/pull/2#issuecomment-123",
  "https://github.com/example/repo/issues/3?tab=comments&x=1#issuecomment-456",
}
local cases = {
  { ref = urls[1], expected = { urls[1] } },
  { ref = "repo · main · " .. urls[2] .. " · H=abcdef", expected = { urls[2] } },
  { ref = "参见（" .. urls[1] .. "）、" .. urls[2] .. ", " .. urls[3] .. ".;。", expected = urls },
  { summary = "问题：" .. urls[1] .. "; PR (" .. urls[2] .. ")，关联 " .. urls[3] .. "。", expected = urls },
  { ref = urls[1] .. "," .. urls[2] .. ";" .. urls[3] .. ")", expected = urls },
  { ref = "http://example.test/a_(b)?x=a,b;c&next=https://example.test/path#anchor.",
    expected = { "http://example.test/a_(b)?x=a,b;c&next=https://example.test/path#anchor" } },
  { summary = "无链接，仍保留普通文字。", expected = {} },
}
for index, case in cases do
  local gate = { id = "g-" .. index, kind = "merge", title = "链接", options = {}, status = "pending", ref = case.ref, summary = case.summary or "摘要" }
  local nodes = {}
  gates.view({ cwd = root .. "/links", slug = "links", data = { slug = "links", pendingGates = { gate } } }, nodes)
  local links, rendered = {}, {}
  local function collect(node)
    for _, span in node.p and node.p.spans or {} do
      table.insert(rendered, span.t)
      if span.href then table.insert(links, span) end
    end
    for _, child in node.c or {} do collect(child) end
  end
  collect({ c = nodes })
  assert_eq(#links, #case.expected, "case " .. index .. ": all URLs are clickable")
  for i, url in case.expected do
    assert_eq(links[i].href, url, "case " .. index .. ": precise href")
    assert_eq(links[i].t, url, "case " .. index .. ": link text is the URL")
  end
  assert_ok(table.concat(rendered):find(case.ref or case.summary, 1, true), "original text and punctuation retained")
end
`);
});

test("Tern 待我决策置顶，超阈值软提示，决策防重入并可重试发送和进聊天", { skip: !TERN_BIN }, async context => {
  const zh = Object.fromEntries(parseFlatToml(readFileSync(join(PLUGIN_DIR, "locales", "zh-Hans.toml"), "utf8")));
  await runBoardLuau(context, `
reset_env()
local slug = "decisions"
local focus_url
local cx = { pane = 7, cwd = root .. "/" .. slug, render = function() end, save = function() end,
  open = function(_, url) focus_url = url end }
local vm = make_vm({ context = "host", host_panes = { { pane = cx.pane } } })
local zh = real_tern.json.decode([====[${JSON.stringify(zh)}]====])
vm.tern.i18n.t = function(key, args)
  return (zh[key] or key):gsub("{(%w+)}", function(name) return args and tostring(args[name]) end)
end
vm.require("./host")
local def = vm.block_defs.board
local state = open_project_board(vm, def, cx)
local board = real_tern.json.decode(make_project_payload(slug, "Gate Demo", nil, nil))
local function reply(proc, value)
  proc.cb({ status = 0, stdout = real_tern.json.encode(value), stderr = "", timed_out = false })
end
local function request(...)
  local expected = { "/usr/local/bin/tp", "--root", root, ... }
  local proc = assert(table.remove(vm.pending_procs, 1), "CLI command expected: " .. table.concat(expected, " "))
  assert_eq(table.concat(proc.argv, " "), table.concat(expected, " "), "CLI command")
  return proc
end
local function find(node, predicate)
  if predicate(node) then return node end
  for _, child in node.c or {} do
    local matched = find(child, predicate)
    if matched then return matched end
  end
end
local function text(fragment)
  return find(def.view(state).main, function(node)
    if type(node.p.text) == "string" and node.p.text:find(fragment, 1, true) then return true end
    local spans = {}
    for _, span in node.p.spans or {} do
      table.insert(spans, span.t)
    end
    return table.concat(spans):find(fragment, 1, true)
  end)
end
local function action(id, verb) return "gate:" .. slug .. ":" .. id .. ":" .. verb end
local function button(id, verb)
  local node = find(def.view(state).main, function(node)
    return node.k == "button" and node.p.actions and node.p.actions.click == action(id, verb)
  end)
  return node and node.p
end
local function click(act)
  def.event(state, { ev = "action", act = act }, cx)
end
local function refresh()
  reply(request("dashboard", slug, "--json"), board)
end
local function gate(id, kind, title, options)
  return { id = id, kind = kind, title = title, summary = "变更范围与影响", status = "pending", options = options or { "批准", "打回" } }
end
local first = gate("g-0001", "merge", "合并本轮变更")
first.ref = "https://github.com/fixtures/example/pull/17 · head 0123456789abcdef"
first.behavior = "口头交接 → 提交复审"
first.architecture = "无劣化，复用收件箱"
first.risks = "先核实作者家族"
local choice = gate("g-0002", "decision", "选择试点范围", { "小范围", "全量" })
choice.risks = "无"
choice.summary = "自动拼装的摘要"
choice.summaryDerived = true
local dispatch = gate("g-0003", "dispatch", "确认派工")
local discuss = gate("g-0004", "decision", "讨论排期")
board.project.pendingGates = {}
refresh()
assert_ok(text("待我决策 · 0"), "compact empty row")
board.project.pendingGates = { first, choice, dispatch, discuss }
board.project.wipLimit = 4
click("refresh")
refresh()
assert_ok(text("待我决策"), "pending heading")
assert_ok(text(first.title) and text(first.summary) and text(first.ref), "card includes decision context")
for _, label in { "行为变化", "架构影响", "风险/未闭环" } do
  assert_ok(text(label), "card displays " .. label)
end
assert_ok(text(first.behavior) and text(first.architecture), "both changes appear on their own rows")
local risk = text(first.risks)
assert_ok(risk and risk.p.spans[#risk.p.spans].s:find("warning", 1, true), "open risk is highlighted")
local none = find(def.view(state).main, function(node)
  for _, span in node.p.spans or {} do if span.t == "无" then return true end end
  return false
end)
assert_ok(none and none.p.spans[#none.p.spans].s == "muted", "no risks uses a softer tone")
assert_ok(not text(choice.summary), "a generated summary is already covered by the structured fields")
assert_ok(not text("外部手工声明"), "the claims section is absent on older snapshots")
board.project.claims = { { id = "c-0001", repo = "/fixtures/example", branch = "manual/signoff", note = "终端验收", owner = "维护者" } }
click("refresh")
refresh()
assert_ok(text("外部手工声明"), "active external claims appear on the overview")
assert_ok(text("c-0001") and text("manual/signoff") and text("终端验收") and text("维护者"), "the claim includes its scope and note")
board.project.claims = {}
click("refresh")
refresh()
assert_ok(not text("外部手工声明"), "an empty claims section occupies no space")
local thread = board.project.threads[1]
thread.interactive = true
thread.repo = "/fixtures/example"
thread.branch = "tp-manual-branch"
click("refresh")
refresh()
local table_node = find(def.view(state).main, function(node) return node.p.role == "tp.thread.table" end)
assert_eq(table_node.p.rows[1].cells[2].badge.text, "手工会话", "manual sessions are marked regardless of title")
local scope_written = false
for index, column in table_node.p.cols do
  if column.id == "workspace" then
    assert_eq(table_node.p.rows[1].cells[index].text, "example · tp-manual-branch", "manual sessions show their repository and branch")
    scope_written = true
  end
end
assert_ok(scope_written, "an occupied manual workspace has a column")
board.project.coordinator.views = { { frontendId = "tern", kind = "native-chat", viewId = "40484361732098" } }
thread.views = { { frontendId = "tern", kind = "native-chat", viewId = "41416369635330" } }
thread.interactions = {}
click("refresh")
refresh()
assert_ok(not text("40484361732098") and not text("41416369635330"), "native chat view IDs are omitted from overview")
local quiet_table = find(def.view(state).main, function(node) return node.p.role == "tp.thread.table" end)
for _, column in quiet_table.p.cols do
  assert_ok(column.id ~= "views" and column.id ~= "pending", "no view or pending column when no thread awaits input")
end
thread.interactions = { { id = "req-1", kind = "permission", title = "Allow shell command" } }
click("refresh")
refresh()
local pending_table = find(def.view(state).main, function(node) return node.p.role == "tp.thread.table" end)
local pending_col = nil
for index, column in pending_table.p.cols do
  if column.id == "pending" then
    pending_col = index
    assert_eq(pending_table.p.rows[1].cells[index].text, "审批 · Allow shell command", "pending input renders without view IDs")
  end
end
assert_eq(pending_col, #pending_table.p.cols - 1, "pending input column appears before updated")
thread.interactions = {}
click("refresh")
refresh()
assert_ok(not text("积压较多"), "equal to limit stays quiet")
board.project.wipLimit = nil
click("refresh")
refresh()
assert_eq(def.view(state).main.c[1].c[3].p.role, "tp.gates", "gate queue before coordinator and governance")
assert_ok(text("积压较多"), "four pending gates exceed the default soft limit")
assert_eq(#vm.pending_procs, 0, "rendering never sends a prompt")

click(action(first.id, "approve"))
assert_eq(button(first.id, "approve").disabled, true, "approval disabled during submission")
assert_eq(button(first.id, "discuss").disabled, true, "discussion disabled during approval")
click(action(first.id, "approve"))
assert_eq(#vm.pending_procs, 1, "duplicate click coalesces")
reply(request("gate", "resolve", slug, first.id, "--action", "approve", "--json"), { id = first.id, status = "approved", title = first.title, ref = first.ref })
reply(request("view", "snapshot", slug, "coordinator", "--json"), { state = "working" })
local approval = request("coordinator", "prompt", slug, "--text-file", "-", "--request-id", "gate:" .. first.id .. ":approve", "--json")
assert_ok(approval.opts.stdin:find("[tp gate approve g-0001]", 1, true), "approval uses structured instruction")
assert_ok(approval.opts.stdin:find(first.ref, 1, true), "approval includes the frozen reference")
reply(approval, { state = "queued" })
board.project.pendingGates = { choice, dispatch, discuss }
refresh()
assert_ok(text("已记录并提交给协调者"), "recorded and queued feedback")
assert_ok(not button(first.id, "approve") and not text("积压较多"), "resolved gate disappears on refresh")

click(action(choice.id, "approve"))
assert_ok(button(choice.id, "choice-2"), "custom choices are selectable")
click(action(choice.id, "choice-2"))
local selected = { id = choice.id, status = "approved", title = choice.title, choice = "全量" }
reply(request("gate", "resolve", slug, choice.id, "--action", "approve", "--choice=全量", "--json"), selected)
reply(request("view", "snapshot", slug, "coordinator", "--json"), { state = "unstarted" })
local open = request("open", slug, "--coordinator-only", "--frontend", "cli", "--no-ticker", "--json")
assert_eq(#vm.pending_procs, 0, "wait for the coordinator to be ready")
reply(open, { coordinator = { state = "idle" } })
local notification = request("coordinator", "prompt", slug, "--text-file", "-", "--request-id", "gate:" .. choice.id .. ":approve", "--json")
assert_ok(notification.opts.stdin:find("全量", 1, true), "option passed to the coordinator")
notification.cb({ status = 1, stdout = "", stderr = "fixture prompt failed" })
board.project.pendingGates = { dispatch, discuss }
refresh()
assert_ok(text("fixture prompt failed") and button(choice.id, "retry"), "a recorded decision can retry a failed notification")
click(action(choice.id, "retry"))
reply(request("gate", "resolve", slug, choice.id, "--action", "approve", "--choice=全量", "--json"), selected)
reply(request("view", "snapshot", slug, "coordinator", "--json"), { state = "idle" })
local retry = request("coordinator", "prompt", slug, "--text-file", "-", "--request-id", "gate:" .. choice.id .. ":approve", "--json")
assert_eq(retry.opts.stdin, notification.opts.stdin, "retry keeps the same request ID and prompt")
reply(retry, { state = "queued" })
refresh()
assert_ok(not button(choice.id, "retry"), "success clears retry feedback")

click(action(discuss.id, "discuss"))
reply(request("view", "snapshot", slug, "coordinator", "--json"), { state = "idle" })
local inquiry = request("coordinator", "prompt", slug, "--text-file", "-", "--json")
assert_ok(inquiry.opts.stdin:find("[tp gate discuss g-0004]", 1, true), "discussion requests details")
reply(inquiry, { state = "queued" })
reply(request("coordinator", "attach", slug, "--frontend", "tern", "--json"), { view = { block = 44 } })
refresh()
assert_eq(focus_url, "tern://tp-dashboard/focus/44?project=" .. slug, "discussion focuses the coordinator")
assert_ok(button(discuss.id, "approve"), "discussion leaves the gate pending")

click(action(dispatch.id, "alternatives"))
click(action(dispatch.id, "reject"))
reply(request("gate", "resolve", slug, dispatch.id, "--action", "reject", "--json"), { id = dispatch.id, status = "rejected", title = dispatch.title })
reply(request("view", "snapshot", slug, "coordinator", "--json"), { state = "idle" })
local rejection = request("coordinator", "prompt", slug, "--text-file", "-", "--request-id", "gate:" .. dispatch.id .. ":reject", "--json")
assert_ok(rejection.opts.stdin:find("[tp gate reject g-0003]", 1, true), "rejection reaches coordinator")
reply(rejection, { state = "queued" })
board.project.pendingGates = { discuss }
refresh()
click(action(discuss.id, "alternatives"))
click(action(discuss.id, "defer"))
reply(request("gate", "resolve", slug, discuss.id, "--action", "defer", "--json"), { id = discuss.id, status = "deferred", title = discuss.title })
board.project.pendingGates = {}
refresh()
assert_ok(text("待我决策 · 0") and text("已暂缓"), "deferral refreshes and leaves a compact empty row")
assert_eq(#vm.pending_procs, 0, "deferral does not wake the coordinator")
assert_ok(not text("调度员"), "projects without a dispatcher take no space")

local background_merge = gate("g-0005", "merge", "调度员合并")
local background_dispatch = gate("g-0006", "dispatch", "后台派工")
discuss = gate("g-0007", "decision", "讨论后续排期")
board.project.pendingGates = { background_merge, background_dispatch, discuss }
board.project.dispatcher = { enabled = true, profile = "ops", state = "gone" }
click("refresh")
refresh()
assert_ok(text("调度员") and text("ops"), "enabled dispatcher status is visible")
focus_url = nil
click(action(background_merge.id, "approve"))
click(action(background_merge.id, "approve"))
assert_eq(#vm.pending_procs, 1, "double-click starts one decision")
reply(request("gate", "resolve", slug, background_merge.id, "--action", "approve", "--json"),
  { id = background_merge.id, status = "approved", title = background_merge.title })
reply(request("dispatcher", "status", slug, "--json"), { enabled = true, state = "gone", ended = true })
local start = request("dispatcher", "start", slug, "--if-enabled", "--json")
assert_eq(#vm.pending_procs, 0, "offline approval waits for the dispatcher")
reply(start, { enabled = true, state = "idle" })
local background_approval = request("dispatcher", "prompt", slug, "--text-file", "-", "--request-id", "gate:g-0005:approve", "--json")
assert_ok(background_approval.opts.stdin:find("[tp gate approve g-0005]", 1, true), "dispatcher receives the approval")
reply(background_approval, { state = "queued" })
board.project.pendingGates = { background_dispatch, discuss }
board.project.dispatcher.state = "idle"
refresh()
assert_ok(text("已记录并提交给调度员"), "the board confirms the background submission")
assert_eq(focus_url, nil, "approval never focuses a chat")

click(action(background_dispatch.id, "alternatives"))
click(action(background_dispatch.id, "reject"))
reply(request("gate", "resolve", slug, background_dispatch.id, "--action", "reject", "--json"),
  { id = background_dispatch.id, status = "rejected", title = background_dispatch.title })
reply(request("dispatcher", "status", slug, "--json"), { enabled = true, state = "working" })
local background_rejection = request("dispatcher", "prompt", slug, "--text-file", "-", "--request-id", "gate:g-0006:reject", "--json")
assert_ok(background_rejection.opts.stdin:find("[tp gate reject g-0006]", 1, true), "dispatcher receives the rejection")
background_rejection.cb({ status = 1, stdout = "", stderr = "fixture dispatcher prompt failed" })
board.project.pendingGates = { discuss }
refresh()
assert_ok(text("fixture dispatcher prompt failed") and button(background_dispatch.id, "retry"), "dispatcher failure can be retried")
click(action(background_dispatch.id, "retry"))
reply(request("gate", "resolve", slug, background_dispatch.id, "--action", "reject", "--json"),
  { id = background_dispatch.id, status = "rejected", title = background_dispatch.title })
reply(request("dispatcher", "status", slug, "--json"), { enabled = true, state = "idle" })
local background_retry = request("dispatcher", "prompt", slug, "--text-file", "-", "--request-id", "gate:g-0006:reject", "--json")
assert_eq(background_retry.opts.stdin, background_rejection.opts.stdin, "dispatcher retry keeps the same request and text")
reply(background_retry, { state = "queued" })
refresh()
assert_ok(not button(background_dispatch.id, "retry"), "dispatcher retry clears the feedback")
assert_eq(focus_url, nil, "rejection never focuses a chat")

click(action(discuss.id, "discuss"))
reply(request("view", "snapshot", slug, "coordinator", "--json"), { state = "idle" })
reply(request("coordinator", "prompt", slug, "--text-file", "-", "--json"), { state = "queued" })
reply(request("coordinator", "attach", slug, "--frontend", "tern", "--json"), { view = { block = 44 } })
refresh()
assert_eq(focus_url, "tern://tp-dashboard/focus/44?project=" .. slug, "discussion still focuses the coordinator")

local attach = find(def.view(state).main, function(node)
  return node.k == "button" and node.p.actions and node.p.actions.click == "dispatcher:attach:" .. slug
end)
assert_ok(attach, "the dispatcher row has an explicit attach action")
click(attach.p.actions.click)
reply(request("dispatcher", "attach", slug, "--frontend", "tern", "--json"), { view = { block = 45 } })
assert_eq(focus_url, "tern://tp-dashboard/focus/45?project=" .. slug, "attach focuses the dispatcher on demand")
assert_eq(#vm.pending_procs, 0, "all requests reached their intended destination")
`);
});

test("Tern 新增待决策闸门：基线不误报，后台通知或前台 Toast，解决后撤回，点击直达看板，多窗口不重复", { skip: !TERN_BIN }, async (context) => {
  const zh = Object.fromEntries(parseFlatToml(readFileSync(join(PLUGIN_DIR, "locales", "zh-Hans.toml"), "utf8")));
  await runBoardLuau(context, `
local zh = real_tern.json.decode([====[${JSON.stringify(zh)}]====])
local function translate(key, values)
  local text = zh[key] or (values and values.default) or key
  return (text:gsub("{([%w_]+)}", function(name) return tostring(values[name]) end))
end
local function gate(id, kind, title)
  return { id = id, kind = kind, title = title, summary = title, options = { "批准", "打回" }, status = "pending" }
end
local slug, name = "chipos-fullstack", "Chipos Fullstack"
local function project(gates, project_slug, project_name)
  return { slug = project_slug or slug, name = project_name or name, coordinator = {}, threads = {}, pendingGates = gates }
end
local function broken(project_slug)
  return { slug = project_slug or slug, name = project_slug or slug, error = "boom", threads = {} }
end
local function fire(vm, event, payload, cx)
  for _, fn in vm.events[event] or {} do fn(payload, cx) end
end

local function open_window(key)
  local state = { window_key = key, session_name = "Default", panes = {}, toasts = {}, switched_sessions = {},
    sent_events = {}, focused_history = {}, created_tabs = {}, notifications = {}, withdrawn = {} }
  local cx = make_window_cx(state)
  local vm = make_vm({ context = "window" })
  vm.tern.i18n.t = translate
  vm.require("./window")
  local delay = 0
  local window = { vm = vm, cx = cx, state = state }
  -- A refresh is split in two so a test can interleave windows while one is still loading.
  function window.begin()
    vm.fire_timers(cx, delay)
    delay = 30000
    return assert(table.remove(vm.pending_procs, 1), "dashboard refresh expected")
  end
  function window.finish(request, ...)
    request.cb({ status = 0, stdout = real_tern.json.encode({ projects = { ... } }) }, cx)
  end
  function window.poll(...)
    window.finish(window.begin(), ...)
  end
  return window
end

local old = gate("g-0001", "merge", "历史积压")
local release = gate("g-0002", "merge", "Gateway #462｜升级冻结放行 MCP 调用")
local dispatch = gate("g-0003", "dispatch", "派工确认")
local decision = gate("g-0004", "decision", "正在看板前")
local unknown = gate("g-0005", "mystery", "看板停在别的项目")
local background = gate("g-0006", "decision", "后台且看板已打开")

-- Baseline, then background notification, foreground toast, focused board, withdraw and click.
do
  reset_env()
  local main = open_window("")
  local state = main.state
  main.poll(project({ old }))
  assert_eq(#state.notifications + #state.toasts, 0, "the first load is only a baseline")

  main.poll(project({ old, release }))
  assert_eq(#state.notifications, 1, "a new pending gate notifies")
  local note = state.notifications[1]
  assert_eq(note.title, "Chipos Fullstack · 待合并", "title names the project and kind")
  assert_eq(note.body, release.title, "body is the gate title")
  assert_eq(note.id, "chipos-fullstack:g-0002", "id")
  assert_eq(note.pane, nil, "no board is open in this window")
  assert_eq(#state.toasts, 0, "no toast when the notification posted")
  main.poll(project({ old, release }))
  assert_eq(#state.notifications, 1, "the same gate alerts once")

  state.tern_active = true
  main.poll(project({ old, release, dispatch }))
  assert_eq(#state.toasts, 1, "Tern in front and the board not focused")
  assert_eq(state.toasts[1].level, "warning")
  assert_eq(state.toasts[1].text, "Chipos Fullstack · 待派工")
  assert_eq(state.toasts[1].sub, dispatch.title)

  local board = { pane = 42, block = "tp-dashboard.board", cwd = root .. "/" .. slug }
  state.panes, state.focused = { board }, board
  main.poll(project({ old, release, dispatch, decision }))
  assert_eq(#state.toasts, 1, "the focused board already shows its gates")
  write_state_channel("board-display/42", { root = root, slug = "tern-projects", pane = 42 })
  main.poll(project({ old, release, dispatch, decision, unknown }))
  assert_eq(#state.toasts, 2, "a board showing another project does not count")
  assert_eq(state.toasts[2].text, "Chipos Fullstack · 待决策", "unknown kinds read as a decision")

  state.tern_active = false
  write_state_channel("board-display/42", { root = root, slug = slug, pane = 42 })
  local all = { old, release, dispatch, decision, unknown, background }
  main.poll(project(all))
  assert_eq(#state.notifications, 2)
  assert_eq(state.notifications[2].pane, 42, "the open board is what a click brings forward")

  main.poll(project({ old, dispatch, decision, unknown }))
  table.sort(state.withdrawn)
  assert_eq(table.concat(state.withdrawn, " "), "chipos-fullstack:g-0002 chipos-fullstack:g-0006", "resolved gates are withdrawn")
  main.poll(project({ old, decision, unknown }))
  assert_eq(#state.withdrawn, 2, "once each, and a toast-only gate posted nothing to withdraw")
  main.poll(broken())
  assert_eq(#state.withdrawn, 2, "a project that failed to load resolves nothing")

  state.focused = nil
  fire(main.vm, "notification_action", { id = "chipos-fullstack:g-0004" }, main.cx)
  assert_eq(state.focused_history[#state.focused_history], 42, "click focuses the open board")
  assert_eq(#main.vm.pending_procs, 0, "without opening another one")

  state.panes = {}
  fire(main.vm, "notification_action", { id = "chipos-fullstack:g-0004" }, main.cx)
  local quick = assert(table.remove(main.vm.pending_procs, 1), "click opens the quick terminal")
  assert_eq(table.concat(quick.argv, " "), "/usr/local/bin/tern quick")
  fire(main.vm, "notification_action", { id = "chipos-fullstack:g-0004" }, main.cx)
  assert_eq(#main.vm.pending_procs, 0, "a second click while opening is ignored")
  quick.cb({ status = 0 }, main.cx)
  table.remove(main.vm.pending_procs, 1).cb({ status = 0,
    stdout = real_tern.json.encode({ clients = { { kind = "window", window = "quick" } } }) }, main.cx)
  local open = table.remove(main.vm.pending_procs, 1)
  assert_eq(open.argv[#open.argv], plugin_data .. "/open-board/chipos-fullstack", "click opens this project's board")
  open.cb({ status = 0 }, main.cx)
  for _, id in { "", "../x:g-0001", "chipos-fullstack:nope" } do
    fire(main.vm, "notification_action", { id = id }, main.cx)
  end
  assert_eq(#main.vm.pending_procs, 0, "foreign ids are ignored")
end

-- A click delivered to the quick window opens the board in place: tern quick would hide it.
do
  reset_env()
  local quick = open_window("quick")
  fire(quick.vm, "notification_action", { id = "chipos-fullstack:g-0004" }, quick.cx)
  assert_eq(#quick.state.created_tabs, 1)
  assert_eq(quick.state.created_tabs[1].cwd, root .. "/" .. slug)
  assert_eq(#quick.vm.pending_procs, 0, "no tern quick from inside the quick window")
end

-- One alert across windows, and any window can withdraw it.
do
  reset_env()
  local first, second = open_window(""), open_window("2")
  first.poll(project({ old }))
  second.poll(project({ old }))
  first.poll(project({ old, release }))
  second.poll(project({ old, release }))
  assert_eq(#first.state.notifications + #second.state.notifications, 1, "one notification across windows")
  first.state.tern_active, second.state.tern_active = true, true
  second.poll(project({ old, release, dispatch }))
  first.poll(project({ old, release, dispatch }))
  assert_eq(#first.state.toasts + #second.state.toasts, 1, "one toast across windows")
  second.poll(project({ old, dispatch }))
  assert_eq(second.state.withdrawn[1], release.id and "chipos-fullstack:g-0002", "a window that did not post withdraws it")
  first.poll(project({ old, dispatch }))
  assert_eq(#first.state.withdrawn, 1)
  assert_eq(#second.state.withdrawn, 1)
end

-- The quick window never toasts over a main window, and still notifies when it is the only one.
do
  reset_env()
  local quick, main = open_window("quick"), open_window("")
  quick.poll(project({ old }))
  main.poll(project({ old }))
  quick.state.tern_active, main.state.tern_active = true, true
  quick.poll(project({ old, release }))
  main.poll(project({ old, release }))
  assert_eq(#quick.state.toasts, 0, "a hidden quick window must not swallow the toast")
  assert_eq(#main.state.toasts, 1)
  quick.state.tern_active = false
  quick.poll(project({ old, release }))
  assert_eq(#quick.state.notifications, 0, "already alerted by the main window")
  quick.poll(project({ old, release, dispatch }))
  assert_eq(#quick.state.notifications, 1, "quick window alone still notifies in the background")
end

-- A reload re-baselines, yet still withdraws what was posted before it.
do
  reset_env()
  local before = open_window("")
  before.poll(project({ old }))
  before.poll(project({ old, release }))
  local after = open_window("")
  after.poll(project({ old, release }))
  assert_eq(#after.state.notifications + #after.state.toasts, 0, "reload does not replay the backlog")
  after.poll(project({ old }))
  assert_eq(after.state.withdrawn[1], "chipos-fullstack:g-0002")
end

-- A load that started before a gate existed must not withdraw its alert.
do
  reset_env()
  local first, second = open_window(""), open_window("2")
  first.poll(project({}))
  second.poll(project({}))
  local slow = second.begin()
  first.poll(project({ release }))
  second.finish(slow, project({}))
  assert_eq(#second.state.withdrawn, 0, "stale data is not a resolution")
  second.poll(project({}))
  assert_eq(#second.state.withdrawn, 1)
end

-- A project that failed at baseline stays quiet about its backlog; a brand-new project does alert.
do
  reset_env()
  local main = open_window("")
  main.poll(broken())
  main.poll(project({ old }))
  assert_eq(#main.state.notifications, 0, "first successful load of a project is its baseline")
  main.poll(project({ old }), project({ release }, "tern-projects", "Tern Projects"))
  assert_eq(#main.state.notifications, 1, "a project created later has no backlog")
  assert_eq(main.state.notifications[1].id, "tern-projects:g-0002")
end
`);
});

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const TRACKS = [
  {
    id: "k-0001", title: "团队与权限", state: "waiting", source: "t-0009", report: "threads/t-0009/report.md", prototype: "threads/t-0009/library/a b.html",
    waitingSince: ago(60 * 24 * 2.5), asks: [{ text: "请拍板 5 题", at: ago(60 * 24 * 2.5) }], batches: [], done: 0, updated: "2026-12-25T00:00:00Z",
  },
  {
    id: "k-0002", title: "子任务界面", state: "waiting", waitingSince: ago(150), asks: [], done: 0, updated: "2026-12-25T00:00:00Z", batches: [
      { id: "A", title: "授权", state: "wait", label: "待批合并", unmet: [], thread: "t-0001", gate: { id: "g-0007", kind: "merge", title: "合并授权改动", createdAt: "2026-12-25T00:00:00Z" } },
    ],
  },
  {
    id: "k-0003", title: "流水线", state: "waiting", waitingSince: ago(5.5), asks: [], done: 0, updated: "2026-12-25T00:00:00Z", batches: [
      { id: "A", title: "构建", state: "wait", label: "等你处理", note: "执行进程意外退出", unmet: [], thread: "t-0001" },
    ],
  },
  {
    id: "k-0004", title: "性能优化", goal: "切页 <200 ms", state: "active", asks: [], done: 1, updated: "2026-12-25T00:00:00Z",
    decision: { text: "先做 A+B", at: "2026-12-25T00:00:00Z" }, batches: [
      { id: "A", title: "去重", state: "done", label: "已合入", unmet: [], thread: "t-0002", pr: { url: "https://github.com/example/repo/pull/503", number: 503, state: "MERGED", sha: "75a36c4a" } },
      { id: "B", title: "摘要", state: "run", label: "运行中", unmet: [], thread: "t-0001", percent: 8, activity: "正在定方案" },
      { id: "C", title: "列表", state: "hold", label: "等条件", note: "A+B 复验后再排期", unmet: [] },
    ],
  },
  {
    id: "k-0005", title: "自进化", state: "active", asks: [], done: 1, updated: "2026-12-25T00:00:00Z", batches: [
      { id: "D1", title: "预检", state: "stray", label: "合并状态未知", unmet: [], thread: "t-0003", pr: { url: "https://github.com/example/repo/pull/318", number: 318 } },
      { id: "D2", title: "查重", state: "done", label: "已完成", unmet: [] },
    ],
  },
  {
    id: "k-0006", title: "复盘", state: "active", asks: [], done: 0, updated: "2026-12-25T00:00:00Z", batches: [
      { id: "R1", title: "首轮", state: "hold", label: "等条件", note: "等样本积累", unmet: [] },
    ],
  },
  {
    id: "k-0007", title: "行内补全", state: "shelved", asks: [], done: 0, updated: "2026-12-25T00:00:00Z", batches: [],
    shelved: { reason: "延迟没有实测", revisit: "有快模型时", at: "2026-12-25T00:00:00Z" },
  },
  {
    id: "k-0008", title: "组件统一", state: "done", asks: [], done: 1, updated: "2026-12-25T00:00:00Z", batches: [
      { id: "P1", title: "底座", state: "done", label: "已完成", unmet: [] },
    ],
  },
  { id: "k-0009", state: "broken", file: "tracks/k-0009.json", error: "批次 A 指向的线程 t-9999 不存在" },
];

const runTracksLuau = (context: TestContext, checks: string, realUi = false) => {
  const locales = Object.fromEntries(["en", "zh-Hans"].map((locale) =>
    [locale, Object.fromEntries(parseFlatToml(readFileSync(join(PLUGIN_DIR, "locales", `${locale}.toml`), "utf8")))]));
  return runBoardLuau(context, `
reset_env()
local slug = "tracks"
local opened, frames = {}, {}
local cx = { pane = 7, cwd = root .. "/" .. slug, render = function() end, save = function() end,
  open = function(_, url) table.insert(opened, url) end, frame = function(_, ops) table.insert(frames, ops) end }
local vm = make_vm({ context = "host", host_panes = { { pane = cx.pane } } })
local locales = real_tern.json.decode([====[${JSON.stringify(locales)}]====])
local locale = "zh-Hans"
vm.tern.i18n.t = function(key, args)
  return (locales[locale][key] or key):gsub("{(%w+)}", function(name) return args and tostring(args[name]) end)
end
${realUi ? "vm.tern.ui = real_tern.ui" : `vm.tern.ui.button = function(text, props)
  props.text = text
  return { k = "button", p = props }
end`}
vm.require("./host")
local def = vm.block_defs.board
local all_tracks = real_tern.json.decode([====[${JSON.stringify(TRACKS)}]====])
local board = real_tern.json.decode(make_project_payload(slug, "Tracks Demo", 10, 21))
board.project.tracks = all_tracks
local function refresh(value)
  local proc = assert(table.remove(vm.pending_procs, 1), "a refresh is pending")
  assert_eq(proc.argv[4], "dashboard", "dashboard request")
  if value then proc.cb({ status = 0, stdout = real_tern.json.encode(value), stderr = "" })
  else proc.cb({ status = 1, stdout = "", stderr = "fixture offline" }) end
end
local function collect(node, predicate, found)
  found = found or {}
  if predicate(node) then table.insert(found, node) end
  for _, child in node.c or {} do collect(child, predicate, found) end
  return found
end
local function find(node, predicate) return collect(node, predicate)[1] end
local function plain(value)
  if type(value) ~= "table" then return tostring(value or "") end
  local parts = {}
  for _, span in value.t and { value } or value do table.insert(parts, type(span) == "table" and span.t or tostring(span)) end
  return table.concat(parts)
end
local function node_text(node)
  local parts = { plain(node.p.text), plain(node.p.spans), plain(node.p.label) }
  for _, item in node.p.items or {} do table.insert(parts, plain(item.label)) end
  for _, row in node.p.rows or {} do
    for _, cell in row.cells do
      local inner = type(cell) == "table" and (cell.badge or cell.button or cell) or cell
      table.insert(parts, type(inner) == "table" and plain(inner.text or inner) or plain(inner))
    end
  end
  for _, child in node.c or {} do table.insert(parts, node_text(child)) end
  return table.concat(parts, "\\n")
end
local state
local function main() return def.view(state).main end
local function has(fragment, node) return node_text(node or main()):find(fragment, 1, true) ~= nil end
local function keyed(key) return find(main(), function(node) return node.p.key == key end) end
local function click(act) def.event(state, { ev = "action", act = act }, cx) end
local function button(label, node)
  return find(node or main(), function(item) return item.k == "button" and item.p.text == label end)
end
local function press(label, node) click(assert(button(label, node), "button " .. label).p.actions.click) end
state = open_project_board(vm, def, cx)
${checks}`);
};

test("专题进度在真实 Luau 看板上使用双语阶段文案，单线程批次渲染保持原样", { skip: !TERN_BIN }, async context => {
  await runTracksLuau(context, `
refresh(board)
click("tracks")
local legacy = node_text(keyed("k-0005"))
local current = board.project.tracks[4].batches[2]
current.stages = { { id = "execute", status = "done" }, { id = "review", status = "running" }, { id = "verify", status = "pending" } }
current.stageIndex = 2
click("refresh")
refresh(board)
local section = keyed("k-0004")
assert_ok(has("阶段 2/3 · review 运行中", section.c[1]), "folded progress in Chinese")
assert_ok(has("阶段 2/3 · review 运行中", find(section, function(node) return node.k == "table" end)), "stage in the batch row")
assert_eq(node_text(keyed("k-0005")), legacy, "legacy batch render is unchanged")
locale = "en"
assert_ok(has("Stage 2/3 · review Running", keyed("k-0004")), "progress in English")
current.stages[2].status = "done"
current.stages[3].status = "skipped"
current.stageIndex = nil
current.state, current.label = "done", "已完成"
click("refresh")
refresh(board)
assert_ok(has("Stage 3/3 · Done", keyed("k-0004")), "a finished batch shows the total")
`);
});

test("专题页签排第二并只在有事等人时带角标，筛选、分组、未知合并和损坏文件各自可见", { skip: !TERN_BIN }, async context => {
  await runTracksLuau(context, `
local function tab_labels()
  local labels = {}
  for _, key in { "overview", "tracks", "activity", "repositories", "quota" } do table.insert(labels, keyed(key).p.text) end
  return table.concat(labels, "|")
end
assert_eq(state.page, "overview", "a new board opens the overview")
assert_eq(tab_labels(), "概览|专题|项目动态|仓库|订阅额度", "no badge before the first snapshot")
refresh(board)
assert_eq(tab_labels(), "概览|专题 3|项目动态|仓库|订阅额度", "badge counts the waiting tracks only")
local tabs = find(main(), function(node) return node.k == "row" and node.c[1] and node.c[1].p.key == "overview" end)
assert_eq(tabs.c[2].p.key, "tracks", "second tab")
assert_eq(tabs.p.wrap, true, "all pages stay reachable when the board is narrow")

click("tracks")
local strip = keyed("track-filter")
assert_eq(node_text(strip):gsub("\\n+", "|"), "|全部 9|等你拍板 3|推进中 3|已搁置和已收官 2", "filter counts, the unreadable one under all")
local order = {}
for _, node in collect(main(), function(node) return node.k == "section" or tostring(node.p.key):match("^card%-") end) do
  if node.p.key ~= order[#order] then table.insert(order, node.p.key) end
end
assert_eq(table.concat(order, " "), "card-k-0001 card-k-0002 k-0002 card-k-0003 k-0003 k-0004 k-0005 k-0006 k-0007 k-0008", "groups keep the snapshot order")
local card = keyed("card-k-0001")
assert_eq(card.p.role, "tp.tracks.waiting", "waiting card is framed")
assert_ok(has("请拍板 5 题", card) and has("已等 2 天", card), "reason and waiting time")
assert_ok(has("合并授权改动", keyed("card-k-0002")) and has("已等 2 小时", keyed("card-k-0002")), "gate title")
assert_ok(has("执行进程意外退出", keyed("card-k-0003")) and has("已等 5 分钟", keyed("card-k-0003")), "failure reason")

local active = keyed("k-0004")
assert_ok(has("1/3", active.c[1]) and has("运行中 8%", active.c[1]), "progress and running batch on the folded line")
assert_ok(has("切页 <200 ms", active) and has("先做 A+B", active), "goal and decision")
local batches = find(active, function(node) return node.k == "table" end)
assert_ok(has("#503  75a36c4a", batches) and has("A+B 复验后再排期", batches) and has("正在定方案", batches), "PR, SHA, reasons and activity")
assert_eq(batches.p.rows[1].cells[3].button.text, "t-0002", "third cell is the thread")
assert_eq(batches.p.rows[1].cells[4].text[1].href, "https://github.com/example/repo/pull/503", "PR link")
assert_eq(plain(batches.p.rows[3].cells[5].text), "A+B 复验后再排期", "last cell is the note")
assert_eq(batches.p.rows[3].cells[3], "", "a batch without a thread keeps its empty cell")
local columns = {}
for _, column in batches.p.cols do table.insert(columns, column.id .. ":" .. column.priority) end
assert_eq(table.concat(columns, " "), "batch:3 state:3 thread:3 pr:2 note:0", "column order and narrow-window priorities")
assert_eq(batches.p.cols[1].grow, 2, "batch grows twice as much")
assert_eq(batches.p.cols[5].grow, 1, "note uses spare width")

local stray = keyed("k-0005")
assert_ok(has("1/2", stray.c[1]) and has("合并状态未知", stray.c[1]), "an unknown merge is not counted as done")
local meter = find(stray, function(node) return node.k == "meter" end)
assert_eq(meter.p.parts[1].token .. meter.p.parts[1].value .. meter.p.parts[2].token, "success0.5error", "unknown merge has its own colour")
local badge = find(stray, function(node) return node.k == "table" end).p.rows[1].cells
assert_ok(badge[2].badge.tone == "error" and badge[4].text[1].t == "#318", "error badge keeps the PR link")
assert_ok(has("没有运行中的批次 · R1  等样本积累", keyed("k-0006").c[1]), "first waiting condition")
assert_ok(has("有快模型时", keyed("k-0007").c[1]) and has("延迟没有实测", keyed("k-0007")), "revisit condition stays on the folded line")
assert_ok(has("1/1", keyed("k-0008").c[1]) and has("全部完成 · ", keyed("k-0008").c[1]), "finished track with its time")
local broken = keyed("broken-k-0009")
assert_ok(has("读取失败", broken) and has("tracks/k-0009.json", broken) and has("t-9999 不存在", broken), "unreadable file is reported on its own")

local function filter(id) def.event(state, { ev = "select", id = "main.page.track-filter", item = id }, cx) end
filter("waiting")
assert_ok(keyed("card-k-0001") and not keyed("k-0004") and not keyed("broken-k-0009"), "waiting filter")
filter("rest")
assert_ok(keyed("k-0007") and keyed("k-0008") and not keyed("k-0004"), "shelved and done filter")
board.project.tracks = { all_tracks[4], all_tracks[9] }
click("refresh")
refresh(board)
assert_eq(keyed("tracks").p.text, "专题", "no badge when nothing waits")
assert_ok(has("没有已搁置或已收官的专题"), "empty filter says so")
filter("waiting")
assert_ok(has("没有事情等你拍板"), "nothing to decide")
filter("active")
assert_ok(keyed("k-0004"), "active filter")
for _, none in { {}, false } do
  board.project.tracks = none or nil
  click("refresh")
  refresh(board)
  assert_ok(has("还没有专题") and has("会由协调者登记到这里") and not keyed("track-filter"), "empty state, also for an older snapshot")
end
`);
});

test("专题批次表在宽窗和 560px 窄窗保留前三列，线程按钮完整可见且无横向溢出", { skip: !TERN_BIN }, async context => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "tp-tracks-layout-")));
  context.after(() => rmSync(work, { recursive: true, force: true }));
  const viewPath = join(work, "view.json");
  await runTracksLuau(context, `
board.project.name = "演示项目"
board.project.tracks = { all_tracks[4] }
board.project.tracks[1].batches[1].title = "列表刷新与交互性能复验"
refresh(board)
click("tracks")
def.event(state, { ev = "toggle", key = "k-0004", collapsed = false }, cx)
real_tern.fs.write(${JSON.stringify(viewPath)}, real_tern.json.encode(def.view(state)))
`, true);
  writeFileSync(join(work, "plugin.toml"), `schema = 1
id = "tp-tracks-layout"
name = "Tracks Layout Test"
version = "0.1.0"
host = "host.luau"
window = "window.luau"
[[blocks]]
id = "board"
title = "演示看板"
fullscreen = true
`);
  writeFileSync(join(work, "host.luau"), `
local view = tern.json.decode(tern.fs.read(${JSON.stringify(viewPath)}))
tern.block.define("board", { font = "sans", init = function() return {} end, view = function() return view end })
`);
  writeFileSync(join(work, "window.luau"), `
tern.command({ id = "open", title = "演示看板", run = function(cx)
  cx.layout:new_tab({ block = "tp-tracks-layout.board", cwd = "/tmp" })
end })
`);
  const scenario = join(work, "tracks.txt");
  writeFileSync(scenario, `size 1200 640 2
rename "演示终端"
plugins load ${JSON.stringify(work)}
plugins run plugin.tp-tracks-layout.open
plugins expect "t-0001"
wait 200
shot wide
size 560 640 2
wait 200
shot narrow
`);
  const shot = spawnSync(TERN_BIN!, ["shot", scenario, "--out", work, "--flat", "--theme", "light"], {
    env: { ...process.env, TERN_CONFIG_DIR: join(work, "config"), TERN_DAEMON_SOCKET: join(work, "d.sock") },
    cwd: work, encoding: "utf8", timeout: 30_000,
  });
  assert.equal(shot.status, 0, shot.error?.message || shot.stderr || shot.stdout);
  for (const name of ["wide", "narrow"]) {
    const layout = JSON.parse(readFileSync(join(work, `${name}.layout.json`), "utf8")) as {
      viewport: { width: number; deviceScaleFactor: number };
      elements: { path: string; visible: boolean; rect: number[] }[];
    };
    assert.equal(layout.viewport.width, name === "wide" ? 1200 : 560);
    assert.equal(layout.viewport.deviceScaleFactor, 2);
    const headers = layout.elements.filter(e => /sf-tbl-row\.head>div\.sf-tbl-h$/.test(e.path));
    assert.equal(headers.length, name === "wide" ? 5 : 3, "wide: all columns; narrow: three essential columns");
    assert.ok(headers.slice(0, name === "wide" ? 5 : 3).every(e => e.visible), `${name}: batch, state and thread remain visible`);
    const buttons = layout.elements.filter(e => /sf-tbl-body>div\.sf-tbl-row[^>]*>div\.sf-tbl-c\.c-btn>button\.[^>]+$/.test(e.path));
    assert.equal(buttons.length, 2, "running and resolved thread buttons");
    const tables = layout.elements.filter(e => e.path.endsWith(">div.sf-tbl"));
    assert.equal(tables.length, 1, "one expanded batch table");
    for (const element of [...tables, ...headers, ...buttons].filter(e => e.visible)) {
      const [x, , width] = element.rect;
      assert.ok(x >= 0 && x + width <= layout.viewport.width, `${name}: ${element.path} fits the viewport`);
    }
    assert.ok(buttons.every(e => e.visible && e.rect[2] > 40), `${name}: both thread buttons are fully visible`);
    const third = headers[2].rect;
    assert.ok(buttons.every(e => e.rect[0] >= third[0] && e.rect[0] + e.rect[2] <= third[0] + third[2]), `${name}: thread buttons are in the third column`);
  }
});

test("专题跳转：审批回概览、答复进协调者、运行线程切标签、结案线程看历史、报告和原型按路径打开", { skip: !TERN_BIN }, async context => {
  await runTracksLuau(context, `
refresh(board)
click("tracks")
press("看报告", keyed("card-k-0001"))
press("看原型", keyed("card-k-0001"))
assert_eq(opened[1], "file://" .. cx.cwd .. "/threads/t-0009/report.md", "report")
assert_eq(opened[2], "file://" .. cx.cwd .. "/threads/t-0009/library/a b.html", "prototype")
click("track-prototype:k-0002")
click("track-report:k-0009")
assert_eq(#opened, 2, "a track without files opens nothing")

press("看线程", keyed("card-k-0003"))
assert_eq(opened[3], "tern://tp-dashboard/focus/21?project=tracks", "a live thread opens its tab")
local running = find(keyed("k-0004"), function(node) return node.k == "table" end).p.rows[2].cells[3].button
assert_eq(running.act, "focus:tracks:21", "third-column thread action")
click(running.act)
assert_eq(opened[4], "tern://tp-dashboard/focus/21?project=tracks", "the table action falls through tracks to the host focus route")
assert_eq(state.page, "tracks", "focusing a running thread keeps the tracks page")

press("进聊天答复", keyed("card-k-0001"))
assert_eq(opened[5], "tern://tp-dashboard/focus/10?project=tracks", "answers go to the coordinator")
board.project.coordinator.block = nil
click("refresh")
refresh(board)
press("进聊天答复")
press("进聊天答复")
assert_eq(#vm.pending_procs, 1, "one attach at a time")
local attach = table.remove(vm.pending_procs, 1)
assert_eq(attach.argv[4] .. " " .. attach.argv[5], "coordinator attach", "a hidden coordinator is attached first")
attach.cb({ status = 1, stdout = "", stderr = "fixture attach failed" })
assert_ok(has("打开协调者会话失败。fixture attach failed"), "attach failure is shown")
assert_eq(#opened, 5, "a failed attach opens nothing")

press("去审批", keyed("card-k-0002"))
assert_eq(state.page, "overview", "gates are decided on the overview only")
assert_eq(frames[#frames][1][1] .. " " .. frames[#frames][1][2], "reveal main.page.gates.g-0007", "the gate scrolls into view")

for _, case in { { track = "k-0004", row = 1, thread = "t-0002" }, { track = "k-0005", row = 1, thread = "t-0003" } } do
  click("tracks")
  local cell = find(keyed(case.track), function(node) return node.k == "table" end).p.rows[case.row].cells[3]
  assert_eq(cell.button.act, "activity:" .. case.thread, "third-column history action")
  click(cell.button.act)
  assert_eq(state.page, "activity", "a resolved thread opens its history")
  local history = table.remove(vm.pending_procs, 1)
  assert_eq(table.concat({ table.unpack(history.argv, 4, 7) }, " "), "activity show tracks " .. case.thread, "history of the thread")
  history.cb({ status = 0, stdout = real_tern.json.encode({ id = case.thread, title = "已结案", role = "worker", status = "resolved", entries = {} }), stderr = "" })
  assert_ok(has(case.thread .. "  已结案"), "history is shown")
end
`);
});

test("专题展开状态跨刷新、切页和重开保留，刷新失败保留旧数据，切换项目后清空", { skip: !TERN_BIN }, async context => {
  await runTracksLuau(context, `
refresh(board)
click("tracks")
for _, section in collect(main(), function(node) return node.k == "section" end) do
  assert_ok(section.p.collapsible and section.p.collapsed, "folded by default")
  assert_eq(find(section, function(node) return node.p.key == "head" end), section.c[1], "head is the first child")
end
assert_eq(keyed("k-0004").p.head, "main.page.k-0004.head", "row head id")
assert_eq(keyed("k-0002").p.head, "main.page.card-k-0002.k-0002.head", "card head id")
def.event(state, { ev = "toggle", id = "main.page.k-0004", key = "k-0004", collapsed = false }, cx)
click("overview")
click("tracks")
click("refresh")
refresh(board)
assert_eq(keyed("k-0004").p.collapsed, false, "stays open")
assert_eq(keyed("k-0005").p.collapsed, true, "others stay folded")

click("refresh")
refresh(nil)
assert_ok(has("刷新失败 · fixture offline") and has("的数据，按 R 重试") and keyed("k-0004"), "failure, data time and old content together")
assert_ok(def.key(state, { name = "r" }, cx), "R retries")
refresh(board)
assert_ok(not has("刷新失败"), "recovered")

local saved = real_tern.json.decode(real_tern.json.encode(def.save(state)))
state = def.init(cx, {}, saved)
refresh(board)
assert_eq(state.page, "tracks", "last tab is restored by name")
assert_eq(keyed("k-0004").p.collapsed, false, "open tracks are restored")
def.event(state, { ev = "toggle", id = "main.page.k-0004", key = "k-0004", collapsed = true }, cx)
assert_eq(keyed("k-0004").p.collapsed, true, "folds again")
state = def.init(cx, {}, { page = "activity" })
assert_eq(state.page, "activity", "boards saved before this tab keep their page")

table.clear(vm.pending_procs)
state = def.init(cx, { "--follow" }, saved)
refresh(board)
write_state_channel("active-project", active_record("other", "pub-other"))
vm.fire_timers(cx, 500)
assert_eq(state.slug, "other", "board followed the project switch")
assert_eq(next(state.tracks_expanded), nil, "track ids repeat across projects, so open state is dropped")
`);
});
