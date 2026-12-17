import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import {
  OrbitFactory,
  Module,
  Controller,
  Get,
  APP_GUARD,
  Container,
} from '@galaxy-stack/orbit-core';
import {
  ThrottlerModule,
  ThrottlerGuard,
  ThrottlerException,
  ThrottlerMemoryStorage,
  THROTTLER_GUARD,
  THROTTLER_OPTIONS,
  THROTTLER_STORAGE,
  Throttle,
  SkipThrottle,
} from './index';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('ThrottlerModule DI wiring', () => {
  test('forRoot registers options, storage, guard factory and class alias', async () => {
    const mod = ThrottlerModule.forRoot({ limit: 7, ttl: 30 });
    expect(mod.global).toBe(true);
    expect(mod.exports).toEqual([THROTTLER_OPTIONS, THROTTLER_GUARD, THROTTLER_STORAGE, ThrottlerGuard]);

    const container = new Container();
    container.registerMany(mod.providers as any[]);
    const opts = await container.resolve<{ limit: number; ttl: number }>(THROTTLER_OPTIONS as any);
    expect(opts).toMatchObject({ limit: 7, ttl: 30 });
    const storage = await container.resolve<any>(THROTTLER_STORAGE);
    expect(storage).toBeInstanceOf(ThrottlerMemoryStorage);
    const guard = await container.resolve<ThrottlerGuard>(ThrottlerGuard);
    expect(guard).toBeInstanceOf(ThrottlerGuard);
    expect(guard.getStorage()).toBe(storage);
    expect(await container.resolve<any>(THROTTLER_GUARD)).toBe(guard);
  });

  test('forRoot reuses a custom storage and forRootAsync resolves options via factory', async () => {
    const custom = new ThrottlerMemoryStorage();
    const mod = ThrottlerModule.forRoot({ limit: 2, ttl: 10, storage: custom });
    const container = new Container();
    container.registerMany(mod.providers as any[]);
    expect((await container.resolve<ThrottlerGuard>(ThrottlerGuard)).getStorage()).toBe(custom);

    const asyncMod = ThrottlerModule.forRootAsync({
      useFactory: async () => ({ limit: 4, ttl: 20 }),
    });
    const c2 = new Container();
    c2.registerMany(asyncMod.providers as any[]);
    const guard = await c2.resolve<ThrottlerGuard>(ThrottlerGuard);
    const ctx: any = {
      getHandler: () => function h() {},
      getClass: () => function C() {},
      getRequest: () => ({ ip: '9.9.9.9', headers: {} }),
      getResponse: () => ({ headers: {} as Record<string, string> }),
    };
    expect(await guard.canActivate(ctx)).toBe(true);
    expect(await guard.canActivate(ctx)).toBe(true);
    expect(await guard.canActivate(ctx)).toBe(true);
    expect(await guard.canActivate(ctx)).toBe(true);
    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(ThrottlerException);
  });

  test('ThrottlerGuard can be instantiated without options (defaults) and exposes reset()', async () => {
    const guard = new ThrottlerGuard(undefined as any);
    const ctx: any = {
      getHandler: () => function h() {},
      getClass: () => function C() {},
      getRequest: () => ({ ip: '1.1.1.1', headers: {} }),
      getResponse: () => null,
    };
    expect(await guard.canActivate(ctx)).toBe(true);
    await guard.reset('C-h-1.1.1.1');
    expect(await guard.getStorage().get('C-h-1.1.1.1')).toBeUndefined();
  });
});

describe('ThrottlerGuard request/response adaptation', () => {
  test('tracks Web Request clients via x-forwarded-for (first IP), x-real-ip and unknown', async () => {
    const storage = new ThrottlerMemoryStorage();
    const guard = new ThrottlerGuard({ limit: 1, ttl: 60, storage });
    const handler = function tracked() {};
    const makeCtx = (request: Request, response: any = { headers: {} as Record<string, string> }): any => ({
      getHandler: () => handler,
      getClass: () => function C() {},
      getRequest: () => request,
      getResponse: () => response,
    });

    const forwarded = new Request('http://localhost/x', {
      headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1', 'user-agent': 'bun' },
    });
    expect(await guard.canActivate(makeCtx(forwarded))).toBe(true);
    await expect(guard.canActivate(makeCtx(forwarded))).rejects.toBeInstanceOf(ThrottlerException);
    // A different client sharing the proxy chain is tracked separately
    const other = new Request('http://localhost/x', {
      headers: { 'x-forwarded-for': '203.0.113.10, 10.0.0.1' },
    });
    expect(await guard.canActivate(makeCtx(other))).toBe(true);

    const realIp = new Request('http://localhost/x', { headers: { 'x-real-ip': '198.51.100.7' } });
    expect(await guard.canActivate(makeCtx(realIp))).toBe(true);
    await expect(guard.canActivate(makeCtx(realIp))).rejects.toBeInstanceOf(ThrottlerException);

    const anonymous = new Request('http://localhost/x');
    expect(await guard.canActivate(makeCtx(anonymous))).toBe(true);
    await expect(guard.canActivate(makeCtx(anonymous))).rejects.toBeInstanceOf(ThrottlerException);

    storage.destroy();
  });

  test('reads user-agent from Web Request Headers and plain objects', async () => {
    const guard = new ThrottlerGuard({ limit: 1, ttl: 60, ignoreUserAgents: [/^health-bot/] });
    const handler = function ua() {};
    const makeCtx = (request: any): any => ({
      getHandler: () => handler,
      getClass: () => function C() {},
      getRequest: () => request,
      getResponse: () => null,
    });
    const web = new Request('http://localhost/x', { headers: { 'user-agent': 'health-bot/2.0' } });
    expect(await guard.canActivate(makeCtx(web))).toBe(true);
    expect(await guard.canActivate(makeCtx(web))).toBe(true);

    const plain = { ip: '5.5.5.5', headers: { 'User-Agent': 'health-bot/1.0' } };
    expect(await guard.canActivate(makeCtx(plain))).toBe(true);
    expect(await guard.canActivate(makeCtx(plain))).toBe(true);
  });

  test('writes headers to OrbitResponse-like controllers (header/setHeader) and plain bags', async () => {
    const guard = new ThrottlerGuard({ limit: 2, ttl: 60 });
    const handler = function hdr() {};
    const headerCalls: Array<[string, string]> = [];
    const orbitResponse = {
      header(name: string, value: string) { headerCalls.push([name, value]); return this; },
    };
    const ctx: any = {
      getHandler: () => handler,
      getClass: () => function C() {},
      getRequest: () => ({ ip: '7.7.7.7', headers: {} }),
      getResponse: () => orbitResponse,
    };
    expect(await guard.canActivate(ctx)).toBe(true);
    expect(headerCalls.map(([n]) => n)).toEqual([
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
    ]);
    expect(headerCalls[0][1]).toBe('2');
    expect(headerCalls[1][1]).toBe('1');
    expect(Number(headerCalls[2][1])).toBeGreaterThan(Math.floor(Date.now() / 1000) - 1);

    // 429 adds Retry-After before throwing
    const plainResponse = { headers: {} as Record<string, string> };
    const plainCtx: any = {
      getHandler: () => function h2() {},
      getClass: () => function C2() {},
      getRequest: () => ({ ip: '8.8.8.8', headers: {} }),
      getResponse: () => plainResponse,
    };
    await guard.canActivate(plainCtx);
    await guard.canActivate(plainCtx);
    await expect(guard.canActivate(plainCtx)).rejects.toBeInstanceOf(ThrottlerException);
    expect(plainResponse.headers['X-RateLimit-Limit']).toBe('2');
    expect(plainResponse.headers['X-RateLimit-Remaining']).toBe('0');
    expect(Number(plainResponse.headers['Retry-After'])).toBeGreaterThanOrEqual(1);
  });

  test('supports setHeader-style responses and custom errorMessage functions', async () => {
    const guard = new ThrottlerGuard({
      limit: 1,
      ttl: 60,
      errorMessage: (context, retryAfter) => `slow down for ${retryAfter}s`,
    });
    const headers: Record<string, string> = {};
    const response = { setHeader: (n: string, v: string) => { headers[n] = v; } };
    const ctx: any = {
      getHandler: () => function m() {},
      getClass: () => function C() {},
      getRequest: () => ({ ip: '4.4.4.4', headers: {} }),
      getResponse: () => response,
    };
    expect(await guard.canActivate(ctx)).toBe(true);
    try {
      await guard.canActivate(ctx);
      throw new Error('should throw');
    } catch (error: any) {
      expect(error).toBeInstanceOf(ThrottlerException);
      expect(error.message).toMatch(/^slow down for \d+s$/);
      expect(error.toJSON()).toMatchObject({
        statusCode: 429,
        error: 'Too Many Requests',
        retryAfter: error.retryAfter,
      });
      expect(Number(headers['Retry-After'])).toBe(error.retryAfter);
    }
  });

  test('ThrottlerException defaults and non-function error messages', async () => {
    const guard = new ThrottlerGuard({ limit: 1, ttl: 60, errorMessage: 'custom limit' });
    const ctx: any = {
      getHandler: () => function e() {},
      getClass: () => function C() {},
      getRequest: () => ({ ip: '3.3.3.3', headers: {} }),
      getResponse: () => null,
    };
    await guard.canActivate(ctx);
    try {
      await guard.canActivate(ctx);
      throw new Error('should throw');
    } catch (error: any) {
      expect(error.message).toBe('custom limit');
      expect(error.retryAfter).toBeGreaterThanOrEqual(1);
    }
    const bare = new ThrottlerException('x', 3);
    expect(bare.getStatus()).toBe(429);
    expect(bare.toJSON()).toEqual({ statusCode: 429, message: 'x', error: 'Too Many Requests', retryAfter: 3 });
  });
});

describe('Throttler HTTP integration (APP_GUARD useClass)', () => {
  @Controller('api')
  class ApiController {
    @Get('limited')
    @Throttle({ limit: 2, ttl: 60 })
    limited() {
      return { ok: true };
    }

    @Get('open')
    open() {
      return { ok: true };
    }

    @Get('health')
    @SkipThrottle()
    health() {
      return { status: 'ok' };
    }
  }

  @Module({
    imports: [ThrottlerModule.forRoot({ limit: 100, ttl: 60 })],
    controllers: [ApiController],
    providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
  })
  class ThrottledModule {}

  test('APP_GUARD useClass: ThrottlerGuard enforces limits and emits rate-limit headers on 200 and 429', async () => {
    const app = await OrbitFactory.create(ThrottledModule, { logger: false } as any);
    await app.listen(0);
    const base = `http://127.0.0.1:${app.port}`;
    try {
      const first = await fetch(`${base}/api/limited`, {
        headers: { 'x-forwarded-for': '203.0.113.50' },
      });
      expect(first.status).toBe(200);
      expect(first.headers.get('x-ratelimit-limit')).toBe('2');
      expect(first.headers.get('x-ratelimit-remaining')).toBe('1');
      expect(Number(first.headers.get('x-ratelimit-reset'))).toBeGreaterThan(Math.floor(Date.now() / 1000));
      expect(await first.json()).toEqual({ ok: true });

      const second = await fetch(`${base}/api/limited`, {
        headers: { 'x-forwarded-for': '203.0.113.50' },
      });
      expect(second.status).toBe(200);
      expect(second.headers.get('x-ratelimit-remaining')).toBe('0');

      const third = await fetch(`${base}/api/limited`, {
        headers: { 'x-forwarded-for': '203.0.113.50' },
      });
      expect(third.status).toBe(429);
      expect(third.headers.get('retry-after')).toBeTruthy();
      expect(Number(third.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(third.headers.get('x-ratelimit-remaining')).toBe('0');
      const body = await third.json();
      expect(body.statusCode).toBe(429);
      expect(body.message).toBe('Too Many Requests');

      // Another client is unaffected
      const otherClient = await fetch(`${base}/api/limited`, {
        headers: { 'x-forwarded-for': '203.0.113.51' },
      });
      expect(otherClient.status).toBe(200);

      // Separate handler keeps its own counter even for the same client
      const open = await fetch(`${base}/api/open`, {
        headers: { 'x-forwarded-for': '203.0.113.50' },
      });
      expect(open.status).toBe(200);
      expect(open.headers.get('x-ratelimit-limit')).toBe('100');

      // SkipThrottle bypasses entirely
      const health = await fetch(`${base}/api/health`, {
        headers: { 'x-forwarded-for': '203.0.113.50' },
      });
      expect(health.status).toBe(200);
      expect(health.headers.get('x-ratelimit-limit')).toBeNull();
    } finally {
      await app.close();
    }
  }, 20000);
});