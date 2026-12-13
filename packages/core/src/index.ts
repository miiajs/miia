// @miiajs/core - public API

// Polyfill must be first - decorators execute at module load time
import './polyfill.js'

// Application
export { Miia, OVERRIDE_KIND, overrideProvider, overrideModule, isOverride, forwardRef } from './app/index.js'
export type { MiiaOptions, OverrideDescriptor } from './app/index.js'

// Logger
export { LogLevel, Logger, ConsoleLogger } from './logger.js'
export type { LoggerService, LoggerConfig } from './logger.js'

// DI Container
export { inject, injectOptional, REQUEST_CONTEXT } from './di-container.js'
export { createToken, provider } from './di-token.js'
export { formatToken } from './di-token-format.js'
export { Resolver } from './resolver.js'

// Discovery
export { DiscoveryService } from './discovery/index.js'
export type { DiscoveredClass, DiscoveredMethod, DiscoverableMethodMeta } from './discovery/index.js'

// Decorators
export { Injectable, Controller, Module } from './decorators/index.js'
export type { InjectableOptions } from './decorators/index.js'
export { Get, Post, Put, Patch, Delete, Head, Options } from './decorators/index.js'
export { Use, UseGuard, SkipGuard, BodyLimit, Status } from './decorators/index.js'
export {
  createClassDecorator,
  createMethodDecorator,
  createFieldDecorator,
  createDecorator,
  applyDecorators,
} from './decorators/index.js'
export {
  getMeta,
  setMeta,
  pushMeta,
  addToMapMeta,
  setInMapMeta,
  INJECTABLE,
  MODULE,
  PREFIX,
  RESOLVED_PREFIX,
  ROUTES,
  CLASS_MW,
  METHOD_MW,
  STATUSES,
  CLASS_GUARDS,
  METHOD_GUARDS,
  SKIP_GUARDS,
  GUARD_FACTORY,
  GUARD_RESPONSES,
  BODY_LIMITS,
  BODY_SCHEMAS,
  QUERY_SCHEMAS,
  PARAMS_SCHEMAS,
  BODY_READERS,
} from './decorators/index.js'

// Router
export { Router } from './router.js'
export type { AddRouteOptions } from './router.js'

// Middleware
export { compose } from './middleware.js'

// Exceptions
export {
  HttpException,
  BadRequestException,
  UnauthorizedException,
  ForbiddenException,
  NotFoundException,
  ConflictException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
  UnprocessableException,
  TooManyRequestsException,
  InternalServerException,
  statusText,
} from './exceptions.js'

// Body limit
export { DEFAULT_BODY_LIMIT, countingLimitStream, applyBodyCeiling, isBodyLimitError } from './body-limit.js'

// Response
export { ResponseBuilder } from './response.js'

// Cookies
export { CookieJar, serializeCookie, parseCookieHeader } from './cookies.js'
export type { CookieOptions } from './cookies.js'

// Built-in Middleware
export { cors } from './cors.js'

// Utilities
export { createLazyProxy, resolveOptions } from './utils/index.js'
export type { OptionsOrFactory } from './utils/index.js'

// Types
export type {
  Constructor,
  AbstractConstructor,
  Token,
  AnyToken,
  Resolve,
  Scope,
  Middleware,
  CanActivate,
  Guard,
  GuardResponseDeclaration,
  FactoryProvider,
  ProviderDefinition,
  ModuleOptions,
  ConfiguredModule,
  ForwardRef,
  ZodLike,
  ZodLikeIssue,
  RouteOptions,
  RouteOptionsWithoutBody,
  BodyReader,
  HttpMethod,
  RouteDefinition,
  RequestContext,
  ConnInfo,
  ListenInfo,
  ResponseClass,
  ServerHandle,
  ListenAdapter,
} from './types.js'
