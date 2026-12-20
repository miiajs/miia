import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { PATHS, VALUES, answer, applies, key } from './fixtures/cache-policy-matrix.js'

// An answer that takes the place of the route's - an error, a catching middleware's answer, a late status - is never
// more cacheable than what the route said, nor than what 5135af2 sent in the same case, and stays restrictive when
// either the route or the value before it was.
//
// fixtures/cache-policy-5135af2.json holds what each combination got on 5135af2, the release before the policy was
// tracked: the same matrix (fixtures/cache-policy-matrix.ts) run once with packages/core/src checked out from 5135af2
// (`git show 5135af2:<file>` for app/app.ts, response.ts, middleware.ts and validation.ts) and its answers written out
// as JSON. Run it again the same way when the matrix gains values: every key of the matrix must be in the file.
const BASE: Record<string, string | null> = JSON.parse(
  readFileSync(new URL('./fixtures/cache-policy-5135af2.json', import.meta.url), 'utf8'),
)

// Ranked on its own terms, not with core's test: a bare no-store / no-cache / private is restrictive; otherwise what
// counts is the longest time any cache may keep or serve the answer, max-age, s-maxage, stale-while-revalidate and
// stale-if-error alike, and a lifetime of 0 with no positive one is restrictive too.
const BARE_DENY = /(?:^|,)\s*(?:no-store|no-cache|private)\s*(?:,|$)/i
const LIFETIME = /(?:^|,)\s*(?:max-age|s-maxage|stale-while-revalidate|stale-if-error)\s*=\s*(\d+)\s*(?=,|$)/gi

/** No header < restrictive < permissive, a longer lifetime above a shorter one. */
function rank(header: string, value: string | null): number {
  if (value === null) return 0
  if (header === 'expires') {
    const at = Date.parse(value)
    return at > Date.now() ? 2 + (at - Date.now()) / 1000 : 1
  }
  const unquoted = value.replace(/"(?:[^"\\]|\\.)*"/g, '""')
  if (BARE_DENY.test(unquoted)) return 1
  const lifetimes = [...unquoted.matchAll(LIFETIME)].map((m) => Number(m[1]))
  if (lifetimes.length === 0) return 2
  const longest = Math.max(...lifetimes)
  return longest === 0 ? 1 : 2 + longest
}

const isRestrictive = (header: string, value: string | null): boolean => rank(header, value) === 1

describe('a replaced answer never fails open', () => {
  for (const [header, { before, route }] of Object.entries(VALUES)) {
    for (const path of PATHS) {
      it(`${header}, ${path}`, async () => {
        for (const b of before) {
          if (!applies(path, b)) continue
          for (const r of route) {
            const name = key(header, path, b, r)
            const got = await answer(path, header, b, r)
            const routeSaid = r ?? b
            expect(name in BASE).toBe(true)
            // Never more permissive than the route, nor than 5135af2
            expect([name, rank(header, got) <= rank(header, routeSaid)]).toEqual([name, true])
            expect([name, rank(header, got) <= rank(header, BASE[name] ?? null)]).toEqual([name, true])
            // Restrictive whenever either input was
            if (isRestrictive(header, b) || isRestrictive(header, r)) {
              expect([name, got, isRestrictive(header, got)]).toEqual([name, got, true])
            }
          }
        }
      })
    }
  }
})
