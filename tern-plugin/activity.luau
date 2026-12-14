local ui = tern.ui
local translate = tern.i18n.t
local snapshot = require("./snapshot")
local activity = {}
local filter_id = "main.page.activity-filter"
local page_size = 10

local function list(state, nodes, thread_cell)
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
	local pages = math.max(1, math.ceil(#items / page_size))
	local page = math.clamp(state.activity_page or 1, 1, pages)
	state.activity_page = page
	local offset = (page - 1) * page_size
	local blocks = {}
	for _, thread in state.data.threads do
		blocks[thread.id] = snapshot.focus_block(state.data, thread)
	end
	local rows = {}
	for index = offset + 1, math.min(offset + page_size, #items) do
		local item = items[index]
		local card = item.card
		local attention = card.question and { badge = { text = translate("activity.kind.question"), tone = "warning", title = card.question } }
			or card.pinned and ui.span(translate("activity.pinned"), "accent") or ""
		table.insert(rows, { id = card.id, cells = {
			thread_cell(card, blocks[card.id]),
			{ badge = snapshot.role_badge(card.role) },
			{ text = item.text ~= "" and item.text or card.focus or "—", title = item.text },
			attention,
			ui.span(snapshot.local_time(card.updated, { date = true, offset = false }), "muted"),
			{ button = { text = translate("activity.history"), act = "activity:" .. card.id, variant = "quiet" } },
		} })
	end
	table.insert(nodes, ui.node("input", {
		key = "activity-filter", text = state.activity_query or "", clear = true,
		placeholder = translate("activity.search"),
		actions = { outside = "activity-blur" },
	}))
	if pages > 1 then
		table.insert(nodes, ui.node("row", { key = "activity-pagination", gap = "sm", justify = "end", wrap = true }, {
			ui.button(translate("activity.previous_page"), {
				key = "previous", variant = "quiet", disabled = page == 1, actions = { click = "activity-prev-page" },
			}),
			ui.text({ ui.span(translate("activity.page", { page = tostring(page), pages = tostring(pages) }), "muted") }),
			ui.button(translate("activity.next_page"), {
				key = "next", variant = "quiet", disabled = page == pages, actions = { click = "activity-next-page" },
			}),
		}))
	end
	local thread_table = ui.table({
		{ id = "thread", head = translate("column.thread"), grow = 2, priority = 3 },
		{ id = "role", head = translate("column.role"), priority = 3 },
		{ id = "update", head = translate("column.conclusion"), grow = 3, priority = 2 },
		{ id = "attention", head = translate("activity.focus"), priority = 3 },
		{ id = "time", head = translate("column.updated"), priority = 1, align = "end" },
		{ id = "open", head = "", priority = 3, align = "end" },
	}, rows, { empty = translate(query == "" and "activity.empty" or "activity.no_matches") })
	thread_table.p.role = "tp.thread.table"
	table.insert(nodes, thread_table)
end

local function detail(selection, nodes)
	local card = selection.card
	local actions = { ui.button(translate("activity.back"), { key = "back", variant = "quiet", actions = { click = "activity-back" } }) }
	if card then
		table.insert(actions, ui.button(translate(card.pinned and "activity.unpin" or "activity.pin"), {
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
			table.insert(nodes, ui.progress(nil, translate("activity.loading")))
		end
		return
	end
	local heading = { ui.span(card.id .. "  " .. card.title, "title") }
	if card.status == "resolved" then
		table.insert(heading, ui.span("   " .. translate("activity.resolved"), "muted"))
	elseif card.status == "deferred" then
		table.insert(heading, ui.span("   " .. translate("group.deferred"), "muted"))
	end
	table.insert(nodes, ui.node("row", { align = "center", wrap = true }, {
		ui.text(heading),
		ui.node("badge", snapshot.role_badge(card.role)),
	}))
	if card.focus then
		table.insert(nodes, ui.text({ ui.span(translate("activity.focus") .. "  ", "accent strong"), ui.span(card.focus) }))
	end
	if card.question then
		table.insert(nodes, ui.text({ ui.span(translate("activity.kind.question") .. "  ", "warning strong"), ui.span(card.question) }))
	end
	if #card.entries == 0 then
		table.insert(nodes, ui.text({ ui.span(translate("activity.empty_history"), "muted") }))
	end
	for _, entry in card.entries do
		local label = translate("activity.kind." .. entry.kind, { default = entry.kind })
		local header = { ui.span(label, "strong"), ui.span("   " .. snapshot.local_time(entry.at, { date = true }), "muted") }
		if entry.commit then
			table.insert(header, ui.span("   " .. string.sub(entry.commit, 1, 10), "num muted"))
		end
		if entry.source then
			table.insert(header, "   ")
			table.insert(header, ui.link(translate("activity.source"), ui.path(entry.source).href))
		end
		table.insert(nodes, ui.node("col", { key = "entry-" .. entry.id, gap = "sm" }, {
			ui.rule(), ui.text(header), ui.text(entry.text),
		}))
	end
end

function activity.view(state, nodes, thread_cell)
	if state.activity_selection then
		detail(state.activity_selection, nodes)
	else
		list(state, nodes, thread_cell)
	end
end

function activity.load(state, live, action, on_change)
	local selection = state.activity_selection
	if not selection or selection.loading then
		return
	end
	selection.loading = true
	local version = state.project_version
	local cwd = state.cwd
	snapshot.activity(cwd, action or "show", selection.id, function(card, err)
		if not live(state) or state.activity_selection ~= selection or state.project_version ~= version or state.cwd ~= cwd then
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
			selection.error = err and err ~= "" and err or translate("error.load_activity")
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
	if (state.activity_query or "") ~= query then
		state.activity_page = 1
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
	elseif ev.act == "activity-prev-page" or ev.act == "activity-next-page" then
		state.activity_page = (state.activity_page or 1) + (ev.act == "activity-next-page" and 1 or -1)
	elseif ev.act == "clear" and ev.id == filter_id then
		state.activity_query = ""
		state.activity_page = 1
	elseif ev.act == "activity-blur" and state.activity_filter_focused then
		state.activity_filter_focused = false
		cx:frame({ { "focus", "" } })
	end
end

return activity
