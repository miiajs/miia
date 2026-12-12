import type { RequestContext } from '@miiajs/core'

// ─── Options ─────────────────────────────────────────────────────

export interface MultipartOptions {
  /** Max bytes per file part, counted by the bridge. Default: `Infinity`. */
  maxFileSize?: number
  /** Max number of non-empty file parts. Default: `Infinity`. */
  maxFiles?: number
  /** Max number of field parts. Default: `Infinity`. */
  maxFields?: number
  /** Max bytes of a single field value. Default: 1 MiB. */
  maxFieldSize?: number
  /** Max length of a part name. Default: 100. */
  maxFieldNameSize?: number
  /**
   * Media types a **file** part may carry: exact (`image/png`) or a subtype
   * wildcard (`image/*`), trimmed and lower-cased; a file with no
   * `Content-Type` is compared as `application/octet-stream`. Checked at the
   * head of a part, so the `415` comes before its body is read; the header is
   * the client's, so this is an early refusal, not a content check.
   * Default: anything.
   */
  allowedTypes?: string[]
  /** Budget added to the derived body limit to cover field parts. Default: 64 KiB. */
  fieldsBudget?: number
  /**
   * Explicit ceiling for the whole body. When omitted it is derived from
   * `maxFileSize * maxFiles + fieldsBudget` if both are finite, otherwise the
   * adapter ceiling is the only limit.
   */
  bodyLimit?: number
}

// ─── Parts ───────────────────────────────────────────────────────

export interface FilePart {
  readonly type: 'file'
  readonly name: string
  readonly filename?: string
  readonly mediaType: string
  readonly headers: Record<string, string | string[]>
  readonly stream: ReadableStream<Uint8Array>
  bytes(): Promise<Uint8Array>
}

export interface FieldPart {
  readonly type: 'field'
  readonly name: string
  readonly value: string
  readonly headers: Record<string, string | string[]>
}

export type MultipartPart = FilePart | FieldPart

// ─── Buffered form ───────────────────────────────────────────────

export interface FormResult {
  files: Record<string, File[]>
  fields: Record<string, string>
}

/**
 * Request context of a route carrying `@Multipart`. Both members are attached
 * by that decorator's middleware - on a route without it they are `undefined`.
 */
export interface MultipartContext extends RequestContext {
  readonly parts: AsyncIterableIterator<MultipartPart>
  form<T = FormResult>(): Promise<T>
}
