export interface StaticEntry {
  readonly key: string
  /** A directory URL without the trailing slash: answers 301 */
  readonly redirect: boolean
  /** The file served: the file itself, a directory's index or the file with an extension added */
  readonly target: string
  contentType: string
  /** What `cacheControl()` returned; undefined without the option */
  cacheControl: string | null | undefined
  size: number
  mtimeMs: number
  etag: string
  lastModified: string
  /** The bytes of `target`, valid while size and mtimeMs match */
  bytes: Uint8Array<ArrayBuffer> | null
  /** Precompressed files next to `target`, in the server's order; null - none */
  variants: Variant[] | null
  resolvedAt: number
}

export interface Variant {
  readonly encoding: 'br' | 'zstd' | 'gzip'
  /** Its bit in what a request accepts */
  readonly bit: number
  readonly abs: string
  size: number
  mtimeMs: number
  etag: string
  lastModified: string
}

export interface Lookup {
  readonly promise: Promise<StaticEntry | null>
  /** The entry a background re-resolve started from; undefined for a miss */
  readonly from: StaticEntry | undefined
}

/** Entries in insertion order (FIFO, a hit does not reorder), lookups in flight, and the bytes kept in memory. */
export class StaticCache {
  private readonly entries = new Map<string, StaticEntry>()
  readonly inFlight = new Map<string, Lookup>()
  private bytesKept = 0

  constructor(
    private readonly maxEntries: number,
    private readonly memoryBudget: number,
  ) {}

  get(key: string): StaticEntry | undefined {
    return this.entries.get(key)
  }

  /** A new key goes last, an existing one keeps its place; past maxEntries the oldest entry goes. */
  set(entry: StaticEntry): void {
    const old = this.entries.get(entry.key)
    if (old !== undefined && old !== entry) this.dropBytes(old)
    this.entries.set(entry.key, entry)
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.values().next().value as StaticEntry
      this.delete(oldest)
    }
  }

  /** Only while it is the entry under its key. */
  delete(entry: StaticEntry): void {
    if (this.entries.get(entry.key) !== entry) return
    this.dropBytes(entry)
    this.entries.delete(entry.key)
  }

  canKeep(size: number): boolean {
    return this.bytesKept + size <= this.memoryBudget
  }

  keepBytes(entry: StaticEntry, bytes: Uint8Array<ArrayBuffer>): void {
    if (entry.bytes !== null || this.entries.get(entry.key) !== entry || !this.canKeep(bytes.byteLength)) return
    entry.bytes = bytes
    this.bytesKept += bytes.byteLength
  }

  dropBytes(entry: StaticEntry): void {
    if (entry.bytes === null) return
    this.bytesKept -= entry.bytes.byteLength
    entry.bytes = null
  }
}
