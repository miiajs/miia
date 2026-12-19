---
'@miiajs/core': patch
---

A repeated stop signal no longer cuts the shutdown short. The app removed its signal handlers as soon as the shutdown began, so a second signal killed it in the middle of `onShutdown()`, and one stop often delivers two: Ctrl+C reaches the app from the terminal and again from `npm run` or `miia start`, and systemd signals every process of a service. Once a signal has started the shutdown, every later SIGTERM, SIGINT or SIGHUP is now ignored until the process exits. That includes a second Ctrl+C: in an app started without `miia` it no longer ends a shutdown that hangs, Ctrl+\ (macOS, Linux) or SIGKILL does.
