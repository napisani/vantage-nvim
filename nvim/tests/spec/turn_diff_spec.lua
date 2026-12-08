-- turn diffs: the picker's choices, :VantageTurnDiff counts, the turns.open seam
-- and the built-in git diff opener
--
-- Registers into the shared harness; run via nvim/tests/vantage_spec.lua.
local test = require("support.harness").test
local helpers = require("support.helpers")

local eq = helpers.eq

local function sha(char)
	return string.rep(char, 40)
end

local function turn(n, start, finish, prompt)
	return { n = n, prompt = prompt or ("prompt " .. n), start = start, startedAt = "", ["end"] = finish }
end

local TURNS = {
	turn(4, sha("1"), sha("2"), "add retries"),
	turn(5, sha("2"), sha("3"), "add backoff"),
	turn(6, sha("3"), sha("4"), "rename module"),
}

-- Runs `fn` against a connected core whose state holds `turns`, collecting what
-- turns.open receives.
local function with_turns(turns, fn)
	local core = require("vantage.review.core")
	local originals = { ensure = core.ensure, state = core.state, connection = core.connection }
	local opened = {}
	local ok, err = pcall(function()
		require("vantage").setup({
			turns = {
				open = function(comparison)
					table.insert(opened, comparison)
				end,
			},
		})
		core.ensure = function(cb)
			cb(nil, {})
		end
		core.state = function()
			return { turns = turns }
		end
		core.connection = function()
			return { status = "connected", root = "/repo" }
		end
		fn(opened)
	end)
	core.ensure, core.state, core.connection = originals.ensure, originals.state, originals.connection
	require("vantage").setup({})
	assert(ok, err)
end

test("choices start with all turns, then the last 1 to n-1, each from its first turn's snapshot", function()
	local choices = require("vantage.turn_diff").choices(TURNS, "/repo")
	eq(#choices, 3)
	eq({ choices[1].all, choices[1].count, choices[1].base, choices[1].target }, { true, 3, sha("1"), sha("4") })
	eq({ choices[2].all, choices[2].count, choices[2].base, choices[2].target }, { false, 1, sha("3"), sha("4") })
	eq({ choices[3].count, choices[3].base, choices[3].target }, { 2, sha("2"), sha("4") })
	eq(#choices[3].turns, 2)
	eq(choices[3].turns[1].n, 5)
	assert(choices[1].label:match("^All turns %(3%)"), choices[1].label)
	assert(choices[2].label:match("^Last 1 turn%s+#6%s+rename module$"), choices[2].label)
	assert(choices[3].label:match("^Last 2 turns%s+#5%-#6%s+add backoff$"), choices[3].label)
	eq(#require("vantage.turn_diff").choices({}, "/repo"), 0)
end)

test("a running turn compares against the working tree", function()
	local turns = { turn(1, sha("1"), sha("2")), turn(2, sha("2"), nil) }
	local choices = require("vantage.turn_diff").choices(turns, "/repo")
	eq(choices[1].target, nil)
	eq(choices[2].base, sha("2"))
	assert(choices[2].label:match("%(running%)$"), choices[2].label)
end)

test(":VantageTurnDiff with a count or all opens that comparison without a picker", function()
	with_turns(TURNS, function(opened)
		vim.cmd("VantageTurnDiff 2")
		vim.wait(500, function()
			return #opened == 1
		end)
		eq(opened[1].count, 2)
		eq(opened[1].base, sha("2"))
		eq(opened[1].root, "/repo")

		require("vantage").turn_diff({ count = "all" })
		require("vantage").turn_diff({ count = 99 })
		vim.wait(500, function()
			return #opened == 3
		end)
		eq({ opened[2].all, opened[3].all }, { true, true })
	end)
end)

test("without a count the picker lists the choices and opens the one chosen", function()
	with_turns(TURNS, function(opened)
		local original = vim.ui.select
		local shown
		vim.ui.select = function(items, opts, on_choice)
			shown = vim.tbl_map(opts.format_item, items)
			on_choice(items[2])
		end
		local ok, err = pcall(function()
			require("vantage").turn_diff()
			vim.wait(500, function()
				return #opened == 1
			end)
		end)
		vim.ui.select = original
		assert(ok, err)
		eq(#shown, 3)
		assert(shown[1]:match("^All turns"), shown[1])
		eq(opened[1].count, 1)
	end)
end)

test("no recorded turns says so instead of opening anything", function()
	with_turns({}, function(opened)
		local notes = helpers.capture_notifications(function()
			require("vantage").turn_diff()
			vim.wait(100)
		end)
		eq(#opened, 0)
		assert(notes[1] and notes[1]:match("no turns recorded"), vim.inspect(notes))
	end)
end)

test("snapshots that are not plain commits never reach turns.open", function()
	with_turns({}, function(opened)
		local notes = helpers.capture_notifications(function()
			require("vantage.turn_diff").open({ root = "/repo", base = "HEAD; !rm -rf ~", count = 1, all = true, label = "x", turns = {} })
		end)
		eq(#opened, 0)
		assert(notes[1]:match("not valid commits"), notes[1])
	end)
end)

test("the built-in opener shows git diff between the snapshots in a new tab", function()
	local root = helpers.temp_workspace()
	vim.fn.delete(root .. "/.git", "rf")
	vim.fn.system({ "git", "-C", root, "init", "-q" })
	vim.fn.system({ "git", "-C", root, "config", "user.email", "test@example.com" })
	vim.fn.system({ "git", "-C", root, "config", "user.name", "Test" })
	helpers.writefile(root .. "/sample.txt", "before\n")
	vim.fn.system({ "git", "-C", root, "add", "." })
	vim.fn.system({ "git", "-C", root, "commit", "-qm", "before" })
	local base = vim.trim(vim.fn.system({ "git", "-C", root, "rev-parse", "HEAD" }))
	helpers.writefile(root .. "/sample.txt", "after\n")
	vim.fn.system({ "git", "-C", root, "commit", "-qam", "after" })
	local target = vim.trim(vim.fn.system({ "git", "-C", root, "rev-parse", "HEAD" }))

	local tabs = #vim.api.nvim_list_tabpages()
	require("vantage.turn_diff").open({ root = root, base = base, target = target, count = 1, all = false, label = "Last 1 turn", turns = {} })
	eq(#vim.api.nvim_list_tabpages(), tabs + 1)
	eq(vim.bo.filetype, "diff")
	eq(vim.bo.modifiable, false)
	local text = table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), "\n")
	assert(text:match("%-before") and text:match("%+after"), text)
	vim.cmd("tabclose")
end)
