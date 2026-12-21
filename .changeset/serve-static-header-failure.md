---
'@miiajs/serve-static': patch
---

A file stream was left open when writing the file's headers threw. A `getMimeType()` or `cacheControl()` value with a control character makes the header write throw once the file is open, and the request ends in a `500`; when the body was a `node:fs` stream - a file above 512 KiB or a range on Node and Deno, a large file under a `Range` the answer does not honour on Bun - nothing cancelled it, so it kept its file descriptor and enough such requests ran the process out of them (`EMFILE`). The stream is now cancelled before the error goes on.
