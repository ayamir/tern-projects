local ui = tern.ui
local snapshot = require("./snapshot")
local activity = {}
local filter_id = "main.page.activity-filter"

local labels = { report = "线程报告", conclusion = "协调者结论", question = "待决定", decision = "决定" }
local columns = {
	{ id = "thread", head = "线程", grow = 2, priority = 3 },
	{ id = "update", head = "最新结论", grow = 3, priority = 2 },
	{ id = "attention", head = "关注", priority = 3 },
	{ id = "time", head = "更新时间", priority = 1, align = "end" },
	{ id = "open", head = "", priority = 3, align = "end" },
}

local function time(stamp)
	return snapshot.time_utc8(stamp, true)
end

local function list(state, nodes)
	local query = string.lower(state.activity_query or ""):match("^%s*(.-)%s*$")
	local items = {}
	for _, card in state.data.activity do
		local text = card.latest and card.latest.text or ""
		local search = table.concat({ card.id, card.title, text, card.focus or "", card.question or "" }, " ")
		if string.find(string.lower(search), query, 1, true) then
			table.insert(items, { card = card, text = text })
		end
	end
	table.sort(items, function(first, second)
		if first.card.pinned ~= second.card.pinned then
			return first.card.pinned
		end
		local before, after = first.card.updated or "", second.card.updated or ""
		if before ~= after then
			return before > after
		end
		return first.card.id < second.card.id
	end)
	local rows = {}
	for _, item in items do
		local card = item.card
		local attention = card.question and { badge = { text = "待决定", tone = "warning", title = card.question } }
			or card.pinned and ui.span("已置顶", "accent") or ""
		table.insert(rows, { id = card.id, cells = {
			{ text = { ui.span(card.id .. "  ", card.pinned and "accent" or "num muted"), ui.span(card.title) }, title = card.title },
			{ text = item.text ~= "" and item.text or card.focus or "—", title = item.text },
			attention,
			ui.span(time(card.updated), "muted"),
			{ button = { text = "历史", act = "activity:" .. card.id, variant = "quiet" } },
		} })
	end
	table.insert(nodes, ui.node("input", {
		key = "activity-filter", text = state.activity_query or "", clear = true,
		placeholder = "搜索线程、最新结论或关注的问题",
		actions = { outside = "activity-blur" },
	}))
	table.insert(nodes, ui.table(columns, rows, { empty = query == "" and "收到的线程报告会出现在这里" or "没有匹配的项目动态" }))
end

local function detail(selection, nodes)
	local card = selection.card
	local actions = { ui.button("返回动态", { key = "back", variant = "quiet", actions = { click = "activity-back" } }) }
	if card then
		table.insert(actions, ui.button(card.pinned and "取消置顶" or "置顶", {
			key = "pin", variant = "quiet", busy = selection.loading,
			actions = { click = card.pinned and "activity-unpin" or "activity-pin" },
		}))
	end
	table.insert(nodes, ui.row(actions))
	if selection.error then
		table.insert(nodes, ui.text({ ui.span(selection.error, "error") }))
	end
	if not card then
		if selection.loading then
			table.insert(nodes, ui.progress(nil, "读取线程历史…"))
		end
		return
	end
	local heading = { ui.span(card.id .. "  " .. card.title, "title") }
	if card.status == "resolved" then
		table.insert(heading, ui.span("   已结案", "muted"))
	end
	table.insert(nodes, ui.text(heading))
	if card.focus then
		table.insert(nodes, ui.text({ ui.span("关注  ", "accent strong"), ui.span(card.focus) }))
	end
	if card.question then
		table.insert(nodes, ui.text({ ui.span("待决定  ", "warning strong"), ui.span(card.question) }))
	end
	if #card.entries == 0 then
		table.insert(nodes, ui.text({ ui.span("还没有历史记录", "muted") }))
	end
	for _, entry in card.entries do
		local header = { ui.span(labels[entry.kind] or entry.kind, "strong"), ui.span("   " .. time(entry.at), "muted") }
		if entry.source then
			table.insert(header, "   ")
			table.insert(header, ui.link("原始报告", ui.path(entry.source).href))
		end
		table.insert(nodes, ui.node("col", { key = "entry-" .. entry.id, gap = "sm" }, {
			ui.rule(), ui.text(header), ui.text(entry.text),
		}))
	end
end

function activity.view(state, nodes)
	if state.activity_selection then
		detail(state.activity_selection, nodes)
	else
		list(state, nodes)
	end
end

function activity.load(state, live, action, on_change)
	local selection = state.activity_selection
	if not selection or selection.loading then
		return
	end
	selection.loading = true
	snapshot.activity(state.cwd, action or "show", selection.id, function(card, err)
		if not live(state) or state.activity_selection ~= selection then
			return
		end
		selection.loading = false
		if card and type(card.entries) == "table" then
			selection.card = card
			selection.error = nil
			if on_change then
				on_change(state)
			end
		else
			selection.error = err and err ~= "" and err or "读取项目动态失败。"
		end
		state.cx:render()
	end)
end

function activity.key(state, key, cx)
	if not state.activity_filter_focused then
		return false
	end
	local query = state.activity_query or ""
	if key.name == "enter" or key.name == "escape" then
		state.activity_filter_focused = false
		cx:frame({ { "focus", "" } })
	elseif key.name == "backspace" then
		state.activity_query = query:sub(1, (utf8.offset(query, -1) or 1) - 1)
	elseif key.text and not (key.meta or key.alt or key.ctrl) then
		state.activity_query = query .. key.text:gsub("[%c]", " ")
	else
		return false
	end
	return true
end

function activity.event(state, ev, cx, live, refresh)
	if ev.ev == "focus" and ev.id == filter_id then
		state.activity_filter_focused = true
		cx:frame({ { "focus", ev.id } })
		return
	end
	if ev.ev ~= "action" then
		return
	end
	local id = string.match(ev.act or "", "^activity:(t%-%d+)$")
	if id then
		state.activity_selection = { id = id }
		activity.load(state, live)
	elseif ev.act == "activity-back" then
		state.activity_selection = nil
	elseif ev.act == "activity-pin" or ev.act == "activity-unpin" then
		activity.load(state, live, ev.act:sub(10), refresh)
	elseif ev.act == "clear" and ev.id == filter_id then
		state.activity_query = ""
	elseif ev.act == "activity-blur" and state.activity_filter_focused then
		state.activity_filter_focused = false
		cx:frame({ { "focus", "" } })
	end
end

return activity
