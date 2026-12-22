---
'@miiajs/swagger': patch
---

The spec and `swagger-initializer.js` are written to `ctx.res` instead of returned as a `Response`, so headers that global middleware put on `ctx.res` - CORS, a request id - reach the documentation endpoints, the Swagger UI files from `@miiajs/serve-static` included. Their `Content-Type` and status `200` are unchanged.
