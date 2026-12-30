local ui = tern.ui
local t = tern.i18n.t
local snapshot = require("./snapshot")
local activity = require("./activity")
local gates = require("./gates")
local tracks = {}
local groups = { "waiting", "active", "shelved", "done" }
local filters = {
	{ id = "all" },
	{ id = "waiting", waiting = true },
	{ id = "active", active = true },
	{ id = "rest", shelved = true, done = true },
}
local tones = {
	done = "success", run = "info", review = "accent", queued = "accent", wait = "warning", stray = "error",
	hold = "muted", blocked = "muted", ready = "muted", idle = "muted",
}
-- Batches worth naming on the folded line; the others only wait.
local current = { run = true, review = true, queued = true, wait = true, ready = true, stray = true }

local function count_states(rows)
	local counts = {}
	for _, row in rows do counts[row.state] = (counts[row.state] or 0) + 1 end
	return counts
end

function tracks.tab_label(project)
	local waiting = count_states(project and project.tracks or {}).waiting
	return t("board.tracks") .. (waiting and " " .. waiting or "")
end

local function waited(stamp)
	local since = snapshot.utc_seconds(stamp)
	if not since then return "" end
	local minutes = math.max(0, os.time() - since) // 60
	if minutes >= 1440 then return t("tracks.waited_days", { count = minutes // 1440 }) end
	if minutes >= 60 then return t("tracks.waited_hours", { count = minutes // 60 }) end
	return t("tracks.waited_minutes", { count = minutes })
end

local function status(batch)
	local label = batch.label
	if batch.stages and #batch.stages > 0 then
		local stage = batch.stageIndex and batch.stages[batch.stageIndex]
		local progress = t("tracks.stage_progress", { index = batch.stageIndex or #batch.stages, total = #batch.stages })
		label = progress .. " · " .. (stage and stage.id .. " " .. t("tracks.stage_status." .. stage.status) or t("tracks.stage_status.done"))
	end
	return label .. (batch.percent and string.format(" %.0f%%", batch.percent) or "")
end

-- An open thread shown in Tern has a tab to go to; any other one has its history.
local function thread_action(project, id)
	for _, thread in project.threads do
		local block = thread.id == id and snapshot.focus_block(project, thread)
		if block then return string.format("focus:%s:%.0f", project.slug, block) end
	end
	return "activity:" .. id
end

local function button(label, act, variant)
	return ui.button(label, { key = act, size = "sm", variant = variant, actions = { click = act } })
end

local function links(project, track, row)
	if track.prototype then table.insert(row, button(t("tracks.prototype"), "track-prototype:" .. track.id, "quiet")) end
	if track.report then table.insert(row, button(t("tracks.report"), "track-report:" .. track.id, "quiet")) end
	if track.source then
		table.insert(row, button(t("tracks.source", { id = track.source }), thread_action(project, track.source), "quiet"))
	end
	return ui.node("row", { key = "links", gap = "sm", wrap = true }, row)
end

local function meter(track)
	local total = #track.batches
	local counts, parts = count_states(track.batches), {}
	for _, state in { "done", "review", "queued", "run", "wait", "stray" } do
		if counts[state] then table.insert(parts, { value = counts[state] / total, token = tones[state] }) end
	end
	return ui.node("meter", { style = "blocks", steps = math.min(total, 20), parts = parts, label = track.done .. "/" .. total })
end

local function summary(track)
	if track.shelved then
		return ui.text({ ui.span(t("tracks.revisit") .. "  ", "muted"), ui.span(track.shelved.revisit) })
	end
	if track.state == "done" then
		local at = snapshot.local_time(track.updated, { compact = true, offset = false })
		return ui.text({ ui.span(t("tracks.all_done"), "success"), ui.span(at ~= "" and " · " .. at or "", "muted") })
	end
	local named, waiting = {}, nil
	for _, batch in track.batches do
		if current[batch.state] or (batch.stageIndex and batch.state ~= "done") then table.insert(named, batch)
		elseif batch.state ~= "done" then waiting = waiting or batch end
	end
	local spans = {}
	for index, batch in named do
		if index > 1 then table.insert(spans, ui.span(" · ", "muted")) end
		table.insert(spans, ui.span(batch.id .. (#named == 1 and " " .. batch.title or "") .. "  ", "muted"))
		table.insert(spans, ui.span(status(batch), tones[batch.state]))
	end
	if #named == 0 then
		local reason = waiting and " · " .. waiting.id .. "  " .. (waiting.note or waiting.label) or ""
		table.insert(spans, ui.span(t(#track.batches == 0 and "tracks.no_batches" or "tracks.none_running") .. reason, "muted"))
	end
	return ui.text(spans)
end

local function progress(track)
	return ui.node("row", { key = "progress", align = "center", gap = "md", wrap = true },
		#track.batches > 0 and { meter(track), summary(track) } or { summary(track) })
end

local function batch_table(project, track)
	local rows = {}
	for _, batch in track.batches do
		local pr = batch.pr
		local note = batch.note or batch.activity or ""
		table.insert(rows, { id = batch.id, cells = {
			{ text = { ui.span(batch.id .. "  ", "num muted"), ui.span(batch.title) }, title = batch.title },
			{ badge = { text = status(batch), tone = tones[batch.state] } },
			batch.thread and { button = { text = batch.thread, act = thread_action(project, batch.thread), variant = "quiet" } } or "",
			pr and { text = { ui.link(string.format("#%.0f", pr.number), pr.url), ui.span(pr.sha and "  " .. pr.sha or "", "num muted") } } or "",
			{ text = ui.span(note, "muted"), title = note },
		} })
	end
	return ui.table({
		{ id = "batch", head = t("tracks.batch"), grow = 2, priority = 3 },
		{ id = "state", head = t("column.status"), priority = 3 },
		{ id = "thread", head = t("column.thread"), priority = 3 },
		{ id = "pr", head = "PR", priority = 2 },
		{ id = "note", head = t("tracks.note"), grow = 1, priority = 0 },
	}, rows)
end

local function details(project, track)
	local nodes = {}
	local function line(label, value)
		if value then table.insert(nodes, ui.text({ ui.span(t(label) .. "  ", "strong"), ui.span(value, "muted") })) end
	end
	line("tracks.goal", track.goal)
	line("tracks.reason", track.shelved and track.shelved.reason)
	line("tracks.decision", track.decision and track.decision.text)
	if #track.batches > 0 then table.insert(nodes, batch_table(project, track)) end
	return nodes
end

-- Tern folds the section at once and reports it; `parent` is the node path the head is named by.
local function fold(state, track, parent, head, body)
	table.insert(body, 1, ui.node("col", { key = "head", gap = "xs" }, head))
	return ui.node("section", {
		key = track.id, head = parent .. "." .. track.id .. ".head", collapsible = true, collapsed = not state.tracks_expanded[track.id],
	}, body)
end

local function waiting_card(state, track)
	local project = state.data
	local nodes = { ui.node("row", { key = "title", align = "center", gap = "sm", wrap = true }, {
		ui.badge(t("tracks.state.waiting"), "warning"),
		ui.text({ ui.span(track.title, "strong"), ui.span("   " .. waited(track.waitingSince), "muted") }),
	}) }
	local gate, question, thread
	for _, ask in track.asks do
		if ask.gate then gate = gate or ask.gate else question = true end
		table.insert(nodes, ui.text(ask.text))
	end
	for _, batch in track.batches do
		if batch.state == "wait" and batch.gate then
			gate = gate or batch.gate.id
			table.insert(nodes, ui.text(batch.gate.title))
		elseif batch.state == "wait" then
			thread = thread or batch.thread
			table.insert(nodes, ui.text({ ui.span(batch.id .. " " .. batch.title .. "  "), ui.span(batch.note or batch.label, batch.note and "error" or "warning") }))
		end
	end
	local actions = {}
	if gate then table.insert(actions, button(t("tracks.review"), "track-gate:" .. gate)) end
	if question then
		local chat = button(t("tracks.answer"), "track-chat")
		chat.p.busy = state.tracks_attaching
		table.insert(actions, chat)
	end
	if thread then table.insert(actions, button(t("tracks.open_thread"), thread_action(project, thread))) end
	table.insert(nodes, links(project, track, actions))
	local body = details(project, track)
	if #body > 0 then
		table.insert(nodes, fold(state, track, "main.page.card-" .. track.id,
			{ #track.batches > 0 and progress(track) or ui.text({ ui.span(t("tracks.details"), "muted") }) }, body))
	end
	return ui.node("col", { key = "card-" .. track.id, role = "tp.tracks.waiting", gap = "xs" }, nodes)
end

local function track_row(state, track)
	local body = details(state.data, track)
	table.insert(body, links(state.data, track, {}))
	return fold(state, track, "main.page", { ui.text({ ui.span(track.title, "strong") }), progress(track) }, body)
end

function tracks.view(state, nodes)
	local rows = state.data.tracks or {}
	if #rows == 0 then
		table.insert(nodes, ui.text({ ui.span(t("tracks.empty"), "strong") }))
		table.insert(nodes, ui.text({ ui.span(t("tracks.empty_hint"), "muted") }))
		return
	end
	if state.tracks_error then table.insert(nodes, ui.text({ ui.span(state.tracks_error, "error") })) end
	local counts = count_states(rows)
	local items, filter = {}, filters[1]
	for _, item in filters do
		local count = item.id == "all" and #rows or 0
		for _, group in groups do
			if item[group] then count += counts[group] or 0 end
		end
		table.insert(items, { id = item.id, label = t("tracks.filter." .. item.id) .. " " .. count })
		if item.id == state.tracks_filter then filter = item end
	end
	table.insert(nodes, ui.node("tabs", { key = "track-filter", variant = "segmented", active = filter.id, items = items }))
	local all, shown = filter.id == "all", 0
	for _, group in groups do
		if counts[group] and (all or filter[group]) then
			shown += 1
			if group ~= "waiting" then
				table.insert(nodes, ui.text({ ui.span(t("tracks.state." .. group), "strong"), ui.span("  " .. counts[group], "num muted") }))
			end
			for _, track in rows do
				if track.state == group then
					table.insert(nodes, group == "waiting" and waiting_card(state, track) or track_row(state, track))
				end
			end
		end
	end
	if all then
		for _, track in rows do
			if track.state == "broken" then
				table.insert(nodes, ui.node("col", { key = "broken-" .. track.id, gap = "xs" }, {
					ui.node("row", { align = "center", gap = "sm", wrap = true }, {
						ui.badge(t("tracks.state.broken"), "error"), ui.text({ ui.span(track.file, "path") }),
					}),
					ui.text({ ui.span(track.error, "error") }),
				}))
			end
		end
	elseif shown == 0 then
		table.insert(nodes, ui.text({ ui.span(t("tracks.none." .. filter.id), "muted") }))
	end
end

local function answer(state, live)
	if state.tracks_attaching then return end
	local cwd, version = state.cwd, state.project_version
	local function here() return live(state) and state.cwd == cwd and state.project_version == version end
	state.tracks_attaching, state.tracks_error = true, nil
	gates.focus_coordinator(state, cwd, here, function(err)
		if not here() then return end
		state.tracks_attaching = nil
		state.tracks_error = err and t("tracks.answer_failed", { detail = err })
		state.cx:render()
	end)
end

function tracks.event(state, ev, cx, live, refresh)
	if not state.data then return false end
	if ev.ev == "select" and ev.id == "main.page.track-filter" then
		state.tracks_filter = ev.item
		return true
	elseif ev.ev == "toggle" and ev.key then
		state.tracks_expanded[ev.key] = not ev.collapsed or nil
		return true
	elseif ev.ev ~= "action" then
		return false
	end
	local act = ev.act or ""
	local gate = act:match("^track%-gate:(g%-%d+)$")
	local file, id = act:match("^track%-(%a+):(k%-%d+)$")
	if gate then
		state.page = "overview"
		cx:frame({ { "reveal", "main.page.gates." .. gate, "start" } })
	elseif act == "track-chat" then
		answer(state, live)
	elseif file == "report" or file == "prototype" then
		for _, track in state.data.tracks or {} do
			-- Tern shows a Markdown file in a file block and an HTML one as a page in a browser block.
			if track.id == id and track[file] then cx:open(ui.path(state.cwd .. "/" .. track[file]).href) end
		end
	elseif act:match("^activity:t%-%d+$") then
		state.page = "activity"
		activity.event(state, ev, cx, live, refresh)
	else
		return false
	end
	return true
end

return tracks
