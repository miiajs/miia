---
'@miiajs/messaging-redis': minor
---

**Breaking:** the Redis Streams transport removes an entry from the stream once every consumer group has processed it. Until now it never removed anything, so streams grew without a limit. The first passes after the upgrade also remove the processed history that is already there. An entry some group has not read, is still handling or will retry is never removed.

The new `retention` option of `redisStreamsTransport()` sets how long entries stay, in milliseconds or `'forever'`: `processed` (default `0`) counts from publish, `deadLetters` (default `'forever'`) from the move to `<topic>.dlq`. To keep the old behaviour, for example for a stream used as an event log, set `retention: { processed: 'forever' }` in every service that subscribes to the topic - the shortest retention wins.

A new group with `initialPosition: 'earliest'` or `{ since }` sees only what is still in the stream; `processed` sized to the gap covers it. What was published before a group that starts at `'latest'` counts as processed, so on a first deploy the backlog from before the worker's first start is removed; `'earliest'` on the handler gets it delivered. A user with a restricted ACL needs `EXISTS`, `XINFO`, `XPENDING`, `TIME` and `XTRIM` on the topics and their `.dlq` streams - without them the transport logs one warning and keeps everything.
