local ui = tern.ui
local translate = tern.i18n.t
local snapshot = require("./snapshot")
local activity = require("./activity")
local quota = require("./quota")
local repositories = require("./repositories")
local board_runs = {}
local pages = { "overview", "activity", "repositories", "quota" }

local groups = {
	{ id = "waiting-on-you", tone = "warning" },
	{ id = "ready-for-review", tone = "accent" },
	{ id = "landing", tone = "success" },
	{ id = "working", tone = "info" },
	{ id = "idle", tone = "muted" },
	{ id = "deferred", tone = "muted" },
}
local group_order = {}
for index, group in groups do
	group_order[group.id] = index
end

local function state_label(state)
	return translate("state." .. state, { default = state })
end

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
	if state.page == "quota" then
		quota.load(state, live)
	end
	if state.loading then
		return
	end
	if state.timer then
		state.timer:cancel()
		state.timer = nil
	end
	state.loading = true
	local repos = state.data and state.data.repos
	snapshot.load_project(state.cwd, function(data, err, updated)
		if not live(state) then
			return
		end
		state.loading = false
		if data then
			if state.data and state.data.repos ~= repos then
				data.repos = state.data.repos
			end
			state.data = data
			state.error = nil
			state.updated = updated
			if state.page == "activity" then
				activity.load(state, live)
			end
		else
			state.error = err and err ~= "" and err or translate("error.invalid_board")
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

local function refresh_page(state)
	if state.page == "quota" then
		quota.load(state, live, true)
	else
		refresh(state)
	end
end

local function section(heading, count)
	return ui.text({ ui.span(heading, "strong"), ui.span("  " .. count, "num muted") })
end

local function focus_action(block)
	return string.format("focus:%.0f", block)
end

local function session_cell(label, block)
	if block then
		return { button = { text = label, act = focus_action(block), variant = "quiet" } }
	end
	return ""
end

local function thread_cell(thread, block)
	if block then
		return session_cell(thread.id .. "  " .. thread.title, block)
	end
	return {
		text = { ui.span(thread.id .. "  ", thread.pinned and "accent" or "num muted"), ui.span(thread.title) },
		title = thread.title,
	}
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
			local label = snapshot.pr_label(pr)
			table.insert(links, ui.link(kind == "reviewedPr" and translate("pr.reviewed", { label = label }) or label, pr.url))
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
	if thread.state == "deferred" and thread.research then
		local commit = thread.research.lastChecked
		return {
			text = { ui.span(translate("board.last_checked") .. "  ", "muted"), ui.span(string.sub(commit, 1, 10), "num") },
			title = commit,
		}
	end
	if type(percent) == "number" then
		return {
			text = { ui.span(tostring(percent) .. "%", "num"), ui.span("  " .. (detail or ""), "muted") },
			title = detail,
		}
	end
	return ui.span(state_label(thread.state), "muted")
end

local function board_view(project, nodes)
	local coordinator = project.coordinator
	local coordinator_badge = snapshot.role_badge("coordinator")
	coordinator_badge.key = "coordinator"
	local coordinator_widget = "badge"
	if coordinator.block then
		coordinator_widget = "button"
		coordinator_badge.variant = "quiet"
		coordinator_badge.size = "sm"
		coordinator_badge.actions = { click = focus_action(coordinator.block) }
	end
	local project_status = translate("state." .. project.status, { default = translate("state.unknown") })
	table.insert(nodes, ui.row({
		ui.badge(project_status, project.status == "active" and "success" or "muted"),
		ui.node(coordinator_widget, coordinator_badge),
		ui.text({ ui.span(state_label(coordinator.state) .. " · " .. coordinator.profile, "muted") }),
	}))
	if project.warning then
		table.insert(nodes, ui.text({ ui.span(project.warning, "warning") }))
	end

	local threads, inbox, totals = {}, {}, {}
	for _, thread in project.threads do
		local rank = group_order[thread.group] or #groups
		local group = groups[rank]
		totals[rank] = (totals[rank] or 0) + 1
		table.insert(threads, { id = thread.id, rank = rank, cells = {
			thread_cell(thread, thread.block),
			{ badge = snapshot.role_badge(thread.role) },
			status_cell(translate("group." .. group.id), group.tone),
			thread_progress(thread), pr_links(thread),
			thread.block and session_cell(translate("board.session"), thread.block)
				or thread.research and { ui.link("GitHub", thread.research.github) } or "",
		} })
	end
	for _, item in project.inbox do
		table.insert(inbox, { id = item.id, cells = { { text = item.summary, title = item.summary } } })
	end

	local stats = {}
	for index = 1, 4 do
		local group = groups[index]
		local count = totals[index] or 0
		table.insert(stats, {
			label = translate("group." .. group.id), value = tostring(count), tone = count > 0 and group.tone or "muted",
		})
	end
	table.insert(nodes, ui.stats(stats))
	table.sort(threads, function(first, second)
		return first.rank == second.rank and first.id < second.id or first.rank < second.rank
	end)
	table.sort(inbox, function(first, second)
		return first.id > second.id
	end)
	table.insert(nodes, section(translate("board.threads"), #threads))
	local thread_table = ui.table({
		{ id = "thread", head = translate("column.thread"), grow = 2, priority = 3 },
		{ id = "role", head = translate("column.role"), priority = 3 },
		{ id = "group", head = translate("column.status"), priority = 3 },
		{ id = "progress", head = translate("column.progress"), grow = 1, priority = 1 },
		{ id = "pr", head = "PR", priority = 2 },
		{ id = "session", head = "", align = "end", priority = 3 },
	}, threads, { empty = translate("board.empty_threads") })
	thread_table.p.role = "tp.thread.table"
	table.insert(nodes, thread_table)
	table.insert(nodes, section(translate("board.inbox"), #inbox))
	table.insert(nodes, ui.table({
		{ id = "summary", head = translate("column.message"), grow = 1, priority = 3 },
	}, inbox, { empty = translate("board.empty_inbox") }))
end

tern.block.define("board", {
	font = "sans",
	title = function()
		return translate("manifest.blocks.board.title")
	end,
	init = function(cx, _, saved)
		local previous = board_runs[cx.pane]
		if previous and previous.timer then
			previous.timer:cancel()
		end
		local page = saved and table.find(pages, saved.page) and saved.page
			or (saved and saved.activity == true and "activity" or "overview")
		local state = { cx = cx, cwd = cx.cwd, loading = false, page = page }
		board_runs[cx.pane] = state
		refresh(state)
		return state
	end,
	view = function(state)
		local heading = { ui.span(translate("manifest.blocks.board.title"), "title") }
		local on_quota = state.page == "quota"
		local stamp, loading = state.updated, state.loading
		if on_quota then
			stamp = state.quota_data and state.quota_data.updated
			loading = state.quota_loading
		end
		local updated = snapshot.local_time(stamp)
		if updated ~= "" then
			table.insert(heading, ui.span("   " .. translate("board.updated", { time = updated }), "muted"))
		end
		local nodes = {
			ui.node("row", { key = "head", align = "center", justify = "between" }, {
				ui.text(heading),
				ui.button(translate("board.refresh"), {
					key = "refresh", icon = "repeat", keys = { "r" }, busy = loading, actions = { click = "refresh" },
				}),
			}),
		}
		local tabs = {}
		for _, page in pages do
			table.insert(tabs, ui.button(translate("board." .. page), { key = page, on = state.page == page, actions = { click = page } }))
		end
		table.insert(nodes, ui.row(tabs))
		if on_quota then
			quota.view(state, nodes)
		elseif state.data then
			if state.error then
				table.insert(nodes, ui.text({ ui.span(translate("board.refresh_failed", { detail = state.error }), "error") }))
			end
			if state.page == "activity" then
				activity.view(state, nodes, thread_cell)
			elseif state.page == "repositories" then
				repositories.view(state, nodes)
			else
				board_view(state.data, nodes)
			end
		elseif state.loading then
			table.insert(nodes, ui.progress(nil, translate("board.loading")))
		elseif state.error then
			table.insert(nodes, ui.text({ ui.span(translate("board.refresh_failed", { detail = state.error }), "error") }))
		end
		return { main = ui.col({ ui.node("col", { key = "page", gap = "md", max = { w = "150ch" } }, nodes) }) }
	end,
	save = function(state)
		return { page = state.page }
	end,
	key = function(state, key, cx)
		if state.page == "activity" and activity.key(state, key, cx) then
			return true
		end
		if state.page == "repositories" and repositories.key(state, key, cx, live) then
			return true
		end
		if key.name == "r" and not (key.meta or key.alt or key.ctrl) then
			refresh_page(state)
			return true
		end
		return false
	end,
	event = function(state, ev, cx)
		if state.page == "activity" then
			activity.event(state, ev, cx, live, refresh)
		elseif state.page == "repositories" and state.data and repositories.event(state, ev, cx, live) then
			return
		end
		if ev.ev ~= "action" then
			return
		end
		if ev.act == "refresh" then
			refresh_page(state)
			return
		end
		if table.find(pages, ev.act) then
			repositories.blur(state, cx)
			state.page = ev.act
			state.activity_filter_focused = false
			if state.page == "quota" then
				quota.load(state, live)
			end
			return
		end
		local block = string.match(ev.act or "", "^focus:(%d+)$")
		if block then
			cx:open("tern://tp-dashboard/focus/" .. block)
		end
	end,
})
