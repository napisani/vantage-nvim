-- Diffs of the agent's recent turns: the snapshot taken before the earliest
-- chosen turn against the one taken after the latest. Showing the comparison is
-- `turns.open`, so any diff plugin is the user's choice; the built-in opener
-- puts `git diff` in a new tab.
local git = require("vantage.review.git")
local review = require("vantage.review")
local state = require("vantage.state")

local M = {}

---@class VantageTurnComparison
---@field root string Workspace root.
---@field base string Snapshot commit from before the earliest turn.
---@field target string? Snapshot commit from after the latest turn; nil while it is still running, meaning the working tree.
---@field count integer Turns covered.
---@field all boolean Covers every recorded turn.
---@field label string What the picker showed.
---@field turns table[] The covered turns, oldest first: `{ n, prompt, start, startedAt, end?, endedAt? }`.

local function report(message, level)
	vim.notify("Vantage: " .. message, level or vim.log.levels.ERROR)
end

local function describe(count, all, covered)
	local head = all and string.format("All turns (%d)", count) or string.format("Last %d turn%s", count, count == 1 and "" or "s")
	local first, last = covered[1], covered[#covered]
	local span = first.n == last.n and ("#" .. first.n) or string.format("#%d-#%d", first.n, last.n)
	local running = last["end"] == nil and "  (running)" or ""
	return string.format("%-16s %-9s %s%s", head, span, first.prompt or "", running)
end

---The choices for a picker: all turns first, then the last 1 to n-1.
---@param turns table[] review state turns, oldest first
---@param root string
---@return VantageTurnComparison[]
function M.choices(turns, root)
	turns = turns or {}
	if #turns == 0 then
		return {}
	end
	local latest = turns[#turns]
	local function choice(count, all)
		local covered = vim.list_slice(turns, #turns - count + 1, #turns)
		return {
			root = root,
			base = covered[1].start,
			target = latest["end"],
			count = count,
			all = all,
			label = describe(count, all, covered),
			turns = covered,
		}
	end
	local list = { choice(#turns, true) }
	for count = 1, #turns - 1 do
		table.insert(list, choice(count, false))
	end
	return list
end

---Shows `git diff` for the comparison in a new tab.
---@param comparison VantageTurnComparison
function M.default_open(comparison)
	local args = { "git", "-C", comparison.root, "diff", comparison.base }
	if comparison.target then
		table.insert(args, comparison.target)
	end
	local result = vim.system(args, { text = true }):wait()
	if result.code ~= 0 then
		return report(vim.trim(result.stderr or "git diff failed"))
	end
	local output = result.stdout or ""
	if vim.trim(output) == "" then
		return report("no changes in " .. comparison.label:gsub("%s+", " "), vim.log.levels.INFO)
	end
	vim.cmd("tabnew")
	local buf = vim.api.nvim_get_current_buf()
	vim.bo[buf].buftype = "nofile"
	vim.bo[buf].bufhidden = "wipe"
	vim.bo[buf].swapfile = false
	vim.api.nvim_buf_set_lines(buf, 0, -1, false, vim.split((output:gsub("\n$", "")), "\n", { plain = true }))
	vim.bo[buf].modifiable = false
	vim.bo[buf].filetype = "diff"
	pcall(vim.api.nvim_buf_set_name, buf, string.format("vantage://turns/%s", comparison.all and "all" or ("last-" .. comparison.count)))
end

---Hands the comparison to `turns.open`, or the built-in opener.
---@param comparison VantageTurnComparison
function M.open(comparison)
	-- Commits go to user openers that build Ex commands, so anything but a plain hash is refused.
	if not git.is_commit(comparison.base) or (comparison.target ~= nil and not git.is_commit(comparison.target)) then
		return report("the turn snapshots are not valid commits")
	end
	local open = state.config.turns and state.config.turns.open or M.default_open
	local ok, err = pcall(open, comparison)
	if not ok then
		report("turns.open failed: " .. tostring(err))
	end
end

---Picks how many turns to compare, or uses `count` ("all" or a number).
---@param count integer|"all"|nil
function M.pick(count)
	review.ensure(function(err)
		if err then
			return report(err)
		end
		-- A fresh connection delivers its first state right after this callback.
		vim.schedule(function()
			local current = review.state()
			local choices = M.choices(current and current.turns, review.connection().root)
			if #choices == 0 then
				return report("no turns recorded yet in this Pi session", vim.log.levels.INFO)
			end
			if count == "all" then
				return M.open(choices[1])
			end
			if count ~= nil then
				local n = tonumber(count)
				if not n or n < 1 or n ~= math.floor(n) then
					return report("turn count must be a positive number or all")
				end
				return M.open(n >= #choices and choices[1] or choices[n + 1])
			end
			vim.ui.select(choices, {
				prompt = "Vantage turn diff",
				kind = "vantage_turn_diff",
				format_item = function(choice)
					return choice.label
				end,
			}, function(choice)
				if choice then
					M.open(choice)
				end
			end)
		end)
	end)
end

---The picker's choices for the connected session, without connecting.
---@return VantageTurnComparison[]
function M.entries()
	local current = review.state()
	return M.choices(current and current.turns, review.connection().root)
end

return M
