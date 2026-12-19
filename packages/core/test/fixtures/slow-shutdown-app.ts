import { Injectable, Miia } from '../../src/index.js'

@Injectable()
class SlowShutdown {
  async onShutdown() {
    await new Promise((resolve) => setTimeout(resolve, 300))
    console.log('slow shutdown done')
  }
}

const app = new Miia().provide(SlowShutdown)
await app.listen(0, '127.0.0.1')
console.log('app ready')
