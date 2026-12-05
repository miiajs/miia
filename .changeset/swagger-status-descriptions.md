---
'@miiajs/swagger': patch
---

A response without a description is described by the reason phrase core answers with (`statusText()`), so every registered status gets one - `303` is `See Other`, `503` is `Service Unavailable` - instead of `Response` for all but a dozen codes.
