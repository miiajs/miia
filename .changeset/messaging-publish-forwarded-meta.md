---
'@miiajs/messaging': patch
---

A handler that passed the whole `meta` it received on to `MessageBus.publish()` also passed on its `timestamp`, `attempt` and `lastError`. The handler of the new message saw the time of the old one, and the new message could start with retries already spent: published from the DLQ handler of a message that had run out of attempts, it went to the DLQ on its first failure. Every published message now starts at attempt 1, with its own `timestamp` and no `lastError`; the tracing fields are passed on as before.
