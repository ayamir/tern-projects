local governance = {}
local snapshot = require("./snapshot")
local ui = tern.ui
local t = tern.i18n.t
local sending = {}
local ready = { idle = true, working = true, blocked = true }

local function alerts_for(project)
	if not project or type(project.governanceAlerts) ~= "table" then return nil end
	local alerts = {}
	for _, alert in project.governanceAlerts do
		if type(alert) == "table" and type(alert.id) == "string" and type(alert.prompt) == "string"
			and type(alert.title) == "string" and type(alert.rule) == "string"
			and type(alert.path) == "string" and type(alert.detail) == "string" then
			table.insert(alerts, alert)
		end
	end
	return alerts
end

local function send(cwd, text, done)
	local function prompt()
		snapshot.prompt_coordinator(cwd, text, function(data, err)
			if data and data.state == "queued" then done()
			else done(err and err ~= "" and err or t("error.invalid_data")) end
		end)
	end
	snapshot.coordinator_status(cwd, function(data, err)
		if not data or type(data.state) ~= "string" then
			done(err and err ~= "" and err or t("error.invalid_data"))
		elseif ready[data.state] then
			prompt()
		else
			-- A successful open waits for the coordinator's session to be ready.
			snapshot.open_coordinator(cwd, function(opened, open_error)
				if opened and type(opened.coordinator) == "table" and ready[opened.coordinator.state] then prompt()
				else done(open_error and open_error ~= "" and open_error or t("governance.coordinator_unready")) end
			end)
		end
	end)
end

function governance.view(state, nodes)
	local project = state.data
	local alerts = alerts_for(project)
	if not alerts then return end
	local action = "governance:" .. project.slug .. ":"
	local busy = sending[state.cwd] == true
	local function button(label, target)
		return ui.button(label, { key = target, variant = "quiet", size = "sm",
			disabled = busy, actions = { click = action .. target } })
	end
	local heading = { ui.text({ ui.span(t("governance.title"), "strong"), ui.span("  " .. #alerts, "num muted") }) }
	if #alerts > 1 then table.insert(heading, button(t("governance.send_all"), "all")) end
	local rows = { ui.node("row", { align = "center", justify = "between" }, heading) }
	local status = state.governance_status and state.governance_status[state.cwd]
	if busy then
		table.insert(rows, ui.text({ ui.span(t("governance.sending"), "muted") }))
	elseif status then
		local text = status.error and t("governance.failed", { detail = status.error }) or t("governance.sent")
		table.insert(rows, ui.text({ ui.span(text, status.error and "error" or "success") }))
	end
	for _, alert in alerts do
		table.insert(rows, ui.node("col", { key = alert.id }, {
			ui.node("row", { align = "center", justify = "between" }, {
				ui.text({ ui.span(alert.rule .. " · " .. alert.title, "warning") }),
				button(t("governance.send"), alert.id),
			}),
			ui.text({ ui.span(alert.path .. " · " .. alert.detail, "muted") }),
		}))
	end
	table.insert(nodes, ui.node("col", { key = "governance", role = "tp.governance", gap = "sm" }, rows))
end

function governance.event(state, act, live)
	local slug, target = string.match(act or "", "^governance:([a-z0-9][a-z0-9-]*):([A-Za-z0-9_-]+)$")
	if not slug then return false end
	local project, cwd = state.data, state.cwd
	if state.page ~= "overview" or not project or project.slug ~= slug or state.slug ~= slug or sending[cwd] then return true end
	local alerts = alerts_for(project) or {}
	if target == "all" and #alerts < 2 then return true end
	local prompts = {}
	for _, alert in alerts do
		if target == "all" or target == alert.id then table.insert(prompts, alert.prompt) end
	end
	if #prompts == 0 then return true end
	table.insert(prompts, 1, t("governance.prompt", { project = slug }))
	sending[cwd] = true
	state.cx:render()
	send(cwd, table.concat(prompts, "\n\n"), function(err)
		sending[cwd] = nil
		state.governance_status = state.governance_status or {}
		state.governance_status[cwd] = { error = err }
		if live(state) then state.cx:render() end
	end)
	return true
end

return governance
