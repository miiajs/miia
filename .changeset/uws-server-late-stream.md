---
'@miiajs/uws-server': patch
---

A streamed response that the handler returned after its client had disconnected was never cancelled: the client left while the handler was still working, the adapter then had nothing to write to and dropped the `Response` as it was, so the producer behind its `ReadableStream`, such as an event stream, kept running. That stream is now cancelled, in both modes, as one is when the client leaves midway. A string or byte body has nothing to stop and is dropped as before.
