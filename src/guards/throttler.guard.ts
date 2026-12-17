import 'reflect-metadata';
import { HttpException, Inject, Injectable, Optional } from '@galaxy-stack/orbit-core';
import {
  THROTTLE_METADATA,
  THROTTLE_NAMED_METADATA,
  THROTTLE_SKIP_METADATA,
  THROTTLE_SKIP_NAMED_METADATA,
  type ThrottleOptions,
} from '../decorators/throttle.decorator';
import type {
  ThrottlerContext,
  ThrottlerGetTracker,
  ThrottlerKeyGenerator,
  ThrottlerLimitDetail,
  ThrottlerModuleOptions,
  ThrottlerOptions,
  ThrottlerStorage,
} from '../interfaces/throttler.interface';
import { ThrottlerMemoryStorage } from '../storage/memory.storage';
import { THROTTLER_OPTIONS } from '../constants';
import {
  DEFAULT_THROTTLER_NAME,
  normalizeThrottlerOptions,
  resolveResolvableNumber,
} from '../throttler-options';

export class ThrottlerException extends HttpException {
  public readonly statusCode = 429;
  public readonly retryAfter: number;
  /** Name of the throttler tier that rejected the request (when applicable). */
  public readonly throttler?: string;

  constructor(message: string, retryAfter: number, throttler?: string) {
    super(message, 429);
    this.name = 'ThrottlerException';
    this.retryAfter = retryAfter;
    this.throttler = throttler;
  }

  toJSON(): Record<string, any> {
    return {
      statusCode: 429,
      message: this.message,
      error: 'Too Many Requests',
      retryAfter: this.retryAfter,
    };
  }
}

/** Read a header from a Web `Headers` instance, a plain object or a Node-style header bag. */
function readHeader(headers: any, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') {
    const value = headers.get(name);
    return value === null ? undefined : value;
  }
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== lower) continue;
    const value = headers[key];
    if (Array.isArray(value)) return value.length > 0 ? String(value[0]) : undefined;
    if (value === undefined || value === null) return undefined;
    return String(value);
  }
  return undefined;
}

/** Write a response header to an OrbitResponse, Express-style response or plain header bag. */
function writeHeader(response: any, name: string, value: string): void {
  if (!response) return;
  if (typeof response.header === 'function') {
    response.header(name, value);
    return;
  }
  if (typeof response.setHeader === 'function') {
    response.setHeader(name, value);
    return;
  }
  if (response.headers && typeof response.headers === 'object') {
    response.headers[name] = value;
  }
}

function firstForwardedIp(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const first = value.split(',')[0]?.trim();
  return first || undefined;
}

function matchesAnyPattern(patterns: RegExp[] | undefined, value: string): boolean {
  if (!patterns || patterns.length === 0) return false;
  for (const pattern of patterns) {
    // A global/sticky RegExp keeps lastIndex between test() calls, which would
    // make it miss every other matching request.
    pattern.lastIndex = 0;
    if (pattern.test(value)) return true;
  }
  return false;
}

@Injectable()
export class ThrottlerGuard {
  private readonly storage: ThrottlerStorage;
  private readonly throttlers: ThrottlerOptions[];
  private readonly commonOptions: ThrottlerModuleOptions;
  private readonly errorMessage: string | ((context: any, ttl: number, detail?: ThrottlerLimitDetail) => string);

  constructor(@Optional() @Inject(THROTTLER_OPTIONS) options?: ThrottlerModuleOptions) {
    const normalized = normalizeThrottlerOptions(options);
    const opts: ThrottlerModuleOptions = options ?? {};
    this.storage = opts.storage || new ThrottlerMemoryStorage();
    this.throttlers = normalized.throttlers;
    this.commonOptions = normalized.common;
    this.errorMessage = opts.errorMessage || 'Too Many Requests';
  }

  /**
   * Resolve a client tracker from either a Nest-style request object
   * (`req.ip` + plain headers) or an Orbit/Web `Request` (Headers.get).
   * X-Forwarded-For is reduced to its first (client) address.
   */
  protected defaultGetTracker(req: any): string {
    if (!req) return 'unknown';
    if (typeof req.ip === 'string' && req.ip) return req.ip;

    const forwarded = firstForwardedIp(readHeader(req.headers, 'x-forwarded-for'));
    if (forwarded) return forwarded;

    const realIp = readHeader(req.headers, 'x-real-ip');
    if (realIp) return realIp;

    return 'unknown';
  }

  /**
   * Default key generation: `<Class>-<handler>-<tracker>` for the default tier,
   * and `<Class>-<handler>-<tracker>-<tierName>` for named tiers. The default
   * tier format is unchanged from earlier releases so `@Throttle(limit, ttl)`
   * keys and `reset(key)` stay backward compatible.
   */
  protected generateKey(context: ThrottlerContext, tracker: string, suffix?: string): string {
    const handler = context.getHandler();
    const classRef = context.getClass();
    const base = `${classRef.name}-${handler.name}-${tracker}`;
    return suffix ? `${base}-${suffix}` : base;
  }

  private readSkipState(context: ThrottlerContext): {
    flat: boolean;
    named: Record<string, boolean>;
  } {
    const handler = context.getHandler();
    const classRef = context.getClass();

    const classFlat = Reflect.getMetadata(THROTTLE_SKIP_METADATA, classRef);
    const handlerFlat = Reflect.getMetadata(THROTTLE_SKIP_METADATA, handler);
    const flat = handlerFlat !== undefined ? handlerFlat : classFlat === true;

    const classNamed: Record<string, boolean> =
      Reflect.getMetadata(THROTTLE_SKIP_NAMED_METADATA, classRef) || {};
    const handlerNamed: Record<string, boolean> =
      Reflect.getMetadata(THROTTLE_SKIP_NAMED_METADATA, handler) || {};
    const names = new Set([...Object.keys(classNamed), ...Object.keys(handlerNamed)]);
    const named: Record<string, boolean> = {};
    for (const name of names) {
      named[name] = handlerNamed[name] !== undefined ? handlerNamed[name] : classNamed[name];
    }

    return { flat: flat === true, named };
  }

  private readThrottleOptions(context: ThrottlerContext): {
    flat?: ThrottleOptions;
    named: Record<string, ThrottleOptions>;
  } {
    const handler = context.getHandler();
    const classRef = context.getClass();

    const classFlat: ThrottleOptions | undefined = Reflect.getMetadata(THROTTLE_METADATA, classRef);
    const handlerFlat: ThrottleOptions | undefined = Reflect.getMetadata(THROTTLE_METADATA, handler);

    const classNamed: Record<string, ThrottleOptions> =
      Reflect.getMetadata(THROTTLE_NAMED_METADATA, classRef) || {};
    const handlerNamed: Record<string, ThrottleOptions> =
      Reflect.getMetadata(THROTTLE_NAMED_METADATA, handler) || {};

    const names = new Set([...Object.keys(classNamed), ...Object.keys(handlerNamed)]);
    const named: Record<string, ThrottleOptions> = {};
    for (const name of names) {
      named[name] = { ...(classNamed[name] || {}), ...(handlerNamed[name] || {}) };
    }

    return { flat: handlerFlat ?? classFlat, named };
  }

  private resolveTierOptions(
    tier: ThrottlerOptions,
    context: ThrottlerContext
  ): { entry: ThrottleOptions } {
    const decorators = this.readThrottleOptions(context);
    const tierName = tier.name ?? DEFAULT_THROTTLER_NAME;
    const namedEntry = decorators.named[tierName] || {};

    // Flat @Throttle({ limit, ttl }) overrides the `default` tier. When the
    // module configures only named tiers (no `default`), a flat decorator
    // applies to every configured tier so a single limit/ttl still works.
    const hasDefaultTier = this.throttlers.some(
      (candidate) => (candidate.name ?? DEFAULT_THROTTLER_NAME) === DEFAULT_THROTTLER_NAME
    );
    const flatApplies = decorators.flat && (tierName === DEFAULT_THROTTLER_NAME || !hasDefaultTier);

    const entry: ThrottleOptions = flatApplies
      ? { ...(decorators.flat as ThrottleOptions), ...namedEntry }
      : { ...namedEntry };

    return { entry };
  }

  private async resolveTierLimit(entry: ThrottleOptions, tier: ThrottlerOptions, context: ThrottlerContext): Promise<number> {
    const raw = entry.limit ?? tier.limit;
    return resolveResolvableNumber(raw, 'limit', `throttler "${tier.name}"`, context);
  }

  private async resolveTierTtl(entry: ThrottleOptions, tier: ThrottlerOptions, context: ThrottlerContext): Promise<number> {
    const raw = entry.ttl ?? tier.ttl;
    return resolveResolvableNumber(raw, 'ttl', `throttler "${tier.name}"`, context);
  }

  private async resolveTracker(
    entry: ThrottleOptions,
    tier: ThrottlerOptions,
    context: ThrottlerContext,
    request: any
  ): Promise<string> {
    const getTracker: ThrottlerGetTracker | undefined =
      entry.getTracker ||
      tier.getTracker ||
      (this.commonOptions.getTracker as ThrottlerGetTracker | undefined);
    const tracker = getTracker
      ? await getTracker(request, context)
      : this.defaultGetTracker(request);
    if (typeof tracker !== 'string' || tracker.length === 0) {
      throw new Error(
        `ThrottlerGuard: getTracker for throttler "${tier.name}" must return a non-empty string`
      );
    }
    return tracker;
  }

  private async resolveKey(
    entry: ThrottleOptions,
    tier: ThrottlerOptions,
    context: ThrottlerContext,
    tracker: string
  ): Promise<string> {
    const keyGenerator: ThrottlerKeyGenerator | undefined =
      entry.keyGenerator ||
      tier.keyGenerator ||
      (this.commonOptions.keyGenerator as ThrottlerKeyGenerator | undefined);
    const suffix = tier.name === DEFAULT_THROTTLER_NAME ? undefined : tier.name;

    if (keyGenerator) {
      const key = await keyGenerator(context, suffix);
      if (typeof key !== 'string' || key.length === 0) {
        throw new Error(
          `ThrottlerGuard: keyGenerator for throttler "${tier.name}" must return a non-empty string`
        );
      }
      return key;
    }

    return this.generateKey(context, tracker, suffix);
  }

  private headerSuffix(name: string): string {
    return name === DEFAULT_THROTTLER_NAME ? '' : `-${name}`;
  }

  private async resolveSkipIf(
    entry: ThrottleOptions,
    tier: ThrottlerOptions,
    context: ThrottlerContext
  ): Promise<boolean> {
    const skipIf = tier.skipIf || entry.skipIf || this.commonOptions.skipIf;
    if (!skipIf) return false;
    return Boolean(await skipIf(context));
  }

  async canActivate(context: ThrottlerContext): Promise<boolean> {
    const request = context.getRequest();
    const skipState = this.readSkipState(context);

    // Flat @SkipThrottle() / @SkipThrottle(false) applies to all tiers.
    if (skipState.flat) {
      return true;
    }

    const handlerSkip = (name: string): boolean => skipState.named[name] === true;

    const userAgent = readHeader(request?.headers, 'user-agent') || '';
    const response = context.getResponse();
    const decorators = this.readThrottleOptions(context);
    const flatEntry = decorators.flat;
    const flatAppliesAll = Boolean(
      flatEntry &&
        !this.throttlers.some(
          (candidate) => (candidate.name ?? DEFAULT_THROTTLER_NAME) === DEFAULT_THROTTLER_NAME
        )
    );
    const flatKeyGenerator = flatAppliesAll ? flatEntry?.keyGenerator : undefined;

    let evaluated = 0;
    const evaluatedTiers: string[] = [];

    for (const tier of this.throttlers) {
      const name = tier.name ?? DEFAULT_THROTTLER_NAME;
      if (handlerSkip(name)) {
        continue;
      }

      const { entry } = this.resolveTierOptions(tier, context);
      const ignoreUserAgents =
        entry.ignoreUserAgents ||
        tier.ignoreUserAgents ||
        this.commonOptions.ignoreUserAgents;
      if (matchesAnyPattern(ignoreUserAgents, userAgent)) {
        continue;
      }

      if (await this.resolveSkipIf(entry, tier, context)) {
        continue;
      }

      // A flat @Throttle({ keyGenerator }) on a named-only configuration applies
      // to every tier (just like flat limit/ttl); on a default-tier config it is
      // merged into the default tier entry by resolveTierOptions.
      const effectiveEntry = flatKeyGenerator && entry.keyGenerator === undefined
        ? { ...entry, keyGenerator: flatKeyGenerator }
        : entry;

      const limit = await this.resolveTierLimit(effectiveEntry, tier, context);
      const ttl = await this.resolveTierTtl(effectiveEntry, tier, context);
      const tracker = await this.resolveTracker(effectiveEntry, tier, context, request);
      const key = await this.resolveKey(effectiveEntry, tier, context, tracker);

      const record = await this.storage.increment(key, ttl);
      evaluated++;
      evaluatedTiers.push(name);

      const suffix = this.headerSuffix(name);
      writeHeader(response, `X-RateLimit-Limit${suffix}`, String(limit));
      writeHeader(response, `X-RateLimit-Remaining${suffix}`, String(Math.max(0, limit - record.totalHits)));
      writeHeader(response, `X-RateLimit-Reset${suffix}`, String(Math.ceil(record.expiresAt / 1000)));

      if (record.totalHits > limit) {
        const retryAfter = Math.max(1, Math.ceil(record.timeToExpire / 1000));
        writeHeader(response, `Retry-After${suffix}`, String(retryAfter));
        // Always expose the standard header as well, for clients/proxies that
        // only understand `Retry-After`.
        if (suffix) {
          writeHeader(response, 'Retry-After', String(retryAfter));
        }

        const detail: ThrottlerLimitDetail = {
          throttler: name,
          limit,
          ttl,
          key,
          tracker,
          totalHits: record.totalHits,
          timeToExpire: record.timeToExpire,
          retryAfter,
        };
        const message = typeof this.errorMessage === 'function'
          ? this.errorMessage(context, retryAfter, detail)
          : this.errorMessage;

        throw new ThrottlerException(message, retryAfter, name);
      }
    }

    return true;
  }

  /** Reset a storage key (or every configured tier key for a tracker). */
  async reset(key: string): Promise<void> {
    await this.storage.reset(key);
  }

  getStorage(): ThrottlerStorage {
    return this.storage;
  }

  /** Normalized tier configuration (sorted by ttl ascending), exposed for diagnostics/tests. */
  getThrottlers(): ThrottlerOptions[] {
    return this.throttlers.map((tier) => ({ ...tier }));
  }
}
