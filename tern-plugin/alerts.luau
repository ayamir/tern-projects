-- Alerts the user about gates that newly await them: a system notification while Tern is in the
-- background, else a toast unless the focused block is that project's board. The notification is
-- withdrawn once the gate is no longer pending.
local snapshot = require("./snapshot")
local gates = require("./gates")
local t = tern.i18n.t
local board_block = "tp-dashboard.board"
local resolved_ttl_s = 600 -- outlives any dashboard load still in flight
local alerts = {}
local known -- gates this window is done with; nil until its first successful load, the baseline
local unbaselined = {} -- projects that failed to load at the baseline
local withdrawn = {}

function alerts.slug_of(id)
	return type(id) == "string" and string.match(id, "^([a-z0-9][a-z0-9-]*):g%-%d+$") or nil
end

local function shows(config, pane, slug)
	if not pane or pane.block ~= board_block then
		return false
	end
	-- A Quick board follows other projects without changing its cwd.
	local ok, displayed = snapshot.get_board_display_status(config, pane.pane)
	return (ok and displayed or snapshot.project_slug(config, pane.cwd)) == slug
end

function alerts.board_pane(cx, config, slug)
	for _, pane in cx.session:panes() do
		if shows(config, pane, slug) then
			return pane.pane
		end
	end
	return nil
end

-- True when this window dealt with the gate, so no other window should.
local function alert(cx, config, project, gate, id, quick)
	local kind = t("gates.pending." .. tostring(gate.kind), { default = t("gates.pending.decision") })
	local title = t("gates.notify_title", { project = project.name or project.slug, kind = kind })
	if cx:notify({ title = title, body = gate.title, id = id, pane = alerts.board_pane(cx, config, project.slug) }) then
		return true, true
	end
	-- The Quick window is usually hidden: a toast there would swallow the one a main window owes.
	if quick then
		return false
	end
	if not shows(config, cx.session:pane("@focused"), project.slug) then
		cx:toast("warning", title, gate.title)
	end
	return true
end

local function sync(cx, config, data, since, quick)
	local ledger = snapshot.read_gate_alerts(config)
	if not ledger then
		return
	end
	local first, changed = known == nil, false
	known = known or {}
	local loaded = {}
	for _, project in data.projects do
		local slug = type(project) == "table" and project.slug
		if type(slug) ~= "string" then
			continue
		end
		local rows = gates.pending(project)
		if not rows then
			unbaselined[slug] = first or unbaselined[slug]
			continue
		end
		local baseline = first or unbaselined[slug]
		unbaselined[slug] = nil
		loaded[slug] = {}
		for _, gate in rows do
			local id = slug .. ":" .. gate.id
			loaded[slug][gate.id] = true
			if baseline or ledger.alerts[id] then
				known[id] = true
			elseif not known[id] then
				local handled, posted = alert(cx, config, project, gate, id, quick)
				if handled then
					ledger.seq += 1
					ledger.alerts[id] = { seq = ledger.seq, posted = posted }
					known[id], changed = true, true
				end
			end
		end
	end
	local now = os.time()
	for id, entry in ledger.alerts do
		local slug, gate_id = string.match(id, "^(.+):(g%-%d+)$")
		-- Only a load that started after the alert can tell that its gate is gone.
		if not entry.resolved and entry.seq <= since and loaded[slug] and not loaded[slug][gate_id] then
			entry.resolved, changed = now, true
		end
		if entry.resolved then
			if entry.posted and not withdrawn[id] then
				withdrawn[id] = true
				cx:remove_notification(id)
			end
			if now - entry.resolved > resolved_ttl_s then
				ledger.alerts[id], changed = nil, true
			end
		end
	end
	if changed then
		snapshot.write_gate_alerts(config, ledger)
	end
end

-- Call before starting a dashboard load; feed the returned function its data.
function alerts.begin()
	local ok, config = pcall(snapshot.config)
	local ledger = ok and snapshot.read_gate_alerts(config)
	local since = ledger and ledger.seq or 0
	return function(cx, data, quick)
		if ok then
			sync(cx, config, data, since, quick)
		end
	end
end

return alerts
