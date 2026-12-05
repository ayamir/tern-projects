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

local function refresh_thread_tabs(cx)
	apply_sidebar_width(read_sidebar_width())
	if cx:window_key() == quick_window then
		return
	end
	snapshot.load_all(function(data, _, fresh_cx)
		if data then
			update_tabs(data, fresh_cx)
		end
		tern.timer(snapshot.poll_ms, refresh_thread_tabs)
	end)
end

tern.chrome.tab_title(function(tab)
	return thread_tabs[tab.pane]
end)

apply_sidebar_width(read_sidebar_width())
tern.timer(0, refresh_thread_tabs)

local function read_config(cx)
	local ok, config = pcall(snapshot.config)
	if ok then
		return config
	end
	cx:toast("error", translate("error.read_config"), tostring(config))
end

local function project_for_window(cx, config)
	local session = cx.sessions:current()
	local slug, hash = (session and session.name or ""):match("^[tp]p%-([a-z0-9][a-z0-9-]*)%-([a-f0-9]+)$")
	if slug and #hash == 10 then
		local cwd = snapshot.project_dir(config, slug)
		if cwd and tern.sha256(cwd):sub(1, 10) == hash then
			return slug
		end
		return nil
	end
	local focused = cx.session:pane("@focused")
	if focused and focused.block == block then
		return snapshot.project_slug(config, focused.cwd)
	end
	local fallback = config.quickProject
	if fallback then
		return snapshot.project_slug(config, fallback.dir), fallback.sessions
	end
end

local function open_board(cx, cwd)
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
		local cwd = config and snapshot.project_dir(config, request.path:sub(#open_prefix + 1))
		if cwd then
			open_board(cx, cwd)
		end
		return { handled = true }
	end
end)

tern.route.link(function(link, cx)
	local pane = tonumber(string.match(link.url, "^tern://tp%-dashboard/focus/(%d+)$"))
	if not pane then
		return nil
	end
	local source = cx.session:pane(link.pane or "@focused")
	if source and source.block == block then
		if cx:window_key() == quick_window then
			local config = read_config(cx)
			local slug = config and snapshot.project_slug(config, source.cwd)
			if slug then
				local window = tern.kv.get("board_window:" .. slug) or ""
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
	local slug, fallback_sessions = project_for_window(cx, config)
	local cwd = snapshot.project_dir(config, slug)
	if not cwd then
		cx:toast("error", translate("error.open_board"), translate("error.switch_to_project"))
		return
	end
	if cx:window_key() == quick_window then
		open_board(cx, cwd)
		return
	end
	if opening_quick then
		return
	end
	for _, name in fallback_sessions or {} do
		if cx.session:find_session(name) then
			cx.sessions:switch(name)
			break
		end
	end
	tern.kv.set("board_window:" .. slug, cx:window_key())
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
