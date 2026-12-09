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
  const daemon = spawn(TERN_BIN, ["daemon", "--socket", socket], { env, stdio: "ignore" });
  let closed = false;
  const closePromise = new Promise<void>((resolve) => {
    const finish = () => {
      if (closed) return;
      closed = true;
      resolve();
    };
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
    rmSync(work, { recursive: true, force: true });
  });
  const deadline = Date.now() + 8000;
  while (!existsSync(socket) && Date.now() < deadline) {
    assert.equal(terminated(), false, "tern daemon exited before creating socket");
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

local function board_window_key(slug, override_root)
	local base = override_root or root
	return "board_window:" .. real_tern.sha256(base):sub(1, 12) .. ":" .. slug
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
			exists = function(path) return files[path] ~= nil end,
			read = function(path)
				if path == config_path then
					counters.config_reads += 1
				end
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
		css_sheets = css_sheets,
		counters = counters,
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

-- Test 1: Main window session sync, atomic active record, hash validation, background isolation (Major 1), and delayed ordinary open (Major 2)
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

	assert_eq(type(kv_store.active_project), "table", "atomic active_project record is a table")
	assert_eq(kv_store.active_project.slug, "chipos-fullstack", "initial active_project slug")
	assert_eq(kv_store.active_project.root, root, "initial active_project root")
	assert_ok(type(kv_store.active_project.publish_id) == "string" and kv_store.active_project.publish_id ~= "", "initial publish_id")
	assert_eq(kv_store[board_window_key("chipos-fullstack")], "", "initial root-scoped board_window")

	local pub1 = kv_store.active_project.publish_id

	-- Switch to another valid project in main window via focus event
	win1_state.session_name = project_session_name("tern-projects")
	for _, fn in win1_vm.events.focus do fn({ pane = 2, tab = 1 }, win1_cx) end
	assert_eq(kv_store.active_project.slug, "tern-projects", "switched active_project")
	assert_ok(kv_store.active_project.publish_id ~= pub1, "publish_id changed on switch")
	assert_eq(kv_store[board_window_key("tern-projects")], "", "board_window for tern-projects")
	local pub2 = kv_store.active_project.publish_id

	-- Switch to Default session: must NOT clear active_project
	win1_state.session_name = "Default"
	for _, fn in win1_vm.events.focus do fn({ pane = 3, tab = 1 }, win1_cx) end
	assert_eq(kv_store.active_project.slug, "tern-projects", "Default preserves active_project")
	assert_eq(kv_store.active_project.publish_id, pub2, "Default does not republish")

	-- Switch to a TP session from a DIFFERENT root (hash mismatch): must NOT overwrite active_project
	win1_state.session_name = project_session_name("foreign-proj", "/tmp/other-root")
	for _, fn in win1_vm.events.focus do fn({ pane = 4, tab = 1 }, win1_cx) end
	assert_eq(kv_store.active_project.slug, "tern-projects", "foreign root session ignored")
	assert_eq(kv_store[board_window_key("foreign-proj")], nil, "foreign root board_window not set")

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
	assert_eq(kv_store.active_project.slug, "chipos-fullstack", "win2 sets active_project")
	assert_eq(kv_store[board_window_key("chipos-fullstack")], "2", "win2 sets root-scoped board_window")

	-- Win1 switches back to tern-projects (timer catches empty-session switch without focus)
	win1_state.session_name = project_session_name("tern-projects")
	win1_vm.fire_timers(win1_cx, 1000)
	assert_eq(kv_store.active_project.slug, "tern-projects", "win1 timer catches session switch")
	local pub_after_win1 = kv_store.active_project.publish_id

	-- Win2's background timer ticks while still on chipos-fullstack: must NOT fight win1
	win2_vm.fire_timers(win2_cx, 1000)
	assert_eq(kv_store.active_project.slug, "tern-projects", "win2 idle timer does not fight win1")
	assert_eq(kv_store.active_project.publish_id, pub_after_win1, "publish_id unchanged on idle timer")

	-- User interacts in win2 (focus event): win2 reclaims active_project
	for _, fn in win2_vm.events.focus do fn({ pane = 9, tab = 1 }, win2_cx) end
	assert_eq(kv_store.active_project.slug, "chipos-fullstack", "win2 focus reclaims active_project")
	local pub_win2 = kv_store.active_project.publish_id

	-- Major 1: background window non-focus events must NOT steal active_project from foreground win2
	assert_eq(win1_vm.events.command_started, nil, "window.luau does not subscribe to command_started")
	for _, fn in win1_vm.events.pane_created do fn({ pane = 999 }, win1_cx) end
	for _, fn in win1_vm.events.tab_created do fn({ tab = 99 }, win1_cx) end
	assert_eq(kv_store.active_project.slug, "chipos-fullstack", "background pane/tab creation does not steal active_project")
	assert_eq(kv_store.active_project.publish_id, pub_win2, "publish_id unchanged by background pane/tab creation")

	-- Major 2: ordinary open_dashboard from A while switching to B before Quick is ready must follow B, not lock A
	for _, fn in win1_vm.events.focus do fn({ pane = 5, tab = 1 }, win1_cx) end
	assert_eq(kv_store.active_project.slug, "tern-projects", "win1 active on tern-projects")
	win1_vm.commands.open.run(win1_cx)
	local quick_start = win1_vm.pending_procs[#win1_vm.pending_procs]
	quick_start.cb({ status = 0 }, win1_cx)

	-- Before Quick inspect finishes, user switches win1 to new-project
	win1_state.session_name = project_session_name("new-project")
	for _, fn in win1_vm.events.focus do fn({ pane = 8, tab = 1 }, win1_cx) end
	assert_eq(kv_store.active_project.slug, "new-project", "win1 switched to new-project while Quick was starting")

	local quick_inspect = win1_vm.pending_procs[#win1_vm.pending_procs]
	quick_inspect.cb({ status = 0, stdout = real_tern.json.encode({ clients = { { kind = "window", window = "quick" } } }) }, win1_cx)
	local quick_open = win1_vm.pending_procs[#win1_vm.pending_procs]
	assert_eq(quick_open.argv[#quick_open.argv], plugin_data .. "/open-board/@active", "ordinary open requests @active instead of pinning stale slug")
	quick_open.cb({ status = 0 }, win1_cx)

	-- Deliver @active to Quick window with an existing board pane (previously locked on chipos-fullstack)
	local q_pane = { pane = 50, block = "tp-dashboard.board", cwd = root .. "/chipos-fullstack" }
	local q_state = {
		window_key = "quick", session_name = "Default",
		panes = { q_pane }, focused = q_pane,
		toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {},
	}
	local q_cx = make_window_cx(q_state)
	local q_vm = make_vm({ context = "window" })
	q_vm.require("./window")
	q_vm.open_routes[1]({ origin = "cli", path = quick_open.argv[#quick_open.argv] }, q_cx)
	local q_host_panes = { { pane = 50, cwd = root .. "/chipos-fullstack", program = "tp-dashboard.board", title = "", busy = false } }
	local q_host_vm = make_vm({ context = "host", host_panes = q_host_panes })
	q_host_vm.require("./host")
	local q_block_cx = { pane = 50, cwd = root .. "/chipos-fullstack", cols = 120, rows = 40, render = function() end, save = function() end, open = function() end, frame = function() end }
	local q_board_state = q_host_vm.block_defs.board.init(q_block_cx, { "--follow" }, nil)
	assert_eq(q_board_state.slug, "new-project", "delayed ordinary open converges to new-project instead of locking tern-projects")

	-- Cleanup unload cancels timers
	for _, fn in win1_vm.events.unload do fn() end
	for _, fn in win2_vm.events.unload do fn() end
	for _, fn in q_vm.events.unload do fn() end
	for _, fn in q_host_vm.events.unload do fn() end
	assert_eq(win1_vm.active_timer_count(), 0, "win1 timers cleared on unload")
	assert_eq(win2_vm.active_timer_count(), 0, "win2 timers cleared on unload")
	assert_eq(q_vm.active_timer_count(), 0, "quick timers cleared on unload")
	assert_eq(q_host_vm.active_timer_count(), 0, "host timers cleared on unload")
end

-- Test 2: B1 atomic read + multi-window concurrent publish, legacy pane follow, Major 3 reload lock, Major 4 legacy focus URL, race protection
do
	reset_env()
	kv_store[board_window_key("chipos-fullstack")] = ""
	kv_store[board_window_key("tern-projects")] = "2"
	kv_store.active_project = active_record("tern-projects", "5:2:1:1000:tern-projects", root, 5)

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
	assert_eq(state.explicit_follow, false, "legacy pane does not latch explicit_follow")
	assert_eq(state.slug, "tern-projects", "legacy pane immediately follows active_project via quick_board_panes")
	assert_eq(state.cwd, root .. "/tern-projects", "cwd updated to tern-projects")
	assert_eq(state.followed_publish_id, "5:2:1:1000:tern-projects", "followed_publish_id synced")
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
	assert_eq(focus_cmd.argv[9], "2", "targets tern-projects main window 2")

	-- Legacy URL without ?project= while auto-following tern-projects resolves to window "2"
	local legacy_routed = quick_vm.link_routes[1]({ url = "tern://tp-dashboard/focus/88", pane = 42 }, quick_cx)
	assert_ok(legacy_routed and legacy_routed.handled, "legacy focus URL handled")
	local legacy_focus_cmd = quick_vm.pending_procs[#quick_vm.pending_procs]
	assert_eq(legacy_focus_cmd.argv[7], "88", "legacy URL targets pane 88")
	assert_eq(legacy_focus_cmd.argv[9], "2", "legacy URL uses auto-followed project window")

	-- Explicit tern open --window quick --tab <open_prefix>chipos-fullstack switches in-place and locks at current publish_id
	local open_req = { origin = "cli", path = plugin_data .. "/open-board/chipos-fullstack" }
	local open_res = quick_vm.open_routes[1](open_req, quick_cx)
	assert_ok(open_res and open_res.handled, "explicit open route handled")
	assert_eq(#quick_state.created_tabs, 0, "reused existing Quick board pane instead of creating duplicate tab")
	assert_eq(quick_state.focused_history[#quick_state.focused_history], 42, "focused reused Quick board pane")
	host_vm.fire_timers(nil, 500)
	assert_eq(state.slug, "chipos-fullstack", "board switched to explicit chipos-fullstack")
	-- Another follow tick while active_project publish_id is unchanged must NOT revert to tern-projects
	host_vm.fire_timers(nil, 500)
	assert_eq(state.slug, "chipos-fullstack", "explicit project does not revert while active_project unchanged")

	-- Major 4: legacy URL (without ?project=) clicked while Quick board is explicitly locked on chipos-fullstack (window "")
	-- while main window is active on tern-projects (window "2") MUST route to chipos-fullstack's window ""!
	quick_vm.link_routes[1]({ url = "tern://tp-dashboard/focus/11", pane = 42 }, quick_cx)
	local locked_legacy_cmd = quick_vm.pending_procs[#quick_vm.pending_procs]
	assert_eq(locked_legacy_cmd.argv[7], "11", "locked legacy URL targets pane 11")
	assert_eq(locked_legacy_cmd.argv[9], "", "locked legacy URL routes to displayed project chipos-fullstack window, not active tern-projects")

	-- Major 3: plugin reload with stale launch args (--publish-id 1:old) MUST keep saved explicit lock at publish_id 5
	local saved_locked = board_def.save(state)
	local restored_vm = make_vm({ context = "host", host_panes = host_panes })
	restored_vm.require("./host")
	local restored = restored_vm.block_defs.board.init(block_cx, { "--follow", "--publish-id", "1::1:1000:old" }, saved_locked)
	assert_eq(restored.slug, "chipos-fullstack", "reload preserves explicit lock over stale launch --publish-id")
	assert_eq(restored.followed_publish_id, "5:2:1:1000:tern-projects", "reload retains saved followed_publish_id")
	for _, fn in restored_vm.events.unload do fn() end
	assert_eq(restored_vm.active_timer_count(), 0, "restored host unload clears all timers")

	-- B1 single-writer atomic test: publish a new active_project during kv.get hook -> daemon NEVER consumes torn (old_slug, new_pub)
	local real_get = host_vm.tern.kv.get
	local injected = false
	host_vm.tern.kv.get = function(key)
		local val = real_get(key)
		if key == "active_project" and not injected then
			injected = true
			kv_store.active_project = active_record("next-project", "6::1:1000:next-project", root, 6)
		end
		return val
	end
	host_vm.fire_timers(nil, 500)
	host_vm.tern.kv.get = real_get
	host_vm.fire_timers(nil, 500)
	assert_eq(state.slug, "next-project", "B1 single-writer: converges to next-project without torn read")
	assert_eq(state.followed_publish_id, "6::1:1000:next-project", "B1 single-writer: followed_publish_id matches next-project")

	-- B1 multi-window concurrent publish test: two main windows both read rev=6 and write rev=7 with distinct publish_ids
	local cw1_state = { window_key = "", session_name = project_session_name("concurrent-a"), panes = {}, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {} }
	local cw2_state = { window_key = "2", session_name = project_session_name("concurrent-b"), panes = {}, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {} }
	local cw1_cx, cw2_cx = make_window_cx(cw1_state), make_window_cx(cw2_state)
	local cw1_vm, cw2_vm = make_vm({ context = "window" }), make_vm({ context = "window" })
	cw1_vm.require("./window")
	cw2_vm.require("./window")
	-- Capture the write of cw2 when both windows saw rev=6, replay cw2 after host consumes cw1
	local deferred_cw2_write = nil
	local orig_cw2_set = cw2_vm.tern.kv.set
	cw2_vm.tern.kv.set = function(k, v)
		if k == "active_project" then
			deferred_cw2_write = v
			return
		end
		orig_cw2_set(k, v)
	end
	cw2_vm.fire_timers(cw2_cx, 0)
	cw1_vm.fire_timers(cw1_cx, 0)
	assert_ok(deferred_cw2_write ~= nil, "cw2 prepared concurrent rev=7 publication")
	assert_eq(kv_store.active_project.rev, 7, "cw1 wrote rev=7")
	assert_eq(deferred_cw2_write.rev, 7, "cw2 also computed rev=7 concurrently")
	assert_ok(deferred_cw2_write.publish_id ~= kv_store.active_project.publish_id, "concurrent writers produce distinct publish_ids")
	-- Host consumes cw1 first
	host_vm.fire_timers(nil, 500)
	assert_eq(state.slug, "concurrent-a", "host applied cw1 publication")
	-- Now cw2's concurrent rename wins in KV
	kv_store.active_project = deferred_cw2_write
	host_vm.fire_timers(nil, 500)
	assert_eq(state.slug, "concurrent-b", "B1 multi-window: host converges to cw2 winning publication despite equal rev")
	for _, fn in cw1_vm.events.unload do fn() end
	for _, fn in cw2_vm.events.unload do fn() end

	-- Drain prior pending procs before rapid switch race test
	while #host_vm.pending_procs > 0 do table.remove(host_vm.pending_procs, 1) end

	-- Rapid switching race test: proj-a (in-flight) -> proj-b (in-flight) -> proj-c
	kv_store.active_project = active_record("proj-a", "8::1:1000:proj-a", root, 8)
	host_vm.fire_timers(nil, 500)
	local stale_a_req = table.remove(host_vm.pending_procs, 1)
	assert_eq(stale_a_req.argv[5], "proj-a", "proj-a request in flight")

	kv_store.active_project = active_record("proj-b", "9::1:1000:proj-b", root, 9)
	host_vm.fire_timers(nil, 500)
	local stale_b_req = table.remove(host_vm.pending_procs, 1)
	assert_eq(stale_b_req.argv[5], "proj-b", "proj-b request in flight")

	kv_store.active_project = active_record("proj-c", "10::1:1000:proj-c", root, 10)
	host_vm.fire_timers(nil, 500)
	local latest_c_req = table.remove(host_vm.pending_procs, 1)
	assert_eq(latest_c_req.argv[5], "proj-c", "proj-c request in flight")

	-- Deliver proj-c FIRST, then stale proj-a and proj-b AFTER
	latest_c_req.cb({ status = 0, stdout = make_project_payload("proj-c", "Project C", 301, 302), stderr = "", timed_out = false })
	assert_eq(state.data.slug, "proj-c", "proj-c rendered")
	assert_eq(host_vm.active_timer_count(), 2, "exactly 2 timers live (1 poll + 1 follow)")

	stale_a_req.cb({ status = 0, stdout = make_project_payload("proj-a", "Project A", 10, 11), stderr = "", timed_out = false })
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

	kv_store.active_project = active_record("proj-d", "11::1:1000:proj-d", root, 11)
	host_vm.fire_timers(nil, 500)
	assert_eq(state.slug, "proj-d", "switched to proj-d while repo save in flight")
	assert_eq(state.repo_editor, nil, "repo_editor cleared on project switch")
	local proj_d_req = table.remove(host_vm.pending_procs, 1)
	proj_d_req.cb({ status = 0, stdout = make_project_payload("proj-d", "Project D", 401, 402), stderr = "", timed_out = false })
	stale_repo_req.cb({ status = 0, stdout = real_tern.json.encode({ repos = { { path = "/repo/stale" } } }), stderr = "", timed_out = false })
	assert_eq(state.data.repos[1].path, "/repo/proj-d", "stale repo save callback did not overwrite proj-d repos")

	board_def.event(state, { ev = "action", act = "activity" }, block_cx)
	board_def.event(state, { ev = "action", act = "activity:t-0001" }, block_cx)
	local stale_activity_req = table.remove(host_vm.pending_procs, 1)
	local prev_selection = state.activity_selection
	kv_store.active_project = active_record("proj-e", "12::1:1000:proj-e", root, 12)
	host_vm.fire_timers(nil, 500)
	local renders_before = renders
	stale_activity_req.cb({ status = 1, stderr = "late error" })
	assert_eq(prev_selection.error, nil, "stale activity callback did not mutate cleared selection")
	assert_eq(renders, renders_before, "stale activity callback did not trigger render")

	-- Closing the pane cleans up both timers on next tick
	table.remove(host_panes, 1)
	host_vm.fire_timers(nil, 500)
	assert_eq(host_vm.active_timer_count(), 0, "closed pane cancelled all timers")
	for _, fn in quick_vm.events.unload do fn() end
end

-- Test 3: Major 5 (root-isolated board_window, unverified Default never claims ownership, reject missing root),
-- Major 6 (revocable inferred follow & kv_set failure retry), Minor 1 (idle non-quick overhead)
do
	reset_env()
	-- Missing root in active_project record MUST be rejected (Major 5)
	kv_store.active_project = { slug = "no-root-proj", publish_id = "1::1:1000:no-root-proj" }
	local snap_vm = make_vm({ context = "host" })
	local snap = snap_vm.require("./snapshot")
	local cfg = snap.config()
	assert_eq(snap.active_project(cfg), nil, "active_project rejects record missing root")

	-- No valid active_project yet: Quick window open_dashboard falls back to config.quickProject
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
	assert_eq(quick_state.created_tabs[1].args[2], nil, "ordinary Quick open does not add explicit --publish-id lock")

	-- Now set active_project = tern-projects (owned by window "1"): Quick window open_dashboard uses active_project
	kv_store.active_project = active_record("tern-projects", "1:1:1:1000:tern-projects", root, 1)
	kv_store[board_window_key("tern-projects")] = "1"
	quick_vm.commands.open.run(quick_cx)
	local q_pane_id = tostring(quick_state.created_tabs[1].pane)
	assert_eq(kv_store.quick_board_targets[q_pane_id].slug, "tern-projects", "open_dashboard prefers active_project over quickProject")
	assert_eq(kv_store.quick_board_targets[q_pane_id].explicit, false, "open_dashboard target is non-explicit")

	-- Major 5: Default window (without verified project session) MUST NEVER claim ownership even when board_window is nil
	kv_store[board_window_key("tern-projects")] = nil
	local default_win_state = {
		window_key = "3",
		session_name = "Default",
		panes = {}, toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {},
	}
	local default_win_cx = make_window_cx(default_win_state)
	local default_win_vm = make_vm({ context = "window" })
	default_win_vm.require("./window")
	default_win_vm.commands.open.run(default_win_cx)
	assert_eq(kv_store[board_window_key("tern-projects")], nil, "Default window without verified session never claims board_window")

	-- Major 5: board_window is isolated by root (switching tp.json to root2 must not read root1's window key)
	local root2 = "/tmp/tp-test-root-2"
	kv_store[board_window_key("demo", root)] = "1"
	kv_store[board_window_key("demo", root2)] = "9"
	assert_eq(snap.get_board_window({ root = root }, "demo"), "1", "root1 reads window 1")
	assert_eq(snap.get_board_window({ root = root2 }, "demo"), "9", "root2 reads window 9")
	assert_eq(snap.get_board_window({ root = "/tmp/tp-test-root-3" }, "demo"), nil, "root3 does not inherit root1/root2 board_window")

	-- Major 6: kv_set failure in sync_quick_board_panes MUST NOT cache signature so next tick retries and succeeds
	local fail_quick_pane = { pane = 66, block = "tp-dashboard.board", cwd = root .. "/tern-projects" }
	local fail_quick_state = {
		window_key = "quick", session_name = "Default",
		panes = { fail_quick_pane }, focused = fail_quick_pane,
		toasts = {}, switched_sessions = {}, sent_events = {}, focused_history = {}, created_tabs = {},
	}
	local fail_quick_cx = make_window_cx(fail_quick_state)
	local fail_quick_vm = make_vm({ context = "window" })
	local orig_fail_set = fail_quick_vm.tern.kv.set
	local should_fail_kv = true
	fail_quick_vm.tern.kv.set = function(k, v)
		if should_fail_kv and k == "quick_board_panes" then
			error("simulated transient kv write failure", 0)
		end
		orig_fail_set(k, v)
	end
	kv_store.quick_board_panes = {}
	fail_quick_vm.require("./window")
	fail_quick_vm.fire_timers(fail_quick_cx, 0)
	assert_eq(kv_store.quick_board_panes["66"], nil, "failed kv_set did not register pane 66")
	should_fail_kv = false
	fail_quick_vm.fire_timers(fail_quick_cx, 500)
	assert_eq(kv_store.quick_board_panes["66"], true, "next tick retried and registered pane 66 after transient kv_set failure")

	-- Major 6 & Minor 1: non-quick board does not read tp.json or scan panes twice on idle ticks,
	-- and revokes inferred follow cleanly if a stale quick_board_panes entry is later cleared
	kv_store.quick_board_panes = {}
	kv_store.active_project = active_record("active-one", "1::1:1000:active-one", root, 1)
	local host_panes = { { pane = 77, cwd = root .. "/pinned-proj", program = "tp-dashboard.board", title = "", busy = false } }
	local host_vm = make_vm({ context = "host", host_panes = host_panes })
	host_vm.require("./host")
	local non_quick_cx = {
		pane = 77, cwd = root .. "/pinned-proj", cols = 120, rows = 40,
		render = function() end, save = function() end, open = function() end, frame = function() end,
	}
	local pinned_state = host_vm.block_defs.board.init(non_quick_cx, {}, nil)
	assert_eq(pinned_state.explicit_follow, false, "non-quick board is not explicit_follow")
	assert_eq(pinned_state.slug, "pinned-proj", "non-quick board stays on its own project")

	-- Minor 1: idle non-quick timer tick performs 0 config reads and only 1 tern.pane.list() scan
	local reads_before = host_vm.counters.config_reads
	local scans_before = host_vm.counters.pane_lists
	host_vm.fire_timers(nil, 2000)
	assert_eq(host_vm.counters.config_reads, reads_before, "Minor 1: idle non-quick tick skips tp.json read")
	assert_eq(host_vm.counters.pane_lists - scans_before, 1, "Minor 1: idle tick scans host panes only once")
	assert_eq(pinned_state.slug, "pinned-proj", "non-quick board ignores active_project changes")

	-- Major 6: transient collision with stale quick_board_panes does NOT permanently latch follow
	kv_store.quick_board_panes = { ["77"] = true }
	host_vm.fire_timers(nil, 2000)
	assert_eq(pinned_state.explicit_follow, false, "inferred follow does not mutate explicit_follow")
	assert_eq(host_vm.block_defs.board.save(pinned_state).explicit_follow, nil, "inferred follow is not persisted as explicit_follow")
	kv_store.quick_board_panes = {}
	kv_store.active_project = active_record("after-revoke", "2::2:1000:after-revoke", root, 2)
	host_vm.fire_timers(nil, 500)
	assert_ok(pinned_state.slug ~= "after-revoke", "clearing quick_board_panes revokes inferred follow immediately")

	for _, fn in quick_vm.events.unload do fn() end
	for _, fn in default_win_vm.events.unload do fn() end
	for _, fn in fail_quick_vm.events.unload do fn() end
	for _, fn in host_vm.events.unload do fn() end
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
