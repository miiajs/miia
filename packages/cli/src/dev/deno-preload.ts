// Deno's watcher waits for the app on SIGINT only while a handler is registered, and the app removes its own
// when it starts to shut down
process.on('SIGINT', () => {})
