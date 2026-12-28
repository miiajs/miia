---
'@miiajs/core': patch
---

When two `cors()` ran on one request, the `Access-Control-Allow-Credentials: true` of the first stayed next to the `Access-Control-Allow-Origin` of the second, though the second has no `credentials`: an open `cors()` on a public route of an app with a credentialed one answered `Access-Control-Allow-Origin: *` with credentials, a pair that `cors()` refuses as options, and a second origin list allowed its origins credentials that it was not given. A `cors()` that allows the origin without `credentials` now removes the `Access-Control-Allow-Credentials` set before it. One that refuses the origin changes nothing, so two `cors()` with an origin list each work together, and `Access-Control-Expose-Headers` stays.
