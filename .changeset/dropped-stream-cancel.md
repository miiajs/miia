---
'@miiajs/core': patch
'@miiajs/node-server': patch
---

On a `HEAD` request a stream set on `ctx.res`, or the body of a returned `Response`, was dropped without being cancelled, and so was a stream set on `ctx.res` before an error the built-in handler answers: its producer, such as an event stream, kept running after the request was over. Such a stream is now cancelled, so its producer stops. `@miiajs/node-server` used without `@miiajs/core` read a streamed body to its end on `HEAD` while `node:http` dropped every byte, so an endless source never let the head out; it now sends the head, with the `Content-Length` the `Response` declares, and cancels the body unread.
