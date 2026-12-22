---
'@miiajs/node-server': patch
---

`serve()` on a port it cannot listen on - one already taken (`EADDRINUSE`), one the process may not bind (`EACCES`) - never settled: the error of the listen went unhandled as an uncaught exception and the promise stayed pending, so `app.listen(port, serve)` neither started nor failed and its `Failed to start server on port` log never ran. `serve()` now rejects with that error, and `app.listen()` logs it and rejects, as it does with uws-server.
