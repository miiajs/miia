---
'@miiajs/core': minor
---

The `error` field of an error response now holds the reason phrase of every status code the IANA HTTP Status Code Registry assigns. Codes that were outside the framework's table - `408`, `410`, `501`, `504` and the rest - answered with `error: 'Error'`; they now answer with their phrase (`Request Timeout`, `Gone`, `Not Implemented`, `Gateway Timeout`). The phrases already in use stay, `Payload Too Large` for `413` and `Unprocessable Entity` for `422` included, and a code the registry does not assign, `418` among them, still gets `Error`. The table is exported as `statusText(code)`.
