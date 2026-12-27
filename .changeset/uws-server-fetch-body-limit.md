---
'@miiajs/uws-server': minor
---

A declared `Content-Length` over the cap got the adapter's own `413` before the app saw the request, so the answer had no CORS headers and a browser reported a failed request in place of the status. Under `app.listen(port, serve)` such a request now goes to the app, which answers it through its global middleware. The new `fetchBodyLimit` option of `serve()` is what tells the adapter so - the limit `fetch` itself holds a body to - and `app.listen()` passes it in `info`. The adapter still answers by itself in a standalone `serve({ fetch })`, which sets no `fetchBodyLimit`, and in a wrapper that sets `maxBodySize` below it.

`serve()` logs a warning when it gets a number as `idleTimeout`, which `app.listen(port, serve)` passes from the app's `server.idleTimeout`: uWebSockets.js has no such setting for HTTP. The `logger` option may have a `warn()` for it.
