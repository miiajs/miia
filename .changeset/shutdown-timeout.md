---
'@miiajs/core': minor
---

An event stream a client kept open, or a long download, held the shutdown forever: `destroy()` waits for the server to close, and Bun, Deno, `node:http` and `@miiajs/uws-server` wait for every response still going out, so `onShutdown()` and `onDestroy()` never ran until Docker, Kubernetes or systemd killed the process, and with a repeated stop signal now ignored a second Ctrl+C did not end it either. The new `shutdownTimeout` option of `new Miia()` caps that wait, 5 seconds by default, which leaves the hooks time under Docker's and `miia dev`'s 10 seconds before SIGKILL: past it `destroy()` logs a warning and runs the hooks with those connections still open, and under the signal handlers the process then exits, which closes them. A server that closes in time ends the wait at once. `shutdownTimeout: false` waits as long as closing takes, as before; anything but a number above 0, `Infinity` or `false` throws a `TypeError`.
