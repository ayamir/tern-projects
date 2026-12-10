local ui = tern.ui
local translate = tern.i18n.t
local snapshot = require("./snapshot")
local repositories = {}
local path_field = "main.page.repo-path"

local function focus(editor, cx, focused)
	editor.focused = focused
	cx:frame({ { "focus", focused and path_field or "" } })
end

function repositories.blur(state, cx)
	local editor = state.repo_editor
	if editor and editor.focused then
		focus(editor, cx, false)
	end
end

local function cursor_units(editor)
	local units = 0
	for index, codepoint in utf8.codes(editor.text) do
		if index > editor.cursor then
			break
		end
		units += codepoint > 0xFFFF and 2 or 1
	end
	return units
end

local function can_save(editor)
	return editor.action == "remove" or editor.text:find("%S") ~= nil
end

function repositories.view(state, nodes)
	local editor = state.repo_editor
	if editor then
		local removing = editor.action == "remove"
		if removing then
			table.insert(nodes, ui.text(translate("repos.confirm_remove", { path = editor.path })))
		else
			table.insert(nodes, ui.text(translate(editor.action == "add" and "repos.add" or "repos.edit")))
			table.insert(nodes, ui.node("input", {
				key = "repo-path", aria = translate("repos.path"), placeholder = translate("repos.placeholder"),
				text = editor.text, cursor = cursor_units(editor), anchor = editor.selected and 0 or nil,
				clear = true, readonly = editor.saving, actions = { outside = "repo-blur" },
			}))
		end
		table.insert(nodes, ui.row({
			ui.button(translate(removing and "repos.remove" or "repos.save"), {
				key = "repo-save", variant = removing and "danger" or "primary",
				busy = editor.saving, disabled = not can_save(editor), actions = { click = "repo-save" },
			}),
			ui.button(translate("repos.cancel"), {
				key = "repo-cancel", variant = "quiet", disabled = editor.saving, actions = { click = "repo-cancel" },
			}),
		}))
		if editor.error then
			table.insert(nodes, ui.text({ ui.span(editor.error, "error") }))
		end
	else
		table.insert(nodes, ui.row({
			ui.button(translate("repos.add"), { key = "repo-add", icon = "plus", actions = { click = "repo-add" } }),
		}))
	end

	local rows = {}
	for _, repo in state.data.repos or {} do
		table.insert(rows, { id = repo.path, cells = {
			{ text = ui.span(repo.path, "path"), title = repo.path },
			{ button = { text = translate("repos.edit"), act = "repo-edit", variant = "quiet", disabled = editor ~= nil } },
			{ button = { text = translate("repos.remove"), act = "repo-remove", variant = "quiet", disabled = editor ~= nil } },
		} })
	end
	table.insert(nodes, ui.table({
		{ id = "path", head = translate("repos.path"), grow = 1, priority = 3, truncate = "middle" },
		{ id = "edit", head = "", align = "end", priority = 3 },
		{ id = "remove", head = "", align = "end", priority = 3 },
	}, rows, { empty = translate("repos.empty") }))
end

local function close(state, cx)
	repositories.blur(state, cx)
	state.repo_editor = nil
end

local function save(state, editor, live)
	if editor.saving or not can_save(editor) then
		return
	end
	local paths = editor.action == "add" and { editor.text } or { editor.path }
	if editor.action == "replace" then
		table.insert(paths, editor.text)
	end
	editor.saving = true
	editor.error = nil
	local version = state.project_version
	local cwd = state.cwd
	snapshot.update_repos(cwd, editor.action, paths, function(data, err)
		if not live(state) or state.repo_editor ~= editor or state.project_version ~= version or state.cwd ~= cwd then
			return
		end
		editor.saving = false
		if data and type(data.repos) == "table" and state.data then
			state.data.repos = data.repos
			close(state, state.cx)
		else
			editor.error = translate("repos.save_failed", {
				detail = err and err ~= "" and err or translate("error.invalid_data"),
			})
		end
		state.cx:render()
	end)
end

local function previous_char(text, cursor)
	return (utf8.offset(text, -1, cursor + 1) or 1) - 1
end

local function next_char(text, cursor)
	return (utf8.offset(text, 2, cursor + 1) or (#text + 1)) - 1
end

function repositories.key(state, key, cx, live)
	local editor = state.repo_editor
	if not editor or editor.saving then
		return false
	end
	if key.name == "escape" then
		close(state, cx)
		return true
	end
	if not editor.focused then
		return false
	end
	local text, cursor = editor.text, editor.cursor
	local first, last = cursor, cursor
	local insert = ""
	if key.name == "enter" then
		save(state, editor, live)
		return true
	elseif key.name == "a" and (key.meta or key.ctrl) then
		editor.cursor, editor.selected = #text, true
		return true
	elseif key.name == "left" or key.name == "home" then
		editor.cursor, editor.selected = (editor.selected or key.name == "home") and 0 or previous_char(text, cursor), false
		return true
	elseif key.name == "right" or key.name == "end" then
		editor.cursor, editor.selected = (editor.selected or key.name == "end") and #text or next_char(text, cursor), false
		return true
	elseif key.name == "backspace" then
		first = previous_char(text, cursor)
	elseif key.name == "delete" then
		last = next_char(text, cursor)
	elseif key.text and not (key.meta or key.alt or key.ctrl) then
		insert = key.text:gsub("%c", "")
		if insert == "" then
			return false
		end
	else
		return false
	end
	if editor.selected then
		first, last = 0, #text
	end
	editor.text = text:sub(1, first) .. insert .. text:sub(last + 1)
	editor.cursor, editor.selected, editor.error = first + #insert, false, nil
	return true
end

local edit_actions = { ["repo-add"] = "add", ["repo-edit"] = "replace", ["repo-remove"] = "remove" }

function repositories.event(state, ev, cx, live)
	local editor = state.repo_editor
	if ev.ev == "focus" and editor and ev.id == path_field then
		focus(editor, cx, true)
	elseif ev.ev ~= "action" then
		return false
	elseif editor and editor.saving then
		return false
	elseif editor then
		if ev.act == "repo-cancel" then
			close(state, cx)
		elseif ev.act == "repo-save" then
			save(state, editor, live)
		elseif ev.act == "repo-blur" then
			repositories.blur(state, cx)
		elseif ev.act == "clear" and ev.id == path_field then
			editor.text, editor.cursor, editor.selected, editor.error = "", 0, false, nil
			focus(editor, cx, true)
		else
			return false
		end
	else
		local action = edit_actions[ev.act]
		if not action or (action ~= "add" and type(ev.item) ~= "string") then
			return false
		end
		local text = ev.item or ""
		editor = { action = action, path = ev.item, text = text, cursor = #text }
		state.repo_editor = editor
		if action ~= "remove" then
			focus(editor, cx, true)
		end
	end
	return true
end

return repositories
