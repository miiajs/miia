---
'@miiajs/uws-server': patch
---

A `Date` header on the `Response`, such as one passed on with the headers of a `fetch()` response, went out next to the `Date` that uWS writes on every response, so the answer carried two `Date` lines, which a `fetch()` client reads as one invalid date. uWS cannot be told to leave its own out, so the adapter no longer writes the one on the `Response`: every answer has the single `Date` of uWS, in both modes. A response passed on from another server therefore goes out with this server's date, where node-server, Bun and Deno keep the one it had.
