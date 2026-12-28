local ui = tern.ui
local translate = tern.i18n.t
local snapshot = require("./snapshot")
local activity = require("./activity")
local quota = require("./quota")
local repositories = require("./repositories")
local governance = require("./governance")
local gates = require("./gates")
local tracks = require("./tracks")
local board_runs = {}
local pages = { "overview", "tracks", "activity", "repositories", "quota" }

local groups = {
	{ id = "waiting-on-you", tone = "warning" },
	{ id = "ready-for-review", tone = "accent" },
	{ id = "landing", tone = "success" },
	{ id = "working", tone = "info" },
	{ id = "idle", tone = "muted" },
	{ id = "deferred", tone = "muted" },
}
local group_order = {}
for index, group in groups do
	group_order[group.id] = index
end

-- Sortable thread columns, each with the direction a first click gives it.
local first_dir = { thread = "desc", updated = "desc", group = "asc" }

local function parse_sort(value)
	if type(value) == "table" and first_dir[value.col] and (value.dir == "asc" or value.dir == "desc") then
		return { col = value.col, dir = value.dir }
	end
end

-- Zero-padded, so t-10000 follows t-9999; an ID of another shape compares as text.
local function id_key(id)
	local number = id:match("^t%-(%d+)$")
	return number and string.format("t-%012d", tonumber(number)) or id
end

-- Ties go newest first under Status, then highest ID first, whichever the direction.
local function sort_threads(rows, sort)
	table.sort(rows, function(first, second)
		local a, b = first.keys[sort.col], second.keys[sort.col]
		if a ~= b then
			if sort.dir == "asc" then return a < b end
			return a > b
		end
		if sort.col == "group" and first.keys.updated ~= second.keys.updated then
			return first.keys.updated > second.keys.updated
		end
		return first.keys.thread > second.keys.thread
	end)
end

local function state_label(state)
	return translate("state." .. state, { default = state })
end

local function cancel_timer(state, field)
	local handle = state[field]
	if handle then
		handle:cancel()
		state[field] = nil
	end
end

local function stop_state(state)
	cancel_timer(state, "timer")
	cancel_timer(state, "follow_timer")
end

local function live(state)
	if board_runs[state.cx.pane] ~= state then
		return false
	end
	for _, pane in tern.pane.list() do
		if pane.pane == state.cx.pane then
			return true
		end
	end
	stop_state(state)
	board_runs[state.cx.pane] = nil
	snapshot.remove_board_display(state.cx.pane)
	return false
end

local function read_config_quiet()
	local ok, config = pcall(snapshot.config)
	if ok and type(config) == "table" then
		return config
	end
end

local function parse_args(args)
	local follow = false
	local publish_id = nil
	local legacy_seq = nil
	local instance_id = nil
	if type(args) == "table" then
		local index = 1
		while index <= #args do
			local arg = args[index]
			if arg == "--follow" then
				follow = true
			elseif arg == "--publish-id" then
				local value = args[index + 1]
				if type(value) == "string" then
					publish_id = value
				end
				index += 1
			elseif arg == "--seq" then
				local parsed = tonumber(args[index + 1])
				if parsed then
					legacy_seq = parsed
				end
				index += 1
			elseif arg == "--instance" then
				local value = args[index + 1]
				if type(value) == "string" and value ~= "" then
					instance_id = value
				end
				index += 1
			end
			index += 1
		end
	end
	return follow, publish_id, legacy_seq, instance_id
end

local function follow_status(state)
	if state.explicit_follow == true then
		return true, true
	end
	local ok, panes = snapshot.read_quick_board_panes_status()
	if not ok then
		return false, false
	end
	return true, type(panes) == "table" and panes[tostring(state.cx.pane)] == true
end

local function is_following(state)
	local ok, following = follow_status(state)
	return ok and following
end

local function record_displayed_project(state, config)
	local cfg = config or read_config_quiet()
	local root = cfg and snapshot.normalize_dir(cfg.root)
	local slug = (state.data and state.data.slug) or state.slug
	if not root or not slug or not snapshot.project_dir(cfg, slug) then
		return
	end
	if not state.display_dirty and state.displayed_root == root and state.displayed_slug == slug and state.displayed_cwd == state.cwd then
		return
	end
	if snapshot.set_board_display(state.cx.pane, {
		root = root,
		slug = slug,
		cwd = state.cwd,
		pane = state.cx.pane,
	}) then
		state.displayed_root = root
		state.displayed_slug = slug
		state.displayed_cwd = state.cwd
		state.display_dirty = false
	else
		state.display_dirty = true
	end
end

local refresh
local sync_follow

local function switch_project(state, slug, cwd, opts)
	opts = opts or {}
	local changed = state.cwd ~= cwd or state.slug ~= slug
	if opts.clear_followed_publish_id then
		state.followed_publish_id = nil
	elseif opts.followed_publish_id ~= nil then
		state.followed_publish_id = opts.followed_publish_id
	end
	if opts.legacy_target_seq ~= nil then
		state.legacy_target_seq = opts.legacy_target_seq
	elseif opts.target_seq ~= nil then
		state.target_seq = opts.target_seq
	end
	if not changed then
		if opts.save then
			state.cx:save()
		end
		record_displayed_project(state, opts.config)
		return false
	end
	cancel_timer(state, "timer")
	repositories.blur(state, state.cx)
	state.project_version = (state.project_version or 0) + 1
	state.request_id = (state.request_id or 0) + 1
	state.cwd = cwd
	state.slug = slug
	state.data = nil
	state.error = nil
	state.updated = nil
	state.loading = false
	state.activity_selection = nil
	state.activity_query = nil
	state.activity_page = nil
	state.activity_filter_focused = false
	state.repo_editor = nil
	state.tracks_expanded = {}
	state.tracks_filter = nil
	state.tracks_error = nil
	state.tracks_attaching = nil
	state.cx:save()
	if opts.refresh ~= false then
		refresh(state, true)
		state.cx:render()
	end
	record_displayed_project(state, opts.config)
	return true
end

sync_follow = function(state, do_refresh)
	if state.display_dirty then
		record_displayed_project(state)
	end
	local ok_follow, following = follow_status(state)
	if not ok_follow then
		return false
	end
	if not following then
		local drifted = state.home_cwd ~= nil and (state.cwd ~= state.home_cwd or state.slug ~= state.home_slug)
		if drifted then
			return switch_project(state, state.home_slug, state.home_cwd, {
				clear_followed_publish_id = true,
				refresh = do_refresh,
				save = true,
			})
		end
		if state.followed_publish_id ~= nil then
			state.followed_publish_id = nil
			state.cx:save()
		end
		return false
	end

	local ok_target, target = snapshot.read_quick_board_target_status(state.cx.pane)
	local target_is_legacy = type(target) == "table" and target.from_legacy_kv == true
	local known_target_seq
	if target_is_legacy then
		known_target_seq = state.legacy_target_seq
	else
		known_target_seq = state.target_seq
	end
	local has_new_target = ok_target
		and type(target) == "table"
		and type(target.seq) == "number"
		and target.seq ~= known_target_seq
	local ok_active, active_record = snapshot.read_active_project_record_status()
	local has_new_active = ok_active
		and type(active_record) == "table"
		and type(active_record.publish_id) == "string"
		and active_record.publish_id ~= ""
		and active_record.publish_id ~= state.followed_publish_id

	if not has_new_target and not has_new_active then
		return false
	end

	local config = read_config_quiet()
	if not config then
		return false
	end

	local expected_root = snapshot.normalize_dir(config.root)
	if has_new_target then
		local target_root = snapshot.normalize_dir(target.root)
		local valid_root = expected_root ~= nil and target_root == expected_root
		if valid_root then
			local seq_field = target_is_legacy and "legacy_target_seq" or "target_seq"
			if target.explicit == true then
				local target_cwd = snapshot.project_dir(config, target.slug)
				if target_cwd then
					local lock_pub = type(target.follow_publish_id) == "string" and target.follow_publish_id or ""
					local active_slug, active_cwd, active_pub = snapshot.active_project_from_record(config, active_record)
					if active_slug and active_cwd and active_pub and active_pub ~= lock_pub then
						local opts = {
							followed_publish_id = active_pub,
							refresh = do_refresh,
							save = true,
							config = config,
						}
						opts[seq_field] = target.seq
						return switch_project(state, active_slug, active_cwd, opts)
					end
					local opts = {
						followed_publish_id = lock_pub,
						refresh = do_refresh,
						save = true,
						config = config,
					}
					opts[seq_field] = target.seq
					return switch_project(state, target.slug, target_cwd, opts)
				end
			else
				state[seq_field] = target.seq
				state.followed_publish_id = nil
				local active_slug, active_cwd, active_pub = snapshot.active_project_from_record(config, active_record)
				if active_slug and active_cwd and active_pub then
					local opts = {
						followed_publish_id = active_pub,
						refresh = do_refresh,
						save = true,
						config = config,
					}
					opts[seq_field] = target.seq
					return switch_project(state, active_slug, active_cwd, opts)
				end
				local target_cwd = snapshot.project_dir(config, target.slug)
				if target_cwd then
					local opts = {
						clear_followed_publish_id = true,
						refresh = do_refresh,
						save = true,
						config = config,
					}
					opts[seq_field] = target.seq
					return switch_project(state, target.slug, target_cwd, opts)
				end
				state.cx:save()
			end
		end
	end

	local active_slug, active_cwd, active_pub = snapshot.active_project_from_record(config, active_record)
	if active_slug and active_cwd and active_pub and active_pub ~= state.followed_publish_id then
		if active_cwd ~= state.cwd or active_slug ~= state.slug then
			return switch_project(state, active_slug, active_cwd, {
				followed_publish_id = active_pub,
				refresh = do_refresh,
				save = true,
				config = config,
			})
		end
		state.followed_publish_id = active_pub
		state.cx:save()
	end
	return false
end

local function schedule_follow(state)
	cancel_timer(state, "follow_timer")
	local delay = is_following(state) and snapshot.follow_ms or snapshot.idle_follow_ms
	state.follow_timer = tern.timer(delay, function()
		state.follow_timer = nil
		if not live(state) then
			return
		end
		sync_follow(state, true)
		if board_runs[state.cx.pane] == state then
			schedule_follow(state)
		end
	end)
end

refresh = function(state, force)
	if not force and sync_follow(state, true) then
		return
	end
	if state.page == "quota" then
		quota.load(state, live)
	end
	if state.loading and not force then
		return
	end
	cancel_timer(state, "timer")
	state.request_id = (state.request_id or 0) + 1
	local req_id = state.request_id
	local req_cwd = state.cwd
	local req_version = state.project_version
	state.loading = true
	local repos = state.data and state.data.repos
	local function current()
		return live(state) and state.request_id == req_id and state.cwd == req_cwd and state.project_version == req_version
	end
	local function complete(data, err, updated)
		if not current() then
			return
		end
		state.loading = false
		if data then
			if state.data and state.data.repos ~= repos then
				data.repos = state.data.repos
			end
			state.data = data
			state.slug = data.slug or state.slug
			state.error = nil
			state.updated = updated
			if state.page == "activity" then
				activity.load(state, live)
			end
		else
			state.error = err and err ~= "" and err or translate("error.invalid_board")
		end
		state.cx:render()
		record_displayed_project(state)
		cancel_timer(state, "timer")
		state.timer = tern.timer(snapshot.poll_ms, function()
			state.timer = nil
			if live(state) then
				refresh(state)
			end
		end)
	end
	if not state.resolve_home then
		snapshot.load_project(req_cwd, complete)
		return
	end
	snapshot.resolve_board_project(req_cwd, function(slug, cwd, err)
		if not current() then return end
		if not cwd then return complete(nil, err) end
		state.resolve_home = nil
		state.home_cwd, state.home_slug = cwd, slug
		state.cwd, state.slug = cwd, slug
		req_cwd = cwd
		state.cx:save()
		record_displayed_project(state)
		snapshot.load_project(cwd, complete)
	end)
end

local function refresh_page(state)
	if state.page == "quota" then
		quota.load(state, live, true)
	else
		refresh(state)
	end
end

local function section(heading, count)
	return ui.text({ ui.span(heading, "strong"), ui.span("  " .. count, "num muted") })
end

local function workspace_label(repo, branch)
	local repository = repo:match("[^/]+$") or repo
	return type(branch) == "string" and branch ~= "" and repository .. " · " .. branch or repository
end

local function claim_rows(project, nodes)
	if type(project.claims) ~= "table" or #project.claims == 0 then return end
	local rows = { section(translate("board.claims"), #project.claims) }
	for _, claim in project.claims do
		local scope = workspace_label(claim.repo, claim.branch)
		local owner = claim.owner and " · " .. claim.owner or ""
		table.insert(rows, ui.text({ ui.span(claim.id .. "  ", "num muted"), ui.span(scope, "strong"),
			ui.span(owner .. " · " .. claim.note:gsub("%s+", " "), "muted") }))
	end
	table.insert(nodes, ui.node("col", { key = "claims", gap = "xs" }, rows))
end

local function focus_action(block, slug)
	if slug then
		return string.format("focus:%s:%.0f", slug, block)
	end
	return string.format("focus:%.0f", block)
end

local function session_cell(label, block, slug)
	if block then
		return { button = { text = label, act = focus_action(block, slug), variant = "quiet" } }
	end
	return ""
end

local function thread_cell(thread, block, slug)
	if block then
		return session_cell(thread.id .. "  " .. thread.title, block, slug)
	end
	return {
		text = { ui.span(thread.id .. "  ", thread.pinned and "accent" or "num muted"), ui.span(thread.title) },
		title = thread.title,
	}
end

local function status_cell(label, tone)
	return { badge = { text = label, tone = tone } }
end

local function updated_cell(stamp)
	local shown = snapshot.local_time(stamp, { date = true, offset = false })
	if shown == "" then
		return ui.span("—", "muted")
	end
	return { text = shown, title = snapshot.local_time(stamp, { date = true }) }
end

local function pr_links(thread)
	local links = {}
	for _, kind in { "pr", "reviewedPr" } do
		local pr = thread[kind]
		if pr then
			if #links > 0 then
				table.insert(links, "  ")
			end
			local label = snapshot.pr_label(pr)
			table.insert(links, ui.link(kind == "reviewedPr" and translate("pr.reviewed", { label = label }) or label, pr.url))
		end
	end
	return #links > 0 and links or ui.span("—", "muted")
end

local function thread_progress(thread)
	local detail = thread.error or (thread.progress and thread.progress.activity)
	local percent = thread.progress and thread.progress.percent
	if thread.error then
		return { text = ui.span(detail, "error"), title = detail }
	end
	if thread.state == "deferred" and thread.research then
		local commit = thread.research.lastChecked
		if type(commit) == "string" then return {
			text = { ui.span(translate("board.last_checked") .. "  ", "muted"), ui.span(string.sub(commit, 1, 10), "num") },
			title = commit,
		} end
	end
	if type(percent) == "number" then
		return {
			text = { ui.span(tostring(percent) .. "%", "num"), ui.span("  " .. (detail or ""), "muted") },
			title = detail,
		}
	end
	return ui.span(state_label(thread.state), "muted")
end

local function launch_detail(launch)
	local lines = {}
	for _, view in type(launch.views) == "table" and launch.views or {} do
		if type(view) == "table" and type(view.frontendId) == "string" and type(view.viewId) == "string" and type(view.kind) == "string" then
			table.insert(lines, view.frontendId .. " · " .. translate("view." .. view.kind, { default = view.kind }) .. " " .. view.viewId)
		end
	end
	for _, request in type(launch.interactions) == "table" and launch.interactions or {} do
		if type(request) == "table" then
			local description = request.title or request.message or request.id
			if type(description) == "string" then
				local kind = type(request.kind) == "string" and translate("interaction." .. request.kind, { default = request.kind })
				table.insert(lines, kind and (kind .. " · " .. description) or description)
			end
		end
	end
	return table.concat(lines, "\n")
end

local function labels(values)
	local parts = {}
	for _, value in type(values) == "table" and values or {} do
		if type(value) == "string" then table.insert(parts, value) end
	end
	return table.concat(parts, ", ")
end

local dispatcher_attachable = { starting = true, idle = true, working = true, blocked = true }

local function attach_dispatcher(state, slug)
	local cwd = state.cwd
	if state.page ~= "overview" or state.slug ~= slug or not snapshot.dispatcher_enabled(state.data)
		or not dispatcher_attachable[state.data.dispatcher.state] or state.dispatcher_attaching == cwd then return end
	state.dispatcher_attaching = cwd
	state.dispatcher_error = nil
	state.cx:render()
	snapshot.attach_dispatcher(cwd, function(data, err)
		if state.dispatcher_attaching == cwd then state.dispatcher_attaching = nil end
		if not live(state) or state.cwd ~= cwd or state.slug ~= slug or state.page ~= "overview" then return end
		local view = data and data.view
		local block = type(view) == "table" and view.block
		if type(block) == "number" then
			state.cx:open(snapshot.focus_url(block, slug))
		else
			local detail = err and err ~= "" and err or (data and data.viewError) or translate("error.focus_session")
			state.dispatcher_error = { cwd = cwd, message = translate("dispatcher.attach_failed", { detail = detail }) }
		end
		state.cx:render()
	end)
end

local function board_view(state, nodes)
	local project = state.data
	local slug = project.slug
	if snapshot.dispatcher_enabled(project) then
		local dispatcher = project.dispatcher
		local status = state_label(dispatcher.state or "unknown")
		if dispatcher.profile then status = dispatcher.profile .. " · " .. status end
		local dispatcher_badge = snapshot.role_badge("dispatcher")
		dispatcher_badge.key = "dispatcher-role"
		table.insert(nodes, ui.node("row", { key = "dispatcher", align = "center", gap = "sm", wrap = true }, {
			ui.node("badge", dispatcher_badge),
			ui.text({ ui.span(status, "muted") }),
			ui.button(translate("dispatcher.attach"), {
				variant = "quiet", size = "sm", disabled = not dispatcher_attachable[dispatcher.state] or state.dispatcher_attaching == state.cwd,
				actions = { click = "dispatcher:attach:" .. slug },
			}),
		}))
		if state.dispatcher_error and state.dispatcher_error.cwd == state.cwd then
			table.insert(nodes, ui.text({ ui.span(state.dispatcher_error.message, "error") }))
		end
	end
	gates.view(state, nodes)
	claim_rows(project, nodes)
	local coordinator = project.coordinator
	if project.error or not coordinator then
		table.insert(nodes, ui.text({ ui.span(project.error or translate("error.invalid_board"), "error") }))
		governance.view(state, nodes)
		return
	end
	local coordinator_badge = snapshot.role_badge("coordinator")
	coordinator_badge.key = "coordinator"
	local coordinator_widget = "badge"
	local coordinator_block = snapshot.focus_block(project, coordinator)
	if coordinator_block then
		coordinator_widget = "button"
		coordinator_badge.variant = "quiet"
		coordinator_badge.size = "sm"
		coordinator_badge.actions = { click = focus_action(coordinator_block, slug) }
	end
	local project_status = translate("state." .. (project.status or "unknown"), { default = translate("state.unknown") })
	table.insert(nodes, ui.row({
		ui.badge(project_status, project.status == "active" and "success" or "muted"),
		ui.node(coordinator_widget, coordinator_badge),
		ui.text({ ui.span(state_label(coordinator.state) .. " · " .. coordinator.profile, "muted") }),
	}))
	local coordinator_detail = launch_detail(coordinator)
	if coordinator_detail ~= "" then
		table.insert(nodes, ui.text({ ui.span(coordinator_detail, "muted") }))
	end
	local shown = {}
	for _, issue in type(project.viewErrors) == "table" and project.viewErrors or {} do
		if type(issue) == "table" and type(issue.message) == "string" then
			shown[issue.message] = true
			local source = tostring(issue.frontendId or issue.adapter or "")
			if type(issue.endpointKey) == "string" then source ..= " (" .. issue.endpointKey .. ")" end
			local message = source ~= "" and (source .. " · " .. issue.message) or issue.message
			table.insert(nodes, ui.text({ ui.span(message, "warning") }))
		end
	end
	if project.warning and not shown[project.warning] then
		table.insert(nodes, ui.text({ ui.span(project.warning, "warning") }))
	end
	if coordinator.error and coordinator.error ~= project.warning then
		table.insert(nodes, ui.text({ ui.span(coordinator.error, "error") }))
	end

	local threads, inbox, totals, workspaces = {}, {}, {}, {}
	for _, thread in project.threads do
		local rank = group_order[thread.group] or #groups
		local group = groups[rank]
		local block = snapshot.focus_block(project, thread)
		local detail = launch_detail(thread)
		local role = snapshot.role_badge(thread.role)
		if thread.interactive == true then
			role.text = translate("board.interactive")
			if type(thread.repo) == "string" and thread.repo ~= "" then
				workspaces[thread.id] = { text = workspace_label(thread.repo, thread.branch), title = thread.repo }
			end
		end
		totals[rank] = (totals[rank] or 0) + 1
		local keys = { thread = id_key(thread.id), group = rank, updated = thread.updated or "" }
		table.insert(threads, { id = thread.id, keys = keys, cells = {
			thread_cell(thread, block, slug),
			{ badge = role },
			status_cell(translate("group." .. group.id), group.tone),
			thread_progress(thread), pr_links(thread),
			block and session_cell(translate("board.session"), block, slug)
				or thread.research and thread.research.github and { ui.link("GitHub", thread.research.github) } or "",
			detail ~= "" and { text = detail, title = detail } or "",
			updated_cell(thread.updated),
		} })
	end
	for _, item in project.inbox do
		table.insert(inbox, { id = item.id, cells = { { text = item.summary, title = item.summary } } })
	end

	local stats = {}
	for index = 1, 4 do
		local group = groups[index]
		local count = totals[index] or 0
		table.insert(stats, {
			label = translate("group." .. group.id), value = tostring(count), tone = count > 0 and group.tone or "muted",
		})
	end
	table.insert(nodes, ui.stats(stats))
	sort_threads(threads, state.thread_sort)
	table.sort(inbox, function(first, second)
		return first.id > second.id
	end)
	table.insert(nodes, section(translate("board.threads"), #threads))
	local columns = {
		{ id = "thread", head = translate("column.thread"), grow = 2, priority = 3 },
		{ id = "role", head = translate("column.role"), priority = 3 },
		{ id = "group", head = translate("column.status"), priority = 3 },
		{ id = "progress", head = translate("column.progress"), grow = 1, priority = 1 },
		{ id = "pr", head = "PR", priority = 2 },
		{ id = "session", head = "", align = "end", priority = 3 },
		{ id = "views", head = translate("board.views"), grow = 1, priority = 1 },
		-- Last and lowest: equal priorities hide right to left, so no older column hides any earlier.
		{ id = "updated", head = translate("column.updated"), align = "end", mono = true, priority = 1 },
	}
	if next(workspaces) then
		table.insert(columns, 4, { id = "workspace", head = translate("board.workspace"), grow = 1, priority = 2 })
		for _, row in threads do table.insert(row.cells, 4, workspaces[row.id] or "") end
	end
	local thread_table = ui.table(columns, threads, { empty = translate("board.empty_threads") })
	thread_table.p.role = "tp.thread.table"
	-- ui.table drops `sortable` and takes no `sort`, so both go on the built node.
	for _, col in thread_table.p.cols do
		col.sortable = first_dir[col.id] ~= nil
	end
	thread_table.p.sort = state.thread_sort
	table.insert(nodes, thread_table)
	governance.view(state, nodes)
	table.insert(nodes, section(translate("board.inbox"), #inbox))
	table.insert(nodes, ui.table({
		{ id = "summary", head = translate("column.message"), grow = 1, priority = 3 },
	}, inbox, { empty = translate("board.empty_inbox") }))
	local endpoints = type(project.frontends) == "table" and project.frontends or {}
	local endpoint_rows, count = {}, 0
	for _, endpoint in endpoints do
		if type(endpoint) == "table" and type(endpoint.id) == "string" then
			count += 1
			local status = endpoint.available and labels(endpoint.operations) or tostring(endpoint.reason or "")
			local name = endpoint.id .. (type(endpoint.version) == "string" and " · " .. endpoint.version or "")
			table.insert(endpoint_rows, ui.text({ ui.span(name, "strong"), ui.span(status == "" and "" or " · " .. status, "muted") }))
		end
	end
	if count > 0 then table.insert(nodes, section(translate("board.frontends"), count)) end
	for _, row in endpoint_rows do table.insert(nodes, row) end
end

tern.block.define("board", {
	font = "sans",
	title = function(state)
		local base = translate("manifest.blocks.board.title")
		local label = (state and state.data and state.data.name) or (state and state.slug)
		return label and (base .. " · " .. label) or base
	end,
	init = function(cx, args, saved)
		local previous = board_runs[cx.pane]
		if previous then
			stop_state(previous)
		end
		local page = saved and table.find(pages, saved.page) and saved.page
			or (saved and saved.activity == true and "activity" or "overview")
		local config = read_config_quiet()
		local args_follow, args_publish_id, args_legacy_seq, args_instance_id = parse_args(args)
		local saved_v2 = type(saved) == "table" and saved.schema == 2
		local saved_v1_5 = type(saved) == "table" and not saved_v2 and saved.initialized == true
		local explicit_follow = args_follow or ((saved_v2 or saved_v1_5) and saved.explicit_follow == true) or false
		local home_cwd = cx.cwd
		if saved_v2 and type(saved.home_cwd) == "string" and saved.home_cwd ~= "" then
			if not config or snapshot.project_slug(config, saved.home_cwd) then
				home_cwd = saved.home_cwd
			end
		end
		local home_slug = (config and snapshot.project_slug(config, home_cwd))
			or (saved_v2 and type(saved.home_slug) == "string" and saved.home_slug)
			or nil
		local cwd = home_cwd
		if type(saved) == "table" and type(saved.cwd) == "string" and saved.cwd ~= "" then
			if not config or snapshot.project_slug(config, saved.cwd) then
				cwd = saved.cwd
			end
		end
		local slug = (config and snapshot.project_slug(config, cwd))
			or (type(saved) == "table" and type(saved.slug) == "string" and saved.slug)
			or home_slug
		local function migrate_legacy_seq(seq)
			if seq == nil or not config then
				return nil
			end
			local ok_act, active_record = snapshot.read_active_project_record_status()
			if ok_act and type(active_record) == "table" then
				local active_slug, _, active_pub = snapshot.active_project_from_record(config, active_record)
				if active_slug and active_pub and active_record.rev == seq then
					return active_pub
				end
			end
		end
		local followed_publish_id
		if saved_v2 or saved_v1_5 then
			followed_publish_id = type(saved.followed_publish_id) == "string" and saved.followed_publish_id or nil
		elseif type(saved) == "table" then
			local legacy_seq = (type(saved.followed_seq) == "number" and saved.followed_seq) or args_legacy_seq
			if legacy_seq ~= nil then
				followed_publish_id = migrate_legacy_seq(legacy_seq)
			elseif args_publish_id ~= nil then
				followed_publish_id = args_publish_id
			end
		else
			if args_publish_id ~= nil then
				followed_publish_id = args_publish_id
			elseif args_legacy_seq ~= nil then
				followed_publish_id = migrate_legacy_seq(args_legacy_seq)
			end
		end
		local target_seq = nil
		local legacy_target_seq = nil
		if saved_v2 then
			target_seq = type(saved.target_seq) == "number" and saved.target_seq or nil
			legacy_target_seq = type(saved.legacy_target_seq) == "number" and saved.legacy_target_seq or nil
		elseif saved_v1_5 then
			legacy_target_seq = type(saved.target_seq) == "number" and saved.target_seq or nil
		elseif not saved then
			local ok_t, existing_target = snapshot.read_quick_board_target_status(cx.pane)
			if ok_t and type(existing_target) == "table" and type(existing_target.seq) == "number" then
				if existing_target.from_legacy_kv == true then
					legacy_target_seq = existing_target.seq
				elseif existing_target.instance_id ~= args_instance_id or existing_target.initial == true then
					target_seq = existing_target.seq
				end
			end
		end
		local state = {
			cx = cx,
			tracks_expanded = saved and type(saved.tracks_expanded) == "table" and table.clone(saved.tracks_expanded) or {},
			cwd = cwd,
			slug = slug,
			home_cwd = home_cwd,
			home_slug = home_slug,
			explicit_follow = explicit_follow,
			followed_publish_id = followed_publish_id,
			target_seq = target_seq,
			legacy_target_seq = legacy_target_seq,
			project_version = 1,
			request_id = 0,
			loading = false,
			page = page,
			thread_sort = parse_sort(type(saved) == "table" and saved.thread_sort) or { col = "updated", dir = "desc" },
		}
		board_runs[cx.pane] = state
		sync_follow(state, false)
		state.resolve_home = (args == nil or (type(args) == "table" and next(args) == nil))
			and (saved == nil or (type(saved) == "table" and next(saved) == nil))
			and not is_following(state)
		refresh(state, true)
		if not state.resolve_home then record_displayed_project(state, config) end
		schedule_follow(state)
		return state
	end,
	view = function(state)
		local heading = { ui.span(translate("manifest.blocks.board.title"), "title") }
		local on_quota = state.page == "quota"
		local project_label = (state.data and state.data.name) or state.slug
		if project_label and not on_quota then
			table.insert(heading, ui.span(" · " .. project_label, "muted"))
		end
		local stamp, loading = state.updated, state.loading
		if on_quota then
			stamp = state.quota_data and state.quota_data.updated
			loading = state.quota_loading
		end
		local updated = snapshot.local_time(stamp)
		if updated ~= "" then
			table.insert(heading, ui.span("   " .. translate("board.updated", { time = updated }), "muted"))
		end
		local nodes = {
			ui.node("row", { key = "head", align = "center", justify = "between" }, {
				ui.text(heading),
				ui.button(translate("board.refresh"), {
					key = "refresh", icon = "repeat", keys = { "r" }, busy = loading, actions = { click = "refresh" },
				}),
			}),
		}
		local tabs = {}
		for _, page in pages do
			local label = page == "tracks" and tracks.tab_label(state.data) or translate("board." .. page)
			table.insert(tabs, ui.button(label, { key = page, on = state.page == page, actions = { click = page } }))
		end
		table.insert(nodes, ui.node("row", { key = "tabs", wrap = true }, tabs))
		if on_quota then
			quota.view(state, nodes)
		elseif state.data then
			if state.error then
				local failure = translate("board.refresh_failed", { detail = state.error })
				if state.page == "tracks" and updated ~= "" then failure ..= "  " .. translate("tracks.stale", { time = updated }) end
				table.insert(nodes, ui.text({ ui.span(failure, "error") }))
			end
			if state.page == "tracks" then
				tracks.view(state, nodes)
			elseif state.page == "activity" then
				local active_slug = state.data.slug or state.slug
				activity.view(state, nodes, function(card, target_block)
					return thread_cell(card, target_block, active_slug)
				end)
			elseif state.page == "repositories" then
				repositories.view(state, nodes)
			else
				board_view(state, nodes)
			end
		elseif state.loading then
			table.insert(nodes, ui.progress(nil, translate("board.loading")))
		elseif state.error then
			table.insert(nodes, ui.text({ ui.span(translate("board.refresh_failed", { detail = state.error }), "error") }))
		end
		return { main = ui.col({ ui.node("col", { key = "page", gap = "md", max = { w = "150ch" } }, nodes) }) }
	end,
	save = function(state)
		return {
			schema = 2,
			initialized = true,
			page = state.page,
			tracks_expanded = state.tracks_expanded,
			cwd = state.cwd,
			slug = state.slug,
			home_cwd = state.home_cwd,
			home_slug = state.home_slug,
			explicit_follow = state.explicit_follow or nil,
			followed_publish_id = state.followed_publish_id,
			target_seq = state.target_seq,
			legacy_target_seq = state.legacy_target_seq,
			thread_sort = state.thread_sort,
		}
	end,
	key = function(state, key, cx)
		if state.page == "activity" and activity.key(state, key, cx) then
			return true
		end
		if state.page == "repositories" and repositories.key(state, key, cx, live) then
			return true
		end
		if key.name == "r" and not (key.meta or key.alt or key.ctrl) then
			refresh_page(state)
			return true
		end
		return false
	end,
	event = function(state, ev, cx)
		if state.page == "tracks" then
			if tracks.event(state, ev, cx, live, refresh) then return end
		elseif state.page == "activity" then
			activity.event(state, ev, cx, live, refresh)
		elseif state.page == "repositories" and state.data and repositories.event(state, ev, cx, live) then
			return
		end
		if ev.ev ~= "action" then
			return
		end
		if state.page == "overview" and ev.act == "sort" then
			local asked = parse_sort(ev.value)
			if asked then
				local current = state.thread_sort
				-- Tern always asks for ascending on a new column; ours may start descending.
				if asked.col ~= current.col then
					asked.dir = first_dir[asked.col]
				else
					asked.dir = current.dir == "asc" and "desc" or "asc"
				end
				state.thread_sort = asked
			end
			return
		end
		if gates.event(state, ev.act, live, refresh) then return end
		if governance.event(state, ev.act, live) then return end
		local dispatcher_slug = string.match(ev.act or "", "^dispatcher:attach:([a-z0-9][a-z0-9-]*)$")
		if dispatcher_slug then return attach_dispatcher(state, dispatcher_slug) end
		if ev.act == "sync-project" then
			sync_follow(state, true)
			if board_runs[state.cx.pane] == state then
				schedule_follow(state)
			end
			return
		end
		if ev.act == "refresh" then
			refresh_page(state)
			return
		end
		if table.find(pages, ev.act) then
			repositories.blur(state, cx)
			state.page = ev.act
			state.activity_filter_focused = false
			if state.page == "quota" then
				quota.load(state, live)
			end
			return
		end
		local link_slug, focus_block = string.match(ev.act or "", "^focus:([a-z0-9][a-z0-9-]*):(%d+)$")
		if not focus_block then
			focus_block = string.match(ev.act or "", "^focus:(%d+)$")
			link_slug = (state.data and state.data.slug) or state.slug
		end
		if focus_block then
			cx:open(snapshot.focus_url(focus_block, link_slug))
		end
	end,
})

tern.on("unload", function()
	for pane, state in board_runs do
		stop_state(state)
		board_runs[pane] = nil
	end
end)
