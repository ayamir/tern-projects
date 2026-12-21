local gates = {}
local snapshot = require("./snapshot")
local ui = tern.ui
local t = tern.i18n.t
local busy = {}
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

local function button(state, id, action, label)
	return ui.button(label, {
		key = action, variant = action == "approve" and "default" or "quiet", size = "sm", disabled = busy[state.cwd] == true,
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
	if gate.summaryDerived ~= true then table.insert(rows, ui.text({ ui.span(gate.summary, "muted") })) end
	for _, field in { "behavior", "architecture", "risks" } do
		local value = gate[field]
		if type(value) == "string" and value ~= "" then
			local tone = field == "risks" and (value == "无" and "muted" or "warning") or nil
			table.insert(rows, ui.text({ ui.span(t("gates." .. field) .. "  ", "strong"), ui.span(value, tone) }))
		end
	end
	if type(gate.ref) == "string" and gate.ref ~= "" then
		local url = gate.ref:match("^https?://%S+")
		local reference = url and ui.link(gate.ref, url) or ui.span(gate.ref, "muted")
		table.insert(rows, ui.text({ reference }))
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
	local activity = state.gate_activity and state.gate_activity[state.cwd]
	local heading = { ui.text({ ui.span(#rows == 0 and t("gates.empty") or t("gates.title", { count = #rows }), #rows == 0 and "muted" or "strong error") }) }
	local limit = type(state.data.wipLimit) == "number" and state.data.wipLimit or 3
	if #rows > limit then table.insert(heading, ui.badge(t("gates.wip"), "warning")) end
	if busy[state.cwd] then
		table.insert(heading, ui.text({ ui.span(t("gates.sending"), "muted") }))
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
	if not current() then return done() end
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

function gates.event(state, act, live, refresh)
	local slug, id, action = string.match(act or "", "^gate:([a-z0-9][a-z0-9-]*):(g%-%d+):([a-z0-9-]+)$")
	if not slug then return false end
	local cwd, project = state.cwd, state.data
	if state.page ~= "overview" or not project or project.slug ~= slug or state.slug ~= slug or busy[cwd] then return true end
	state.gate_activity = state.gate_activity or {}
	local activity = state.gate_activity[cwd] or { retries = {} }
	state.gate_activity[cwd] = activity
	local gate, choice
	if action == "retry" then
		local retry = activity.retries[id]
		if not retry then return true end
		action, choice = retry.action, retry.choice
	else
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
	busy[cwd] = true
	state.cx:render()
	local function current() return live(state) and state.cwd == cwd and state.slug == slug end
	local function finish(message, tone, recorded)
		busy[cwd] = nil
		activity.message, activity.tone = message, tone
		if not current() then return end
		if recorded then
			for i, row in state.data.pendingGates or {} do
				if type(row) == "table" and row.id == id then table.remove(state.data.pendingGates, i) break end
			end
			refresh(state, true)
		end
		state.cx:render()
	end
	if action == "discuss" then
		snapshot.send_to_coordinator(cwd, prompt_for(gate, action), function(err)
			if err then return finish(t("gates.failed", { detail = err }), "error") end
			focus_coordinator(state, cwd, current, function(focus_error)
				if focus_error then finish(t("gates.focus_failed", { detail = focus_error }), "error")
				else finish(t("gates.discussed"), "success") end
			end)
		end)
		return true
	end
	local background = snapshot.dispatcher_enabled(project)
	local send = background and snapshot.send_to_dispatcher or snapshot.send_to_coordinator
	snapshot.resolve_gate(cwd, id, action, choice, function(record, err)
		if not record or record.id ~= id or record.status ~= outcomes[action] or type(record.title) ~= "string" then
			return finish(t("gates.resolve_failed", { detail = err and err ~= "" and err or t("error.invalid_data") }), "error")
		end
		if action == "defer" then return finish(t("gates.deferred"), "success", true) end
		send(cwd, prompt_for(record, action), function(send_error)
			if send_error then
				local failure = background and "gates.dispatcher_failed" or "gates.send_failed"
				activity.retries[id] = { action = action, choice = choice, message = t(failure, { title = record.title, detail = send_error }) }
				finish(nil, nil, true)
			else
				activity.retries[id] = nil
				finish(t(background and "gates.dispatcher_sent" or "gates.sent"), "success", true)
			end
		end, "gate:" .. id .. ":" .. action)
	end)
	return true
end

return gates
