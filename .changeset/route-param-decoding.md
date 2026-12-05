---
'@miiajs/core': minor
---

A `:param` is percent-decoded: `GET /users/a%20b` now gives `ctx.params.id === 'a b'`, where it was `'a%20b'`. The value is decoded once, after the route is matched, so `%2F` becomes a slash inside the parameter and never a path separator; a value that does not decode stays as it was sent. Code that called `decodeURIComponent()` on a parameter itself should drop the call. `ctx.params['*']` is still the encoded rest of the path.
