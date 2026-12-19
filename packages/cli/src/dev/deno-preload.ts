// Deno's watcher waits for the app on SIGINT only while a handler is registered, and an app may have none
// (`shutdownHooks: ['SIGTERM']`) or remove its own when it starts to shut down
process.on('SIGINT', () => {})
