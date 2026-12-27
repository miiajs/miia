---
'@miiajs/core': minor
---

The log of an unhandled error says where it happened and what caused it. The message was `Unhandled error`; it now names the method and the pattern of the route, `Unhandled error in GET /users/:id`, and never the path or the query, since a value in them can be a token. An error of a global middleware on a request that no route matches is `Unhandled error in GET (no route)`. After the stack come those of up to five errors of its `cause` chain, each with the error's `code` in front, so a failed query shows `[cause]: (23505) error: duplicate key value violates ...` where only the text of the wrapping error was. A log filter or an alert that looks for the exact message `Unhandled error` has to match its beginning.

`LoggerService.error()` has a fourth argument, `error`: the value that was thrown, for a custom logger that hands it to an error tracker or reads its fields. It may hold user data, so pick what you write out. A logger that takes three arguments works as before.

An unhandled error that has no string form, or whose getters throw, no longer breaks the logging: the request ends in the standard `500`.
