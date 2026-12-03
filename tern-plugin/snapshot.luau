local snapshot = { poll_ms = 30000 }
local config_path = tern.plugin.data .. "/tp.json"
local pr_labels = {
	zh = {
		states = { OPEN = "开放", MERGED = "已合并", CLOSED = "已关闭" },
		reviews = { APPROVED = "已批准", CHANGES_REQUESTED = "需修改", REVIEW_REQUIRED = "待审查" },
	},
	en = {
		states = { OPEN = "Open", MERGED = "Merged", CLOSED = "Closed" },
		reviews = { APPROVED = "Approved", CHANGES_REQUESTED = "Changes requested", REVIEW_REQUIRED = "Review required" },
		pending = "Pending sync",
	},
}

function snapshot.config()
	if not tern.fs.exists(config_path) then
		error("请在 TP 仓库运行 node bin/tp.mjs dashboard install。", 0)
	end
	return tern.json.decode(tern.fs.read(config_path))
end

function snapshot.project_dir(config, slug)
	if type(slug) == "string" and #slug <= 40 and slug:match("^[a-z0-9][a-z0-9-]*$") then
		return config.root:gsub("/+$", "") .. "/" .. slug
	end
end

function snapshot.project_slug(config, cwd)
	local slug = cwd and cwd:match("/([^/]+)$")
	if slug and snapshot.project_dir(config, slug) == cwd then
		return slug
	end
end

local month_days = { 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31 }

local function next_date(year, month, day)
	local leap_day = month == 2 and year % 4 == 0 and (year % 100 ~= 0 or year % 400 == 0)
	if day < month_days[month] + (leap_day and 1 or 0) then
		return year, month, day + 1
	end
	if month < 12 then
		return year, month + 1, 1
	end
	return year + 1, 1, 1
end

function snapshot.time_utc8(stamp, include_date)
	if type(stamp) ~= "string" then
		return ""
	end
	local year, month, day, hour, minute, second = stamp:match("^(%d%d%d%d)%-(%d%d)%-(%d%d)T(%d%d):(%d%d):(%d%d)%.?%d*Z$")
	if not year then
		return ""
	end
	local shifted_hour = tonumber(hour) + 8
	if not include_date then
		return string.format("%02d:%s:%s UTC+8", shifted_hour % 24, minute, second)
	end
	local date_year, date_month, date_day = tonumber(year), tonumber(month), tonumber(day)
	if shifted_hour >= 24 then
		date_year, date_month, date_day = next_date(date_year, date_month, date_day)
	end
	return string.format("%04d-%02d-%02d %02d:%s UTC+8", date_year, date_month, date_day, shifted_hour % 24, minute)
end

local function require_project(config, cwd)
	local slug = snapshot.project_slug(config, cwd)
	if not slug then
		error("请从 TP 项目的 Tern 会话打开看板。", 0)
	end
	return slug
end

local function request(build_args, done)
	local ok, err = pcall(function()
		local config = snapshot.config()
		local argv = { config.node, tern.plugin.dir .. "/../bin/tp.mjs", "--root", config.root, table.unpack(build_args(config)) }
		tern.process.run(argv, { timeout_ms = 30000, env = { TP_TERN = config.tern } }, function(result, cx)
			if result.status == 0 then
				local decoded, data = pcall(tern.json.decode, result.stdout)
				if decoded and type(data) == "table" then
					done(data, nil, cx)
				else
					done(nil, "TP 返回了无效的数据。")
				end
			else
				done(nil, result.timed_out and "TP 响应超时。" or result.stderr:gsub("%s+$", ""))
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
			done(nil, "TP 返回了无效的看板数据。")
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
			done(nil, "TP 返回了无效的看板数据。")
		else
			done(data and data.project, err, data and data.updated)
		end
	end)
end

function snapshot.activity(cwd, action, id, done)
	request(function(config)
		return { "activity", action, require_project(config, cwd), id, "--json" }
	end, done)
end

function snapshot.pr_label(pr, language)
	local labels = pr_labels[language or "zh"]
	local number = string.match(pr.url, "/(%d+)$")
	local state = (pr.state == "OPEN" and labels.reviews[pr.review]) or labels.states[pr.state] or labels.pending
	return "#" .. number .. (state and " " .. state or "")
end

return snapshot
