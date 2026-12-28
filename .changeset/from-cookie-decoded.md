---
'@miiajs/auth': patch
---

`fromCookie()` reads the cookie with `ctx.cookies.get()` instead of a pattern of its own, which skipped a no-break space between `;` and a name and so read a cookie named `\u00a0__Host-token` as `__Host-token`.

The value is now URL-decoded and loses the quotes around it, so a token written with `ctx.res.cookie()` comes back as it was; an app that decoded the value itself should stop. A JWT reads as before. A token that another system stored unencoded is decoded too: one that holds a `%` and two hex digits, `a%41b`, reads as `aAb`. An empty value, quoted or not, is `null`.
