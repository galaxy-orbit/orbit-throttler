export interface ThrottlerRequest {
  ip?: string;
  headers?: Record<string, string>;
  url?: string;
  method?: string;
}

export interface ThrottlerContext {
  getRequest(): ThrottlerRequest;
  getResponse(): any;
  getHandler(): Function;
  getClass(): any;
}

/** A static value or a function resolved per request from the execution context. */
export type ThrottlerResolvable<T> = T | ((context: ThrottlerContext) => T | Promise<T>);

/**
 * Custom key builder. Receives the execution context and the tier suffix:
 * `undefined` for the default tier, otherwise the named throttler name
 * (e.g. `'short'`). Must return a non-empty storage key.
 */
export type ThrottlerKeyGenerator = (
  context: ThrottlerContext,
  suffix?: string
) => string | Promise<string>;

export type ThrottlerGetTracker = (
  request: any,
  context?: ThrottlerContext
) => string | Promise<string>;

export type ThrottlerSkipIf = (context: ThrottlerContext) => boolean | Promise<boolean>;

export interface ThrottlerOptions {
  /** Tier name. Defaults to `'default'`. */
  name?: string;
  /** Max requests per `ttl` window. May be a function resolved per request. */
  limit: ThrottlerResolvable<number>;
  /** Window size in SECONDS (e.g. `60` = one minute). May be a function resolved per request. */
  ttl: ThrottlerResolvable<number>;
  ignoreUserAgents?: RegExp[];
  skipIf?: ThrottlerSkipIf;
  getTracker?: ThrottlerGetTracker;
  keyGenerator?: ThrottlerKeyGenerator;
}

export interface ThrottlerModuleOptions {
  /** Single-tier shorthand: limit for the default throttler (default 100). */
  limit?: ThrottlerResolvable<number>;
  /** Single-tier shorthand: window in seconds for the default throttler (default 60). */
  ttl?: ThrottlerResolvable<number>;
  /**
   * Named / multiple throttler tiers (NestJS-compatible). When provided it
   * replaces the single-tier shorthand. Entries must declare both `limit` and `ttl`.
   */
  throttlers?: ThrottlerOptions[];
  storage?: ThrottlerStorage;
  /** Custom 429 message. Function form receives (context, retryAfterSeconds, detail). */
  errorMessage?: string | ((context: ThrottlerContext, retryAfter: number, detail?: ThrottlerLimitDetail) => string);
  ignoreUserAgents?: RegExp[];
  skipIf?: ThrottlerSkipIf;
  getTracker?: ThrottlerGetTracker;
  /** Module-level custom key generator (overridden by handler/class decorators and named tiers). */
  keyGenerator?: ThrottlerKeyGenerator;
}

export interface ThrottlerStorage {
  increment(key: string, ttl: number): Promise<ThrottlerStorageRecord>;
  get(key: string): Promise<ThrottlerStorageRecord | undefined>;
  reset(key: string): Promise<void>;
}

export interface ThrottlerStorageRecord {
  totalHits: number;
  expiresAt: number;
  isBlocked: boolean;
  timeToExpire: number;
}

/** Details passed to `errorMessage` (third argument) and attached to `ThrottlerException`. */
export interface ThrottlerLimitDetail {
  /** Name of the first (tightest-window) tier that was exceeded. */
  throttler: string;
  limit: number;
  ttl: number;
  key: string;
  tracker: string;
  totalHits: number;
  timeToExpire: number;
  /** Maximum wait across every exceeded tier, in seconds (>= 1). */
  retryAfter: number;
}