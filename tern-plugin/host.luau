local ui = tern.ui
local snapshot = require("./snapshot")
local title = "TP 项目看板"
local board_runs = {}

local groups = {
	{ id = "waiting-on-you", label = "待处理", tone = "warning" },
	{ id = "ready-for-review", label = "待复审", tone = "accent" },
	{ id = "landing", label = "待合并", tone = "success" },
	{ id = "working", label = "进行中", tone = "info" },
	{ id = "idle", label = "空闲", tone = "muted" },
}
local group_order = {}
for index, group in groups do
	group_order[group.id] = index
end

local states = {
	active = "活跃", paused = "暂停", starting = "启动中", working = "运行中", idle = "空闲",
	blocked = "等待输入", exited = "已退出", gone = "会话已关闭", unstarted = "未启动",
	unknown = "状态未知", uncertain = "启动待确认", error = "出错",
}
local function live(state)
	if board_runs[state.cx.pane] ~= state then
		return false
	end
	for _, pane in tern.pane.list() do
		if pane.pane == state.cx.pane then
			return true
		end
	end
	board_runs[state.cx.pane] = nil
	return false
end

local function refresh(state)
	if state.loading then
		return
	end
	if state.timer then
		state.timer:cancel()
		state.timer = nil
	end
	state.loading = true
	snapshot.load(function(data, err)
		if not live(state) then
			return
		end
		state.loading = false
		if data then
			state.data = data
			state.error = nil
			state.updated = os.date("%H:%M:%S")
		else
			state.error = err and err ~= "" and err or "TP 返回了无效的看板数据。"
		end
		state.cx:render()
		state.timer = tern.timer(snapshot.poll_ms, function()
			state.timer = nil
			if live(state) then
				refresh(state)
			end
		end)
	end)
end

local function section(heading, count)
	return ui.text({ ui.span(heading, "strong"), ui.span("  " .. count, "num muted") })
end

local function session_cell(label, block)
	if block then
		return { button = { text = label, act = string.format("focus:%.0f", block), variant = "quiet" } }
	end
	return ""
end

local function status_cell(label, tone)
	return { badge = { text = label, tone = tone } }
end

local function pr_links(thread)
	local links = {}
	for _, kind in { "pr", "reviewedPr" } do
		local pr = thread[kind]
		if pr then
			if #links > 0 then
				table.insert(links, "  ")
			end
			local prefix = kind == "reviewedPr" and "复审 " or ""
			table.insert(links, ui.link(prefix .. snapshot.pr_label(pr), pr.url))
		end
	end
	return #links > 0 and links or ui.span("—", "muted")
end

local function thread_progress(thread)
	local detail = thread.error or (thread.progress and thread.progress.activity)
	local percent = thread.progress and thread.progress.percent
	if thread.error then
		return { text = ui.span(detail, "error"), title = detail }
	end
	if type(percent) == "number" then
		return {
			text = { ui.span(tostring(percent) .. "%", "num"), ui.span("  " .. (detail or ""), "muted") },
			title = detail,
		}
	end
	return ui.span(states[thread.state] or thread.state, "muted")
end

local project_columns = {
	{ id = "project", head = "项目", grow = 2, priority = 3 },
	{ id = "state", head = "状态", priority = 2 },
	{ id = "coordinator", head = "协调者", grow = 1, priority = 2 },
	{ id = "threads", head = "线程", align = "end", mono = true },
	{ id = "inbox", head = "Inbox", align = "end", mono = true },
	{ id = "session", head = "", align = "end", priority = 3 },
}
local thread_columns = {
	{ id = "project", head = "项目", priority = 1 },
	{ id = "thread", head = "线程", grow = 2, priority = 3 },
	{ id = "group", head = "状态", priority = 3 },
	{ id = "progress", head = "进度", grow = 1, priority = 1 },
	{ id = "pr", head = "PR", priority = 2 },
	{ id = "session", head = "", align = "end", priority = 3 },
}
local inbox_columns = {
	{ id = "project", head = "项目", priority = 2 },
	{ id = "summary", head = "消息", grow = 1, priority = 3 },
}

local function board_view(data, nodes)
	local projects, threads, inbox, warnings, totals = {}, {}, {}, {}, {}
	for _, project in data.projects do
		local coordinator = project.coordinator
		table.insert(projects, { id = project.slug, cells = {
			{ text = project.name, title = project.slug },
			project.error and status_cell("读取失败", "error")
				or status_cell(states[project.status] or "状态未知", project.status == "active" and "success" or "muted"),
			coordinator and (states[coordinator.state] or coordinator.state) .. " · " .. coordinator.profile or "—",
			project.error and "—" or tostring(#project.threads), project.error and "—" or tostring(#project.inbox),
			session_cell("协调者", coordinator and coordinator.block),
		} })
		local warning = project.error or project.warning
		if warning then
			table.insert(warnings, ui.text({ ui.span(project.name .. " · " .. warning, "warning") }))
		end
		for _, thread in project.threads do
			local key = project.slug .. ":" .. thread.id
			local rank = group_order[thread.group] or #groups
			local group = groups[rank]
			totals[rank] = (totals[rank] or 0) + 1
			table.insert(threads, { id = key, rank = rank, cells = {
				{ text = project.name, title = project.slug },
				{ text = { ui.span(thread.id .. "  ", "num muted"), ui.span(thread.title) }, title = thread.title },
				status_cell(group.label, group.tone),
				thread_progress(thread), pr_links(thread),
				session_cell("会话", thread.block),
			} })
		end
		for _, item in project.inbox do
			table.insert(inbox, {
				id = project.slug .. ":" .. item.id,
				stamp = item.id,
				cells = { project.name, { text = item.summary, title = item.summary } },
			})
		end
	end

	local stats = {}
	for index = 1, 4 do
		local group = groups[index]
		local count = totals[index] or 0
		table.insert(stats, { label = group.label, value = tostring(count), tone = count > 0 and group.tone or "muted" })
	end
	table.insert(nodes, ui.stats(stats))
	for _, warning in warnings do
		table.insert(nodes, warning)
	end
	table.sort(threads, function(first, second)
		return first.rank == second.rank and first.id < second.id or first.rank < second.rank
	end)
	table.sort(inbox, function(first, second)
		return first.stamp == second.stamp and first.id < second.id or first.stamp > second.stamp
	end)
	table.insert(nodes, section("项目", #projects))
	table.insert(nodes, ui.table(project_columns, projects, { empty = "没有托管项目" }))
	table.insert(nodes, section("未结案线程", #threads))
	table.insert(nodes, ui.table(thread_columns, threads, { empty = "没有未结案线程" }))
	table.insert(nodes, section("Inbox", #inbox))
	table.insert(nodes, ui.table(inbox_columns, inbox, { empty = "没有待处理消息" }))
end

tern.block.define("board", {
	font = "sans",
	title = function()
		return title
	end,
	init = function(cx)
		local previous = board_runs[cx.pane]
		if previous and previous.timer then
			previous.timer:cancel()
		end
		local state = { cx = cx, loading = false }
		board_runs[cx.pane] = state
		refresh(state)
		return state
	end,
	view = function(state)
		local heading = { ui.span(title, "title") }
		if state.updated then
			table.insert(heading, ui.span("   " .. state.updated .. " 更新", "muted"))
		end
		local nodes = {
			ui.node("row", { key = "head", align = "center", justify = "between" }, {
				ui.text(heading),
				ui.button("刷新", { key = "refresh", icon = "repeat", keys = { "r" }, busy = state.loading, actions = { click = "refresh" } }),
			}),
		}
		if state.error then
			table.insert(nodes, ui.text({ ui.span("刷新失败 · " .. state.error, "error") }))
		end
		if state.data then
			board_view(state.data, nodes)
		elseif state.loading then
			table.insert(nodes, ui.progress(nil, "读取 TP 项目…"))
		end
		return { main = ui.col({ ui.node("col", { key = "page", gap = "md", max = { w = "150ch" } }, nodes) }) }
	end,
	key = function(state, key)
		if key.name == "r" and not (key.meta or key.alt or key.ctrl) then
			refresh(state)
			return true
		end
		return false
	end,
	event = function(state, ev, cx)
		if ev.ev ~= "action" then
			return
		end
		if ev.act == "refresh" then
			refresh(state)
			return
		end
		local block = string.match(ev.act or "", "^focus:(%d+)$")
		if block then
			cx:open("tern://tp-dashboard/focus/" .. block)
		end
	end,
})
