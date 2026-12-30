local snapshot = {
	board_block = "tp-dashboard.board",
	poll_ms = 30000,
	follow_ms = 500,
	idle_follow_ms = 2000,
	window_sync_ms = 1000,
	active_project_key = "active_project",
	active_project_root_key = "active_project_root",
	active_project_seq_key = "active_project_seq",
	board_window_prefix = "board_window:",
	quick_board_panes_key = "quick_board_panes",
	quick_board_targets_key = "quick_board_targets",
	active_open_token = "@active",
	active_project_channel = "active-project",
	quick_panes_channel = "quick-panes",
	quick_targets_prefix = "quick-targets",
	board_display_prefix = "board-display",
	board_window_channel_prefix = "board-window",
	gate_alerts_prefix = "gate-alerts",
}
local config_path = tern.plugin.data .. "/tp.json"
local state_dir = tern.plugin.data .. "/state"
local max_channel_bytes = 65536
local i18n = tern.i18n
local translate = i18n.t
local channel_cache = {}
local channel_write_seq = 0
local vm_id = tern.sha256(tostring({}) .. "|" .. tostring(os.time()) .. "|" .. string.format("%.6f", tern.now())):sub(1, 8)

function snapshot.config()
	if not tern.fs.exists(config_path) then
		error(translate("error.install"), 0)
	end
	return tern.json.decode(tern.fs.read(config_path))
end

function snapshot.normalize_dir(path)
	if type(path) == "string" and path ~= "" then
		local trimmed = path:gsub("/+$", "")
		return trimmed ~= "" and trimmed or "/"
	end
end

function snapshot.kv_get_status(key)
	local ok, value = pcall(tern.kv.get, key)
	if ok then
		return true, value
	end
	return false, nil
end

function snapshot.kv_get(key)
	local ok, value = snapshot.kv_get_status(key)
	if ok then
		return value
	end
end

function snapshot.kv_set(key, value)
	local ok = pcall(tern.kv.set, key, value)
	return ok
end

local function hash_writer_tag(tag)
	return tern.sha256(tostring(tag or "") .. "|" .. vm_id):sub(1, 12)
end

local function parse_channel_file(name)
	if type(name) ~= "string" then
		return nil
	end
	local seq_text, tag_hash, counter_text = name:match("^(%d+)%-([0-9a-f]+)%-(%d+)%.json$")
	if not seq_text then
		return nil
	end
	local seq = tonumber(seq_text)
	local counter = tonumber(counter_text)
	if not seq or not counter then
		return nil
	end
	return { name = name, seq = seq, tag = tag_hash, counter = counter }
end

local function list_channel_files(dir)
	local ok_list, entries = pcall(tern.fs.list, dir)
	if not ok_list or type(entries) ~= "table" then
		return false, nil
	end
	local parsed = {}
	for _, name in entries do
		local item = parse_channel_file(name)
		if item then
			table.insert(parsed, item)
		end
	end
	table.sort(parsed, function(a, b)
		if a.seq ~= b.seq then
			return a.seq < b.seq
		end
		if a.tag ~= b.tag then
			return a.tag < b.tag
		end
		if a.counter ~= b.counter then
			return a.counter < b.counter
		end
		return a.name < b.name
	end)
	return true, parsed
end

function snapshot.read_channel_status(rel_dir)
	local dir = state_dir .. "/" .. rel_dir
	if not tern.fs.exists(dir) then
		channel_cache[rel_dir] = nil
		return true, nil, nil, false
	end
	local ok_list, parsed = list_channel_files(dir)
	if not ok_list then
		return false, nil, nil, false
	end
	local latest = parsed[#parsed]
	if not latest then
		channel_cache[rel_dir] = nil
		return true, nil, nil, false
	end
	local cached = channel_cache[rel_dir]
	if cached and cached.name == latest.name then
		return true, cached.value, cached.name, false
	end
	for index = #parsed, 1, -1 do
		local item = parsed[index]
		local ok_read, raw = pcall(tern.fs.read, dir .. "/" .. item.name, max_channel_bytes)
		if not ok_read then
			channel_cache[rel_dir] = nil
			return false, nil, nil, false
		end
		if type(raw) == "string" and raw ~= "" then
			local ok_dec, value = pcall(tern.json.decode, raw)
			if ok_dec and type(value) == "table" then
				if index == #parsed then
					channel_cache[rel_dir] = { name = item.name, value = value }
				else
					channel_cache[rel_dir] = nil
				end
				return true, value, item.name, false
			end
		end
	end
	-- All candidate channel files were readable via fs.read, yet none decoded to valid JSON.
	-- Signal corrupted = true with ok = true, value = nil so readers can fall back to legacy KV
	-- and writers can self-heal by writing seq = max_seq + 1.
	channel_cache[rel_dir] = nil
	return true, nil, nil, true
end

function snapshot.write_channel(rel_dir, payload, writer_tag)
	local ok_enc, encoded = pcall(tern.json.encode, payload)
	if not ok_enc or type(encoded) ~= "string" or #encoded > max_channel_bytes then
		return false, nil
	end
	local dir = state_dir .. "/" .. rel_dir
	local ok_mk = pcall(tern.fs.mkdir, dir)
	if not ok_mk then
		return false, nil
	end
	local ok_list, parsed = list_channel_files(dir)
	if not ok_list then
		return false, nil
	end
	local max_seq = parsed[#parsed] and parsed[#parsed].seq or 0
	channel_write_seq += 1
	local next_seq = max_seq + 1
	local filename = string.format("%012.0f-%s-%d.json", next_seq, hash_writer_tag(writer_tag), channel_write_seq)
	local ok_write = pcall(tern.fs.write, dir .. "/" .. filename, encoded)
	if not ok_write then
		return false, nil
	end
	local ok_copy, copied = pcall(tern.json.decode, encoded)
	channel_cache[rel_dir] = { name = filename, value = ok_copy and copied or payload }
	for _, item in parsed do
		if item.seq < next_seq - 1 then
			pcall(tern.fs.remove, dir .. "/" .. item.name)
		end
	end
	return true, filename
end

function snapshot.remove_channel(rel_dir)
	local dir = state_dir .. "/" .. rel_dir
	channel_cache[rel_dir] = nil
	if not tern.fs.exists(dir) then
		return true
	end
	local ok = pcall(tern.fs.remove, dir)
	return ok
end

function snapshot.list_subchannels(rel_prefix)
	local dir = state_dir .. "/" .. rel_prefix
	if not tern.fs.exists(dir) then
		return true, {}
	end
	local ok, entries = pcall(tern.fs.list, dir)
	if not ok or type(entries) ~= "table" then
		return false, nil
	end
	return true, entries
end

function snapshot.project_dir(config, slug)
	local root = type(config) == "table" and snapshot.normalize_dir(config.root)
	if root and type(slug) == "string" and #slug <= 40 and slug:match("^[a-z0-9][a-z0-9-]*$") then
		return (root == "/" and "" or root) .. "/" .. slug
	end
end

function snapshot.project_slug(config, cwd)
	local normalized = snapshot.normalize_dir(cwd)
	local slug = normalized and normalized:match("/([^/]+)$")
	if slug and snapshot.project_dir(config, slug) == normalized then
		return slug
	end
end

function snapshot.parse_session_project(session_name)
	if type(session_name) ~= "string" then
		return nil
	end
	local slug, hash = session_name:match("^[tp]p%-([a-z0-9][a-z0-9-]*)%-([a-f0-9]+)$")
	if slug and #hash == 10 then
		return slug, hash
	end
end

function snapshot.session_project(config, session_name)
	local slug, hash = snapshot.parse_session_project(session_name)
	if not slug then
		return nil, nil, false
	end
	local cwd = snapshot.project_dir(config, slug)
	if cwd and tern.sha256(cwd):sub(1, 10) == hash then
		return slug, cwd, true
	end
	return nil, nil, true
end

function snapshot.board_window_key(config, slug)
	local root = type(config) == "table" and snapshot.normalize_dir(config.root)
	if root and snapshot.project_dir(config, slug) then
		return snapshot.board_window_prefix .. tern.sha256(root):sub(1, 12) .. ":" .. slug
	end
end

local function board_window_channel(config, slug)
	local root = type(config) == "table" and snapshot.normalize_dir(config.root)
	if root and snapshot.project_dir(config, slug) then
		return snapshot.board_window_channel_prefix .. "/" .. tern.sha256(root):sub(1, 12) .. "-" .. slug, root
	end
end

function snapshot.get_board_window_status(config, slug)
	local channel, expected_root = board_window_channel(config, slug)
	if not channel then
		return true, nil
	end
	local ok, record = snapshot.read_channel_status(channel)
	if not ok then
		return false, nil
	end
	if type(record) == "table" then
		if snapshot.normalize_dir(record.root) == expected_root and record.slug == slug and type(record.window) == "string" then
			return true, record.window
		end
		return true, nil
	end
	-- Read-only migration fallback from previous root-scoped KV key
	local legacy_key = snapshot.board_window_key(config, slug)
	if legacy_key then
		local ok_kv, value = snapshot.kv_get_status(legacy_key)
		if not ok_kv then
			return false, nil
		end
		if type(value) == "string" then
			return true, value
		end
	end
	return true, nil
end

function snapshot.get_board_window(config, slug)
	local ok, value = snapshot.get_board_window_status(config, slug)
	if ok then
		return value
	end
end

function snapshot.set_board_window(config, slug, win_key)
	local channel, root = board_window_channel(config, slug)
	if not channel or type(win_key) ~= "string" then
		return false
	end
	local ok_read, existing = snapshot.read_channel_status(channel)
	if ok_read and type(existing) == "table"
		and snapshot.normalize_dir(existing.root) == root
		and existing.slug == slug
		and existing.window == win_key
	then
		return true
	end
	local ok_write = snapshot.write_channel(channel, {
		root = root,
		slug = slug,
		window = win_key,
	}, "bw-" .. win_key)
	return ok_write
end

local function gate_alerts_channel(config)
	local root = type(config) == "table" and snapshot.normalize_dir(config.root)
	if root then
		return snapshot.gate_alerts_prefix .. "/" .. tern.sha256(root):sub(1, 12)
	end
end

-- Shared by every window: which pending gates were already alerted, keyed `<slug>:<gate id>`.
function snapshot.read_gate_alerts(config)
	local channel = gate_alerts_channel(config)
	if not channel then
		return nil
	end
	local ok, record = snapshot.read_channel_status(channel)
	if not ok then
		return nil
	end
	local ledger = { seq = 0, alerts = {} }
	if type(record) == "table" and type(record.seq) == "number" and type(record.alerts) == "table" then
		ledger.seq = record.seq
		for id, entry in record.alerts do
			if type(entry) == "table" and type(entry.seq) == "number" then
				ledger.alerts[id] = table.clone(entry)
			end
		end
	end
	return ledger
end

function snapshot.write_gate_alerts(config, ledger)
	local channel = gate_alerts_channel(config)
	return channel ~= nil and (snapshot.write_channel(channel, ledger, "gate-alerts"))
end

function snapshot.read_active_project_record_status()
	local ok, record = snapshot.read_channel_status(snapshot.active_project_channel)
	if not ok then
		return false, nil
	end
	if type(record) == "table" then
		return true, record
	end
	-- Read-only migration fallback from legacy tern.kv formats (v2 table or v1 string+root+seq)
	local ok_kv, legacy = snapshot.kv_get_status(snapshot.active_project_key)
	if not ok_kv then
		return false, nil
	end
	if type(legacy) == "table" then
		return true, legacy
	end
	if type(legacy) == "string" and legacy ~= "" then
		local ok_root, legacy_root = snapshot.kv_get_status(snapshot.active_project_root_key)
		local ok_seq, legacy_seq = snapshot.kv_get_status(snapshot.active_project_seq_key)
		if not ok_root or not ok_seq then
			return false, nil
		end
		local normalized_root = snapshot.normalize_dir(legacy_root)
		if normalized_root then
			local rev = type(legacy_seq) == "number" and legacy_seq or 0
			return true, {
				root = normalized_root,
				slug = legacy,
				publish_id = "legacy-seq:" .. tostring(rev),
				rev = rev,
			}
		end
	end
	return true, nil
end

function snapshot.write_active_project_record(record, writer_tag)
	local ok = snapshot.write_channel(snapshot.active_project_channel, record, writer_tag)
	return ok
end

function snapshot.active_project_from_record(config, record)
	local expected_root = type(config) == "table" and snapshot.normalize_dir(config.root)
	if not expected_root or type(record) ~= "table" then
		return nil
	end
	local saved_root = snapshot.normalize_dir(record.root)
	if not saved_root or saved_root ~= expected_root then
		return nil
	end
	if type(record.slug) ~= "string" or type(record.publish_id) ~= "string" or record.publish_id == "" then
		return nil
	end
	local cwd = snapshot.project_dir(config, record.slug)
	if not cwd then
		return nil
	end
	return record.slug, cwd, record.publish_id
end

function snapshot.active_project(config)
	local ok, record = snapshot.read_active_project_record_status()
	if not ok then
		return nil
	end
	return snapshot.active_project_from_record(config, record)
end

function snapshot.read_quick_board_panes_status()
	local ok, record = snapshot.read_channel_status(snapshot.quick_panes_channel)
	if not ok then
		return false, nil, nil
	end
	if type(record) == "table" and type(record.panes) == "table" then
		return true, record.panes, type(record.instances) == "table" and record.instances or nil
	end
	local ok_kv, legacy = snapshot.kv_get_status(snapshot.quick_board_panes_key)
	if not ok_kv then
		return false, nil, nil
	end
	if type(legacy) == "table" then
		return true, legacy, nil
	end
	return true, nil, nil
end

function snapshot.write_quick_board_panes(board_panes, instances)
	local payload = { panes = board_panes }
	if type(instances) == "table" then
		payload.instances = instances
	end
	local ok = snapshot.write_channel(snapshot.quick_panes_channel, payload, "quick")
	return ok
end

local function quick_target_channel(pane_id)
	return snapshot.quick_targets_prefix .. "/" .. tostring(pane_id)
end

function snapshot.read_quick_board_target_status(pane_id)
	local ok, record = snapshot.read_channel_status(quick_target_channel(pane_id))
	if not ok then
		return false, nil
	end
	if type(record) == "table" then
		return true, record
	end
	-- Read-only migration fallback from previous per-pane quick_board_targets KV
	local ok_kv, legacy_map = snapshot.kv_get_status(snapshot.quick_board_targets_key)
	if not ok_kv then
		return false, nil
	end
	if type(legacy_map) == "table" then
		local entry = legacy_map[tostring(pane_id)]
		if type(entry) == "table" then
			local copied = {}
			for k, v in entry do
				copied[k] = v
			end
			copied.from_legacy_kv = true
			return true, copied
		end
	end
	return true, nil
end

function snapshot.write_quick_board_target(pane_id, entry)
	local ok = snapshot.write_channel(quick_target_channel(pane_id), entry, "qt-" .. tostring(pane_id))
	return ok
end

function snapshot.remove_quick_board_target(pane_id)
	return snapshot.remove_channel(quick_target_channel(pane_id))
end

local function board_display_channel(pane_id)
	return snapshot.board_display_prefix .. "/" .. tostring(pane_id)
end

function snapshot.get_board_display_status(config, pane_id)
	local expected_root = type(config) == "table" and snapshot.normalize_dir(config.root)
	if not expected_root then
		return true, nil
	end
	local ok, record = snapshot.read_channel_status(board_display_channel(pane_id))
	if not ok then
		return false, nil
	end
	if type(record) == "table"
		and snapshot.normalize_dir(record.root) == expected_root
		and type(record.slug) == "string"
		and snapshot.project_dir(config, record.slug)
	then
		return true, record.slug, record
	end
	return true, nil
end

function snapshot.board_pane_project(config, pane)
	if pane and pane.block == snapshot.board_block then
		local ok, displayed = snapshot.get_board_display_status(config, pane.pane)
		return (ok and displayed) or snapshot.project_slug(config, pane.cwd)
	end
end

function snapshot.set_board_display(pane_id, record)
	local ok = snapshot.write_channel(board_display_channel(pane_id), record, "bd-" .. tostring(pane_id))
	return ok
end

function snapshot.remove_board_display(pane_id)
	return snapshot.remove_channel(board_display_channel(pane_id))
end

local days_before_month = { 0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334 }

local function days_before_year(year)
	local previous_year = year - 1
	return previous_year * 365 + previous_year // 4 - previous_year // 100 + previous_year // 400
end

local epoch_day = days_before_year(1970)

local function utc_seconds(stamp)
	if type(stamp) ~= "string" then
		return nil
	end
	local utc = stamp:gsub("%.%d+Z$", "Z")
	local year_text, month_text, day, hour, minute, second = utc:match("^(%d%d%d%d)%-(%d%d)%-(%d%d)T(%d%d):(%d%d):(%d%d)Z$")
	local year, month = tonumber(year_text), tonumber(month_text)
	local month_start = days_before_month[month]
	if not month_start then
		return nil
	end
	local year_start = days_before_year(year)
	local leap = days_before_year(year + 1) - year_start - 365
	local month_days = (days_before_month[month + 1] or 365) - month_start + (month == 2 and leap or 0)
	if year < 1 or tonumber(day) < 1 or tonumber(day) > month_days
		or tonumber(hour) > 23 or tonumber(minute) > 59 or tonumber(second) > 59
	then
		return nil
	end
	local leap_day = month > 2 and leap or 0
	local days = year_start - epoch_day + month_start + leap_day + tonumber(day) - 1
	return days * 86400 + tonumber(hour) * 3600 + tonumber(minute) * 60 + tonumber(second)
end

snapshot.utc_seconds = utc_seconds

function snapshot.local_time(stamp, options)
	local seconds = utc_seconds(stamp)
	if not seconds then
		return ""
	end
	options = options or {}
	local format = options.date and "%Y-%m-%d %H:%M" or "%H:%M:%S"
	if options.compact then
		local date, today = os.date("%Y-%m-%d", seconds), os.date("%Y-%m-%d")
		format = date == today and "%H:%M"
			or date:sub(1, 4) == today:sub(1, 4) and "%m-%d %H:%M" or "%Y-%m-%d %H:%M"
	end
	if options.offset == false then
		return os.date(format, seconds)
	end
	return (os.date(format .. " UTC%z", seconds):gsub("([+-]%d%d)(%d%d)$", "%1:%2"))
end

local function require_project(config, cwd)
	local slug = snapshot.project_slug(config, cwd)
	if not slug then
		error(translate("error.project_session"), 0)
	end
	return slug
end

local function node_executable(node)
	if type(node) == "string" then
		local prefix, formula = node:match("^(.*)/Cellar/([^/]+)/[^/]+/bin/node$")
		if prefix and not tern.fs.exists(node) then
			local stable = prefix .. "/opt/" .. formula .. "/bin/node"
			if tern.fs.exists(stable) then
				return stable
			end
		end
	end
	return node
end

-- TP sends its role table (src/core/roles.ts) with every dashboard snapshot. These values serve
-- until the first one arrives, or when a snapshot carries none.
local roles = {
	coordinator = { color = "red", priority = 6, tone = "error" },
	dispatcher = { color = "teal", priority = 5, tone = "info" },
	reviewer = { color = "green", priority = 4, tone = "success" },
	researcher = { color = "purple", priority = 3, tone = "pending" },
	triager = { color = "yellow", priority = 2, tone = "warning" },
	worker = { color = "blue", priority = 1, tone = "accent" },
}

local function use_roles(list)
	if type(list) ~= "table" then return end
	for _, role in list do
		if type(role) == "table" and type(role.id) == "string" and type(role.color) == "string"
			and type(role.priority) == "number" and type(role.tone) == "string" then
			local label = type(role.label) == "table" and type(role.label.en) == "string" and role.label.en or nil
			roles[role.id] = { color = role.color, priority = role.priority, tone = role.tone, label = label }
		end
	end
end

local function request(build_args, done, stdin)
	local ok, err = pcall(function()
		local config = snapshot.config()
		local args = { "--root", config.root, table.unpack(build_args(config)) }
		local argv = if config.tp then { config.tp, table.unpack(args) }
			else { node_executable(config.node), tern.plugin.dir .. "/../bin/tp.ts", table.unpack(args) }
		tern.process.run(argv, { timeout_ms = 30000, env = { TP_TERN = config.tern }, stdin = stdin }, function(result, cx)
			if result.status == 0 then
				local decoded, data = pcall(tern.json.decode, result.stdout)
				if decoded and type(data) == "table" then
					done(data, nil, cx)
				else
					done(nil, translate("error.invalid_data"))
				end
			else
				done(nil, result.timed_out and translate("error.tp_timeout") or result.stderr:gsub("%s+$", ""))
			end
		end)
	end)
	if not ok then
		done(nil, tostring(err))
	end
end

local function version_supported(data)
	return type(data) == "table" and (data.snapshotVersion == nil or data.snapshotVersion == 1)
end

function snapshot.resolve_board_project(cwd, done)
	local config
	request(function(cfg)
		config = cfg
		return { "list", "--all", "--json" }
	end, function(projects, err)
		if not projects then return done(nil, nil, err) end
		local by_slug = {}
		local normalized = snapshot.normalize_dir(cwd)
		for _, project in projects do
			local dir = snapshot.project_dir(config, project.slug)
			if dir then
				if normalized and (normalized == dir or normalized:sub(1, #dir + 1) == dir .. "/") then
					return done(project.slug, dir)
				end
				by_slug[project.slug] = dir
			end
		end
		local active = snapshot.active_project(config)
		local quick = config.quickProject and snapshot.project_slug(config, config.quickProject.dir)
		local slug = by_slug[active] and active or by_slug[quick] and quick or (#projects == 1 and projects[1].slug)
		if slug and by_slug[slug] then return done(slug, by_slug[slug]) end
		done(nil, nil, translate("error.project_session"))
	end)
end

local function board_args(config, slug)
	local args = { "dashboard" }
	if slug then table.insert(args, slug) end
	if config.frontend then
		table.insert(args, "--frontend")
		table.insert(args, config.frontend)
	end
	table.insert(args, "--json")
	return args
end

function snapshot.dashboard_project(data)
	if not version_supported(data) then return nil end
	local project = data.project
	if type(project) == "table" and type(project.slug) == "string" and type(project.name) == "string"
		and type(project.threads) == "table" and type(project.inbox) == "table" and type(project.activity) == "table" then
		return project
	end
end

function snapshot.quota_data(data)
	if version_supported(data) and type(data.sources) == "table" then return data end
end

function snapshot.focus_block(project, row)
	if not row or type(row.block) ~= "number" then return nil end
	if not project.ternFrontend then return row.block end
	for _, endpoint in type(project.frontends) == "table" and project.frontends or {} do
		if type(endpoint) == "table" and endpoint.id == project.ternFrontend and endpoint.available
			and type(endpoint.operations) == "table" and table.find(endpoint.operations, "focus") then
			return row.block
		end
	end
end

function snapshot.focus_url(block, slug)
	local url = "tern://tp-dashboard/focus/" .. block
	return slug and (url .. "?project=" .. slug) or url
end

function snapshot.load_all(done)
	request(function(config)
		return board_args(config)
	end, function(data, err, cx)
		if data and (not version_supported(data) or type(data.projects) ~= "table") then
			done(nil, translate("error.invalid_board"))
		else
			use_roles(data and data.roles)
			done(data, err, cx)
		end
	end)
end

function snapshot.load_project(cwd, done)
	request(function(config)
		return board_args(config, require_project(config, cwd))
	end, function(data, err)
		local project = snapshot.dashboard_project(data)
		if data and not project then
			done(nil, translate("error.invalid_board"))
		else
			use_roles(data and data.roles)
			done(project, err, data and data.updated)
		end
	end)
end

function snapshot.load_quota(done)
	request(function()
		return { "quota", "--json" }
	end, function(data, err)
		if data and not snapshot.quota_data(data) then
			done(nil, translate("error.invalid_data"))
		else
			done(data, err)
		end
	end)
end

function snapshot.coordinator_status(cwd, done)
	request(function(config)
		return { "view", "snapshot", require_project(config, cwd), "coordinator", "--json" }
	end, done)
end

function snapshot.open_coordinator(cwd, done)
	request(function(config)
		return { "open", require_project(config, cwd), "--coordinator-only", "--frontend", "cli", "--no-ticker", "--json" }
	end, done)
end

local function prompt_agent(role, cwd, text, done, request_id)
	request(function(config)
		local args = { role, "prompt", require_project(config, cwd), "--text-file", "-" }
		if request_id then
			table.insert(args, "--request-id")
			table.insert(args, request_id)
		end
		table.insert(args, "--json")
		return args
	end, function(data, err)
		if data and data.state == "queued" then done()
		else done(err and err ~= "" and err or translate("error.invalid_data")) end
	end, text)
end

local ready_agent = { idle = true, working = true, blocked = true }

function snapshot.dispatcher_enabled(project)
	local dispatcher = project and project.dispatcher
	return type(dispatcher) == "table" and dispatcher.enabled == true
end

function snapshot.send_to_coordinator(cwd, text, done, request_id)
	local function prompt()
		prompt_agent("coordinator", cwd, text, done, request_id)
	end
	snapshot.coordinator_status(cwd, function(data, err)
		if not data or type(data.state) ~= "string" then
			done(err and err ~= "" and err or translate("error.invalid_data"))
		elseif ready_agent[data.state] then
			prompt()
		else
			-- Open waits for the session to be ready before a prompt can be submitted.
			snapshot.open_coordinator(cwd, function(opened, open_error)
				if opened and type(opened.coordinator) == "table" and ready_agent[opened.coordinator.state] then prompt()
				else done(open_error and open_error ~= "" and open_error or translate("error.coordinator_unready")) end
			end)
		end
	end)
end

function snapshot.send_to_dispatcher(cwd, text, done, request_id)
	local function prompt()
		prompt_agent("dispatcher", cwd, text, done, request_id)
	end
	request(function(config)
		return { "dispatcher", "status", require_project(config, cwd), "--json" }
	end, function(data, err)
		if not data or type(data.state) ~= "string" then
			done(err and err ~= "" and err or translate("error.invalid_data"))
		elseif data.enabled ~= true then
			done(translate("dispatcher.disabled"))
		elseif ready_agent[data.state] and not data.stopping then
			prompt()
		else
			request(function(config)
				return { "dispatcher", "start", require_project(config, cwd), "--if-enabled", "--json" }
			end, function(opened, open_error)
				if opened and opened.enabled == true and ready_agent[opened.state] then prompt()
				else done(open_error and open_error ~= "" and open_error or translate("dispatcher.unready")) end
			end)
		end
	end)
end

function snapshot.attach_coordinator(cwd, done)
	request(function(config)
		return { "coordinator", "attach", require_project(config, cwd), "--frontend", config.frontend or "tern", "--json" }
	end, done)
end

function snapshot.attach_dispatcher(cwd, done)
	request(function(config)
		return { "dispatcher", "attach", require_project(config, cwd), "--frontend", config.frontend or "tern", "--json" }
	end, done)
end

function snapshot.attach_block(cwd, block, done)
	snapshot.load_project(cwd, function(project, err)
		if not project then return done(nil, err) end
		local args, target
		if project.coordinator and project.coordinator.block == block then
			args = { "coordinator", "attach", project.slug }
			target = project.coordinator
		elseif project.dispatcher and project.dispatcher.block == block then
			args = { "dispatcher", "attach", project.slug }
			target = project.dispatcher
		else
			for _, thread in project.threads do
				if thread.block == block then
					args = { "thread", "attach", project.slug, thread.id }
					target = thread
					break
				end
			end
		end
		if not args then return done(nil, translate("error.refresh_session")) end
		if target.state and target.state ~= "starting" and not ready_agent[target.state] then return done(block) end
		request(function(config)
			table.insert(args, "--frontend")
			table.insert(args, config.frontend or "tern")
			table.insert(args, "--json")
			return args
		end, function(data, attach_error)
			local view = data and data.view
			if type(view) == "table" and type(view.block) == "number" then done(view.block)
			elseif data and not data.viewError and not attach_error then done(block)
			else done(nil, attach_error or (data and data.viewError) or translate("error.focus_session")) end
		end)
	end)
end

function snapshot.resolve_gate(cwd, id, action, choice, done)
	request(function(config)
		local args = { "gate", "resolve", require_project(config, cwd), id, "--action", action }
		if choice then table.insert(args, "--choice=" .. choice) end
		table.insert(args, "--json")
		return args
	end, done)
end

function snapshot.activity(cwd, action, id, done)
	request(function(config)
		return { "activity", action, require_project(config, cwd), id, "--json" }
	end, done)
end

function snapshot.update_repos(cwd, action, paths, done)
	request(function(config)
		return { "set", require_project(config, cwd), "repos." .. action, "--json", "--", table.unpack(paths) }
	end, done)
end

function snapshot.role_color(role)
	return (roles[role] or roles.worker).color
end

-- Which role names a tab that several share; the highest wins.
function snapshot.role_priority(role)
	return (roles[role] or roles.worker).priority
end

function snapshot.role_badge(role)
	role = roles[role] and role or "worker"
	return {
		text = translate("role." .. role, { default = roles[role].label or role }),
		tone = roles[role].tone,
		role = "tp.thread.role",
	}
end

function snapshot.pr_label(pr, locale)
	local number = string.match(pr.url, "/(%d+)$")
	local state = type(pr.state) == "string" and "pr." .. pr.state or "pr.pending"
	local review = pr.state == "OPEN" and type(pr.review) == "string" and "pr." .. pr.review
	local key = review and i18n.has(review, locale) and review or state
	return "#" .. number .. " " .. translate(key, {
		locale = locale, default = translate("pr.pending", { locale = locale }),
	})
end

return snapshot
