---
'@miiajs/cli': patch
---

`miia g resource` generates an async service, and the controller awaits `remove()`, so a service moved onto a database answers `404` for a missing id instead of ending the process with an unhandled rejection. The Drizzle add-ons' `drizzle.config.ts` no longer loads `.env` itself: drizzle-kit reads it on every runtime and keeps a `DATABASE_URL` set in the environment, which `process.loadEnvFile()` replaced with the `.env` value on Deno.
