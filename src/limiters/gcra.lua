-- Atomic GCRA (Generic Cell Rate Algorithm) rate limiter — the algorithm
-- behind Kong's rate-limiting plugin and Redis's own `redis-cell` module.
--
-- Unlike the sliding-window-log limiter (slidingWindow.lua / ADR 0001),
-- GCRA stores exactly ONE value per key (a timestamp), regardless of how
-- large the limit is, and natively allows a *controlled burst* above the
-- steady-state rate instead of a hard, uniform cap.
--
-- KEYS[1] = the GCRA state key (stores the "theoretical arrival time", TAT)
-- ARGV[1] = capacity            (max cost admissible back-to-back from an idle bucket)
-- ARGV[2] = refill_tokens       (tokens added per refill_interval_ms — the steady-state rate)
-- ARGV[3] = refill_interval_ms  (the time window refill_tokens applies to)
-- ARGV[4] = cost                (how many tokens THIS request consumes; 1 for a plain request)
--
-- Returns {allowed (1|0), remaining, reset_at_ms}
--
-- The model: each admitted request occupies a "slot" of length
-- `cost * emission_interval` on a virtual timeline that starts no earlier
-- than `now`. `tat` marks the end of the last occupied slot. A request is
-- admitted if the wait it would incur (tat - now, floored at 0) doesn't
-- exceed an `effective_tolerance` sized for its own cost -- see below. This
-- is mathematically equivalent to a token bucket of the same capacity/rate,
-- without needing to store a floating-point token count.

local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill_tokens = tonumber(ARGV[2])
local refill_interval_ms = tonumber(ARGV[3])
local cost = tonumber(ARGV[4])

-- Time it takes to "earn" a single token at the steady-state rate.
local emission_interval = refill_interval_ms / refill_tokens
-- How far tat is allowed to sit in the future (relative to now) and still
-- admit a cost-1 request -- this is what makes a `capacity`-sized burst
-- possible for ordinary requests.
local delay_tolerance = emission_interval * (capacity - 1)

-- A request costing more than 1 token needs to reserve `cost` consecutive
-- slots instead of 1, so its own tolerance budget shrinks by
-- (cost - 1) slots' worth versus a plain request. At cost=1 this is
-- exactly `delay_tolerance`, so nothing changes for callers that never
-- pass a cost (ADR 0005).
local effective_tolerance = delay_tolerance - (cost - 1) * emission_interval

local time = redis.call('TIME')
local now_ms = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)

local stored_tat = tonumber(redis.call('GET', key))
local tat = stored_tat or now_ms
if tat < now_ms then
  tat = now_ms
end

local wait_ms = tat - now_ms

if wait_ms > effective_tolerance then
  -- Denied: report the earliest moment this exact (cost-sized) request
  -- would succeed. Note effective_tolerance is negative when cost >
  -- capacity, which correctly makes this branch unreachable-as-a-success
  -- for a request that could never fit even from a fully idle bucket --
  -- the TypeScript wrapper rejects that case outright rather than let a
  -- caller retry forever against a limit it can never clear.
  local reset_at = tat - effective_tolerance
  return { 0, 0, math.ceil(reset_at) }
end

local remaining = math.floor((effective_tolerance - wait_ms) / emission_interval)
local increment = cost * emission_interval
local new_tat = tat + increment

-- The key only matters while `now` could still land inside
-- [tat - delay_tolerance, tat]; after that the bucket is indistinguishable
-- from a fresh one, so let it expire instead of storing it forever. This
-- duration doesn't depend on `cost`: it's a property of how long the
-- algorithm's tolerance window is, not of any one request.
redis.call('SET', key, new_tat, 'PX', math.ceil(delay_tolerance + emission_interval))

return { 1, remaining, math.ceil(new_tat - delay_tolerance) }
