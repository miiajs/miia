---
'@miiajs/core': minor
---

A value that `JSON.stringify()` turns into nothing - a function, a symbol, an object whose `toJSON()` returns `undefined` - went out as `200` with `Content-Type: application/json` and an empty body, when the handler returned it or passed it to `ctx.res.json()`. It is now an error, as in `Response.json()` and as a `bigint` already was: a returned one rejects `next()` for a middleware around the handler and otherwise ends in the `500`, and `ctx.res.json()` throws a `TypeError` for one, `ctx.res.json(undefined)` included. Returning `undefined` or `null` still answers with an empty response.
