import type { BenchDataset, EnvConfig } from './types'

export const config: EnvConfig = {
  key: 'm1',
  label: 'Apple M1 Pro',
  description: 'Apple M1 Pro, macOS 27.0.1',
  date: 'January 1, 2027',
  versions: { bun: '1.4.4', deno: '2.9.8', node: '26.13.1' },
  specs: ['macOS 27.0.1'],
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
    { framework: 'Hono (Deno)', reqSec: 80349, latency: '0.94ms' },
    { framework: 'MiiaJS (Deno)', reqSec: 79258, latency: '1.03ms', highlight: true },
    { framework: 'MiiaJS (Bun)', reqSec: 78034, latency: '1.06ms', highlight: true },
    { framework: 'Elysia (Bun)', reqSec: 77842, latency: '1.06ms' },
    { framework: 'MiiaJS uWS (Node)', reqSec: 77024, latency: '0.92ms', highlight: true },
    { framework: 'Hono (Bun)', reqSec: 74551, latency: '1.08ms' },
    { framework: 'Fastify (Bun)', reqSec: 72290, latency: '0.97ms' },
    { framework: 'MiiaJS (Node)', reqSec: 71411, latency: '1.04ms', highlight: true },
    { framework: 'Fastify (Node)', reqSec: 70484, latency: '1.04ms' },
    { framework: 'Hono (Node)', reqSec: 68426, latency: '1.11ms' },
    { framework: 'NestJS (Node)', reqSec: 62046, latency: '1.16ms' },
    { framework: 'NestJS (Bun)', reqSec: 61653, latency: '1.21ms' }
  ],
  syntheticPost: [
    { framework: 'MiiaJS (Deno)', reqSec: 80348, latency: '0.75ms', highlight: true },
    { framework: 'Hono (Deno)', reqSec: 76743, latency: '1.00ms' },
    { framework: 'Elysia (Bun)', reqSec: 75398, latency: '0.88ms' },
    { framework: 'MiiaJS (Bun)', reqSec: 74438, latency: '0.96ms', highlight: true },
    { framework: 'Hono (Bun)', reqSec: 74378, latency: '0.99ms' },
    { framework: 'MiiaJS uWS (Node)', reqSec: 62976, latency: '1.10ms', highlight: true },
    { framework: 'Fastify (Bun)', reqSec: 55548, latency: '1.26ms' },
    { framework: 'Fastify (Node)', reqSec: 52745, latency: '1.22ms' },
    { framework: 'MiiaJS (Node)', reqSec: 51432, latency: '1.27ms', highlight: true },
    { framework: 'NestJS (Bun)', reqSec: 49052, latency: '1.42ms' },
    { framework: 'Hono (Node)', reqSec: 47750, latency: '1.50ms' },
    { framework: 'NestJS (Node)', reqSec: 46147, latency: '1.84ms' }
  ],
  apiGet: [
    { framework: 'MiiaJS (Bun)', reqSec: 38049, latency: '1.96ms', highlight: true },
    { framework: 'Elysia (Bun)', reqSec: 37111, latency: '2.06ms' },
    { framework: 'Hono (Bun)', reqSec: 36039, latency: '2.39ms' },
    { framework: 'Fastify (Bun)', reqSec: 35148, latency: '2.41ms' },
    { framework: 'MiiaJS (Deno)', reqSec: 34332, latency: '2.36ms', highlight: true },
    { framework: 'NestJS (Bun)', reqSec: 33541, latency: '2.47ms' },
    { framework: 'MiiaJS uWS (Node)', reqSec: 30631, latency: '2.77ms', highlight: true },
    { framework: 'Hono (Deno)', reqSec: 30095, latency: '2.91ms' },
    { framework: 'Fastify (Node)', reqSec: 29176, latency: '2.93ms' },
    { framework: 'MiiaJS (Node)', reqSec: 27998, latency: '3.08ms', highlight: true },
    { framework: 'NestJS (Node)', reqSec: 27351, latency: '3.16ms' },
    { framework: 'Hono (Node)', reqSec: 21062, latency: '4.25ms' }
  ],
  apiPost: [
    { framework: 'MiiaJS (Bun)', reqSec: 35203, latency: '2.40ms', highlight: true },
    { framework: 'Hono (Bun)', reqSec: 34204, latency: '2.42ms' },
    { framework: 'Elysia (Bun)', reqSec: 33566, latency: '2.62ms' },
    { framework: 'MiiaJS (Deno)', reqSec: 31930, latency: '2.72ms', highlight: true },
    { framework: 'Fastify (Bun)', reqSec: 31259, latency: '2.74ms' },
    { framework: 'NestJS (Bun)', reqSec: 29865, latency: '2.80ms' },
    { framework: 'Hono (Deno)', reqSec: 27827, latency: '3.10ms' },
    { framework: 'MiiaJS uWS (Node)', reqSec: 27427, latency: '3.16ms', highlight: true },
    { framework: 'Fastify (Node)', reqSec: 26447, latency: '3.28ms' },
    { framework: 'MiiaJS (Node)', reqSec: 24902, latency: '3.50ms', highlight: true },
    { framework: 'NestJS (Node)', reqSec: 24753, latency: '3.54ms' },
    { framework: 'Hono (Node)', reqSec: 18816, latency: '4.82ms' }
  ],
  scopedGet: [
    { framework: 'MiiaJS (Deno)', reqSec: 79251, latency: '0.90ms', highlight: true },
    { framework: 'MiiaJS (Bun)', reqSec: 76917, latency: '0.96ms', highlight: true },
    { framework: 'MiiaJS uWS (Node)', reqSec: 74391, latency: '0.89ms', highlight: true },
    { framework: 'MiiaJS (Node)', reqSec: 67334, latency: '1.12ms', highlight: true },
    { framework: 'NestJS (Bun)', reqSec: 34089, latency: '2.33ms' },
    { framework: 'NestJS (Node)', reqSec: 30866, latency: '2.74ms' }
  ]
}
