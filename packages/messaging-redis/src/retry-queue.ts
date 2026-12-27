// Lua scripts for the atomic retry/DLQ/retention steps, registered by the transport via ioredis `defineCommand()` so
// they run server-side with SHA caching. Each one guards a decision two replicas can reach in the same housekeeping
// window.

/**
 * Re-park a nacked entry in the PEL with a computed idle time, but only if this consumer still owns it. The ownership
 * gate is the whole point: `XCLAIM ... min-idle 0` ignores idle time entirely, so an ungated call would steal the
 * entry back after another replica legitimately reclaimed it (our heartbeat lapsed, its pass took over) and run the
 * handler past `maxAttempts`. `IDLE` not `TIME`, so the deadline comes off Redis's own clock rather than a skewed app
 * clock. `JUSTID`, because parking is not a delivery and must not burn an attempt.
 *
 * KEYS[1] = main stream topic
 * ARGV[1] = consumer group, ARGV[2] = entry id, ARGV[3] = consumer that must still own it, ARGV[4] = idle ms
 * ARGV[5] = delivery count to set, for an entry that was read and never run; left as it is when absent
 * Returns 1 when parked, 0 when the entry is no longer pending, -1 when another consumer owns it now.
 */
export const PARK_RETRY_SCRIPT = `
local pending = redis.call('XPENDING', KEYS[1], ARGV[1], ARGV[2], ARGV[2], 1)
if #pending == 0 then return 0 end
if pending[1][2] ~= ARGV[3] then return -1 end
local claim = {'XCLAIM', KEYS[1], ARGV[1], ARGV[3], 0, ARGV[2], 'IDLE', ARGV[4], 'JUSTID'}
if ARGV[5] then
  claim[#claim + 1] = 'RETRYCOUNT'
  claim[#claim + 1] = ARGV[5]
end
redis.call(unpack(claim))
return 1
`

/**
 * XACK the failed entry and publish the envelope to the DLQ stream in one atomic step. The `XACK` return value is the
 * gate: 1 only for the caller that actually removed the entry from the PEL, 0 for everyone else - without it, two
 * replicas reaching the same exhausted entry in one window both write a DLQ record.
 *
 * KEYS[1] = main stream topic, KEYS[2] = DLQ stream topic (e.g. `${topic}.dlq`)
 * ARGV[1] = consumer group, ARGV[2] = entry id, ARGV[3] = envelope JSON (with meta.lastError filled in)
 */
export const DLQ_SCRIPT = `
if redis.call('XACK', KEYS[1], ARGV[1], ARGV[2]) == 1 then
  redis.call('XADD', KEYS[2], '*', 'data', ARGV[3])
  return 1
end
return 0
`

/**
 * Remove the entries every consumer group on the stream is done with, oldest first, up to the oldest one any of them
 * still needs: a group needs its lowest pending entry and everything after `last-delivered-id`. A window only lowers
 * that cut, measured on Redis's own clock. The groups and the trim must be read and done in one step, or a group moved
 * back or an entry nacked in between would lose what it needs. Does nothing while a group of the caller is missing: it
 * is being recreated and will resume below what the others have read.
 *
 * KEYS[1] = stream topic
 * ARGV[1] = ms to keep an entry, ARGV[2] = 1 for a dead-letter stream, whose window applies without a group too,
 * ARGV[3..] = the caller's own consumer groups on the stream
 * Returns the number of entries removed. At most 10000 per call, so the caller repeats it while it removes something.
 */
export const RETENTION_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
-- Ids are compared as decimal strings: a double loses precision.
local function newer(a, b)
  local am, as = string.match(a, '^(%d+)-(%d+)$')
  local bm, bs = string.match(b, '^(%d+)-(%d+)$')
  if am ~= bm then
    if #am ~= #bm then return #am > #bm end
    return am > bm
  end
  if #as ~= #bs then return #as > #bs end
  return as > bs
end
local seen, cut = {}, nil
for _, row in ipairs(redis.call('XINFO', 'GROUPS', KEYS[1])) do
  local group = {}
  for i = 1, #row, 2 do group[row[i]] = row[i + 1] end
  seen[group['name']] = true
  local ms, seq = string.match(group['last-delivered-id'], '^(%d+)-(%d+)$')
  -- A sequence a double cannot hold exactly is not incremented: the entry last delivered stays.
  local need = group['last-delivered-id']
  if #seq < 16 then need = ms .. '-' .. string.format('%.0f', tonumber(seq) + 1) end
  local pending = redis.call('XPENDING', KEYS[1], group['name'], '-', '+', 1)
  if #pending > 0 and newer(need, pending[1][1]) then need = pending[1][1] end
  if not cut or newer(cut, need) then cut = need end
end
for i = 3, #ARGV do
  if not seen[ARGV[i]] then return 0 end
end
local keep = tonumber(ARGV[1])
if not cut and (ARGV[2] ~= '1' or keep == 0) then return 0 end
if keep > 0 then
  local time = redis.call('TIME')
  local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
  local aged = string.format('%.0f', math.max(0, now - keep)) .. '-0'
  if not cut or newer(cut, aged) then cut = aged end
end
local removed = redis.call('XTRIM', KEYS[1], 'MINID', '~', cut, 'LIMIT', 10000)
if removed == 0 then removed = redis.call('XTRIM', KEYS[1], 'MINID', '=', cut) end
return removed
`
