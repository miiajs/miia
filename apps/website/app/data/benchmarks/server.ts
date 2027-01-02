import type { BenchDataset, EnvConfig } from './types'

export const config: EnvConfig = {
  key: 'server',
  label: 'Xeon 5218R',
  description: 'Intel Xeon Gold 5218R, Debian 13',
  date: 'December 31, 2026',
  versions: { bun: '1.4.4', deno: '2.9.8', node: '26.13.1' },
  specs: ['Debian 13 (Trixie)'],
  frameworks: [
    { name: 'MiiaJS', version: '0.10.1', type: 'Decorator-driven, DI, guards, middleware', runtimes: 'Bun, Deno, Node (+ experimental uWS adapter)' },
    { name: 'Hono', version: '5.0.6', type: 'Lightweight multi-runtime router', runtimes: 'Bun, Deno, Node' },
    { name: 'Elysia', version: '1.4.34', type: 'Bun-native framework', runtimes: 'Bun' },
    { name: 'Fastify', version: '5.12.10', type: 'Plugin-based Node.js framework', runtimes: 'Bun, Node' },
    { name: 'NestJS', version: '12.7.6', type: 'Enterprise decorator framework, @nestjs/platform-node adapter', runtimes: 'Bun, Node' }
  ]
}

export const data: BenchDataset = {
  syntheticGet: [
    { framework: 'Hono (Bun)', reqSec: 45681, latency: '1.90ms' },
    { framework: 'MiiaJS (Bun)', reqSec: 44997, latency: '1.91ms', highlight: true },
    { framework: 'MiiaJS (Deno)', reqSec: 44545, latency: '1.86ms', highlight: true },
    { framework: 'Hono (Deno)', reqSec: 44534, latency: '1.92ms' },
    { framework: 'MiiaJS uWS (Node)', reqSec: 44177, latency: '1.83ms', highlight: true },
    { framework: 'Fastify (Bun)', reqSec: 43830, latency: '1.85ms' },
    { framework: 'Elysia (Bun)', reqSec: 43712, latency: '2.01ms' },
    { framework: 'MiiaJS (Node)', reqSec: 42597, latency: '1.87ms', highlight: true },
    { framework: 'Fastify (Node)', reqSec: 41862, latency: '1.93ms' },
    { framework: 'Hono (Node)', reqSec: 40655, latency: '2.06ms' },
    { framework: 'NestJS (Bun)', reqSec: 35411, latency: '2.30ms' },
    { framework: 'NestJS (Node)', reqSec: 31766, latency: '2.55ms' }
  ],
  syntheticPost: [
    { framework: 'Elysia (Bun)', reqSec: 47804, latency: '1.54ms' },
    { framework: 'MiiaJS (Deno)', reqSec: 47804, latency: '1.47ms', highlight: true },
    { framework: 'Hono (Deno)', reqSec: 46511, latency: '1.77ms' },
    { framework: 'Hono (Bun)', reqSec: 45554, latency: '1.67ms' },
    { framework: 'MiiaJS (Bun)', reqSec: 43766, latency: '1.79ms', highlight: true },
    { framework: 'Fastify (Bun)', reqSec: 29578, latency: '3.06ms' },
    { framework: 'MiiaJS uWS (Node)', reqSec: 28925, latency: '3.06ms', highlight: true },
    { framework: 'NestJS (Bun)', reqSec: 23964, latency: '3.56ms' },
    { framework: 'Fastify (Node)', reqSec: 22812, latency: '4.08ms' },
    { framework: 'MiiaJS (Node)', reqSec: 22094, latency: '4.13ms', highlight: true },
    { framework: 'Hono (Node)', reqSec: 20290, latency: '4.31ms' },
    { framework: 'NestJS (Node)', reqSec: 18977, latency: '4.83ms' }
  ],
  apiGet: [
    { framework: 'MiiaJS (Bun)', reqSec: 23615, latency: '3.71ms', highlight: true },
    { framework: 'Elysia (Bun)', reqSec: 22523, latency: '3.93ms' },
    { framework: 'Hono (Bun)', reqSec: 20745, latency: '4.31ms' },
    { framework: 'Fastify (Bun)', reqSec: 19218, latency: '4.72ms' },
    { framework: 'NestJS (Bun)', reqSec: 17101, latency: '5.36ms' },
    { framework: 'MiiaJS uWS (Node)', reqSec: 16981, latency: '5.31ms', highlight: true },
    { framework: 'MiiaJS (Deno)', reqSec: 16251, latency: '5.59ms', highlight: true },
    { framework: 'Fastify (Node)', reqSec: 14642, latency: '6.49ms' },
    { framework: 'MiiaJS (Node)', reqSec: 13577, latency: '6.84ms', highlight: true },
    { framework: 'NestJS (Node)', reqSec: 13288, latency: '7.13ms' },
    { framework: 'Hono (Deno)', reqSec: 12649, latency: '7.45ms' },
    { framework: 'Hono (Node)', reqSec: 8142, latency: '11.82ms' }
  ],
  apiPost: [
    { framework: 'MiiaJS (Bun)', reqSec: 20191, latency: '4.47ms', highlight: true },
    { framework: 'Elysia (Bun)', reqSec: 18722, latency: '4.85ms' },
    { framework: 'Hono (Bun)', reqSec: 17894, latency: '5.09ms' },
    { framework: 'Fastify (Bun)', reqSec: 15971, latency: '5.75ms' },
    { framework: 'MiiaJS (Deno)', reqSec: 14316, latency: '6.46ms', highlight: true },
    { framework: 'NestJS (Bun)', reqSec: 14224, latency: '6.54ms' },
    { framework: 'MiiaJS uWS (Node)', reqSec: 13076, latency: '7.23ms', highlight: true },
    { framework: 'Fastify (Node)', reqSec: 11587, latency: '8.21ms' },
    { framework: 'Hono (Deno)', reqSec: 11505, latency: '8.22ms' },
    { framework: 'MiiaJS (Node)', reqSec: 10434, latency: '9.15ms', highlight: true },
    { framework: 'NestJS (Node)', reqSec: 10224, latency: '9.36ms' },
    { framework: 'Hono (Node)', reqSec: 6689, latency: '14.44ms' }
  ],
  scopedGet: [
    { framework: 'MiiaJS (Deno)', reqSec: 49110, latency: '1.35ms', highlight: true },
    { framework: 'MiiaJS (Bun)', reqSec: 47986, latency: '1.46ms', highlight: true },
    { framework: 'MiiaJS uWS (Node)', reqSec: 44624, latency: '1.70ms', highlight: true },
    { framework: 'MiiaJS (Node)', reqSec: 38151, latency: '2.14ms', highlight: true },
    { framework: 'NestJS (Bun)', reqSec: 13420, latency: '6.93ms' },
    { framework: 'NestJS (Node)', reqSec: 12486, latency: '7.68ms' }
  ]
}
