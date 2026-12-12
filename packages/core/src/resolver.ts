import type { Container, ResolverView } from './di-container.js'
import type { AbstractConstructor, AnyToken, Token } from './types.js'

/**
 * Read-only DI lookup (`has()`, `resolve()`, `resolveOptional()`). Prefer `inject(Token)`; this is for a token known
 * only at runtime: plugin registries, conditional resolution.
 *
 * `inject(Resolver)` is bound to the requester's module and sees what it sees: `has()` is `false` for a token it
 * cannot see, `resolve()` of one is a boundary violation, `resolveOptional()` is `null` only for a token nothing
 * registers. A provider several modules declare gets one over all of them (each must see the token); a requester
 * without a module, and `app.get(Resolver)`, get the root's. `resolve()` of a request-scoped token throws: use
 * `ctx.resolve()`.
 */
export class Resolver {
  /** @internal */
  constructor(
    private container: Container,
    private view: ResolverView,
  ) {}

  has(token: AnyToken): boolean {
    return this.container.visible(this.view, token)
  }

  resolve<T>(token: Token<T> | AbstractConstructor<T>): T {
    return this.container.resolveFrom(this.view, token, false) as T
  }

  resolveOptional<T>(token: Token<T> | AbstractConstructor<T>): T | null {
    return this.container.resolveFrom(this.view, token, true) as T | null
  }
}
