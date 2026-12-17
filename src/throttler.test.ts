import { HttpException } from '@galaxy-stack/orbit-core';
import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { ThrottlerMemoryStorage } from './storage/memory.storage';
import { ThrottlerGuard, ThrottlerException } from './guards/throttler.guard';
import { Throttle, SkipThrottle, THROTTLE_METADATA, THROTTLE_SKIP_METADATA } from './decorators/throttle.decorator';
import type { ThrottlerContext } from './interfaces/throttler.interface';

describe('ThrottlerMemoryStorage', () => {
  test('increments hits within ttl window', async () => {
    const storage = new ThrottlerMemoryStorage();
    const r1 = await storage.increment('ip:1', 60);
    const r2 = await storage.increment('ip:1', 60);
    expect(r1.totalHits).toBe(1);
    expect(r2.totalHits).toBe(2);
    expect(r2.timeToExpire).toBeGreaterThan(0);
    storage.destroy();
  });

  test('separate keys count independently', async () => {
    const storage = new ThrottlerMemoryStorage();
    await storage.increment('ip:a', 60);
    await storage.increment('ip:a', 60);
    const b = await storage.increment('ip:b', 60);
    expect(b.totalHits).toBe(1);
    storage.destroy();
  });

  test('get returns undefined for expired entries', async () => {
    const storage = new ThrottlerMemoryStorage();
    await storage.increment('ip:expired', 1);
    await Bun.sleep(1100);
    expect(await storage.get('ip:expired')).toBeUndefined();
    storage.destroy();
  });

  test('expired window resets counter', async () => {
    const storage = new ThrottlerMemoryStorage();
    await storage.increment('ip:reset', 1);
    await Bun.sleep(1100);
    const r = await storage.increment('ip:reset', 1);
    expect(r.totalHits).toBe(1);
    storage.destroy();
  });

  test('reset clears a key', async () => {
    const storage = new ThrottlerMemoryStorage();
    await storage.increment('ip:x', 60);
    await storage.reset('ip:x');
    expect(await storage.get('ip:x')).toBeUndefined();
    storage.destroy();
  });
});

describe('Throttle decorators', () => {
  test('Throttle stores options on handler and class', () => {
    @Throttle({ limit: 10, ttl: 60 })
    class C {
      @Throttle(5, 30)
      handler() {}
    }
    expect(Reflect.getMetadata(THROTTLE_METADATA, C)).toEqual({ limit: 10, ttl: 60 });
    expect(Reflect.getMetadata(THROTTLE_METADATA, C.prototype.handler)).toEqual({ limit: 5, ttl: 30 });
  });

  test('SkipThrottle stores skip flag', () => {
    class C {
      @SkipThrottle()
      handler() {}
    }
    expect(Reflect.getMetadata(THROTTLE_SKIP_METADATA, C.prototype.handler)).toBe(true);
  });
});

describe('ThrottlerGuard', () => {
  function makeContext(handler: any, request: any, response: any = { headers: {} }): ThrottlerContext {
    const ctor = function Ctor() {};
    return {
      getHandler: () => handler,
      getClass: () => ctor,
      getRequest: () => request,
      getResponse: () => response,
    } as any;
  }

  test('allows requests under the limit and blocks over it', async () => {
    const guard = new ThrottlerGuard({ limit: 3, ttl: 60 });
    const request = { ip: '10.0.0.1', headers: {} };

    for (let i = 0; i < 3; i++) {
      expect(await guard.canActivate(makeContext(() => {}, request))).toBe(true);
    }
    await expect(guard.canActivate(makeContext(() => {}, request))).rejects.toBeInstanceOf(ThrottlerException);
  });

  test('ThrottlerException carries 429 and retry-after', async () => {
    const guard = new ThrottlerGuard({ limit: 1, ttl: 60 });
    const request = { ip: '10.0.0.2', headers: {} };
    await guard.canActivate(makeContext(() => {}, request));
    try {
      await guard.canActivate(makeContext(() => {}, request));
      throw new Error('should have thrown');
    } catch (e: any) {
      expect(e).toBeInstanceOf(HttpException);
      expect(e.getStatus()).toBe(429);
      expect(e.statusCode).toBe(429);
      expect(e.retryAfter).toBeGreaterThan(0);
    }
  });

  test('different trackers are limited independently', async () => {
    const guard = new ThrottlerGuard({ limit: 1, ttl: 60 });
    expect(await guard.canActivate(makeContext(() => {}, { ip: 'a', headers: {} }))).toBe(true);
    expect(await guard.canActivate(makeContext(() => {}, { ip: 'b', headers: {} }))).toBe(true);
  });

  test('handler-level Throttle overrides default limit', async () => {
    const guard = new ThrottlerGuard({ limit: 100, ttl: 60 });
    const handler = () => {};
    Reflect.defineMetadata(THROTTLE_METADATA, { limit: 1, ttl: 60 }, handler);

    const request = { ip: '10.0.0.3', headers: {} };
    expect(await guard.canActivate(makeContext(handler, request))).toBe(true);
    await expect(guard.canActivate(makeContext(handler, request))).rejects.toBeInstanceOf(ThrottlerException);
  });

  test('SkipThrottle bypasses the guard', async () => {
    const guard = new ThrottlerGuard({ limit: 1, ttl: 60 });
    const handler = () => {};
    Reflect.defineMetadata(THROTTLE_SKIP_METADATA, true, handler);
    const request = { ip: '10.0.0.4', headers: {} };

    expect(await guard.canActivate(makeContext(handler, request))).toBe(true);
    expect(await guard.canActivate(makeContext(handler, request))).toBe(true);
  });

  test('ignored user agents bypass throttling', async () => {
    const guard = new ThrottlerGuard({ limit: 1, ttl: 60, ignoreUserAgents: [/healthcheck-bot/] });
    const request = { ip: '10.0.0.5', headers: { 'user-agent': 'healthcheck-bot/1.0' } };
    expect(await guard.canActivate(makeContext(() => {}, request))).toBe(true);
    expect(await guard.canActivate(makeContext(() => {}, request))).toBe(true);
  });

  test('skipIf predicate bypasses throttling', async () => {
    const guard = new ThrottlerGuard({ limit: 1, ttl: 60, skipIf: () => true });
    const request = { ip: '10.0.0.6', headers: {} };
    expect(await guard.canActivate(makeContext(() => {}, request))).toBe(true);
    expect(await guard.canActivate(makeContext(() => {}, request))).toBe(true);
  });

  test('rate-limit headers written to response', async () => {
    const guard = new ThrottlerGuard({ limit: 5, ttl: 60 });
    const response = { headers: {} as Record<string, string> };
    const request = { ip: '10.0.0.7', headers: {} };
    await guard.canActivate(makeContext(() => {}, request, response));
    expect(response.headers['X-RateLimit-Limit']).toBe('5');
    expect(response.headers['X-RateLimit-Remaining']).toBe('4');
  });
});
