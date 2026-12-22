---
'@miiajs/core': patch
---

An `HttpException` whose `details` did not serialize broke the error response. A `bigint` in them - zod puts `maximum: 100n` into the issue of `z.coerce.bigint().max(100n)`, which a `query` or `params` schema reaches - a cycle, or a `toJSON()` that throws made building the response throw, so `app.fetch()` rejected: no `422`, nothing logged by the app and none of the headers its middleware set, such as CORS, only whatever the adapter answers on its own. A `toJSON()` that returns `undefined` sent an empty body under `Content-Type: application/json`. A `bigint` in `details` now goes out as a string, so a schema issue keeps all of its fields; details that still do not serialize are left out, the error going out with its status and message, and a warning is logged.
