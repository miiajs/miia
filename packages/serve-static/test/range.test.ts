import { describe, expect, it } from 'bun:test'
import { parseRange } from '../src/range.js'

describe('parseRange', () => {
  it('ignores a missing header and a unit other than bytes', () => {
    expect(parseRange(null, 100)).toBeNull()
    expect(parseRange('', 100)).toBeNull()
    expect(parseRange('items=0-9', 100)).toBeNull()
    expect(parseRange('bytes 0-9', 100)).toBeNull()
  })

  it('matches the unit in any case', () => {
    expect(parseRange('Bytes=0-9', 100)).toEqual({ start: 0, end: 9 })
    expect(parseRange('BYTES=0-9', 100)).toEqual({ start: 0, end: 9 })
  })

  it('reads first-last, first- and a suffix', () => {
    expect(parseRange('bytes=10-19', 100)).toEqual({ start: 10, end: 19 })
    expect(parseRange('bytes=90-', 100)).toEqual({ start: 90, end: 99 })
    expect(parseRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 })
    expect(parseRange('bytes=0-0', 100)).toEqual({ start: 0, end: 0 })
    expect(parseRange('bytes=007-009', 100)).toEqual({ start: 7, end: 9 })
  })

  it('ignores more than one range', () => {
    expect(parseRange('bytes=0-9,20-29', 100)).toBeNull()
    expect(parseRange('bytes=0-9,', 100)).toBeNull()
  })

  it('ignores anything but digits in a position', () => {
    for (const spec of ['1a-2', '-', '+1-2', '0x1-2', '', '1-2a', '1.5-2', '1 -2', '-+5', '--5', '1-2-3', 'abc']) {
      expect([spec, parseRange(`bytes=${spec}`, 100)]).toEqual([spec, null])
    }
  })

  it('ignores a last position before the first', () => {
    expect(parseRange('bytes=20-10', 100)).toBeNull()
    expect(parseRange('bytes=500-400', 100)).toBeNull()
  })

  it('refuses a first position at or past the end', () => {
    expect(parseRange('bytes=100-', 100)).toBe('unsatisfiable')
    expect(parseRange('bytes=100-200', 100)).toBe('unsatisfiable')
    expect(parseRange('bytes=0-', 0)).toBe('unsatisfiable')
    expect(parseRange('bytes=0-0', 0)).toBe('unsatisfiable')
  })

  it('refuses a zero suffix', () => {
    expect(parseRange('bytes=-0', 100)).toBe('unsatisfiable')
    expect(parseRange('bytes=-0', 0)).toBe('unsatisfiable')
  })

  it('sends an empty file whole for a non-zero suffix', () => {
    expect(parseRange('bytes=-5', 0)).toBeNull()
  })

  it('takes at most the whole file for a suffix', () => {
    expect(parseRange('bytes=-100', 100)).toEqual({ start: 0, end: 99 })
    expect(parseRange('bytes=-500', 100)).toEqual({ start: 0, end: 99 })
  })

  it('clamps a last position past the end', () => {
    expect(parseRange('bytes=90-500', 100)).toEqual({ start: 90, end: 99 })
    expect(parseRange('bytes=0-99999999999999999999', 100)).toEqual({ start: 0, end: 99 })
  })
})
