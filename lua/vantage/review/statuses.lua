-- What each thread status means to the views: its group, highlight and order.
-- The extension's reducer (pi-vantage-nvim/state.ts) owns the statuses and their
-- transitions; this is the one Lua table that mirrors them. A status it does not
-- know falls into the "Other" group, so a new one never disappears from view.
local M = {}

---@class VantageStatusGroup
---@field key string
---@field title string
---@field highlight string

---Groups in the order the sidebar lists them.
---@type VantageStatusGroup[]
M.GROUPS = {
	{ key = "pending", title = "Pending", highlight = "DiagnosticHint" },
	{ key = "needs_you", title = "Needs you", highlight = "DiagnosticWarn" },
	{ key = "with_agent", title = "With the agent", highlight = "DiagnosticInfo" },
	{ key = "answered", title = "Answered", highlight = "DiagnosticOk" },
	{ key = "cancelled", title = "Cancelled", highlight = "Comment" },
	{ key = "other", title = "Other", highlight = "Comment" },
}

local GROUP_OF = {
	pending = "pending",
	["needs-input"] = "needs_you",
	declined = "needs_you",
	failed = "needs_you",
	sent = "with_agent",
	working = "with_agent",
	answered = "answered",
	done = "answered",
	cancelled = "cancelled",
}

local HIGHLIGHT = {}
for _, group in ipairs(M.GROUPS) do
	HIGHLIGHT[group.key] = group.highlight
end

---Every known status, in display order.
M.ORDER = { "pending", "needs-input", "declined", "failed", "sent", "working", "answered", "done", "cancelled" }

---@param status string
---@return string group key from M.GROUPS
function M.group(status)
	return GROUP_OF[status] or "other"
end

---@param status string
---@return string highlight group
function M.highlight(status)
	return HIGHLIGHT[M.group(status)]
end

---The agent owes a reply: the request is sent or being worked on.
---@param status string
---@return boolean
function M.with_agent(status)
	return M.group(status) == "with_agent"
end

---The user owes the next move: a question, a decline or a failure to answer.
---@param status string
---@return boolean
function M.needs_you(status)
	return M.group(status) == "needs_you"
end

return M
