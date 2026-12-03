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

function snapshot.load(done)
	local ok, err = pcall(function()
		local config = snapshot.config()
		local argv = { config.node, tern.plugin.dir .. "/../bin/tp.mjs", "--root", config.root, "dashboard", "--json" }
		tern.process.run(argv, { timeout_ms = 30000, env = { TP_TERN = config.tern } }, function(result, cx)
			if result.status == 0 then
				local decoded, data = pcall(tern.json.decode, result.stdout)
				if decoded and type(data) == "table" and type(data.projects) == "table" then
					done(data, nil, cx)
				else
					done(nil, "TP 返回了无效的看板数据。")
				end
			else
				done(nil, result.timed_out and "读取 TP 数据超时。" or result.stderr:gsub("%s+$", ""))
			end
		end)
	end)
	if not ok then
		done(nil, tostring(err))
	end
end

function snapshot.pr_label(pr, language)
	local labels = pr_labels[language or "zh"]
	local number = string.match(pr.url, "/(%d+)$")
	local state = (pr.state == "OPEN" and labels.reviews[pr.review]) or labels.states[pr.state] or labels.pending
	return "#" .. number .. (state and " " .. state or "")
end

return snapshot
