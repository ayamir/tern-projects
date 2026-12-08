import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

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

async function withIsolatedTernDaemon(context: TestContext, pluginName: string, pluginPath: string) {
  assert.ok(TERN_BIN, "tern binary is required");
  const work = realpathSync(mkdtempSync(join(tmpdir(), "tp-plug-")));
  const configDir = join(work, "cfg");
  const socket = join(work, "d.sock");
  mkdirSync(join(configDir, "plugins"), { recursive: true });
  writeFileSync(join(configDir, "plugins", `${pluginName}.path`), pluginPath);
  const env = { ...process.env, TERN_CONFIG_DIR: configDir, TERN_DAEMON_SOCKET: socket };
  const daemon = spawn(TERN_BIN, ["daemon", "--socket", socket], { env, stdio: ["ignore", "pipe", "pipe"] });
  context.after(async () => {
    if (daemon.exitCode === null) {
      daemon.kill("SIGTERM");
      const deadline = Date.now() + 5000;
      while (daemon.exitCode === null && Date.now() < deadline) {
        await sleep(50);
      }
      if (daemon.exitCode === null) daemon.kill("SIGKILL");
    }
    rmSync(work, { recursive: true, force: true });
  });
  const deadline = Date.now() + 8000;
  while (!existsSync(socket) && Date.now() < deadline) {
    assert.equal(daemon.exitCode, null, "tern daemon exited before creating socket");
    await sleep(50);
  }
  assert.ok(existsSync(socket), "tern daemon socket did not appear");
  return { work, configDir, socket, env };
}

test("tern-plugin locales have identical key sets and placeholders", () => {
  const en = parseFlatToml(readFileSync(join(PLUGIN_DIR, "locales", "en.toml"), "utf8"));
  const zh = parseFlatToml(readFileSync(join(PLUGIN_DIR, "locales", "zh-Hans.toml"), "utf8"));
  assert.deepEqual([...en.keys()].sort(), [...zh.keys()].sort());
  for (const [key, enValue] of en) {
    const zhValue = zh.get(key);
    assert.ok(zhValue !== undefined, `missing zh-Hans key: ${key}`);
    assert.deepEqual(placeholders(zhValue), placeholders(enValue), `placeholder mismatch for ${key}`);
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

test("tern-plugin Luau session sync, Quick auto-follow, focus routing, and race protection", { skip: !TERN_BIN }, async (context) => {
  const harnessDir = realpathSync(mkdtempSync(join(tmpdir(), "tp-luau-suite-")));
  context.after(() => rmSync(harnessDir, { recursive: true, force: true }));

  const modules = ["snapshot", "activity", "quota", "repositories", "host", "window"];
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
	snapshot = require("./wrapped_snapshot"),
	activity = require("./wrapped_activity"),
	quota = require("./wrapped_quota"),
	repositories = require("./wrapped_repositories"),
	host = require("./wrapped_host"),
	window = require("./wrapped_window"),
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
local kv_store = {}
local files = {}

local function project_session_name(slug, override_root)
	local base = override_root or root
	local cwd = base .. "/" .. slug
	return "tp-" .. slug .. "-" .. real_tern.sha256(cwd):sub(1, 10)
end

local function reset_env(config_table)
	kv_store = {}
	files = {}
	files[config_path] = real_tern.json.encode(config_table or {
		tp = "/usr/local/bin/tp",
		tern = "/usr/local/bin/tern",
		root = root,
		quickProject = { dir = root .. "/fallback-proj", sessions = { project_session_name("fallback-proj") } },
	})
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
	local css_sheets = {}
	local now_ms = 1000
	local host_panes = opts.host_panes or {}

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
			exists = function(path) return files[path] ~= nil end,
			read = function(path)
				if files[path] == nil then error("missing file: " .. path, 0) end
				return files[path]
			end,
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
			tab_title = function() end,
			refresh = function() end,
		},
		css = function(name, source)
			css_sheets[name] = source
		end,
		block = {
			define = function(id, def)
				block_defs[id] = def
			end,
		},
		pane = {
			list = function()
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
		css_sheets = css_sheets,
	}
end

local function make_window_cx(state)
	local cx = {}
	function cx:window_key() return state.window_key end
	function cx:toast(level, text, sub)
		table.insert(state.toasts, { level = level, text = text, sub = sub })
	end
	cx.sessions = {
		current = function()
			return state.session_name and { id = 1, name = state.session_name, current = true } or nil
		end,
		switch = function(_, name)
			state.session_name = name
			table.insert(state.switched_sessions, name)
		end,
	}
	cx.session = {
		panes = function() return state.panes end,
		tabs = function() return {} end,
		tab_of = function() return nil end,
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
		new_tab = function(_, launch)
			state.next_pane = (state.next_pane or 100) + 1
			local created = { pane = state.next_pane, block = launch.block, cwd = launch.cwd, args = launch.args }
			table.insert(state.panes, created)
			table.insert(state.created_tabs, created)
			state.focused = created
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

-- Test 1: Main window session sync, hash validation, Default preservation, and multi-window non-fighting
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

	assert_eq(kv_store.active_project, "chipos-fullstack", "initial active_project")
	assert_eq(kv_store.active_project_seq, 1, "initial seq")
	assert_eq(kv_store["board_window:chipos-fullstack"], "", "initial board_window")

	-- Switch to another valid project in main window via focus event
	win1_state.session_name = project_session_name("tern-projects")
	for _, fn in win1_vm.events.focus do fn({ pane = 2, tab = 1 }, win1_cx) end
	assert_eq(kv_store.active_project, "tern-projects", "switched active_project")
	assert_eq(kv_store.active_project_seq, 2, "incremented seq on switch")
	assert_eq(kv_store["board_window:tern-projects"], "", "board_window for tern-projects")

	-- Switch to Default session: must NOT clear active_project
	win1_state.session_name = "Default"
	for _, fn in win1_vm.events.focus do fn({ pane = 3, tab = 1 }, win1_cx) end
	assert_eq(kv_store.active_project, "tern-projects", "Default preserves active_project")
	assert_eq(kv_store.active_project_seq, 2, "Default does not bump seq")

	-- Switch to a TP session from a DIFFERENT root (hash mismatch): must NOT overwrite active_project
	win1_state.session_name = project_session_name("foreign-proj", "/tmp/other-root")
	for _, fn in win1_vm.events.focus do fn({ pane = 4, tab = 1 }, win1_cx) end
	assert_eq(kv_store.active_project, "tern-projects", "foreign root session ignored")
	assert_eq(kv_store["board_window:foreign-proj"], nil, "foreign root board_window not set")

	-- open_dashboard on foreign root session must toast switch_to_project
	win1_vm.commands.open.run(win1_cx)
	assert_eq(#win1_state.toasts, 1, "foreign root open_dashboard toasts error")
	assert_eq(win1_state.toasts[1].sub, "error.switch_to_project", "foreign root toast message")

	-- Second main window opens on chipos-fullstack
	local win2_state = {
		window_key = "2",
		session_name = project_session_name("chipos-fullstack"),
		panes = {}, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {},
	}
	local win2_cx = make_window_cx(win2_state)
	local win2_vm = make_vm({ context = "window" })
	win2_vm.require("./window")
	win2_vm.fire_timers(win2_cx, 0)
	assert_eq(kv_store.active_project, "chipos-fullstack", "win2 sets active_project")
	assert_eq(kv_store["board_window:chipos-fullstack"], "2", "win2 sets board_window")

	-- Win1 switches back to tern-projects (timer catches empty-session switch without focus)
	win1_state.session_name = project_session_name("tern-projects")
	win1_vm.fire_timers(win1_cx, 1000)
	assert_eq(kv_store.active_project, "tern-projects", "win1 timer catches session switch")
	local seq_after_win1 = kv_store.active_project_seq

	-- Win2's background timer ticks while still on chipos-fullstack: must NOT fight win1!
	win2_vm.fire_timers(win2_cx, 1000)
	assert_eq(kv_store.active_project, "tern-projects", "win2 idle timer does not fight win1")
	assert_eq(kv_store.active_project_seq, seq_after_win1, "seq unchanged on idle timer")

	-- User interacts in win2 (focus event): win2 becomes active_project
	for _, fn in win2_vm.events.focus do fn({ pane = 9, tab = 1 }, win2_cx) end
	assert_eq(kv_store.active_project, "chipos-fullstack", "win2 activity reclaims active_project")

	-- Cleanup unload cancels timers
	for _, fn in win1_vm.events.unload do fn() end
	for _, fn in win2_vm.events.unload do fn() end
	assert_eq(win1_vm.active_timer_count(), 0, "win1 timers cleared on unload")
	assert_eq(win2_vm.active_timer_count(), 0, "win2 timers cleared on unload")
end

-- Test 2: Quick window auto-follow (including legacy pane), click-to-focus routing, explicit open, and race protection
do
	reset_env()
	-- Main window sets active_project = tern-projects on window "2", and chipos-fullstack on window ""
	kv_store["board_window:chipos-fullstack"] = ""
	kv_store["board_window:tern-projects"] = "2"
	kv_store.active_project = "tern-projects"
	kv_store.active_project_root = root
	kv_store.active_project_seq = 5

	-- Quick window already has a legacy board pane (pane 42, original cwd chipos-fullstack, no --follow arg)
	local legacy_pane = { pane = 42, block = "tp-dashboard.board", cwd = root .. "/chipos-fullstack" }
	local quick_state = {
		window_key = "quick",
		session_name = "Default",
		panes = { legacy_pane },
		focused = legacy_pane,
		toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {},
	}
	local quick_cx = make_window_cx(quick_state)
	local quick_vm = make_vm({ context = "window" })
	quick_vm.require("./window")
	quick_vm.fire_timers(quick_cx, 0)
	assert_eq(kv_store.quick_board_panes["42"], true, "legacy Quick board pane registered")

	-- Host initializes legacy pane 42 (saved has no follow flag yet)
	local host_panes = { { pane = 42, cwd = root .. "/chipos-fullstack", program = "tp-dashboard.board", title = "", busy = false } }
	local host_vm = make_vm({ context = "host", host_panes = host_panes })
	host_vm.require("./host")
	local board_def = host_vm.block_defs.board
	local renders, saves, opened_urls = 0, 0, {}
	local block_cx = {
		pane = 42,
		cwd = root .. "/chipos-fullstack",
		cols = 120,
		rows = 40,
		render = function() renders += 1 end,
		save = function() saves += 1 end,
		open = function(_, url) table.insert(opened_urls, url) end,
		frame = function() end,
	}
	local state = board_def.init(block_cx, {}, { page = "overview" })
	assert_eq(state.follow, true, "legacy pane adopts follow mode from quick_board_panes")
	assert_eq(state.slug, "tern-projects", "legacy pane immediately follows active_project on init")
	assert_eq(state.cwd, root .. "/tern-projects", "cwd updated to tern-projects")
	assert_eq(state.followed_seq, 5, "followed_seq synced to 5")
	assert_eq(#host_vm.pending_procs, 1, "one load_project spawned")
	assert_eq(host_vm.pending_procs[1].argv[5], "tern-projects", "load_project targets tern-projects")

	-- Deliver tern-projects snapshot
	local req1 = table.remove(host_vm.pending_procs, 1)
	req1.cb({ status = 0, stdout = make_project_payload("tern-projects", "Tern Projects", 88, 99), stderr = "", timed_out = false })
	assert_eq(state.data.slug, "tern-projects", "rendered data is tern-projects")
	assert_ok(board_def.title(state):find("Tern Projects", 1, true), "title includes project name")

	-- Click thread link -> host opens URL with ?project=tern-projects -> Quick route.link targets window "2"
	board_def.event(state, { ev = "action", act = "focus:tern-projects:99" }, block_cx)
	assert_eq(opened_urls[#opened_urls], "tern://tp-dashboard/focus/99?project=tern-projects", "focus URL carries project slug")
	local routed = quick_vm.link_routes[1]({ url = opened_urls[#opened_urls], pane = 42 }, quick_cx)
	assert_ok(routed and routed.handled, "route.link handled focus URL")
	local focus_cmd = quick_vm.pending_procs[#quick_vm.pending_procs]
	assert_eq(focus_cmd.argv[6], "focus", "runs tern focus")
	assert_eq(focus_cmd.argv[7], "99", "targets pane 99")
	assert_eq(focus_cmd.argv[9], "2", "targets tern-projects main window 2 (not legacy chipos window)")

	-- Legacy URL without ?project= still resolves via active_project
	local legacy_routed = quick_vm.link_routes[1]({ url = "tern://tp-dashboard/focus/88", pane = 42 }, quick_cx)
	assert_ok(legacy_routed and legacy_routed.handled, "legacy focus URL handled")
	local legacy_focus_cmd = quick_vm.pending_procs[#quick_vm.pending_procs]
	assert_eq(legacy_focus_cmd.argv[7], "88", "legacy URL targets pane 88")
	assert_eq(legacy_focus_cmd.argv[9], "2", "legacy URL uses active_project window")

	-- Explicit tern open --window quick --tab <open_prefix>chipos-fullstack switches in-place and holds until next main switch
	local open_req = { origin = "cli", path = plugin_data .. "/open-board/chipos-fullstack" }
	local open_res = quick_vm.open_routes[1](open_req, quick_cx)
	assert_ok(open_res and open_res.handled, "explicit open route handled")
	assert_eq(#quick_state.created_tabs, 0, "reused existing Quick board pane instead of creating duplicate tab")
	assert_eq(quick_state.focused_history[#quick_state.focused_history], 42, "focused reused Quick board pane")
	host_vm.fire_timers(nil, 500)
	assert_eq(state.slug, "chipos-fullstack", "board switched to explicit chipos-fullstack")
	-- Another follow tick while active_project_seq is still 5 must NOT revert to tern-projects
	host_vm.fire_timers(nil, 500)
	assert_eq(state.slug, "chipos-fullstack", "explicit project does not revert while active_project_seq unchanged")

	-- Rapid switching race test: chipos-fullstack (in-flight) -> proj-b (in-flight) -> proj-c
	local stale_chipos_req = table.remove(host_vm.pending_procs, 1)
	assert_eq(stale_chipos_req.argv[5], "chipos-fullstack", "chipos request in flight")

	kv_store.active_project = "proj-b"
	kv_store.active_project_seq = 6
	host_vm.fire_timers(nil, 500)
	assert_eq(state.slug, "proj-b", "switched to proj-b")
	local stale_b_req = table.remove(host_vm.pending_procs, 1)
	assert_eq(stale_b_req.argv[5], "proj-b", "proj-b request in flight")

	kv_store.active_project = "proj-c"
	kv_store.active_project_seq = 7
	host_vm.fire_timers(nil, 500)
	assert_eq(state.slug, "proj-c", "switched to proj-c")
	local latest_c_req = table.remove(host_vm.pending_procs, 1)
	assert_eq(latest_c_req.argv[5], "proj-c", "proj-c request in flight")

	-- Deliver proj-c FIRST, then stale chipos and proj-b AFTER!
	latest_c_req.cb({ status = 0, stdout = make_project_payload("proj-c", "Project C", 301, 302), stderr = "", timed_out = false })
	assert_eq(state.data.slug, "proj-c", "proj-c rendered")
	local timers_after_c = host_vm.active_timer_count()
	assert_eq(timers_after_c, 2, "exactly 2 timers live (1 poll + 1 follow)")

	stale_chipos_req.cb({ status = 0, stdout = make_project_payload("chipos-fullstack", "ChipOS", 10, 11), stderr = "", timed_out = false })
	stale_b_req.cb({ status = 0, stdout = make_project_payload("proj-b", "Project B", 20, 21), stderr = "", timed_out = false })
	assert_eq(state.data.slug, "proj-c", "stale callbacks did not overwrite proj-c")
	assert_eq(host_vm.active_timer_count(), 2, "stale callbacks did not spawn duplicate timers")

	-- Activity & repo in-flight race protection when project switches mid-request
	board_def.event(state, { ev = "action", act = "repositories" }, block_cx)
	board_def.event(state, { ev = "action", act = "repo-add" }, block_cx)
	state.repo_editor.text = "/repo/extra"
	board_def.event(state, { ev = "action", act = "repo-save" }, block_cx)
	local stale_repo_req = table.remove(host_vm.pending_procs, 1)
	assert_eq(stale_repo_req.argv[4], "set", "repo save in flight")

	kv_store.active_project = "proj-d"
	kv_store.active_project_seq = 8
	host_vm.fire_timers(nil, 500)
	assert_eq(state.slug, "proj-d", "switched to proj-d while repo save in flight")
	assert_eq(state.repo_editor, nil, "repo_editor cleared on project switch")
	local proj_d_req = table.remove(host_vm.pending_procs, 1)
	proj_d_req.cb({ status = 0, stdout = make_project_payload("proj-d", "Project D", 401, 402), stderr = "", timed_out = false })
	-- Now deliver stale proj-c repo save callback: must be ignored, not overwrite proj-d repos!
	stale_repo_req.cb({ status = 0, stdout = real_tern.json.encode({ repos = { { path = "/repo/stale" } } }), stderr = "", timed_out = false })
	assert_eq(state.data.repos[1].path, "/repo/proj-d", "stale repo save callback did not overwrite proj-d repos")

	-- Closing the pane cleans up both timers on next tick
	table.remove(host_panes, 1)
	host_vm.fire_timers(nil, 500)
	assert_eq(host_vm.active_timer_count(), 0, "closed pane cancelled all timers")
end

-- Test 3: open_dashboard priority (active_project before quickProject, non-clobbering Default window, and non-quick board isolation)
do
	reset_env()
	-- No active_project yet: Quick window open_dashboard falls back to config.quickProject
	local quick_state = {
		window_key = "quick",
		session_name = "Default",
		panes = {}, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {},
	}
	local quick_cx = make_window_cx(quick_state)
	local quick_vm = make_vm({ context = "window" })
	quick_vm.require("./window")
	quick_vm.commands.open.run(quick_cx)
	assert_eq(#quick_state.created_tabs, 1, "created Quick board tab from quickProject fallback")
	assert_eq(quick_state.created_tabs[1].cwd, root .. "/fallback-proj", "used quickProject when no active_project")
	assert_eq(quick_state.created_tabs[1].args[1], "--follow", "new Quick board tab starts with --follow")

	-- Now set active_project = tern-projects (owned by window "1"): Quick window open_dashboard uses active_project instead of quickProject
	kv_store.active_project = "tern-projects"
	kv_store.active_project_root = root
	kv_store.active_project_seq = 1
	kv_store["board_window:tern-projects"] = "1"
	quick_vm.commands.open.run(quick_cx)
	assert_eq(kv_store.quick_board_target.slug, "tern-projects", "open_dashboard prefers active_project over quickProject")

	-- Calling open_dashboard from a different main window on Default must NOT clobber board_window:tern-projects
	local other_win_state = {
		window_key = "3",
		session_name = "Default",
		panes = {}, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {},
	}
	local other_win_cx = make_window_cx(other_win_state)
	local other_win_vm = make_vm({ context = "window" })
	other_win_vm.require("./window")
	other_win_vm.commands.open.run(other_win_cx)
	assert_eq(kv_store["board_window:tern-projects"], "1", "Default window does not clobber owning board_window")

	-- A board opened in a NON-quick window (no --follow, not in quick_board_panes) must NOT auto-switch
	local host_panes = { { pane = 77, cwd = root .. "/pinned-proj", program = "tp-dashboard.board", title = "", busy = false } }
	local host_vm = make_vm({ context = "host", host_panes = host_panes })
	host_vm.require("./host")
	local non_quick_cx = {
		pane = 77, cwd = root .. "/pinned-proj", cols = 120, rows = 40,
		render = function() end, save = function() end, open = function() end, frame = function() end,
	}
	local pinned_state = host_vm.block_defs.board.init(non_quick_cx, {}, nil)
	assert_eq(pinned_state.follow, false, "non-quick board is not in follow mode")
	assert_eq(pinned_state.slug, "pinned-proj", "non-quick board stays on its own project")
	kv_store.active_project = "another-proj"
	kv_store.active_project_seq = 2
	host_vm.fire_timers(nil, 500)
	assert_eq(pinned_state.slug, "pinned-proj", "non-quick board ignores active_project changes")
end

real_tern.fs.write(${JSON.stringify(resultPath)}, real_tern.json.encode({ ok = true }))
`;

  writeFileSync(join(harnessDir, "runner.luau"), runnerLuau);

  const { env } = await withIsolatedTernDaemon(context, "tp-dashboard-test", harnessDir);
  const reload = spawnSync(TERN_BIN!, ["plugin", "reload", "--json"], { env, encoding: "utf8", timeout: 15_000 });
  assert.equal(reload.status, 0, reload.stderr || reload.stdout);
  assert.ok(existsSync(resultPath), `Luau test runner did not write result: ${reload.stdout}`);
  const result = JSON.parse(readFileSync(resultPath, "utf8")) as { ok: boolean };
  assert.equal(result.ok, true);
});
