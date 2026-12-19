---
'@miiajs/cli': patch
---

`miia dev` stops on one Ctrl+C on Deno, and no longer cuts the app's shutdown on Node.js. On Deno the app stopped, but `deno run --watch` stayed to wait for a file change, so `miia dev` hung for 10 seconds and exited with `137`; it now stops the watcher with `SIGINT` and exits with `0`. Deno gives the app up to 500 ms to shut down there, as on a restart after a file change. On Node.js the app got `SIGTERM` twice, from `miia dev` and from `node --watch`, and the second one killed it in the middle of `onShutdown()`; it now gets one and has up to 10 seconds to finish.
