export type RangeResult = { start: number; end: number } | 'unsatisfiable' | null

const DIGITS = /^\d+$/

/** One `bytes` range (RFC 9110 §14.1.1). null: the header is ignored and the whole file goes out. */
export function parseRange(header: string | null, fileSize: number): RangeResult {
  if (!header || header.slice(0, 6).toLowerCase() !== 'bytes=') return null

  const spec = header.slice(6).trim()
  if (spec.includes(',')) return null

  const dashIdx = spec.indexOf('-')
  if (dashIdx === -1) return null

  const startStr = spec.slice(0, dashIdx)
  const endStr = spec.slice(dashIdx + 1)

  if (startStr === '') {
    if (!DIGITS.test(endStr)) return null
    const suffix = Number(endStr)
    if (suffix === 0) return 'unsatisfiable'
    // Satisfiable, with no byte to send: the whole (empty) file
    if (fileSize === 0) return null
    return { start: Math.max(0, fileSize - suffix), end: fileSize - 1 }
  }

  if (!DIGITS.test(startStr)) return null
  const start = Number(startStr)
  let end = fileSize - 1
  if (endStr !== '') {
    if (!DIGITS.test(endStr)) return null
    end = Number(endStr)
    if (end < start) return null
  }

  if (start >= fileSize) return 'unsatisfiable'
  if (end >= fileSize) end = fileSize - 1

  return { start, end }
}
