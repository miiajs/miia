---
'@miiajs/core': patch
---

`ctx.cookies` and `parseCookieHeader()` trimmed every Unicode white space around a cookie's name and value, so a cookie named with a no-break space in front of `__Host-session` was read as `__Host-session`. A browser takes those for two different cookies and does not hold the first one to the rules of the `__Host-` and `__Secure-` prefixes, so a subdomain could set it. Only spaces and tabs are trimmed now.
