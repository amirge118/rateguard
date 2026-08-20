-- Atomic sliding-window-log rate limiter.
--
-- KEYS[1] = the sorted-set key for this rate-limit bucket (e.g. "ratelimit:user:42")
-- ARGV[1] = limit               (max requests allowed inside the window)
-- ARGV[2] = window_ms           (window size in milliseconds)
-- ARGV[3] = member_id           (unique id for this request, e.g. a uuid)
--
-- Returns {allowed (1|0), remaining, reset_at_ms}
--
-- Why this whole thing has to be ONE script:
-- "read count, decide, write" is a classic check-then-act race. Two requests
-- arriving in the same millisecond could both read the same count, both see
-- "under the limit", and both get admitted -- silently blowing the limit.
-- Redis runs a single Lua script to completion without interleaving other
-- commands, so this whole read-decide-write sequence becomes one atomic step.
--
-- Why redis.call('TIME') instead of a timestamp from the caller:
-- app servers' clocks can drift relative to each other. If server A and
-- server B each stamp requests with their own local clock, the "window" they
-- agree on can silently disagree. Asking Redis for the time makes every app
-- server share exactly one clock.

local key = KEYS[1]
local limit = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])
local member_id = ARGV[3]

local time = redis.call('TIME')
local now_ms = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local window_start = now_ms - window_ms

-- Drop everything that has already aged out of the window.
redis.call('ZREMRANGEBYSCORE', key, '-inf', window_start)

local count = redis.call('ZCARD', key)

if count < limit then
  redis.call('ZADD', key, now_ms, member_id)
  -- Let Redis garbage-collect the whole key once the window fully empties,
  -- instead of leaking one sorted set per key forever.
  redis.call('PEXPIRE', key, window_ms)
  return {1, limit - count - 1, now_ms + window_ms}
end

-- Over the limit: report when the oldest entry in the window will expire,
-- so the caller can return a meaningful Retry-After.
local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
local reset_at = now_ms + window_ms
if oldest[2] ~= nil then
  reset_at = tonumber(oldest[2]) + window_ms
end

return {0, 0, reset_at}
