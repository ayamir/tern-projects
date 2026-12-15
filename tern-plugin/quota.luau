local ui = tern.ui
local translate = tern.i18n.t
local snapshot = require("./snapshot")
local quota = {}

local poll_ms = 120000
local providers = {
	{ id = "claude", name = "Claude", command = "claude" },
	{ id = "codex", name = "GPT", command = "codex" },
	{ id = "antigravity", name = "Gemini", command = "agy" },
}
local window_labels = { ["5 hours"] = "five_hours", ["7 days"] = "seven_days", daily = "daily", weekly = "weekly" }

function quota.load(state, live, force)
	if state.quota_loading or not force and state.quota_checked_at and tern.now() - state.quota_checked_at < poll_ms then
		return
	end
	state.quota_loading = true
	snapshot.load_quota(function(data, err)
		if not live(state) then
			return
		end
		state.quota_loading = false
		state.quota_checked_at = tern.now()
		state.quota_error = err
		if data then
			state.quota_data = data
		end
		state.cx:render()
	end)
end

local function window_caption(name)
	local period, scope = name:match("^(.-) · (.+)$")
	local key = window_labels[(period or name):lower()]
	return key and translate("quota.window." .. key) or period or name, scope
end

local function percent(value)
	return string.format("%.1f", value):gsub("%.0$", "") .. "%"
end

local function quota_window(window, key)
	local caption, scope = window_caption(window.name)
	local details = { scope and caption .. " " .. scope or caption }
	local remaining = window.remaining
	local used
	local tone = "muted"
	local label = "—"
	if window.unlimited then
		label = "∞"
		table.insert(details, translate("quota.unlimited"))
	elseif type(remaining) == "number" then
		used = math.round((100 - remaining) * 10) / 10
		tone = used >= 95 and "error" or used >= 80 and "warning" or "success"
		label = percent(used)
		table.insert(details, translate("quota.used", { percent = label }))
		table.insert(details, translate("quota.remaining", { percent = percent(remaining) }))
	else
		table.insert(details, translate("quota.unknown"))
	end
	if window.display then
		table.insert(details, window.display)
	end
	local reset = snapshot.local_time(window.resetsAt, { date = true, offset = false })
	if reset ~= "" then
		table.insert(details, translate("quota.resets", { time = reset }))
	end
	local nodes = {
		ui.node("meter", {
			role = "tp.quota.meter", style = "ring", size = "lg", value = used and used / 100,
			label = label, tone = tone, title = table.concat(details, "\n"), aria = table.concat(details, ", "),
		}),
		ui.text(caption),
	}
	if scope then
		table.insert(nodes, ui.text({ ui.span(scope, "muted") }))
	end
	if reset ~= "" then
		table.insert(nodes, ui.node("text", {
			role = "tp.quota.reset",
			spans = { ui.span(translate("quota.resets", {
				time = snapshot.local_time(window.resetsAt, { compact = true, offset = false }),
			}), "muted") },
		}))
	end
	return ui.node("col", { key = key, role = "tp.quota.window", gap = "xs", align = "center" }, nodes)
end

local function quota_status(error, command)
	return ui.node("text", {
		spans = { ui.span(translate("quota.unavailable"), "muted") },
		title = translate("quota.error." .. error, { command = command }),
	})
end

local function subscription_view(subscription, key, multiple)
	local nodes = {}
	if multiple then
		table.insert(nodes, ui.node("text", {
			spans = { ui.span(subscription.account or subscription.plan or subscription.name, "muted") },
			title = subscription.plan,
		}))
	end
	if subscription.error or #subscription.windows == 0 then
		table.insert(nodes, quota_status(subscription.error or "unavailable"))
	end

	local primary = { windows = {} }
	local groups, named_groups = { primary }, {}
	for index, window in subscription.windows do
		local group = primary
		if window.group and window.group ~= "Gemini Models" then
			group = named_groups[window.group]
			if not group then
				group = { name = window.group, windows = {} }
				named_groups[window.group] = group
				table.insert(groups, group)
			end
		end
		table.insert(group.windows, quota_window(window, "window-" .. index))
	end
	for _, group in groups do
		if #group.windows == 0 then
			continue
		end
		local rings = ui.node("row", { role = "tp.quota.windows", gap = "sm", wrap = true, align = "start" }, group.windows)
		if group.name then
			local label = group.name == "Claude and GPT models" and translate("quota.third_party") or group.name
			table.insert(nodes, ui.node("col", { key = group.name, role = "tp.quota.pool", gap = "sm" }, {
				ui.text({ ui.span(label, "muted") }),
				rings,
			}))
		else
			table.insert(nodes, rings)
		end
	end
	return ui.node("col", { key = key, gap = "sm" }, nodes)
end

local function provider_view(provider, subscriptions, source_error)
	local nodes = {
		ui.node("text", {
			key = "name", spans = { ui.span(provider.name, "strong") },
			title = #subscriptions == 1 and subscriptions[1].plan or nil,
		}),
	}
	if source_error then
		table.insert(nodes, quota_status(source_error, provider.command))
	elseif #subscriptions == 0 then
		table.insert(nodes, ui.text({ ui.span(translate("quota.empty"), "muted") }))
	end
	for index, subscription in subscriptions do
		table.insert(nodes, subscription_view(subscription, "subscription-" .. index, #subscriptions > 1))
	end
	return ui.node("col", { key = provider.id, role = "tp.quota.provider", gap = "sm" }, nodes)
end

local function usage_legend()
	local nodes = { ui.text(translate("quota.usage")) }
	for _, tone in { "success", "warning", "error" } do
		table.insert(nodes, ui.text({ ui.span("● ", tone), ui.span(translate("quota.level." .. tone), "muted") }))
	end
	return ui.node("row", { key = "legend", gap = "md", wrap = true }, nodes)
end

function quota.view(state, nodes)
	if state.quota_error then
		table.insert(nodes, ui.text({ ui.span(translate("board.refresh_failed", { detail = state.quota_error }), "error") }))
	end
	if not state.quota_data then
		if state.quota_loading then
			table.insert(nodes, ui.progress(nil, translate("quota.loading")))
		end
		return
	end

	local subscriptions, errors = {}, {}
	for _, source in state.quota_data.sources do
		errors[source.id] = source.error
		for _, subscription in source.subscriptions do
			local provider = subscription.provider
			subscriptions[provider] = subscriptions[provider] or {}
			table.insert(subscriptions[provider], subscription)
		end
	end
	local cards = {}
	for _, provider in providers do
		table.insert(cards, provider_view(provider, subscriptions[provider.id] or {}, errors[provider.id]))
	end
	table.insert(nodes, usage_legend())
	table.insert(nodes, ui.node("row", {
		key = "subscriptions", role = "tp.quota.providers", wrap = true, align = "start",
	}, cards))
end

return quota
