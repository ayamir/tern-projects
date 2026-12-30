local translate = tern.i18n.t
local snapshot = require("./snapshot")
local alerts = require("./alerts")
local session_board = require("./session-board")
local block = snapshot.board_block
local quick_window = "quick"
local open_prefix = tern.plugin.data .. "/open-board/"
local thread_tabs = {}
local opening_quick = false
local tab_timer
local sync_timer
local initialized_window = false
local pending_focus_publish = nil
local last_session_name
local last_window_key
local last_quick_panes_key
local publish_counter = 0
local instance_counter = 0
local pane_instances = {}
local pending_quick_targets = {}

local function update_tabs(data, cx)
	local titles, roles = {}, {}
	local function claim(tab, role)
		if tab and snapshot.role_priority(role) > (roles[tab] and snapshot.role_priority(roles[tab]) or 0) then
			roles[tab] = role
		end
	end
	for _, project in data.projects do
		local coordinator = snapshot.focus_block(project, project.coordinator)
		claim(coordinator and cx.session:tab_of(coordinator), "coordinator")
		local dispatcher = snapshot.dispatcher_enabled(project) and snapshot.focus_block(project, project.dispatcher)
		claim(dispatcher and cx.session:tab_of(dispatcher), "dispatcher")
		for _, thread in project.threads do
			local block = snapshot.focus_block(project, thread)
			if block then
				local parts = { thread.id }
				local percent = thread.progress and thread.progress.percent
				if type(percent) == "number" then
					table.insert(parts, tostring(percent) .. "%")
				end
				local pr = thread.pr or thread.reviewedPr
				if pr then
					table.insert(parts, snapshot.pr_label(pr, "en"))
				end
				titles[block] = { id = thread.id, title = table.concat(parts, " ") }
				claim(cx.session:tab_of(block), thread.role)
			end
		end
	end
	for _, tab in cx.session:tabs() do
		local color = roles[tab.id] and snapshot.role_color(roles[tab.id])
		if color and tab.color ~= color then
			cx.layout:color_tab(tab.id, color)
		end
	end
	thread_tabs = titles
	tern.chrome.refresh()
end

local function cancel_timer(handle)
	if handle then
		handle:cancel()
	end
	return nil
end

local function next_instance_id()
	instance_counter += 1
	return string.format("%d-%d", math.floor(tern.now()), instance_counter)
end

local function ensure_board_window(config, slug, win_key, overwrite)
	if type(win_key) ~= "string" then
		return true
	end
	if not overwrite then
		local ok_bw, existing = snapshot.get_board_window_status(config, slug)
		if not ok_bw then
			return false
		end
		if type(existing) == "string" then
			return true
		end
	end
	return snapshot.set_board_window(config, slug, win_key)
end

local function record_active_project(config, slug, win_key, mode)
	local root = snapshot.normalize_dir(config and config.root)
	if not root or not snapshot.project_dir(config, slug) then
		return false, nil, false
	end
	local bw_ok = ensure_board_window(config, slug, win_key, mode ~= "init")
	local ok_read, prev = snapshot.read_active_project_record_status()
	if not ok_read then
		return false, nil, false
	end
	local prev_table = type(prev) == "table" and prev or nil
	local prev_slug, _, prev_pub = snapshot.active_project_from_record(config, prev_table)
	if mode == "init" and prev_slug ~= nil then
		return bw_ok, prev_pub, true
	end
	if mode == "focus" and prev_slug == slug and prev_pub ~= nil then
		return bw_ok, prev_pub, true
	end
	publish_counter += 1
	local prev_rev = prev_table and type(prev_table.rev) == "number" and prev_table.rev or 0
	local next_rev = prev_rev + 1
	local now_ms = math.floor(tern.now())
	local publish_id = string.format("%d:%s:%d:%d:%s", next_rev, win_key or "", publish_counter, now_ms, slug)
	if prev_pub == publish_id then
		publish_counter += 1
		publish_id = string.format("%d:%s:%d:%d:%s", next_rev, win_key or "", publish_counter, now_ms, slug)
	end
	local ok_write = snapshot.write_active_project_record({
		root = root,
		slug = slug,
		publish_id = publish_id,
		rev = next_rev,
	}, "win-" .. (win_key or ""))
	if not ok_write then
		return false, prev_pub, true
	end
	return bw_ok, publish_id, true
end

local function sync_main_window(cx, trigger, ev)
	if cx:window_key() == quick_window then
		return
	end
	local session = cx.sessions:current()
	local session_name = session and session.name or ""
	local win_key = cx:window_key()
	local session_changed = initialized_window and (session_name ~= last_session_name or win_key ~= last_window_key)

	if trigger == "session_ended" then
		local ok_cfg, config = pcall(snapshot.config)
		if not ok_cfg or type(config) ~= "table" then
			return
		end
		local ended_slug = type(ev) == "table" and snapshot.session_project(config, ev.name) or nil
		local ended_was_active = false
		if type(ev) == "table" and ev.shown == true and ended_slug then
			local ok_act, active_rec = snapshot.read_active_project_record_status()
			if not ok_act then
				return
			end
			local active_slug = snapshot.active_project_from_record(config, active_rec)
			if active_slug == ended_slug then
				local ok_owner, owner_win = snapshot.get_board_window_status(config, ended_slug)
				if ok_owner and (owner_win == nil or owner_win == win_key) then
					ended_was_active = true
				end
			end
		end
		local slug, cwd = snapshot.session_project(config, session_name)
		if slug then
			session_board.ensure(cx, config, session.id, slug, cwd, false)
			local ok
			if ended_was_active then
				ok = record_active_project(config, slug, win_key, "publish")
			else
				ok = ensure_board_window(config, slug, win_key, false)
			end
			if ok then
				pending_focus_publish = nil
				initialized_window = true
				last_session_name = session_name
				last_window_key = win_key
			end
		else
			pending_focus_publish = nil
			initialized_window = true
			last_session_name = session_name
			last_window_key = win_key
		end
		return
	end

	local effective = trigger
	if not initialized_window and trigger ~= "focus" then
		effective = "init"
	end
	if effective == "poll" and not session_changed and pending_focus_publish == nil then
		return
	end
	if not snapshot.parse_session_project(session_name) then
		pending_focus_publish = nil
		initialized_window = true
		last_session_name = session_name
		last_window_key = win_key
		return
	end
	local ok, config = pcall(snapshot.config)
	if not ok or type(config) ~= "table" then
		if effective == "focus" then
			pending_focus_publish = { session_name = session_name, has_baseline = false }
		end
		return
	end
	local slug, cwd = snapshot.session_project(config, session_name)
	if not slug then
		pending_focus_publish = nil
		initialized_window = true
		last_session_name = session_name
		last_window_key = win_key
		return
	end
	session_board.ensure(cx, config, session.id, slug, cwd, false)
	local normalized_root = snapshot.normalize_dir(config.root)
	if effective == "poll" and not session_changed and type(pending_focus_publish) == "table" then
		local pending = pending_focus_publish
		if (pending.slug and pending.slug ~= slug)
			or (pending.root and pending.root ~= normalized_root)
			or (pending.session_name and pending.session_name ~= session_name)
		then
			pending_focus_publish = nil
			return
		end
		local ok_cur, cur_rec = snapshot.read_active_project_record_status()
		if not ok_cur then
			return
		end
		local _, _, cur_pub = snapshot.active_project_from_record(config, cur_rec)
		if pending.has_baseline then
			if cur_pub ~= pending.baseline_publish_id then
				pending_focus_publish = nil
				return
			end
		elseif cur_pub ~= nil then
			pending_focus_publish = nil
			return
		end
	end
	local mode = effective == "init" and "init"
		or (effective == "focus" and (session_changed and "publish" or "focus"))
		or (session_changed and "publish" or "focus")
	local ok_sync, observed_pub, read_ok = record_active_project(config, slug, win_key, mode)
	if ok_sync then
		pending_focus_publish = nil
		initialized_window = true
		last_session_name = session_name
		last_window_key = win_key
	elseif effective == "focus" then
		pending_focus_publish = {
			root = normalized_root,
			slug = slug,
			session_name = session_name,
			baseline_publish_id = observed_pub,
			has_baseline = read_ok == true,
		}
	end
end

local set_quick_board_target

local function prune_quick_board_targets(board_panes)
	for id in pane_instances do
		if not board_panes[id] then
			pane_instances[id] = nil
		end
	end
	for id in pending_quick_targets do
		if not board_panes[id] then
			pending_quick_targets[id] = nil
		end
	end
	local ok, ids = snapshot.list_subchannels(snapshot.quick_targets_prefix)
	if not ok or type(ids) ~= "table" then
		return false
	end
	local all_ok = true
	for _, id in ids do
		if not board_panes[tostring(id)] then
			if not snapshot.remove_quick_board_target(id) then
				all_ok = false
			end
		end
	end
	return all_ok
end

local function retry_pending_quick_targets(cx, board_panes)
	local has_pending = false
	for id in pending_quick_targets do
		if board_panes[id] then
			has_pending = true
			break
		end
	end
	if not has_pending then
		return
	end
	local ok_cfg, config = pcall(snapshot.config)
	if not ok_cfg or type(config) ~= "table" then
		return
	end
	local current_root = snapshot.normalize_dir(config.root)
	for id, pending in pending_quick_targets do
		if board_panes[id] then
			if pending.opts and pending.opts.root and current_root and pending.opts.root ~= current_root then
				pending_quick_targets[id] = nil
			else
				local pane_num = tonumber(id) or id
				if set_quick_board_target(config, pane_num, pending.slug, pending.opts) then
					pending_quick_targets[id] = nil
					pcall(cx.session.event, cx.session, pane_num, { ev = "action", act = "sync-project" })
				end
			end
		end
	end
end

local function sync_quick_board_panes(cx, poke)
	if cx:window_key() ~= quick_window then
		return
	end
	local board_panes = {}
	local ids = {}
	for _, pane in cx.session:panes() do
		if pane.block == block then
			local id = tostring(pane.pane)
			board_panes[id] = true
			table.insert(ids, id)
		end
	end
	table.sort(ids)
	local ok_read, saved, saved_instances = snapshot.read_quick_board_panes_status()
	if ok_read then
		if type(saved_instances) == "table" then
			for id, inst in saved_instances do
				if board_panes[tostring(id)] and type(inst) == "string" and inst ~= "" and not pane_instances[tostring(id)] then
					pane_instances[tostring(id)] = inst
				end
			end
		end
		local live_instances = {}
		local inst_parts = {}
		for _, id in ids do
			local inst = pane_instances[id]
			if type(inst) == "string" and inst ~= "" then
				live_instances[id] = inst
				table.insert(inst_parts, id .. "=" .. inst)
			end
		end
		local saved_ids = {}
		if type(saved) == "table" then
			for id, enabled in saved do
				if enabled == true then
					table.insert(saved_ids, tostring(id))
				end
			end
		end
		table.sort(saved_ids)
		local saved_inst_parts = {}
		if type(saved_instances) == "table" then
			for _, id in saved_ids do
				local inst = saved_instances[id]
				if type(inst) == "string" and inst ~= "" then
					table.insert(saved_inst_parts, id .. "=" .. inst)
				end
			end
		end
		local signature = table.concat(ids, ",") .. "|" .. table.concat(inst_parts, ",")
		local saved_signature = table.concat(saved_ids, ",") .. "|" .. table.concat(saved_inst_parts, ",")
		local panes_differ = saved_signature ~= signature
		if panes_differ or signature ~= last_quick_panes_key then
			local panes_ok = true
			if panes_differ then
				panes_ok = snapshot.write_quick_board_panes(board_panes, live_instances)
			end
			local targets_ok = panes_ok and prune_quick_board_targets(board_panes) or false
			if panes_ok and targets_ok then
				last_quick_panes_key = signature
			end
		end
	end
	retry_pending_quick_targets(cx, board_panes)
	if poke then
		for _, pane in cx.session:panes() do
			if pane.block == block then
				pcall(cx.session.event, cx.session, pane.pane, { ev = "action", act = "sync-project" })
			end
		end
	end
end

local function schedule_window_sync(cx)
	sync_timer = cancel_timer(sync_timer)
	local is_quick = cx:window_key() == quick_window
	if is_quick then
		sync_quick_board_panes(cx, false)
	else
		sync_main_window(cx, "poll")
	end
	sync_timer = tern.timer(is_quick and snapshot.follow_ms or snapshot.window_sync_ms, schedule_window_sync)
end

local function refresh_thread_tabs(cx)
	tab_timer = cancel_timer(tab_timer)
	-- The Quick window has no thread tabs; it loads for gate alerts, in case it is the only window.
	local quick = cx:window_key() == quick_window
	local alert_gates = alerts.begin()
	snapshot.load_all(function(data, _, fresh_cx)
		if data and not quick then
			update_tabs(data, fresh_cx)
		end
		tab_timer = cancel_timer(tab_timer)
		tab_timer = tern.timer(snapshot.poll_ms, refresh_thread_tabs)
		-- Last, so a failed alert cannot stop the refresh loop.
		if data then
			alert_gates(fresh_cx, data, quick)
		end
	end)
end

tern.chrome.tab_title(function(tab)
	local entry = thread_tabs[tab.pane]
	if not entry then
		return nil
	end
	if type(tab.name) == "string" and tab.name ~= "" and tab.name ~= entry.id then
		return nil
	end
	return entry.title
end)

tab_timer = tern.timer(0, refresh_thread_tabs)
sync_timer = tern.timer(0, schedule_window_sync)

tern.on("window_start", function(cx)
	if cx:window_key() == quick_window then
		sync_quick_board_panes(cx, true)
	else
		sync_main_window(cx, "init")
	end
end)

tern.on("focus", function(_, cx)
	if cx:window_key() == quick_window then
		sync_quick_board_panes(cx, true)
	else
		sync_main_window(cx, "focus")
	end
end)

tern.on("tab_created", function(_, cx)
	if cx:window_key() == quick_window then
		sync_quick_board_panes(cx, false)
	end
end)

tern.on("pane_created", function(_, cx)
	if cx:window_key() == quick_window then
		sync_quick_board_panes(cx, false)
	end
end)

tern.on("tab_closed", function(_, cx)
	if cx:window_key() == quick_window then
		sync_quick_board_panes(cx, false)
	end
end)

tern.on("pane_closed", function(ev, cx)
	if cx:window_key() == quick_window then
		sync_quick_board_panes(cx, false)
	else
		session_board.pane_closed(ev.pane)
	end
end)

tern.on("session_ended", function(ev, cx)
	session_board.session_ended(ev.session)
	sync_main_window(cx, "session_ended", ev)
end)

tern.on("unload", function()
	tab_timer = cancel_timer(tab_timer)
	sync_timer = cancel_timer(sync_timer)
end)

local function read_config(cx)
	local ok, config = pcall(snapshot.config)
	if ok then
		return config
	end
	cx:toast("error", translate("error.read_config"), tostring(config))
end

local function project_for_window(cx, config)
	if cx:window_key() ~= quick_window then
		local session = cx.sessions:current()
		local slug, _, is_tp_session = snapshot.session_project(config, session and session.name)
		if is_tp_session then
			return slug, nil, slug ~= nil
		end
	end
	local active_slug = snapshot.active_project(config)
	if active_slug then
		return active_slug, nil, false
	end
	local focused = cx.session:pane("@focused")
	if focused and focused.block == block then
		return snapshot.project_slug(config, focused.cwd), nil, false
	end
	local fallback = config.quickProject
	if fallback then
		return snapshot.project_slug(config, fallback.dir), fallback.sessions, false
	end
end

set_quick_board_target = function(config, pane_id, slug, opts)
	local root = snapshot.normalize_dir(config and config.root)
	if not root then
		return false
	end
	local explicit = type(opts) == "table" and opts.explicit == true
	local ok_prev, prev = snapshot.read_quick_board_target_status(pane_id)
	if not ok_prev then
		return false
	end
	local prev_seq = type(prev) == "table" and prev.from_legacy_kv ~= true and type(prev.seq) == "number" and prev.seq or 0
	local follow_publish_id = nil
	if explicit then
		if type(opts) == "table" and type(opts.follow_publish_id) == "string" then
			follow_publish_id = opts.follow_publish_id
		else
			local _, _, active_pub = snapshot.active_project(config)
			follow_publish_id = active_pub or ""
		end
	end
	local pane_key = tostring(pane_id)
	local instance_id = (type(opts) == "table" and opts.instance_id)
		or pane_instances[pane_key]
		or (type(prev) == "table" and type(prev.instance_id) == "string" and prev.instance_id ~= "" and prev.instance_id)
	if not instance_id then
		local ok_panes, _, saved_instances = snapshot.read_quick_board_panes_status()
		if ok_panes and type(saved_instances) == "table" and type(saved_instances[pane_key]) == "string" and saved_instances[pane_key] ~= "" then
			instance_id = saved_instances[pane_key]
		end
	end
	if instance_id then
		pane_instances[pane_key] = instance_id
	end
	return snapshot.write_quick_board_target(pane_id, {
		slug = slug,
		root = root,
		explicit = explicit,
		seq = prev_seq + 1,
		follow_publish_id = follow_publish_id,
		instance_id = instance_id,
		initial = type(opts) == "table" and opts.initial == true or false,
	})
end

local function find_board_pane(cx, cwd)
	local focused = cx.session:pane("@focused")
	local first_board
	for _, pane in cx.session:panes() do
		if pane.block == block then
			if pane.cwd == cwd then
				return pane
			end
			if not first_board then
				first_board = pane
			end
		end
	end
	if focused and focused.block == block then
		return focused
	end
	return first_board
end

local function open_board(cx, config, slug, cwd, opts)
	local explicit = type(opts) == "table" and opts.explicit == true
	if cx:window_key() == quick_window then
		local root = snapshot.normalize_dir(config and config.root)
		local existing = find_board_pane(cx, cwd)
		if existing then
			if slug then
				local pane_key = tostring(existing.pane)
				local captured_pub = nil
				if explicit then
					local _, _, pub = snapshot.active_project(config)
					captured_pub = pub or ""
				end
				local captured_instance = pane_instances[pane_key]
				if not captured_instance then
					local ok_prev, prev = snapshot.read_quick_board_target_status(existing.pane)
					if ok_prev and type(prev) == "table" and type(prev.instance_id) == "string" and prev.instance_id ~= "" then
						captured_instance = prev.instance_id
					else
						local ok_p, _, saved_instances = snapshot.read_quick_board_panes_status()
						if ok_p and type(saved_instances) == "table"
							and type(saved_instances[pane_key]) == "string"
							and saved_instances[pane_key] ~= ""
						then
							captured_instance = saved_instances[pane_key]
						end
					end
				end
				local target_opts = {
					root = root,
					explicit = explicit,
					follow_publish_id = captured_pub,
					instance_id = captured_instance,
					initial = false,
				}
				if set_quick_board_target(config, existing.pane, slug, target_opts) then
					pending_quick_targets[pane_key] = nil
				else
					pending_quick_targets[pane_key] = { slug = slug, opts = target_opts }
					cx:toast("error", translate("error.open_board"), translate("error.invalid_data"))
				end
			end
			sync_quick_board_panes(cx, true)
			cx.layout:focus(existing.pane)
			return
		end
		local instance_id = next_instance_id()
		local args = { "--follow", "--instance", instance_id }
		local active_pub = nil
		if explicit then
			local _, _, pub = snapshot.active_project(config)
			active_pub = pub or ""
			table.insert(args, "--publish-id")
			table.insert(args, active_pub)
		end
		local created = cx.layout:new_tab({ block = block, cwd = cwd, args = args })
		if not created then
			cx:toast("error", translate("error.open_board"), translate("error.missing_plugin"))
			return
		end
		pane_instances[tostring(created)] = instance_id
		if explicit and slug then
			local target_opts = {
				root = root,
				explicit = true,
				follow_publish_id = active_pub,
				instance_id = instance_id,
				initial = true,
			}
			if set_quick_board_target(config, created, slug, target_opts) then
				pending_quick_targets[tostring(created)] = nil
			else
				pending_quick_targets[tostring(created)] = { slug = slug, opts = target_opts }
				cx:toast("error", translate("error.open_board"), translate("error.invalid_data"))
			end
		end
		sync_quick_board_panes(cx, false)
		return
	end
	for _, pane in cx.session:panes() do
		if pane.block == block and pane.cwd == cwd then
			cx.layout:focus(pane.pane)
			return
		end
	end
	if not cx.layout:new_tab({ block = block, cwd = cwd }) then
		cx:toast("error", translate("error.open_board"), translate("error.missing_plugin"))
	end
end

local function run_command(cx, argv, failure, done)
	local function complete(result, fresh_cx)
		if failure and result.status ~= 0 then
			local detail = result.timed_out and translate("error.tern_timeout") or result.stderr:gsub("%s+$", "")
			fresh_cx:toast("error", failure, detail)
		end
		if done then
			done(result, fresh_cx)
		end
	end
	local ok, err = pcall(tern.process.run, argv, { timeout_ms = 8000 }, complete)
	if not ok then
		complete({ stderr = tostring(err) }, cx)
	end
end

local function open_in_quick(cx, config, target)
	local failure = translate("error.open_board")
	local function finished()
		opening_quick = false
	end
	run_command(cx, { config.tern, "quick" }, failure, function(result, fresh_cx)
		if result.status ~= 0 then
			finished()
			return
		end
		local deadline = tern.now() + 5000
		local function wait_for_window(context)
			run_command(context, { config.tern, "inspect", "--window", quick_window, "--json" }, nil, function(info, current_cx)
				local decoded, inventory = pcall(tern.json.decode, info.stdout or "")
				if decoded and type(inventory) == "table" then
					for _, client in inventory.clients or {} do
						if client.kind == "window" and client.window == quick_window then
							run_command(current_cx, { config.tern, "open", "--window", quick_window, "--tab", open_prefix .. target }, failure, finished)
							return
						end
					end
				end
				if tern.now() < deadline then
					tern.timer(150, wait_for_window)
				else
					finished()
					current_cx:toast("error", failure, translate("error.quick_unready"))
				end
			end)
		end
		wait_for_window(fresh_cx)
	end)
end

tern.on("notification_action", function(ev, cx)
	local slug = alerts.slug_of(ev.id)
	local config = slug and read_config(cx)
	local cwd = config and snapshot.project_dir(config, slug)
	if not cwd then
		return
	end
	local pane = alerts.board_pane(cx, config, slug)
	if pane then
		cx.layout:focus(pane)
	elseif cx:window_key() == quick_window then
		-- Not through open_in_quick: `tern quick` hides a Quick window that has focus.
		open_board(cx, config, slug, cwd, { explicit = true })
	elseif not opening_quick then
		opening_quick = true
		open_in_quick(cx, config, slug)
	end
end)

tern.route.open(function(request, cx)
	if request.origin == "cli" and cx:window_key() == quick_window
		and request.path:sub(1, #open_prefix) == open_prefix then
		local config = read_config(cx)
		local target = request.path:sub(#open_prefix + 1)
		local active_prefix = snapshot.active_open_token .. "/"
		local is_active = target == snapshot.active_open_token or target:sub(1, #active_prefix) == active_prefix
		if config and is_active then
			local fallback_slug = target:sub(1, #active_prefix) == active_prefix and target:sub(#active_prefix + 1) or nil
			local slug, cwd = snapshot.active_project(config)
			if not cwd and fallback_slug then
				local fallback_cwd = snapshot.project_dir(config, fallback_slug)
				if fallback_cwd then
					slug, cwd = fallback_slug, fallback_cwd
				end
			end
			if not cwd then
				local fallback = config.quickProject
				slug = fallback and snapshot.project_slug(config, fallback.dir)
				cwd = slug and snapshot.project_dir(config, slug)
			end
			if slug and cwd then
				open_board(cx, config, slug, cwd, { explicit = false })
			end
		elseif config then
			local cwd = snapshot.project_dir(config, target)
			if cwd then
				open_board(cx, config, target, cwd, { explicit = true })
			end
		end
		return { handled = true }
	end
end)

local function focus_link_target(url)
	local pane_text, slug = string.match(url, "^tern://tp%-dashboard/focus/(%d+)%?project=([a-z0-9][a-z0-9-]*)$")
	if not pane_text then
		pane_text = string.match(url, "^tern://tp%-dashboard/focus/(%d+)$")
	end
	return pane_text and tonumber(pane_text) or nil, slug
end

local function resolve_quick_focus_slug(config, source, link_slug)
	if not config then
		return nil
	end
	if link_slug and snapshot.project_dir(config, link_slug) then
		return link_slug
	end
	local ok_disp, displayed_slug = snapshot.get_board_display_status(config, source.pane)
	if ok_disp and displayed_slug then
		return displayed_slug
	end
	local active_slug, _, active_pub = snapshot.active_project(config)
	local expected_root = snapshot.normalize_dir(config.root)
	local ok_target, target = snapshot.read_quick_board_target_status(source.pane)
	if ok_target
		and type(target) == "table"
		and target.explicit == true
		and expected_root
		and snapshot.normalize_dir(target.root) == expected_root
		and snapshot.project_dir(config, target.slug)
		and (active_pub or "") == (target.follow_publish_id or "")
	then
		return target.slug
	end
	local source_slug = snapshot.project_slug(config, source.cwd)
	if source_slug then
		return source_slug
	end
	return active_slug
end

local function attach_then_focus(config, slug, pane, cx, focus)
	snapshot.attach_block(snapshot.project_dir(config, slug), pane, function(replacement, err)
		if replacement then focus(replacement)
		else cx:toast("error", translate("error.focus_session"), err) end
	end)
end

tern.route.link(function(link, cx)
	local pane, link_slug = focus_link_target(link.url)
	if not pane then
		return nil
	end
	local source = cx.session:pane(link.pane or "@focused")
	if source and source.block == block then
		local config = read_config(cx)
		local slug = resolve_quick_focus_slug(config, source, link_slug)
		if cx:window_key() == quick_window then
			if slug then
				local ok_win, window = snapshot.get_board_window_status(config, slug)
				if ok_win and type(window) == "string" then
					attach_then_focus(config, slug, pane, cx, function(replacement)
						run_command(cx, { "/bin/sh", "-c", [["$1" quick && exec "$@"]], "tp-dashboard",
							config.tern, "focus", string.format("%.0f", replacement), "--window", window }, translate("error.focus_session"))
					end)
				else
					cx:toast("error", translate("error.focus_session"), translate("error.switch_to_project"))
				end
			else
				cx:toast("error", translate("error.focus_session"), translate("error.switch_to_project"))
			end
		elseif cx.session:pane(pane) then
			if slug then attach_then_focus(config, slug, pane, cx, function(replacement) cx.layout:focus(replacement) end)
			else cx.layout:focus(pane) end
		else
			cx:toast("error", translate("state.gone"), translate("error.refresh_session"))
		end
	end
	return { handled = true }
end)

local function find_matching_session(cx, config, target_slug, name)
	local id = cx.session:find_session(name)
	if not id then
		return nil
	end
	local sessions = cx.sessions and cx.sessions.list and cx.sessions:list()
		or (cx.session and cx.session.sessions and cx.session:sessions())
	if type(sessions) ~= "table" then
		return nil
	end
	for _, info in sessions do
		if info.id == id then
			if snapshot.session_project(config, info.name) == target_slug then
				return info.id, info.name
			end
			return nil
		end
	end
	return nil
end

local function open_dashboard(cx)
	local config = read_config(cx)
	if not config then
		return
	end
	local slug, fallback_sessions, from_session = project_for_window(cx, config)
	local cwd = snapshot.project_dir(config, slug)
	if not cwd then
		cx:toast("error", translate("error.open_board"), translate("error.switch_to_project"))
		return
	end
	if cx:window_key() == quick_window then
		open_board(cx, config, slug, cwd, { explicit = false })
		return
	end
	if opening_quick then
		return
	end
	local switched_session = false
	for _, name in fallback_sessions or {} do
		local matched_id, matched_name = find_matching_session(cx, config, slug, name)
		if matched_id then
			cx.sessions:switch(matched_id)
			initialized_window = true
			last_session_name = matched_name
			last_window_key = cx:window_key()
			switched_session = true
			break
		end
	end
	if from_session or switched_session then
		record_active_project(config, slug, cx:window_key(), "focus")
	end
	opening_quick = true
	local open_target = slug and (snapshot.active_open_token .. "/" .. slug) or snapshot.active_open_token
	open_in_quick(cx, config, open_target)
end

local function register_commands()
	tern.command({
		id = "open",
		title = translate("commands.open_quick"),
		icon = "table",
		run = open_dashboard,
	})
	tern.command({
		id = "open-tab",
		title = translate("commands.open_tab"),
		icon = "table",
		run = function(cx)
			if cx:window_key() == quick_window then return end
			local config = read_config(cx)
			if not config then return end
			local session = cx.sessions:current()
			local slug, cwd = snapshot.session_project(config, session and session.name)
			if not cwd then
				cx:toast("error", translate("error.open_board"), translate("error.switch_to_project"))
			elseif not session_board.ensure(cx, config, session.id, slug, cwd, true) then
				cx:toast("error", translate("error.open_board"), translate("error.missing_plugin"))
			end
		end,
	})
end

register_commands()
tern.on("locale", register_commands)
