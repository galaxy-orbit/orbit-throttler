import 'reflect-metadata';
import { THROTTLE_METADATA, THROTTLE_SKIP_METADATA, type ThrottleOptions } from '../decorators/throttle.decorator';
import type { ThrottlerStorage, ThrottlerContext, ThrottlerModuleOptions } from '../interfaces/throttler.interface';
import { ThrottlerMemoryStorage } from '../storage/memory.storage';

export class ThrottlerException extends Error {
  public readonly statusCode = 429;
  public readonly retryAfter: number;

  constructor(message: string, retryAfter: number) {
    super(message);
    this.name = 'ThrottlerException';
    this.retryAfter = retryAfter;
  }
}

export class ThrottlerGuard {
  private readonly storage: ThrottlerStorage;
  private readonly defaultLimit: number;
  private readonly defaultTtl: number;
  private readonly errorMessage: string | ((context: any, ttl: number) => string);
  private readonly ignoreUserAgents: RegExp[];
  private readonly skipIf?: (context: any) => boolean;
  private readonly getTracker: (req: any) => string;

  constructor(options: ThrottlerModuleOptions) {
    this.storage = options.storage || new ThrottlerMemoryStorage();
    this.defaultLimit = options.limit;
    this.defaultTtl = options.ttl;
    this.errorMessage = options.errorMessage || 'Too Many Requests';
    this.ignoreUserAgents = options.ignoreUserAgents || [];
    this.skipIf = options.skipIf;
    this.getTracker = options.getTracker || this.defaultGetTracker;
  }

  private defaultGetTracker(req: any): string {
    return req.ip || req.headers?.['x-forwarded-for'] || req.headers?.['x-real-ip'] || 'unknown';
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

    const userAgent = request.headers?.['user-agent'] || '';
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
    if (response?.headers) {
      response.headers['X-RateLimit-Limit'] = String(limit);
      response.headers['X-RateLimit-Remaining'] = String(Math.max(0, limit - record.totalHits));
      response.headers['X-RateLimit-Reset'] = String(Math.ceil(record.expiresAt / 1000));
    }

    if (record.totalHits > limit) {
      const retryAfter = Math.ceil(record.timeToExpire / 1000);
      
      if (response?.headers) {
        response.headers['Retry-After'] = String(retryAfter);
      }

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
