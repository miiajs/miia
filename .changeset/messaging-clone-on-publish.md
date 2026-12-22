---
'@miiajs/messaging': patch
---

With `inMemoryTransport({ cloneOnPublish: true })`, a payload that `structuredClone` refuses - one holding a function or a symbol - crashed the process: `publish()` had already resolved, the clone failed later, before the handler, and its `DataCloneError` was an unhandled rejection. The payload is now cloned when it is published, so `publish()` (and `MessageBus.publish()`) rejects with that error, whether or not anything subscribes, and nothing is delivered. Each handler and each retry still gets its own copy of that snapshot, so a change made to the payload after `publish()` no longer reaches the handlers either. A failure of the transport's own logging on the last attempt of a message is no longer an unhandled rejection.
