---
'@miiajs/node-server': patch
---

`ctx.req.signal` read for the first time after the client had gone was never aborted: the connection's close had already passed, and the signal waited for another one. A handler that read the body or ran a query first and only then passed the signal on - `fetch(url, { signal: ctx.req.signal })` - did the rest of its work for a client that was no longer there. The signal is now aborted already when it is read, whatever the method and the kind of body, and also for a request queued behind another on the same connection. A signal read while the client is still there is aborted when it goes, as before.
