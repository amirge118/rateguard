-- Atomic claim for an idempotent write.
--
-- KEYS[1] = the idempotency record key (e.g. "idempotency:charge:abc123")
-- ARGV[1] = fingerprint of THIS request (hash of method+path+body — see fingerprint.ts)
-- ARGV[2] = ttl_ms to attach to a freshly claimed record
--
-- Returns {status, record_json} where status is one of:
--   "new"         - nobody has used this idempotency key before; caller may proceed
--   "in_progress" - the original request with this key is still running
--   "completed"   - the original request already finished; record_json has the cached response
--   "conflict"    - this key was already used with a DIFFERENT request payload (client bug)
--
-- Why this has to be one script, same reasoning as the rate limiter:
-- "GET the record, then decide, then SET it" is a check-then-act race. Two retries of the
-- same logical request arriving within milliseconds of each other must not BOTH see "nobody
-- has claimed this key yet" and both proceed to run the underlying operation -- that's the
-- exact double-execution idempotency keys exist to prevent.

local key = KEYS[1]
local fingerprint = ARGV[1]
local ttl_ms = ARGV[2]

local existing = redis.call('GET', key)

if not existing then
  local record = cjson.encode({ status = 'in_progress', fingerprint = fingerprint })
  redis.call('SET', key, record, 'PX', ttl_ms)
  return { 'new', record }
end

local decoded = cjson.decode(existing)

if decoded.fingerprint ~= fingerprint then
  -- Same idempotency key, different request body: the client is either reusing a key it
  -- shouldn't, or has a bug. This must NOT silently replay the old response for a request
  -- that was never actually made.
  return { 'conflict', existing }
end

-- decoded.status is either "in_progress" or "completed" -- pass it straight through.
return { decoded.status, existing }
