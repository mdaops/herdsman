-- Herdsman worker stop observer for Rex: one per coordinator session.
--
--   REX_WORKERS=$PLANS_DIR/local/rex/<coord-id>.json rex do -s "$SESSION" observer.lua
--
-- REX_WORKERS names the registry the coordinator's rex-worker helper maintains:
--   { "label": "<coordinator receiver label>",
--     "workers": { "<block-id>": { "id": "worker-a", "source": "plans/<plan>.md",
--                                  "handoff": "handoffs/<plan>--worker-a.md" } } }
-- It is re-read on every event, so new workers need no restart.
--
-- Sends one wake per worker stop through Rex, using Herdsman's rule: newly blocked,
-- or leaving working for idle/done. Rex's error state and the agent exiting are stops
-- too. A worker that wrote its handoff during that stretch of work has reported itself, so its
-- idle/done stop is logged without a wake. Each outcome is logged; failed sends are not retried.

local TERMINAL = "com.superlogical.terminal"
local path = assert(os.getenv("REX_WORKERS"), "set REX_WORKERS to the registry's absolute path")

local function log(line)
  print(os.date("!%Y-%m-%dT%H:%M:%SZ") .. " " .. line)
  io.stdout:flush()
end

local function registry()
  local f, err = io.open(path)
  if not f then return nil, err end
  local text = f:read("*a")
  f:close()
  return rex.json.decode(text)
end

local function state_of(block_id)
  local r = rex.block.call(TERMINAL, "program_status", { block_id = block_id })
  for _, record in ipairs(r and r.records or {}) do
    if record.id == nil or record.id == "" then return record.state end
  end
end

-- The one client holding the coordinator's label, matched exactly.
local function receiver(label)
  local listed, err = rex.call("client.list")
  if not listed then return nil, "client.list failed: " .. tostring(err) end
  local found = {}
  for _, client in ipairs(listed.clients or {}) do
    if client.info and client.info.label == label then found[#found + 1] = client.client_id end
  end
  if #found == 0 then return nil, "offline: no receiver holds " .. label end
  if #found > 1 then return nil, "ambiguous: several clients hold " .. label end
  return found[1]
end

local function wake(reg, worker, block_id, stop)
  local revision = stop .. "@" .. os.date("!%Y-%m-%dT%H:%M:%SZ")
  local client, err = receiver(reg.label)
  local outcome
  if not client then
    outcome = "not woken: " .. err
  else
    local r, perr = rex.call("client.perform", {
      client_id = client,
      action = "herdsman.wake",
      args = { sender = "rex-observer:" .. worker.id, source = worker.source, revision = revision },
    })
    outcome = r and "accepted" or ("not woken: " .. tostring(perr))
  end
  log(worker.id .. " (" .. block_id .. ") " .. stop .. ": " .. outcome)
end

local function stopped(prev, next)
  if next == "blocked" then return prev ~= "blocked" end
  if next == "error" then return prev ~= "error" end
  return prev == "working" and (next == "idle" or next == "done")
end

local function worker_for(block_id)
  local reg, err = registry()
  if not reg then
    log("registry unreadable: " .. tostring(err))
    return
  end
  local worker = reg.workers and reg.workers[block_id]
  if worker then return reg, worker end
end

local last = {}
local started = {} -- when each worker last began working, in epoch seconds
local root = path:match("^(.*)/local/rex/[^/]+$")

-- Epoch seconds the handoff was last written in any worktree of the plans repository (a
-- coordinator may publish through a separate worktree), or nil.
local function written(worker)
  if not worker.handoff or not root then return nil end
  local roots = { root }
  local list = rex.exec({ "git", "-C", root, "worktree", "list", "--porcelain" })
  for dir in ((list and list.ok and list.stdout) or ""):gmatch("worktree ([^\n]+)") do
    if dir ~= root then roots[#roots + 1] = dir end
  end
  local latest
  for _, dir in ipairs(roots) do
    local r = rex.exec({ "date", "-r", dir .. "/" .. worker.handoff, "+%s" })
    local at = r and r.ok and tonumber(r.stdout)
    if at and (not latest or at > latest) then latest = at end
  end
  return latest
end

rex.on("terminal.program_status_changed", function(ctx, ev)
  if ev.id ~= nil and ev.id ~= "" then return end -- whole-program record only
  local reg, worker = worker_for(ctx.block_id)
  if not worker then return end
  local next = ev.record and ev.record.state or "clear"
  local prev = last[ctx.block_id]
  last[ctx.block_id] = next
  if next == "working" and prev ~= "working" then started[ctx.block_id] = os.time() end
  if not stopped(prev, next) then return end
  local at = written(worker)
  if (next == "idle" or next == "done") and at and at >= (started[ctx.block_id] or 0) then
    log(worker.id .. " (" .. ctx.block_id .. ") " .. next .. ": reported itself, no wake")
    return
  end
  wake(reg, worker, ctx.block_id, next)
end)

rex.on("terminal.child_exited", function(ctx, ev)
  local reg, worker = worker_for(ctx.block_id)
  if not worker then return end
  last[ctx.block_id] = "exited"
  wake(reg, worker, ctx.block_id, "exited-" .. tostring(ev.exit_code))
end)

local reg = registry()
local count = 0
for block_id in pairs(reg and reg.workers or {}) do
  last[block_id] = state_of(block_id)
  count = count + 1
end
log("observing " .. count .. " worker(s) for " .. tostring(reg and reg.label) .. " from " .. path)
