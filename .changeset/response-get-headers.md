---
'@miiajs/core': minor
---

`ctx.res.getHeaders()` is removed: a value written to the `Headers` object it returned passed none of the checks of `header()`. Headers are written with `header()`, `cookie()` and `redirect()`, and a header already set on `ctx.res` can no longer be read or deleted by app code.
