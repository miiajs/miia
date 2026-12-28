---
'@miiajs/swagger': minor
---

`swagger-ui-dist` is an optional peer dependency, needed only by an app that serves the UI. The package used to be looked up on import, so an app with `ui: false` did not start without it either, and a binary made by `bun build --compile` stopped with `Cannot find module 'swagger-ui-dist/package.json'` when started away from its `node_modules`. With `ui: false` nothing looks for the package now, and both start. With the UI on, install it as before: without it the start fails with `[Miia] SwaggerModule serves the UI from swagger-ui-dist - install it, or pass ui: false`, and the original error is its `cause`.
