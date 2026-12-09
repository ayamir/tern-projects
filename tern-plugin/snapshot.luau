local snapshot = {
	poll_ms = 30000,
	follow_ms = 500,
	idle_follow_ms = 2000,
	window_sync_ms = 1000,
	active_project_key = "active_project",
	board_window_prefix = "board_window:",
	quick_board_panes_key = "quick_board_panes",
	quick_board_targets_key = "quick_board_targets",
	active_open_token = "@active",
}
local config_path = tern.plugin.data .. "/tp.json"
local i18n = tern.i18n
local translate = i18n.t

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

function snapshot.get_board_window(config, slug)
	local key = snapshot.board_window_key(config, slug)
	if not key then
		return nil
	end
	local value = snapshot.kv_get(key)
	if type(value) == "string" then
		return value
	end
end

function snapshot.set_board_window(config, slug, win_key)
	local key = snapshot.board_window_key(config, slug)
	if not key or type(win_key) ~= "string" then
		return false
	end
	local ok, current = snapshot.kv_get_status(key)
	if ok and current == win_key then
		return true
	end
	return snapshot.kv_set(key, win_key)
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
	local record = snapshot.kv_get(snapshot.active_project_key)
	return snapshot.active_project_from_record(config, record)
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
	local leap_day = month > 2 and days_before_year(year + 1) - year_start - 365 or 0
	local days = year_start - epoch_day + month_start + leap_day + tonumber(day) - 1
	return days * 86400 + tonumber(hour) * 3600 + tonumber(minute) * 60 + tonumber(second)
end

function snapshot.local_time(stamp, options)
	local seconds = utc_seconds(stamp)
	if not seconds then
		return ""
	end
	options = options or {}
	local format = options.date and "%Y-%m-%d %H:%M" or "%H:%M:%S"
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

local function request(build_args, done)
	local ok, err = pcall(function()
		local config = snapshot.config()
		local args = { "--root", config.root, table.unpack(build_args(config)) }
		local argv = if config.tp then { config.tp, table.unpack(args) }
			else { node_executable(config.node), tern.plugin.dir .. "/../bin/tp.ts", table.unpack(args) }
		tern.process.run(argv, { timeout_ms = 30000, env = { TP_TERN = config.tern } }, function(result, cx)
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

function snapshot.load_all(done)
	request(function()
		return { "dashboard", "--json" }
	end, function(data, err, cx)
		if data and type(data.projects) ~= "table" then
			done(nil, translate("error.invalid_board"))
		else
			done(data, err, cx)
		end
	end)
end

function snapshot.load_project(cwd, done)
	request(function(config)
		return { "dashboard", require_project(config, cwd), "--json" }
	end, function(data, err)
		if data and type(data.project) ~= "table" then
			done(nil, translate("error.invalid_board"))
		else
			done(data and data.project, err, data and data.updated)
		end
	end)
end

function snapshot.load_quota(done)
	request(function()
		return { "quota", "--json" }
	end, function(data, err)
		if data and type(data.sources) ~= "table" then
			done(nil, translate("error.invalid_data"))
		else
			done(data, err)
		end
	end)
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

local role_colors = { coordinator = "red", reviewer = "green", researcher = "purple", worker = "blue" }
local badge_tones = { red = "error", green = "success", purple = "pending", blue = "accent" }

function snapshot.role_color(role)
	return role_colors[role] or role_colors.worker
end

function snapshot.role_badge(role)
	role = role_colors[role] and role or "worker"
	return {
		text = translate("role." .. role),
		tone = badge_tones[snapshot.role_color(role)],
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
