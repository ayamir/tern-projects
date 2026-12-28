local snapshot = require("./snapshot")
local session_board = {}
local seen = {}

local function find(cx, config, session_id, slug)
	local tabs = {}
	for _, tab in cx.session:tabs() do
		if tab.session == session_id then tabs[tab.id] = true end
	end
	for _, pane in cx.session:panes() do
		if pane.block == snapshot.board_block and tabs[cx.session:tab_of(pane.pane)]
			and snapshot.board_pane_project(config, pane) == slug then
			return pane.pane
		end
	end
end

function session_board.ensure(cx, config, session_id, slug, cwd, focus)
	if not focus and seen[session_id] == false then return end
	local pane = find(cx, config, session_id, slug)
	if pane then
		seen[session_id] = pane
		if focus then cx.layout:focus(pane) end
		return pane
	end
	-- A shared session can lose its board from another client without a local close event.
	if not focus and seen[session_id] then return end
	pane = cx.layout:new_tab({ block = snapshot.board_block, cwd = cwd }, { focus = focus })
	seen[session_id] = pane
	return pane
end

function session_board.pane_closed(pane)
	for session_id, board in seen do
		if board == pane then seen[session_id] = false end
	end
end

function session_board.session_ended(session_id)
	seen[session_id] = nil
end

return session_board
