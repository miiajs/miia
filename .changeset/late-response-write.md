---
'@miiajs/core': minor
---

A `Response` the handler returned went out whatever a middleware wrote to `ctx.res` afterwards, so a middleware that caught an error thrown after the handler and answered with `ctx.res.status(503).json(...)` was ignored, and the client got the handler's `200` as if nothing had failed. A body or a redirect written to `ctx.res` after the handler returned - `json()`, `text()`, `html()`, `stream()` or `redirect()` - now replaces that `Response`, whose body is cancelled, and any other value the handler returned, so a late `redirect()` no longer goes out with the handler's JSON as its body; `status()`, headers and cookies alone do not, and a `Response` still wins over anything written before the handler returned, its own writes included. `redirect()` now drops a body set on `ctx.res` before it, cancelling a stream, together with its `Content-Type`, so `ctx.res.json(x).redirect('/y')` answers `302` without a body.
