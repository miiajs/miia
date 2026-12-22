---
'@miiajs/uws-server': patch
---

A streamed request body that the app cancelled - `req.body.cancel()`, a reader's `cancel()`, a parser that gives up after the part it needed - crashed the process when more of the body arrived: the adapter still pushed each chunk into the cancelled stream, which throws inside uWS's data callback as an uncaught exception. What arrives after the cancel is now dropped, the response goes out as usual and the connection carries the next request.
