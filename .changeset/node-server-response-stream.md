---
'@miiajs/node-server': patch
---

A streamed response now goes out at the pace the client reads it, and a client that disconnects cancels its stream. Before, the source of a `ReadableStream` response was never cancelled once the client was gone: an idle one, such as an event stream waiting for its next event, stayed open for good, and a producing one was simply no longer read without being told to stop. A client that read slowly or not at all had the whole source pulled into memory. The adapter now reads no further while the connection has no room for more, and cancels the stream when the client disconnects, when it is gone before the response is written, or when the response cannot be written, so `cancel()` of the stream is where a producer stops. A response queued behind another on the same connection is cancelled too.
