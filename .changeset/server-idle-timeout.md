---
'@miiajs/core': minor
---

On Bun a request on which nothing was sent for about 10 seconds was cut: `app.listen()` left `Bun.serve` at its own `idleTimeout` and gave no way to change it, so a slow report or an event stream with rare events ended in a closed connection. The limit is now 255 seconds, the longest `Bun.serve` takes, and the new `server.idleTimeout` option of `new Miia()` sets it, in milliseconds: `new Miia({ server: { idleTimeout: 60_000 } })`, or `false` for no limit. It works on Bun, where a value over 255 000 makes `listen()` reject, and on `@miiajs/node-server`, where not setting it means no limit. Deno and `@miiajs/uws-server` have no such setting, so a number logs a warning there. Anything but a number above 0, `Infinity` or `false` throws a `TypeError`.

On Bun 1.5 a connection that has sent only half of its headers stays open for `idleTimeout` too, so do not set `false` on a Bun server open to the internet.

The type of the option is exported as `ServerOptions`, and a server adapter gets the value as `idleTimeout` in `ListenInfo`.
