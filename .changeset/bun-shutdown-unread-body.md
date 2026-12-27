---
'@miiajs/core': patch
---

On Bun a connection with no response left to send could hold the shutdown for the whole `shutdownTimeout`: one that was answered before its request body had arrived, such as an upload refused with a `413`, and one that had sent only half of its headers. `Bun.serve` keeps waiting for such a connection until its idle timeout. `destroy()` now closes it once no response has been going out for half a second, which leaves a client that is still sending its body the time to read the answer, and logs no warning. A response still going out, an event stream included, gets the whole `shutdownTimeout` as before.
