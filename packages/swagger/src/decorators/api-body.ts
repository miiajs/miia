import { createMethodDecorator, setInMapMeta, type ZodLike } from '@miiajs/core'
import { API_BODY_OPTIONS, API_BODY_SCHEMAS } from '../constants.js'
import type { ApiBodyOptions, JsonSchema } from '../types.js'

/**
 * Documents a route's request body without validating it. It writes its own key, so it turns on no check and adds no
 * `422` (declare `@ApiResponse(422)` if your code answers one), and in the spec it wins over the route's `body` schema
 * in any decorator order. `{ contentType }` describes a non-JSON body such as `multipart/form-data`. A raw JSON Schema
 * needs a top-level `type`: a bare `{ anyOf }` falls back to `{ type: 'object' }`.
 */
export const ApiBody = createMethodDecorator<[schema: ZodLike | JsonSchema, options?: ApiBodyOptions]>(
  (_target, context, schema, options) => {
    setInMapMeta(context.metadata!, API_BODY_SCHEMAS, String(context.name), schema)
    if (options) {
      setInMapMeta(context.metadata!, API_BODY_OPTIONS, String(context.name), options)
    }
  },
)
