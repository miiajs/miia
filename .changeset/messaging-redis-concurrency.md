---
'@miiajs/messaging-redis': minor
---

`concurrency` now limits everything a subscription runs at once in one process, new messages and redeliveries together. Until now it held only for new messages: after a worker died, the messages it left behind ran next to the new ones, and every housekeeping pass started more of them without waiting for the earlier ones, so slow handlers ended up all running at once - with `concurrency: 1` as well.

A redelivery that waits for a free slot goes before the next new message. A new message that was read just as a redelivery took the last slot goes back to its group without an attempt spent and runs up to `retryIntervalMs` later, on any replica with room for it.

A handler that never returns now holds its slot for good, for retries as well as for new messages, so with `concurrency: 1` that subscription handles nothing more until the process restarts. Give the calls a handler makes a timeout. It no longer delays the retries of other groups, and the warning `Retry pass gave up waiting on redeliveries` is gone.
