local gates = {}
local snapshot = require("./snapshot")
local ui = tern.ui
local t = tern.i18n.t
local queues = {}
local outcomes = { approve = "approved", reject = "rejected", defer = "deferred" }
local instructions = {
	approve = "用户已在看板批准「%s」。请按该闸门列出的范围执行并关闭闸门。",
	reject = "用户已在看板打回「%s」。请暂停该事项，按反馈调整后再提请确认。",
	discuss = "我想细问一下「%s」的具体细节。",
}

local function pending(project)
	if not project or type(project.pendingGates) ~= "table" then return nil end
	local rows = {}
	for _, gate in project.pendingGates do
		if type(gate) == "table" and gate.status == "pending" and type(gate.id) == "string"
			and type(gate.title) == "string" and type(gate.summary) == "string" and type(gate.options) == "table" then
			table.insert(rows, gate)
		end
	end
	return rows
end
gates.pending = pending

local function custom_options(gate)
	local options = gate.options
	return #options > 0 and not (#options == 2 and options[1] == "批准" and options[2] == "打回")
end

local function menu_open(state, id, name)
	local menu = state.gate_menu
	return menu and menu.cwd == state.cwd and menu.id == id and menu.name == name
end

local function link_spans(text)
	local spans, cursor = {}, 1
	while true do
		local first, last = text:find("https?://[^%s<>\"`]+", cursor)
		if not first then break end
		local adjacent = text:find("[.,;]https?://", first)
		if adjacent and adjacent < last then last = adjacent - 1 end
		local url = text:sub(first, last)
		for offset, codepoint in utf8.codes(url) do
			if string.find("，。、；：！？（）【】《》“”‘’", utf8.char(codepoint), 1, true) then
				url = url:sub(1, offset - 1)
				break
			end
		end
		-- Sentence punctuation is outside the link; balanced URL parentheses stay inside.
		while true do
			local trimmed = url:gsub("[.,;:!?'%}]+$", "")
			for close, open in { [")"] = "(", ["]"] = "[" } do
				local _, opens = trimmed:gsub("%" .. open, "")
				local _, closes = trimmed:gsub("%" .. close, "")
				if trimmed:sub(-1) == close and closes > opens then trimmed = trimmed:sub(1, -2) end
			end
			if trimmed == url then break end
			url = trimmed
		end
		if first > cursor then table.insert(spans, ui.span(text:sub(cursor, first - 1), "muted")) end
		table.insert(spans, ui.link(url, url))
		cursor = first + #url
	end
	if cursor <= #text then table.insert(spans, ui.span(text:sub(cursor), "muted")) end
	return spans
end

local function button(state, id, action, label)
	local queue = queues[state.cwd]
	return ui.button(label, {
		key = action, variant = action == "approve" and "default" or "quiet", size = "sm", disabled = queue ~= nil and queue.locked[id] == true,
		actions = { click = "gate:" .. state.data.slug .. ":" .. id .. ":" .. action },
	})
end

local function card(state, gate)
	local id = gate.id
	local rows = {
		ui.node("row", { align = "center", gap = "sm", wrap = true }, {
			ui.badge(t("gates.kind." .. tostring(gate.kind), { default = t("gates.kind.decision") }), "error"),
			ui.text({ ui.span(gate.title, "strong") }),
		}),
	}
	if gate.summaryDerived ~= true then table.insert(rows, ui.text(link_spans(gate.summary))) end
	for _, field in { "behavior", "architecture", "risks" } do
		local value = gate[field]
		if type(value) == "string" and value ~= "" then
			local tone = field == "risks" and (value == "无" and "muted" or "warning") or nil
			table.insert(rows, ui.text({ ui.span(t("gates." .. field) .. "  ", "strong"), ui.span(value, tone) }))
		end
	end
	if type(gate.ref) == "string" and gate.ref ~= "" then
		table.insert(rows, ui.text(link_spans(gate.ref)))
	end
	table.insert(rows, ui.node("row", { wrap = true }, {
		button(state, id, "approve", t("gates.approve")),
		button(state, id, "alternatives", t("gates.alternatives")),
		button(state, id, "discuss", t("gates.discuss")),
	}))
	if menu_open(state, id, "choices") then
		local options = {}
		for index, label in gate.options do
			if type(label) == "string" then table.insert(options, button(state, id, "choice-" .. index, label)) end
		end
		table.insert(rows, ui.node("row", { wrap = true }, options))
	elseif menu_open(state, id, "alternatives") then
		table.insert(rows, ui.node("row", { wrap = true }, {
			button(state, id, "reject", t("gates.reject")), button(state, id, "defer", t("gates.defer")),
		}))
	end
	return ui.node("col", { key = id, role = "tp.gates.card", gap = "xs" }, rows)
end

function gates.view(state, nodes)
	local rows = pending(state.data)
	if not rows then return end
	local queue = queues[state.cwd]
	local activity = queue and queue.activity or (state.gate_activity and state.gate_activity[state.cwd])
	if activity then
		state.gate_activity = state.gate_activity or {}
		state.gate_activity[state.cwd] = activity
		local visible, seen = {}, {}
		for _, gate in rows do
			if not activity.recorded[gate.id] then
				table.insert(visible, gate)
				seen[gate.id] = true
			end
		end
		-- A snapshot can arrive while a queued decision is still being delivered.
		for _, job in queue and queue.items or {} do
			if not seen[job.id] and not activity.recorded[job.id] then table.insert(visible, job.gate) end
		end
		rows = visible
	end
	local heading = { ui.text({ ui.span(#rows == 0 and t("gates.empty") or t("gates.title", { count = #rows }), #rows == 0 and "muted" or "strong error") }) }
	local limit = type(state.data.wipLimit) == "number" and state.data.wipLimit or 3
	if #rows > limit then table.insert(heading, ui.badge(t("gates.wip"), "warning")) end
	if queue then
		table.insert(heading, ui.text({ ui.span(t("gates.sending") .. " (" .. #queue.items .. ")", "muted") }))
	elseif activity and activity.message then
		table.insert(heading, ui.text({ ui.span(activity.message, activity.tone) }))
	end
	local content = { ui.node("row", { align = "center", wrap = true }, heading) }
	for id, retry in activity and activity.retries or {} do
		table.insert(content, ui.node("row", { key = "retry-" .. id, align = "center", wrap = true }, {
			ui.text({ ui.span(retry.message, "error") }), button(state, id, "retry", t("gates.retry")),
		}))
	end
	for _, gate in rows do table.insert(content, card(state, gate)) end
	table.insert(nodes, ui.node("col", { key = "gates", role = #rows > 0 and "tp.gates" or nil, gap = "sm" }, content))
end

local function prompt_for(gate, action)
	local lines = { "[tp gate " .. action .. " " .. gate.id .. "] " .. string.format(instructions[action], gate.title) }
	if gate.choice then table.insert(lines, "用户所选：" .. gate.choice) end
	if gate.ref then table.insert(lines, "关联：" .. gate.ref) end
	if gate.kind == "merge" and action == "approve" then table.insert(lines, "目标或 head 变化时，请重新提请确认。") end
	return table.concat(lines, "\n")
end

local function focus_coordinator(state, cwd, current, done)
	if not current() or not state.data then return done() end
	local function open(block)
		if current() then state.cx:open(snapshot.focus_url(block, state.slug)) end
		done()
	end
	local block = snapshot.focus_block(state.data, state.data.coordinator)
	if block then return open(block) end
	snapshot.attach_coordinator(cwd, function(data, err)
		local view = data and data.view
		if type(view) == "table" and type(view.block) == "number" then open(view.block)
		else done(err and err ~= "" and err or (data and data.viewError) or t("error.focus_session")) end
	end)
end

gates.focus_coordinator = focus_coordinator

function gates.event(state, act, live, refresh)
	local slug, id, action = string.match(act or "", "^gate:([a-z0-9][a-z0-9-]*):(g%-%d+):([a-z0-9-]+)$")
	if not slug then return false end
	local cwd, project = state.cwd, state.data
	if state.page ~= "overview" or not project or project.slug ~= slug or state.slug ~= slug then return true end
	local queue = queues[cwd]
	if queue and queue.locked[id] then return true end
	state.gate_activity = state.gate_activity or {}
	local activity = queue and queue.activity or state.gate_activity[cwd] or { retries = {}, recorded = {} }
	state.gate_activity[cwd] = activity
	local gate, choice
	if action == "retry" then
		local retry = activity.retries[id]
		if not retry then return true end
		action, choice, gate = retry.action, retry.choice, retry.gate
	else
		if activity.recorded[id] then return true end
		for _, row in pending(project) or {} do
			if row.id == id then gate = row break end
		end
		if not gate then return true end
		local menu = action == "alternatives" and "alternatives" or (action == "approve" and custom_options(gate) and "choices")
		if menu then
			state.gate_menu = not menu_open(state, id, menu) and { cwd = cwd, id = id, name = menu } or nil
			state.cx:render()
			return true
		end
		local index = tonumber(action:match("^choice%-(%d+)$"))
		if index then
			if not menu_open(state, id, "choices") or type(gate.options[index]) ~= "string" then return true end
			action, choice = "approve", gate.options[index]
		end
	end
	if action ~= "discuss" and not outcomes[action] then return true end
	state.gate_menu = nil
	if not queue then
		queue = { items = {}, locked = {}, activity = activity, viewers = {} }
		queues[cwd] = queue
	end
	local function current() return live(state) and state.cwd == cwd and state.slug == slug end
	queue.viewers[state] = { current = current, refresh = refresh }
	local job = { id = id, gate = gate }
	queue.locked[id] = true
	table.insert(queue.items, job)
	local background = snapshot.dispatcher_enabled(project)
	local function failed(message)
		activity.retries[id] = { action = action, choice = choice, gate = gate, message = message }
	end
	local function finish(message, tone, recorded)
		activity.message, activity.tone = message, tone
		if recorded then
			-- Keep a session-local tombstone so late snapshots cannot enable this decision again.
			activity.recorded[id] = true
			for viewer in queue.viewers do
				local data = viewer.cwd == cwd and viewer.data
				if data and data.slug ~= slug then data = nil end
				for i, row in data and data.pendingGates or {} do
					if type(row) == "table" and row.id == id then table.remove(data.pendingGates, i) break end
				end
			end
		end
		queue.locked[id] = nil
		table.remove(queue.items, 1)
		local next_job = queue.items[1]
		if not next_job then queues[cwd] = nil end
		for viewer, callbacks in queue.viewers do
			if callbacks.current() then viewer.cx:render() end
		end
		if next_job then
			next_job.run()
		else
			for viewer, callbacks in queue.viewers do
				if callbacks.current() then callbacks.refresh(viewer, true) end
			end
		end
	end
	job.run = function()
		if action == "discuss" then
			snapshot.send_to_coordinator(cwd, prompt_for(gate, action), function(err)
				if err then
					failed(t("gates.failed", { detail = err }))
					return finish(nil, nil)
				end
				activity.retries[id] = nil
				focus_coordinator(state, cwd, current, function(focus_error)
					if focus_error then finish(t("gates.focus_failed", { detail = focus_error }), "error")
					else finish(t("gates.discussed"), "success") end
				end)
			end)
			return
		end
		local send = background and snapshot.send_to_dispatcher or snapshot.send_to_coordinator
		snapshot.resolve_gate(cwd, id, action, choice, function(record, err)
			if not record or record.id ~= id or record.status ~= outcomes[action] or type(record.title) ~= "string" then
				failed(t("gates.resolve_failed", { detail = err and err ~= "" and err or t("error.invalid_data") }))
				return finish(nil, nil)
			end
			if action == "defer" then
				activity.retries[id] = nil
				return finish(t("gates.deferred"), "success", true)
			end
			send(cwd, prompt_for(record, action), function(send_error)
				if send_error then
					local failure = background and "gates.dispatcher_failed" or "gates.send_failed"
					failed(t(failure, { title = record.title, detail = send_error }))
					finish(nil, nil, true)
				else
					activity.retries[id] = nil
					finish(t(background and "gates.dispatcher_sent" or "gates.sent"), "success", true)
				end
			end, "gate:" .. id .. ":" .. action)
		end)
	end
	state.cx:render()
	if #queue.items == 1 then job.run() end
	return true
end

return gates
