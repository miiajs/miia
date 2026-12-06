---
'@miiajs/node-server': patch
---

A response written before the request body was read - a guard's `401`, a `413` for a body over the route's limit, a validation error, the `413` of a chunked body over the cap - went out with `Connection: close`, and closing the connection under a client still uploading reset it, so the client often got a connection error instead of the response. The connection is now kept and the rest of the body is read and dropped once the response is done, so the response arrives and the connection carries the next request. On Node 20 and 22, whose `node:http` leaves a connection without a keep-alive timeout when body bytes arrive after the response, the adapter closes it when `keepAliveTimeout` runs out, so it no longer holds `close()` until the client goes.
