local snapshot = require("./snapshot")
local block = "tp-dashboard.board"
local quick_window = "quick"
local open_path = tern.plugin.data .. "/open-board"
local color_priority = { red = 4, green = 3, purple = 2, blue = 1 }
local thread_tabs = {}
local opening_quick = false

local function thread_color(thread)
	local profile = (thread.profile or ""):match("^[^-]+")
	if thread.reviewedPr or profile == "reviewer" then
		return "green"
	end
	return profile == "research" and "purple" or "blue"
end

local function update_tabs(data, cx)
	local titles, colors = {}, {}
	for _, project in data.projects do
		local coordinator = project.coordinator and project.coordinator.block
		local coordinator_tab = coordinator and cx.session:tab_of(coordinator)
		if coordinator_tab then
			colors[coordinator_tab] = "red"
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
					local color = thread_color(thread)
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
	if cx:window_key() == quick_window then
		return
	end
	snapshot.load(function(data, _, fresh_cx)
		if data then
			update_tabs(data, fresh_cx)
		end
		tern.timer(snapshot.poll_ms, refresh_thread_tabs)
	end)
end

tern.chrome.tab_title(function(tab)
	return thread_tabs[tab.pane]
end)

tern.timer(0, refresh_thread_tabs)

local function read_config(cx)
	local ok, config = pcall(snapshot.config)
	if ok then
		return config
	end
	cx:toast("error", "无法读取 TP 看板配置", tostring(config))
end

local function open_board(cx, config)
	for _, pane in cx.session:panes() do
		if pane.block == block then
			cx.layout:focus(pane.pane)
			return
		end
	end
	local cwd = config.quickProject and config.quickProject.dir
	if not cx.layout:new_tab({ block = block, cwd = cwd }) then
		cx:toast("error", "无法打开 TP 项目看板", "当前 Tern 主机尚未加载 TP 看板插件。")
	end
end

local function toggle_quick_then(cx, argv, failure, done)
	local command = { "/bin/sh", "-c", [["$1" quick && exec "$@"]], "tp-dashboard", table.unpack(argv) }
	local ok, err = pcall(tern.process.run, command, { timeout_ms = 8000 }, function(result, fresh_cx)
		if result.status ~= 0 then
			local detail = result.timed_out and "Tern 响应超时。" or result.stderr:gsub("%s+$", "")
			fresh_cx:toast("error", failure, detail)
		end
		if done then
			done()
		end
	end)
	if not ok then
		cx:toast("error", failure, tostring(err))
		if done then
			done()
		end
	end
end

tern.route.open(function(request, cx)
	if request.origin == "cli" and request.path == open_path and cx:window_key() == quick_window then
		local config = read_config(cx)
		if config then
			open_board(cx, config)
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
			if config then
				local window = tern.kv.get("board_window") or ""
				toggle_quick_then(cx, { config.tern, "focus", string.format("%.0f", pane), "--window", window },
					"无法定位 TP 会话")
			end
		elseif cx.session:pane(pane) then
			cx.layout:focus(pane)
		else
			cx:toast("error", "会话已关闭", "刷新看板以获取当前会话状态。")
		end
	end
	return { handled = true }
end)

tern.command({
	id = "open",
	title = "TP 项目看板",
	icon = "table",
	run = function(cx)
		local config = read_config(cx)
		if not config then
			return
		end
		if not config.quickProject or cx:window_key() == quick_window then
			open_board(cx, config)
			return
		end
		if opening_quick then
			return
		end
		for _, name in config.quickProject.sessions do
			if cx.session:find_session(name) then
				cx.sessions:switch(name)
				break
			end
		end
		tern.kv.set("board_window", cx:window_key())
		opening_quick = true
		toggle_quick_then(cx, { config.tern, "open", "--window", quick_window, "--tab", open_path },
			"无法打开 TP 项目看板", function()
				opening_quick = false
			end)
	end,
})
