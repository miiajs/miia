---
'@miiajs/core': patch
---

`serializeCookie()`, and with it `ctx.res.cookie()` and `ctx.cookies.set()`, throws a `TypeError` for a `sameSite` or `priority` that is not one of the values its type lists (`'strict'`, `'lax'`, `'none'`; `'low'`, `'medium'`, `'high'`). Before, any string went into the header after `SameSite=` / `Priority=`, so a value taken from request data could add attributes to the cookie: `sameSite: 'lax; Domain=evil.example'` gave `SameSite=Lax; Domain=evil.example`.
