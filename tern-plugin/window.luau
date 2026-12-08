local translate = tern.i18n.t
local snapshot = require("./snapshot")
local block = "tp-dashboard.board"
local quick_window = "quick"
local open_prefix = tern.plugin.data .. "/open-board/"
local color_priority = { red = 4, green = 3, purple = 2, blue = 1 }
local sidebar_width_key = "sidebar_width"
local sidebar_width
local thread_tabs = {}
local opening_quick = false
local tab_timer
local sync_timer
local last_session_name
local last_window_key
local last_quick_panes_key

local function valid_sidebar_width(width)
	return type(width) == "number" and width > 0 and width % 1 == 0
end

local function read_sidebar_width()
	local ok, width = pcall(tern.kv.get, sidebar_width_key)
	if not ok then
		return sidebar_width
	end
	return valid_sidebar_width(width) and width or nil
end

local function apply_sidebar_width(width)
	if width == sidebar_width then
		return
	end
	local source = width and ("html { --tp-sidebar-width: %.0fpx; }"):format(width) or ""
	tern.css("sidebar-width", source)
	sidebar_width = width
end

local function set_sidebar_width(cx)
	local saved_width = read_sidebar_width()
	cx:prompt({ value = saved_width and tostring(saved_width), placeholder = translate("sidebar.pixels"), icon = "sidebar" })
		:next(function(value, _, fresh_cx)
			if value == nil then
				return
			end
			local width = tonumber(value)
			if not valid_sidebar_width(width) then
				fresh_cx:toast("error", translate("sidebar.invalid_width"))
				return
			end
			local ok, err = pcall(tern.kv.set, sidebar_width_key, width)
			if not ok then
				fresh_cx:toast("error", translate("sidebar.save_failed"), tostring(err))
				return
			end
			apply_sidebar_width(width)
		end)
end

local function update_tabs(data, cx)
	local titles, colors = {}, {}
	for _, project in data.projects do
		local coordinator = project.coordinator and project.coordinator.block
		local coordinator_tab = coordinator and cx.session:tab_of(coordinator)
		if coordinator_tab then
			colors[coordinator_tab] = snapshot.role_color("coordinator")
		end
		for _, thread in project.threads do
			if thread.block then
				local parts = { thread.id }
				local percent = thread.progress and thread.progress.percent
				if type(percent) == "number" then
					table.insert(parts, tostring(percent) .. "%")
				end
				local pr = thread.pr or thread.reviewedPr
				if pr then
					table.insert(parts, snapshot.pr_label(pr, "en"))
				end
				titles[thread.block] = table.concat(parts, " ")
				local tab = cx.session:tab_of(thread.block)
				if tab then
					local color = snapshot.role_color(thread.role)
					if color_priority[color] > (color_priority[colors[tab]] or 0) then
						colors[tab] = color
					end
				end
			end
		end
	end
	for _, tab in cx.session:tabs() do
		local color = colors[tab.id]
		if color and tab.color ~= color then
			cx.layout:color_tab(tab.id, color)
		end
	end
	thread_tabs = titles
	tern.chrome.refresh()
end

local function cancel_timer(handle)
	if handle then
		handle:cancel()
	end
	return nil
end

local function record_active_project(config, slug, win_key, force_seq)
	local root = snapshot.normalize_dir(config and config.root)
	if not root or not snapshot.project_dir(config, slug) then
		return false
	end
	if type(win_key) == "string" then
		local window_key_name = snapshot.board_window_prefix .. slug
		if snapshot.kv_get(window_key_name) ~= win_key then
			snapshot.kv_set(window_key_name, win_key)
		end
	end
	local prev_slug = snapshot.kv_get(snapshot.active_project_key)
	local prev_root = snapshot.normalize_dir(snapshot.kv_get(snapshot.active_project_root_key))
	local prev_seq = snapshot.kv_get(snapshot.active_project_seq_key)
	local changed = prev_slug ~= slug or prev_root ~= root
	if changed or force_seq or type(prev_seq) ~= "number" then
		local next_seq = (type(prev_seq) == "number" and prev_seq or 0) + 1
		if prev_root ~= root then
			snapshot.kv_set(snapshot.active_project_root_key, root)
		end
		if prev_slug ~= slug then
			snapshot.kv_set(snapshot.active_project_key, slug)
		end
		snapshot.kv_set(snapshot.active_project_seq_key, next_seq)
		return true
	end
	return false
end

local function sync_main_window(cx, on_activity)
	if cx:window_key() == quick_window then
		return
	end
	local session = cx.sessions:current()
	local session_name = session and session.name or ""
	local win_key = cx:window_key()
	local session_changed = session_name ~= last_session_name or win_key ~= last_window_key
	last_session_name = session_name
	last_window_key = win_key
	if not session_changed and not on_activity then
		return
	end
	if not snapshot.parse_session_project(session_name) then
		return
	end
	local ok, config = pcall(snapshot.config)
	if not ok or type(config) ~= "table" then
		return
	end
	local slug = snapshot.session_project(config, session_name)
	if slug then
		record_active_project(config, slug, win_key, session_changed)
	end
end

local function sync_quick_board_panes(cx, poke)
	if cx:window_key() ~= quick_window then
		return
	end
	local board_panes = {}
	local ids = {}
	for _, pane in cx.session:panes() do
		if pane.block == block then
			local id = tostring(pane.pane)
			board_panes[id] = true
			table.insert(ids, id)
		end
	end
	table.sort(ids)
	local signature = table.concat(ids, ",")
	if signature ~= last_quick_panes_key then
		local saved = snapshot.kv_get(snapshot.quick_board_panes_key)
		local saved_ids = {}
		if type(saved) == "table" then
			for id, enabled in saved do
				if enabled == true then
					table.insert(saved_ids, tostring(id))
				end
			end
		end
		table.sort(saved_ids)
		if table.concat(saved_ids, ",") ~= signature then
			snapshot.kv_set(snapshot.quick_board_panes_key, board_panes)
		end
		last_quick_panes_key = signature
	end
	if poke then
		for _, pane in cx.session:panes() do
			if pane.block == block then
				pcall(cx.session.event, cx.session, pane.pane, { ev = "action", act = "sync-project" })
			end
		end
	end
end

local function schedule_window_sync(cx)
	sync_timer = cancel_timer(sync_timer)
	local is_quick = cx:window_key() == quick_window
	if is_quick then
		apply_sidebar_width(read_sidebar_width())
		sync_quick_board_panes(cx, false)
	else
		sync_main_window(cx, false)
	end
	sync_timer = tern.timer(is_quick and snapshot.follow_ms or snapshot.window_sync_ms, schedule_window_sync)
end

local function refresh_thread_tabs(cx)
	tab_timer = cancel_timer(tab_timer)
	apply_sidebar_width(read_sidebar_width())
	if cx:window_key() == quick_window then
		return
	end
	snapshot.load_all(function(data, _, fresh_cx)
		if data then
			update_tabs(data, fresh_cx)
		end
		tab_timer = cancel_timer(tab_timer)
		tab_timer = tern.timer(snapshot.poll_ms, refresh_thread_tabs)
	end)
end

tern.chrome.tab_title(function(tab)
	return thread_tabs[tab.pane]
end)

apply_sidebar_width(read_sidebar_width())
tab_timer = tern.timer(0, refresh_thread_tabs)
sync_timer = tern.timer(0, schedule_window_sync)

tern.on("window_start", function(cx)
	if cx:window_key() == quick_window then
		sync_quick_board_panes(cx, true)
	else
		sync_main_window(cx, true)
	end
end)

tern.on("focus", function(_, cx)
	if cx:window_key() == quick_window then
		sync_quick_board_panes(cx, true)
	else
		sync_main_window(cx, true)
	end
end)

tern.on("tab_created", function(_, cx)
	if cx:window_key() == quick_window then
		sync_quick_board_panes(cx, false)
	else
		sync_main_window(cx, true)
	end
end)

tern.on("pane_created", function(_, cx)
	if cx:window_key() == quick_window then
		sync_quick_board_panes(cx, false)
	else
		sync_main_window(cx, true)
	end
end)

tern.on("tab_closed", function(_, cx)
	if cx:window_key() == quick_window then
		sync_quick_board_panes(cx, false)
	else
		sync_main_window(cx, false)
	end
end)

tern.on("pane_closed", function(_, cx)
	if cx:window_key() == quick_window then
		sync_quick_board_panes(cx, false)
	else
		sync_main_window(cx, false)
	end
end)

tern.on("command_started", function(_, cx)
	sync_main_window(cx, true)
end)

tern.on("session_ended", function(ev, cx)
	sync_main_window(cx, type(ev) == "table" and ev.shown == true)
end)

tern.on("unload", function()
	tab_timer = cancel_timer(tab_timer)
	sync_timer = cancel_timer(sync_timer)
end)

local function read_config(cx)
	local ok, config = pcall(snapshot.config)
	if ok then
		return config
	end
	cx:toast("error", translate("error.read_config"), tostring(config))
end

local function project_for_window(cx, config)
	if cx:window_key() ~= quick_window then
		local session = cx.sessions:current()
		local slug, _, is_tp_session = snapshot.session_project(config, session and session.name)
		if is_tp_session then
			return slug, nil, slug ~= nil
		end
	end
	local active_slug = snapshot.active_project(config)
	if active_slug then
		return active_slug, nil, false
	end
	local focused = cx.session:pane("@focused")
	if focused and focused.block == block then
		return snapshot.project_slug(config, focused.cwd), nil, false
	end
	local fallback = config.quickProject
	if fallback then
		return snapshot.project_slug(config, fallback.dir), fallback.sessions, false
	end
end

local function set_quick_board_target(config, pane_id, slug)
	local root = snapshot.normalize_dir(config and config.root)
	local prev = snapshot.kv_get(snapshot.quick_board_target_key)
	local next_seq = (type(prev) == "table" and type(prev.seq) == "number" and prev.seq or 0) + 1
	local active_seq = snapshot.kv_get(snapshot.active_project_seq_key)
	snapshot.kv_set(snapshot.quick_board_target_key, {
		pane = pane_id,
		slug = slug,
		root = root,
		seq = next_seq,
		follow_seq = type(active_seq) == "number" and active_seq or 0,
	})
end

local function find_board_pane(cx, cwd)
	local focused = cx.session:pane("@focused")
	local first_board
	for _, pane in cx.session:panes() do
		if pane.block == block then
			if pane.cwd == cwd then
				return pane
			end
			if not first_board then
				first_board = pane
			end
		end
	end
	if focused and focused.block == block then
		return focused
	end
	return first_board
end

local function open_board(cx, config, slug, cwd)
	if cx:window_key() == quick_window then
		local existing = find_board_pane(cx, cwd)
		if existing then
			if slug then
				set_quick_board_target(config, existing.pane, slug)
			end
			sync_quick_board_panes(cx, true)
			cx.layout:focus(existing.pane)
			return
		end
		local active_seq = snapshot.kv_get(snapshot.active_project_seq_key)
		local args = { "--follow" }
		if type(active_seq) == "number" then
			table.insert(args, "--seq")
			table.insert(args, tostring(active_seq))
		end
		if not cx.layout:new_tab({ block = block, cwd = cwd, args = args }) then
			cx:toast("error", translate("error.open_board"), translate("error.missing_plugin"))
			return
		end
		sync_quick_board_panes(cx, false)
		return
	end
	for _, pane in cx.session:panes() do
		if pane.block == block and pane.cwd == cwd then
			cx.layout:focus(pane.pane)
			return
		end
	end
	if not cx.layout:new_tab({ block = block, cwd = cwd }) then
		cx:toast("error", translate("error.open_board"), translate("error.missing_plugin"))
	end
end

local function run_command(cx, argv, failure, done)
	local function complete(result, fresh_cx)
		if failure and result.status ~= 0 then
			local detail = result.timed_out and translate("error.tern_timeout") or result.stderr:gsub("%s+$", "")
			fresh_cx:toast("error", failure, detail)
		end
		if done then
			done(result, fresh_cx)
		end
	end
	local ok, err = pcall(tern.process.run, argv, { timeout_ms = 8000 }, complete)
	if not ok then
		complete({ stderr = tostring(err) }, cx)
	end
end

local function open_in_quick(cx, config, slug)
	local failure = translate("error.open_board")
	local function finished()
		opening_quick = false
	end
	run_command(cx, { config.tern, "quick" }, failure, function(result, fresh_cx)
		if result.status ~= 0 then
			finished()
			return
		end
		local deadline = tern.now() + 5000
		local function wait_for_window(context)
			run_command(context, { config.tern, "inspect", "--window", quick_window, "--json" }, nil, function(info, current_cx)
				local decoded, inventory = pcall(tern.json.decode, info.stdout or "")
				if decoded and type(inventory) == "table" then
					for _, client in inventory.clients or {} do
						if client.kind == "window" and client.window == quick_window then
							run_command(current_cx, { config.tern, "open", "--window", quick_window, "--tab", open_prefix .. slug }, failure, finished)
							return
						end
					end
				end
				if tern.now() < deadline then
					tern.timer(150, wait_for_window)
				else
					finished()
					current_cx:toast("error", failure, translate("error.quick_unready"))
				end
			end)
		end
		wait_for_window(fresh_cx)
	end)
end

tern.route.open(function(request, cx)
	if request.origin == "cli" and cx:window_key() == quick_window
		and request.path:sub(1, #open_prefix) == open_prefix then
		local config = read_config(cx)
		local slug = request.path:sub(#open_prefix + 1)
		local cwd = config and snapshot.project_dir(config, slug)
		if cwd then
			open_board(cx, config, slug, cwd)
		end
		return { handled = true }
	end
end)

local function focus_link_target(url)
	local pane_text, slug = string.match(url, "^tern://tp%-dashboard/focus/(%d+)%?project=([a-z0-9][a-z0-9-]*)$")
	if not pane_text then
		pane_text = string.match(url, "^tern://tp%-dashboard/focus/(%d+)$")
	end
	return pane_text and tonumber(pane_text) or nil, slug
end

tern.route.link(function(link, cx)
	local pane, link_slug = focus_link_target(link.url)
	if not pane then
		return nil
	end
	local source = cx.session:pane(link.pane or "@focused")
	if source and source.block == block then
		if cx:window_key() == quick_window then
			local config = read_config(cx)
			local slug = config and link_slug and snapshot.project_dir(config, link_slug) and link_slug
				or (config and snapshot.active_project(config))
				or (config and snapshot.project_slug(config, source.cwd))
			if slug then
				local window = snapshot.kv_get(snapshot.board_window_prefix .. slug) or ""
				run_command(cx, { "/bin/sh", "-c", [["$1" quick && exec "$@"]], "tp-dashboard",
					config.tern, "focus", string.format("%.0f", pane), "--window", window }, translate("error.focus_session"))
			end
		elseif cx.session:pane(pane) then
			cx.layout:focus(pane)
		else
			cx:toast("error", translate("state.gone"), translate("error.refresh_session"))
		end
	end
	return { handled = true }
end)

local function open_dashboard(cx)
	local config = read_config(cx)
	if not config then
		return
	end
	local slug, fallback_sessions, from_session = project_for_window(cx, config)
	local cwd = snapshot.project_dir(config, slug)
	if not cwd then
		cx:toast("error", translate("error.open_board"), translate("error.switch_to_project"))
		return
	end
	if cx:window_key() == quick_window then
		open_board(cx, config, slug, cwd)
		return
	end
	if opening_quick then
		return
	end
	local switched_session = false
	for _, name in fallback_sessions or {} do
		if cx.session:find_session(name) then
			cx.sessions:switch(name)
			switched_session = true
			break
		end
	end
	if from_session or switched_session then
		record_active_project(config, slug, cx:window_key(), true)
	elseif snapshot.kv_get(snapshot.board_window_prefix .. slug) == nil then
		snapshot.kv_set(snapshot.board_window_prefix .. slug, cx:window_key())
	end
	opening_quick = true
	open_in_quick(cx, config, slug)
end

local function register_commands()
	tern.command({
		id = "open",
		title = translate("manifest.blocks.board.title"),
		icon = "table",
		run = open_dashboard,
	})
	tern.command({
		id = "sidebar_width",
		title = translate("sidebar.title"),
		icon = "sidebar",
		run = set_sidebar_width,
	})
end

register_commands()
tern.on("locale", register_commands)
