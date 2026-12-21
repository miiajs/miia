import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { Injectable, Miia } from '../../src/index.js'

// An event stream the client keeps open holds the server's close: the shutdown goes on after shutdownTimeout

@Injectable()
class Hooks {
  onShutdown() {
    console.log('onShutdown ran')
  }
  onDestroy() {
    console.log('onDestroy ran')
  }
}

const port = await new Promise<number>((resolve, reject) => {
  const probe = createServer()
  probe.once('error', reject)
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as AddressInfo
    probe.close(() => resolve(port))
  })
})

const app = new Miia({ shutdownTimeout: 200 }).provide(Hooks)
app.addRoute('GET', '/events', (ctx) => {
  ctx.res.header('Content-Type', 'text/event-stream').stream(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: open\n\n'))
      },
    }),
  )
})
await app.listen(port, '127.0.0.1')
console.log(`app ready on ${port}`)
