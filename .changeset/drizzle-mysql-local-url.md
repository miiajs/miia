---
'@miiajs/cli': patch
---

A project from `miia new --db drizzle-mysql` connects to the MySQL its README starts. mysql2 3.26.0 and later do not fetch the server's RSA key over a connection without TLS, which MySQL asks for on the first login after each start, so `db:migrate` and the app failed with `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`. The default `DATABASE_URL` now ends in `?allowPublicKeyRetrieval=true`, the README says to keep it for a local server only, and the template takes `mysql2` `^3.27.0`.
