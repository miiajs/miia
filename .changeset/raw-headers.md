---
'@miiajs/core': patch
---

A header written through `ctx.res.getHeaders()` was lost when the handler returned a value and touched `ctx.res` no other way: the value went out as JSON without it. `getHeaders()` now marks the response as changed, so the header goes out with the value. On Deno a value written there that Deno cannot write - a control character, which `Headers` accepts and `header()` refuses - made the process panic, on a normal response and on an error response alike. On Deno the headers written through `getHeaders()` are now checked before the response is written, so such a value answers `500`, and an error response leaves that header out.
