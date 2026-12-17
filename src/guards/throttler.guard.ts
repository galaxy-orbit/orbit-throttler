import 'reflect-metadata';
import { HttpException, Inject, Injectable, Optional } from '@galaxy-stack/orbit-core';
import { THROTTLE_METADATA, THROTTLE_SKIP_METADATA, type ThrottleOptions } from '../decorators/throttle.decorator';
import type { ThrottlerStorage, ThrottlerContext, ThrottlerModuleOptions } from '../interfaces/throttler.interface';
import { ThrottlerMemoryStorage } from '../storage/memory.storage';
import { THROTTLER_OPTIONS } from '../constants';

export class ThrottlerException extends HttpException {
  public readonly statusCode = 429;
  public readonly retryAfter: number;

  constructor(message: string, retryAfter: number) {
    super(message, 429);
    this.name = 'ThrottlerException';
    this.retryAfter = retryAfter;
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

@Injectable()
export class ThrottlerGuard {
  private readonly storage: ThrottlerStorage;
  private readonly defaultLimit: number;
  private readonly defaultTtl: number;
  private readonly errorMessage: string | ((context: any, ttl: number) => string);
  private readonly ignoreUserAgents: RegExp[];
  private readonly skipIf?: (context: any) => boolean;
  private readonly getTracker: (req: any) => string;

  constructor(@Optional() @Inject(THROTTLER_OPTIONS) options?: ThrottlerModuleOptions) {
    const opts = options ?? ({} as ThrottlerModuleOptions);
    this.storage = opts.storage || new ThrottlerMemoryStorage();
    this.defaultLimit = opts.limit ?? 100;
    this.defaultTtl = opts.ttl ?? 60;
    this.errorMessage = opts.errorMessage || 'Too Many Requests';
    this.ignoreUserAgents = opts.ignoreUserAgents || [];
    this.skipIf = opts.skipIf;
    this.getTracker = opts.getTracker || this.defaultGetTracker;
  }

  /**
   * Resolve a client tracker from either a Nest-style request object
   * (`req.ip` + plain headers) or an Orbit/Web `Request` (Headers.get).
   * X-Forwarded-For is reduced to its first (client) address.
   */
  private defaultGetTracker(req: any): string {
    if (!req) return 'unknown';
    if (typeof req.ip === 'string' && req.ip) return req.ip;

    const forwarded = firstForwardedIp(readHeader(req.headers, 'x-forwarded-for'));
    if (forwarded) return forwarded;

    const realIp = readHeader(req.headers, 'x-real-ip');
    if (realIp) return realIp;

    return 'unknown';
  }

  async canActivate(context: ThrottlerContext): Promise<boolean> {
    const handler = context.getHandler();
    const classRef = context.getClass();
    const request = context.getRequest();

    const classSkip = Reflect.getMetadata(THROTTLE_SKIP_METADATA, classRef);
    const handlerSkip = Reflect.getMetadata(THROTTLE_SKIP_METADATA, handler);

    if (classSkip || handlerSkip) {
      return true;
    }

    if (this.skipIf && this.skipIf(context)) {
      return true;
    }

    const userAgent = readHeader(request?.headers, 'user-agent') || '';
    for (const pattern of this.ignoreUserAgents) {
      if (pattern.test(userAgent)) {
        return true;
      }
    }

    const handlerOptions: ThrottleOptions | undefined =
      Reflect.getMetadata(THROTTLE_METADATA, handler);
    const classOptions: ThrottleOptions | undefined =
      Reflect.getMetadata(THROTTLE_METADATA, classRef);

    const limit = handlerOptions?.limit ?? classOptions?.limit ?? this.defaultLimit;
    const ttl = handlerOptions?.ttl ?? classOptions?.ttl ?? this.defaultTtl;

    const tracker = this.getTracker(request);
    const key = this.generateKey(context, tracker);

    const record = await this.storage.increment(key, ttl);

    const response = context.getResponse();
    writeHeader(response, 'X-RateLimit-Limit', String(limit));
    writeHeader(response, 'X-RateLimit-Remaining', String(Math.max(0, limit - record.totalHits)));
    writeHeader(response, 'X-RateLimit-Reset', String(Math.ceil(record.expiresAt / 1000)));

    if (record.totalHits > limit) {
      const retryAfter = Math.max(1, Math.ceil(record.timeToExpire / 1000));

      writeHeader(response, 'Retry-After', String(retryAfter));

      const message = typeof this.errorMessage === 'function'
        ? this.errorMessage(context, retryAfter)
        : this.errorMessage;

      throw new ThrottlerException(message, retryAfter);
    }

    return true;
  }

  protected generateKey(context: ThrottlerContext, tracker: string): string {
    const handler = context.getHandler();
    const classRef = context.getClass();
    return `${classRef.name}-${handler.name}-${tracker}`;
  }

  async reset(key: string): Promise<void> {
    await this.storage.reset(key);
  }

  getStorage(): ThrottlerStorage {
    return this.storage;
  }
}
