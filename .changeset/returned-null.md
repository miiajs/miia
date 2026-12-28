---
'@miiajs/core': minor
---

A handler that returns `null` now answers with it: the body is `null` under `Content-Type: application/json`, like any other returned value. It was an empty `200`, so `await res.json()` failed on the client whenever a lookup found nothing. `undefined`, which a handler without a `return` gives, is still an empty body, a body set on `ctx.res` still wins, and `204`, `205` and `304` still have none.

What changes in an app: a handler that ends in `return null` after `ctx.res.status(201)`, `ctx.res.header(...)` or `ctx.res.cookie(...)`, or under `@Status(201)`, sent an empty body and now sends `null`. To keep it empty, drop the `return null` or return `undefined`, or answer `204` with `@Status(204)`.

A value returned after `ctx.res.redirect()` is no longer sent as the body of the redirect, whether the handler or a middleware before it called `redirect()`. `redirect()` followed by `status(200)` still sends the value.
