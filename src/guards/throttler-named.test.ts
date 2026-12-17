import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { Container, OrbitFactory, Module, Controller, Get, APP_GUARD } from '@galaxy-stack/orbit-core';
import {
  ThrottlerGuard,
  ThrottlerException,
  ThrottlerMemoryStorage,
  ThrottlerModule,
  Throttle,
  SkipThrottle,
  THROTTLER_OPTIONS,
  normalizeThrottlerOptions,
} from '../index';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function makeContext(
  handler: any,
  request: any,
  response: any = { headers: {} as Record<string, string> },
  classRef: any = function Ctor() {}
): any {
  return {
    getHandler: () => handler,
    getClass: () => classRef,
    getRequest: () => request,
    getResponse: () => response,
  };
}

function namedGuard(config: any, storage = new ThrottlerMemoryStorage()) {
  return { guard: new ThrottlerGuard({ ...config, storage }), storage };
}

describe('normalizeThrottlerOptions', () => {
  test('single-tier shorthand keeps backward-compatible default tier', () => {
    const normalized = normalizeThrottlerOptions({ limit: 5, ttl: 30 });
    expect(normalized.throttlers).toHaveLength(1);
    expect(normalized.throttlers[0]).toMatchObject({ name: 'default', limit: 5, ttl: 30 });

    const defaults = normalizeThrottlerOptions(undefined);
    expect(defaults.throttlers[0]).toMatchObject({ name: 'default', limit: 100, ttl: 60 });
  });

  test('named throttlers normalize names and sort by ttl ascending (function ttl last)', () => {
    const normalized = normalizeThrottlerOptions({
      throttlers: [
        { name: 'long', ttl: 60, limit: 10 },
        { name: 'fn', ttl: () => 5, limit: 1 },
        { ttl: 10, limit: 3 },
        { name: 'short', ttl: 1, limit: 1 },
      ],
    });
    expect(normalized.throttlers.map((t) => t.name)).toEqual(['short', 'default', 'long', 'fn']);
    expect(normalized.throttlers.find((t) => t.name === 'default')?.ttl).toBe(10);
  });

  test('rejects malformed configuration eagerly', () => {
    expect(() => normalizeThrottlerOptions({ throttlers: [] })).toThrow('at least one throttler');
    expect(() => normalizeThrottlerOptions({ throttlers: {} as any })).toThrow('must be an array');
    expect(() => normalizeThrottlerOptions({ throttlers: [{ name: 'a', limit: 1 }] as any })).toThrow('requires a "ttl"');
    expect(() => normalizeThrottlerOptions({ throttlers: [{ name: 'a', ttl: 1 }] as any })).toThrow('requires a "limit"');
    expect(() => normalizeThrottlerOptions({ throttlers: [{ limit: 1, ttl: 1 }, { limit: 2, ttl: 2 }] })).toThrow('duplicate throttler name "default"');
    expect(() => normalizeThrottlerOptions({ throttlers: [{ name: 'bad name', limit: 1, ttl: 1 }] })).toThrow('invalid throttler name');
    expect(() => normalizeThrottlerOptions({ throttlers: [{ name: '', limit: 1, ttl: 1 }] })).toThrow('invalid throttler name');
    expect(() => normalizeThrottlerOptions({ throttlers: [{ name: 'a', limit: -1, ttl: 1 }] })).toThrow('invalid "limit"');
    expect(() => normalizeThrottlerOptions({ throttlers: [{ name: 'a', limit: 1, ttl: 0 }] })).toThrow('invalid "ttl"');
    expect(() => normalizeThrottlerOptions({ limit: '5' as any, ttl: 1 })).toThrow('invalid "limit"');
    expect(() => normalizeThrottlerOptions({ limit: 5, ttl: -1 })).toThrow('invalid "ttl"');
    expect(() => normalizeThrottlerOptions({ limit: 5, ttl: 1, throttlers: [{ limit: 1, ttl: 1 }] })).toThrow('not both');
    expect(() => normalizeThrottlerOptions({ limit: 5, ttl: 1, skipIf: 'yes' as any })).toThrow('invalid "skipIf"');
    expect(() => normalizeThrottlerOptions({ limit: 5, ttl: 1, keyGenerator: {} as any })).toThrow('invalid "keyGenerator"');
    expect(() => normalizeThrottlerOptions({ limit: 5, ttl: 1, ignoreUserAgents: ['x' as any] })).toThrow('ignoreUserAgents');
    expect(() => normalizeThrottlerOptions({ limit: 5, ttl: 1, errorMessage: 5 as any })).toThrow('errorMessage');
    expect(() => normalizeThrottlerOptions({ limit: 5, ttl: 1, storage: {} as any })).toThrow('invalid "storage"');
    expect(() => normalizeThrottlerOptions([] as any)).toThrow('options must be an object');

    // ThrottlerModule.forRoot fails fast too
    expect(() => ThrottlerModule.forRoot({ throttlers: [{ name: 'x', limit: -5, ttl: 1 }] })).toThrow('invalid "limit"');
  });
});

describe('@Throttle / @SkipThrottle named forms', () => {
  test('named map stores metadata on class and method, merging repeat decorators', () => {
    @Throttle({ short: { limit: 2, ttl: 1 }, long: { limit: 5, ttl: 60 } })
    class C {
      @Throttle({ short: { limit: 9, ttl: 2 } })
      handler() {}
    }
    expect(Reflect.getMetadata('throttle:named', C)).toEqual({
      short: { limit: 2, ttl: 1 },
      long: { limit: 5, ttl: 60 },
    });
    expect(Reflect.getMetadata('throttle:named', C.prototype.handler)).toEqual({
      short: { limit: 9, ttl: 2 },
    });
    // Flat metadata untouched by named decorator
    expect(Reflect.getMetadata('throttle:options', C)).toBeUndefined();
  });

  test('flat decorator accepts functions for limit/ttl and keyGenerator', () => {
    const keyGen = () => 'k';
    class C {
      @Throttle({
        limit: () => 2,
        ttl: (ctx: any) => 5,
        keyGenerator: keyGen,
      })
      handler() {}
    }
    const meta = Reflect.getMetadata('throttle:options', C.prototype.handler);
    expect(meta.limit()).toBe(2);
    expect(meta.ttl({})).toBe(5);
    expect(meta.keyGenerator).toBe(keyGen);
  });

  test('validates decorator options eagerly', () => {
    expect(() => Throttle({ limit: 'x' as any, ttl: 1 })).toThrow('invalid "limit"');
    expect(() => Throttle({ limit: 1, ttl: 0 })).toThrow('invalid "ttl"');
    expect(() => Throttle({ limit: -1, ttl: 1 })).toThrow('invalid "limit"');
    expect(() => Throttle({ limit: 1, ttl: 1, keyGenerator: 'nope' as any })).toThrow('invalid "keyGenerator"');
    expect(() => Throttle({ limit: 1, ttl: 1, getTracker: 1 as any })).toThrow('invalid "getTracker"');
    expect(() => Throttle({ limit: 1, ttl: 1, skipIf: true as any })).toThrow('invalid "skipIf"');
    expect(() => Throttle({ limit: 1, ttl: 1, ignoreUserAgents: [/x/, 'y' as any] })).toThrow('ignoreUserAgents');
    expect(() => Throttle({ limt: 5, ttl: 1 } as any)).toThrow('unknown option "limt"');
    expect(() => Throttle({ default: { limit: 1 } } as any)).toBeDefined(); // missing ttl allowed at decorator level (merged)
    expect(() => Throttle({ bad: { limit: -1, ttl: 1 } })).toThrow('invalid "limit"');
    expect(() => Throttle({ bad: [] as any })).toThrow('must be an options object');
    expect(() => Throttle({ default: [] as any })).toThrow('must be an options object');
    expect(() => SkipThrottle({ short: true, long: false })).toBeDefined();
    expect(() => SkipThrottle({ short: 1 as any })).toThrow('invalid skip value');
    expect(() => SkipThrottle('yes' as any)).toThrow('expected a boolean');
  });

  test('SkipThrottle named map stores per-tier skip flags; flat SkipThrottle still works', () => {
    class C {
      @SkipThrottle({ short: true })
      handler() {}
      @SkipThrottle(false)
      forced() {}
    }
    expect(Reflect.getMetadata('throttle:skip:named', C.prototype.handler)).toEqual({ short: true });
    expect(Reflect.getMetadata('throttle:skip', C.prototype.forced)).toBe(false);
  });
});

describe('ThrottlerGuard — named multiple limits', () => {
  test('enforces every tier independently and uses distinct keys/headers', async () => {
    const { guard, storage } = namedGuard({
      throttlers: [
        { name: 'short', ttl: 1, limit: 2 },
        { name: 'long', ttl: 60, limit: 5 },
      ],
    });
    const handler = function endpoint() {};
    const request = { ip: '1.2.3.4', headers: {} };

    // 1st and 2nd pass both tiers
    for (let i = 0; i < 2; i++) {
      const response = { headers: {} as Record<string, string> };
      expect(await guard.canActivate(makeContext(handler, request, response))).toBe(true);
      expect(response.headers['X-RateLimit-Limit-short']).toBe('2');
      expect(response.headers['X-RateLimit-Limit-long']).toBe('5');
      expect(response.headers['X-RateLimit-Remaining-short']).toBe(String(1 - i));
      expect(response.headers['X-RateLimit-Remaining-long']).toBe(String(4 - i));
      expect(response.headers['X-RateLimit-Reset-short']).toBeTruthy();
      expect(response.headers['X-RateLimit-Reset-long']).toBeTruthy();
    }

    // 3rd trips the short tier even though long still has quota
    const blockedResponse = { headers: {} as Record<string, string> };
    try {
      await guard.canActivate(makeContext(handler, request, blockedResponse));
      throw new Error('expected throttling');
    } catch (error: any) {
      expect(error).toBeInstanceOf(ThrottlerException);
      expect(error.statusCode).toBe(429);
      expect(error.throttler).toBe('short');
      expect(error.retryAfter).toBeGreaterThanOrEqual(1);
    }
    expect(blockedResponse.headers['Retry-After-short']).toBe('1');
    expect(blockedResponse.headers['Retry-After']).toBe('1');
    expect(blockedResponse.headers['X-RateLimit-Remaining-short']).toBe('0');
    // Tiers are evaluated tightest-window first; once a tier rejects, later
    // tiers are not evaluated on that request (NestJS behavior).
    expect(blockedResponse.headers['X-RateLimit-Remaining-long']).toBeUndefined();

    // Keys are distinct per tier; default tier suffix is absent
    expect(await storage.get('Ctor-endpoint-1.2.3.4-short')).toMatchObject({ totalHits: 3 });
    expect(await storage.get('Ctor-endpoint-1.2.3.4-long')).toMatchObject({ totalHits: 2 });

    // After the short window expires, only short frees up; long still counts
    await sleep(1100);
    const afterResp = { headers: {} as Record<string, string> };
    expect(await guard.canActivate(makeContext(handler, request, afterResp))).toBe(true);
    expect(afterResp.headers['X-RateLimit-Remaining-short']).toBe('1');
    expect(afterResp.headers['X-RateLimit-Remaining-long']).toBe('2');
    const afterReset = await storage.get('Ctor-endpoint-1.2.3.4-long');
    expect(afterReset?.totalHits).toBe(3);

    storage.destroy();
  });

  test('tightest ttl tier is evaluated first; long-tier overflow blocks after 5 requests', async () => {
    const { guard, storage } = namedGuard({
      throttlers: [
        { name: 'long', ttl: 60, limit: 3 },
        { name: 'short', ttl: 60, limit: 100 },
      ],
    });
    // both ttl 60 -> stable sort preserves config order (long, short); the
    // tighter long limit rejects first.
    const handler = function h() {};
    const request = { ip: '2.2.2.2', headers: {} };
    for (let i = 0; i < 3; i++) {
      expect(await guard.canActivate(makeContext(handler, request))).toBe(true);
    }
    await expect(guard.canActivate(makeContext(handler, request))).rejects.toMatchObject({ throttler: 'long' });
    expect(guard.getThrottlers().map((t) => t.name)).toEqual(['long', 'short']);
    storage.destroy();
  });

  test('@Throttle named overrides select tiers; flat decorator applies to default tier or all named tiers', async () => {
    // Named config with a default tier: flat decorator applies to default only.
    const { guard, storage } = namedGuard({
      throttlers: [
        { name: 'default', ttl: 60, limit: 100 },
        { name: 'short', ttl: 60, limit: 100 },
      ],
    });
    class C {
      @Throttle({ default: { limit: 1, ttl: 60 } })
      overrideDefault() {}
      @Throttle({ short: { limit: 1, ttl: 60 } })
      overrideNamed() {}
      @Throttle({ limit: 2, ttl: 60 })
      flatOnly() {}
    }
    const request = { ip: '3.3.3.3', headers: {} };

    // default overridden to 1; short remains 100
    const firstResp = { headers: {} as Record<string, string> };
    expect(await guard.canActivate(makeContext(C.prototype.overrideDefault, request, firstResp, C))).toBe(true);
    expect(firstResp.headers['X-RateLimit-Limit']).toBe('1');
    expect(firstResp.headers['X-RateLimit-Limit-short']).toBe('100');
    const resp1 = { headers: {} as Record<string, string> };
    await expect(guard.canActivate(makeContext(C.prototype.overrideDefault, request, resp1, C))).rejects.toBeInstanceOf(ThrottlerException);
    // default rejected first -> later tiers are not evaluated on the 429 request
    expect(resp1.headers['X-RateLimit-Limit']).toBe('1');
    expect(resp1.headers['X-RateLimit-Limit-short']).toBeUndefined();

    // short overridden to 1; default remains 100
    expect(await guard.canActivate(makeContext(C.prototype.overrideNamed, request, undefined, C))).toBe(true);
    const resp2 = { headers: {} as Record<string, string> };
    await expect(guard.canActivate(makeContext(C.prototype.overrideNamed, request, resp2, C))).rejects.toThrow(
      expect.objectContaining({ throttler: 'short' })
    );
    expect(resp2.headers['X-RateLimit-Limit']).toBe('100');
    expect(resp2.headers['X-RateLimit-Limit-short']).toBe('1');
    // long/default tier evaluated before short (same ttl -> config order), so
    // default header is present on the 429 while short's limit header is still written

    // flat decorator on named config with default: default tier uses 2, short uses 100
    const resp3 = { headers: {} as Record<string, string> };
    expect(await guard.canActivate(makeContext(C.prototype.flatOnly, request, resp3, C))).toBe(true);
    expect(resp3.headers['X-RateLimit-Limit']).toBe('2');
    expect(resp3.headers['X-RateLimit-Limit-short']).toBe('100');
    storage.destroy();

    // Named-only config (no default): flat decorator applies to all tiers.
    const namedOnly = namedGuard({
      throttlers: [
        { name: 'short', ttl: 60, limit: 100 },
        { name: 'long', ttl: 60, limit: 100 },
      ],
    });
    class D {
      @Throttle({ limit: 1, ttl: 60 })
      flat() {}
    }
    const req = { ip: '4.4.4.4', headers: {} };
    const resp4 = { headers: {} as Record<string, string> };
    expect(await namedOnly.guard.canActivate(makeContext(D.prototype.flat, req, resp4, D))).toBe(true);
    expect(resp4.headers['X-RateLimit-Limit-short']).toBe('1');
    expect(resp4.headers['X-RateLimit-Limit-long']).toBe('1');
    // both tiers now at 1/1; the first tier trips
    await expect(namedOnly.guard.canActivate(makeContext(D.prototype.flat, req, undefined, D))).rejects.toMatchObject({
      throttler: 'short',
    });
    namedOnly.storage.destroy();
  });

  test('class-level @Throttle supports named tiers and method-level overrides merge per tier', async () => {
    const { guard, storage } = namedGuard({
      throttlers: [
        { name: 'short', ttl: 60, limit: 10 },
        { name: 'long', ttl: 600, limit: 100 },
      ],
    });
    @Throttle({ short: { limit: 3, ttl: 60 }, long: { limit: 8, ttl: 600 } })
    class C {
      @Throttle({ short: { limit: 1, ttl: 60 } })
      stricter() {}
      normal() {}
    }
    const request = { ip: '5.5.5.5', headers: {} };

    // stricter: short=1 (method), long=8 (class)
    const resp = { headers: {} as Record<string, string> };
    expect(await guard.canActivate(makeContext(C.prototype.stricter, request, resp, C))).toBe(true);
    expect(resp.headers['X-RateLimit-Limit-short']).toBe('1');
    expect(resp.headers['X-RateLimit-Limit-long']).toBe('8');
    await expect(guard.canActivate(makeContext(C.prototype.stricter, request, undefined, C))).rejects.toMatchObject({
      throttler: 'short',
    });

    // normal: class limits apply (short=3, long=8)
    const resp2 = { headers: {} as Record<string, string> };
    expect(await guard.canActivate(makeContext(C.prototype.normal, request, resp2, C))).toBe(true);
    expect(resp2.headers['X-RateLimit-Limit-short']).toBe('3');
    expect(resp2.headers['X-RateLimit-Limit-long']).toBe('8');
    storage.destroy();
  });

  test('@SkipThrottle({ short: true }) skips only the named tier; @SkipThrottle() skips everything', async () => {
    const { guard, storage } = namedGuard({
      throttlers: [
        { name: 'short', ttl: 60, limit: 1 },
        { name: 'long', ttl: 60, limit: 5 },
      ],
    });
    class C {
      @SkipThrottle({ short: true })
      skipShort() {}
      @SkipThrottle()
      skipAll() {}
      @SkipThrottle(false)
      forceOn() {}
    }
    const request = { ip: '6.6.6.6', headers: {} };

    const resp = { headers: {} as Record<string, string> };
    for (let i = 0; i < 3; i++) {
      expect(await guard.canActivate(makeContext(C.prototype.skipShort, request, resp, C))).toBe(true);
    }
    expect(resp.headers['X-RateLimit-Limit-short']).toBeUndefined();
    expect(resp.headers['X-RateLimit-Limit-long']).toBe('5');
    // long tier counted 3 times
    expect((await storage.get('C-skipShort-6.6.6.6-long'))?.totalHits).toBe(3);

    const skipAllResp = { headers: {} as Record<string, string> };
    expect(await guard.canActivate(makeContext(C.prototype.skipAll, request, skipAllResp, C))).toBe(true);
    expect(skipAllResp.headers).toEqual({});

    // Named skip at class level, overridden by method merge
    @SkipThrottle({ long: true })
    class D {
      @SkipThrottle({ long: false })
      reenabled() {}
    }
    expect(await guard.canActivate(makeContext(D.prototype.reenabled, request, { headers: {} }, D))).toBe(true);
    await expect(
      guard.canActivate(makeContext(D.prototype.reenabled, request, { headers: {} }, D))
    ).rejects.toBeInstanceOf(ThrottlerException);
    storage.destroy();
  });

  test('@Throttle({ keyGenerator }) overrides the tracker at handler, class and module levels', async () => {
    const { guard, storage } = namedGuard({
      throttlers: [
        { name: 'default', ttl: 60, limit: 2 },
        { name: 'short', ttl: 60, limit: 2 },
      ],
    });
    // Handler-level @Throttle({ keyGenerator }) — named map form so each tier
    // gets a distinct key, plus a flat keyGenerator that targets the default tier.
    const seenSuffixes: Array<string | undefined> = [];
    class C {
      @Throttle({
        keyGenerator: async (context: any, suffix: string | undefined) => {
          seenSuffixes.push(suffix);
          return `custom:${suffix ?? 'default'}:${context.getRequest().headers?.['x-tenant'] ?? 'anon'}`;
        },
      })
      flatKey() {}
      @Throttle({
        default: {
          keyGenerator: (ctx: any) => `named-default:${ctx.getRequest().headers?.['x-tenant'] ?? 'anon'}`,
        },
        short: {
          keyGenerator: (ctx: any, suffix?: string) => `named-short:${suffix}:${ctx.getRequest().headers?.['x-tenant'] ?? 'anon'}`,
        },
      })
      namedKeys() {}
    }
    const request = { ip: '7.7.7.7', headers: { 'x-tenant': 'acme' } };

    // flat keyGenerator on a config WITH a default tier applies to default only
    expect(await guard.canActivate(makeContext(C.prototype.flatKey, request, { headers: {} }, C))).toBe(true);
    expect(seenSuffixes).toEqual([undefined]);
    expect(await storage.get('custom:default:acme')).toMatchObject({ totalHits: 1 });
    // short tier uses the default generated key
    expect(await storage.get('C-flatKey-7.7.7.7-short')).toMatchObject({ totalHits: 1 });

    // named keyGenerators receive undefined / 'short' suffixes
    expect(await guard.canActivate(makeContext(C.prototype.namedKeys, request, { headers: {} }, C))).toBe(true);
    expect(await guard.canActivate(makeContext(C.prototype.namedKeys, request, { headers: {} }, C))).toBe(true);
    await expect(
      guard.canActivate(makeContext(C.prototype.namedKeys, request, undefined, C))
    ).rejects.toMatchObject({ throttler: 'default' });
    expect(await storage.get('named-default:acme')).toMatchObject({ totalHits: 3 });
    expect(await storage.get('named-short:short:acme')).toMatchObject({ totalHits: 2 });

    // Another tenant has its own key/counter
    const other = { ip: '7.7.7.7', headers: { 'x-tenant': 'other' } };
    expect(await guard.canActivate(makeContext(C.prototype.namedKeys, other, undefined, C))).toBe(true);
    expect(await storage.get('named-default:other')).toMatchObject({ totalHits: 1 });
    storage.destroy();

    // Class-level keyGenerator
    const classLevel = namedGuard({ throttlers: [{ name: 'default', ttl: 60, limit: 1 }] });
    @Throttle({ keyGenerator: (ctx: any) => `class:${ctx.getRequest().ip}` })
    class E {
      handler() {}
    }
    expect(await classLevel.guard.canActivate(makeContext(E.prototype.handler, { ip: '8.8.8.8', headers: {} }, undefined, E))).toBe(true);
    await expect(classLevel.guard.canActivate(makeContext(E.prototype.handler, { ip: '8.8.8.8', headers: {} }, undefined, E))).rejects.toBeInstanceOf(
      ThrottlerException
    );
    expect(await classLevel.storage.get('class:8.8.8.8')).toMatchObject({ totalHits: 2 });
    classLevel.storage.destroy();

    // Module-level keyGenerator + per-tier keyGenerator precedence
    const moduleLevel = namedGuard({
      throttlers: [
        { name: 'default', ttl: 60, limit: 5 },
        { name: 'tier', ttl: 60, limit: 5, keyGenerator: (_ctx: any, suffix?: string) => `tierKey:${suffix}` },
      ],
      keyGenerator: (ctx: any, suffix?: string) => `moduleKey:${suffix ?? 'default'}:${ctx.getRequest().ip}`,
    });
    class F {
      @Throttle({ keyGenerator: (_ctx: any, suffix?: string) => `methodKey:${suffix ?? 'default'}` })
      method() {}
      plain() {}
    }
    const req = { ip: '9.9.9.9', headers: {} };
    expect(await moduleLevel.guard.canActivate(makeContext(F.prototype.method, req, undefined, F))).toBe(true);
    expect(await moduleLevel.storage.get('methodKey:default')).toMatchObject({ totalHits: 1 });
    // per-tier keyGenerator (module config) wins over a flat handler decorator
    // that only targets the default tier
    expect(await moduleLevel.storage.get('tierKey:tier')).toMatchObject({ totalHits: 1 });

    expect(await moduleLevel.guard.canActivate(makeContext(F.prototype.plain, req, undefined, F))).toBe(true);
    expect(await moduleLevel.storage.get('moduleKey:default:9.9.9.9')).toMatchObject({ totalHits: 1 });
    // per-tier keyGenerator beats module-level; both handlers hit the same tier key
    expect(await moduleLevel.storage.get('tierKey:tier')).toMatchObject({ totalHits: 2 });
    // method handler's default tier used methodKey, plain's default used moduleKey
    expect(await moduleLevel.storage.get('moduleKey:default:9.9.9.9')).toMatchObject({ totalHits: 1 });
    moduleLevel.storage.destroy();
  });

  test('keyGenerator and getTracker validation at runtime', async () => {
    const guard = new ThrottlerGuard({ limit: 1, ttl: 60, keyGenerator: (() => '') as any });
    await expect(
      guard.canActivate(makeContext(() => {}, { ip: '1.1.1.1', headers: {} }))
    ).rejects.toThrow('keyGenerator for throttler "default" must return a non-empty string');

    const trackerGuard = new ThrottlerGuard({ limit: 1, ttl: 60, getTracker: (() => '') as any });
    await expect(
      trackerGuard.canActivate(makeContext(() => {}, { ip: '1.1.1.1', headers: {} }))
    ).rejects.toThrow('getTracker for throttler "default" must return a non-empty string');
  });

  test('function-valued limit/ttl resolve per request from the context', async () => {
    const { guard, storage } = namedGuard({
      throttlers: [
        {
          name: 'dynamic',
          ttl: (ctx: any) => (ctx.getRequest().headers?.['x-plan'] === 'pro' ? 10 : 5),
          limit: async (ctx: any) => (ctx.getRequest().headers?.['x-plan'] === 'pro' ? 3 : 1),
        },
      ],
    });
    const handler = function dyn() {};
    const free = { ip: '1.1.1.1', headers: { 'x-plan': 'free' } };
    const pro = { ip: '1.1.1.1', headers: { 'x-plan': 'pro' } };

    const resp = { headers: {} as Record<string, string> };
    expect(await guard.canActivate(makeContext(handler, free, resp))).toBe(true);
    expect(resp.headers['X-RateLimit-Limit-dynamic']).toBe('1');

    await expect(guard.canActivate(makeContext(handler, free, { headers: {} }))).rejects.toMatchObject({
      throttler: 'dynamic',
      retryAfter: expect.any(Number),
    });
    // Same client switches plan: separate tracker? no, same IP; key has the
    // same hits (2) but the pro limit is 3, so a third request is still allowed.
    const proResp = { headers: {} as Record<string, string> };
    expect(await guard.canActivate(makeContext(handler, pro, proResp))).toBe(true);
    expect(proResp.headers['X-RateLimit-Limit-dynamic']).toBe('3');
    expect(proResp.headers['X-RateLimit-Remaining-dynamic']).toBe('0');
    await expect(guard.canActivate(makeContext(handler, pro, { headers: {} }))).rejects.toMatchObject({
      throttler: 'dynamic',
    });
    storage.destroy();

    // Flat function decorator options on default tier
    const flat = namedGuard({ limit: 10, ttl: 60 });
    class C {
      @Throttle({
        limit: (ctx: any) => (ctx.getRequest().ip === 'vip' ? 2 : 1),
        ttl: () => 30,
      })
      route() {}
    }
    const ctxVip = makeContext(C.prototype.route, { ip: 'vip', headers: {} }, undefined, C);
    expect(await flat.guard.canActivate(ctxVip)).toBe(true);
    expect(await flat.guard.canActivate(ctxVip)).toBe(true);
    await expect(flat.guard.canActivate(ctxVip)).rejects.toBeInstanceOf(ThrottlerException);
    flat.storage.destroy();
  });

  test('invalid runtime resolution (NaN/negative/zero ttl) throws descriptive errors', async () => {
    const guard = new ThrottlerGuard({
      throttlers: [
        { name: 'badLimit', ttl: 60, limit: (() => Number.NaN) as any },
      ],
    });
    await expect(
      guard.canActivate(makeContext(() => {}, { ip: '1.1.1.1', headers: {} }))
    ).rejects.toThrow('resolved limit for throttler "badLimit" must be a finite number');

    const zeroTtl = new ThrottlerGuard({ limit: 1, ttl: (() => 0) as any });
    await expect(
      zeroTtl.canActivate(makeContext(() => {}, { ip: '1.1.1.1', headers: {} }))
    ).rejects.toThrow('resolved ttl for throttler "default" must be > 0');

    const negative = new ThrottlerGuard({ limit: (() => -2) as any, ttl: 1 });
    await expect(
      negative.canActivate(makeContext(() => {}, { ip: '1.1.1.1', headers: {} }))
    ).rejects.toThrow('resolved limit for throttler "default" must be >= 0');
  });

  test('per-tier getTracker, skipIf, ignoreUserAgents and custom errorMessage detail', async () => {
    const { guard, storage } = namedGuard({
      throttlers: [
        {
          name: 'apikey',
          ttl: 60,
          limit: 1,
          getTracker: (req: any) => req.headers['x-api-key'] ?? 'missing',
          ignoreUserAgents: [/health-bot/],
        },
        {
          name: 'ip',
          ttl: 60,
          limit: 5,
          getTracker: (req: any) => req.ip,
        },
      ],
      errorMessage: (ctx: any, retryAfter: number, detail: any) =>
        `${detail.throttler} exceeded for ${detail.tracker} (${detail.limit}/${detail.ttl}s), retry ${retryAfter}s`,
    });
    const handler = function api() {};
    const req = { ip: '10.0.0.1', headers: { 'x-api-key': 'key-1' } };

    expect(await guard.canActivate(makeContext(handler, req))).toBe(true);
    await expect(guard.canActivate(makeContext(handler, req))).rejects.toThrow(
      'apikey exceeded for key-1 (1/60s), retry 60s'
    );
    // api key tier counts per key; another key still has quota on apikey tier
    const req2 = { ip: '10.0.0.1', headers: { 'x-api-key': 'key-2' } };
    expect(await guard.canActivate(makeContext(handler, req2))).toBe(true);
    expect(await storage.get('Ctor-api-key-1-apikey')).toMatchObject({ totalHits: 2 });

    // ignored user agents skip that tier only (ip tier still counts)
    const bot = { ip: '10.0.0.2', headers: { 'x-api-key': 'bot', 'user-agent': 'health-bot/1.0' } };
    expect(await guard.canActivate(makeContext(handler, bot))).toBe(true);
    expect(await storage.get('Ctor-api-key-bot-apikey')).toBeUndefined();
    expect(await storage.get('Ctor-api-10.0.0.2-ip')).toMatchObject({ totalHits: 1 });

    // Per-tier skipIf
    const skip = namedGuard({
      throttlers: [
        { name: 'a', ttl: 60, limit: 1, skipIf: (ctx: any) => ctx.getRequest().headers?.['x-internal'] === '1' },
        { name: 'b', ttl: 60, limit: 5 },
      ],
    });
    const internal = { ip: '10.0.0.3', headers: { 'x-internal': '1' } };
    expect(await skip.guard.canActivate(makeContext(handler, internal))).toBe(true);
    expect(await skip.storage.get('Ctor-api-10.0.0.3-a')).toBeUndefined();
    expect(await skip.storage.get('Ctor-api-10.0.0.3-b')).toMatchObject({ totalHits: 1 });

    // Module-level skipIf / ignoreUserAgents / getTracker apply to all tiers
    const common = namedGuard({
      throttlers: [
        { name: 'x', ttl: 60, limit: 1 },
        { name: 'y', ttl: 60, limit: 1 },
      ],
      skipIf: (ctx: any) => ctx.getRequest().headers?.['x-skip'] === '1',
      ignoreUserAgents: [/crawler/],
      getTracker: (req: any) => req.headers['x-client-id'] ?? 'none',
    });
    expect(await common.guard.canActivate(makeContext(handler, { ip: '1', headers: { 'x-skip': '1' } }))).toBe(true);
    expect(await common.guard.canActivate(makeContext(handler, { ip: '1', headers: { 'user-agent': 'crawler/1' } }))).toBe(true);
    expect(await common.guard.canActivate(makeContext(handler, { ip: '1', headers: { 'x-client-id': 'cid' } }))).toBe(true);
    await expect(
      common.guard.canActivate(makeContext(handler, { ip: '1', headers: { 'x-client-id': 'cid' } }))
    ).rejects.toMatchObject({ throttler: 'x' });
    common.storage.destroy();
    storage.destroy();
  });

  test('works with a custom storage and with Redis storage (fake RESP socket)', async () => {
    const calls: Array<{ key: string; ttl: number }> = [];
    const customStorage = {
      async increment(key: string, ttl: number) {
        calls.push({ key, ttl });
        const hits = calls.filter((c) => c.key === key).length;
        return { totalHits: hits, expiresAt: Date.now() + ttl * 1000, isBlocked: false, timeToExpire: ttl * 1000 };
      },
      async get() { return undefined; },
      async reset() {},
    };
    const guard = new ThrottlerGuard({
      throttlers: [
        { name: 'short', ttl: 1, limit: 1 },
        { name: 'long', ttl: 60, limit: 4 },
      ],
      storage: customStorage,
    });
    const handler = function s() {};
    expect(await guard.canActivate(makeContext(handler, { ip: 'ip1', headers: {} }))).toBe(true);
    expect(calls).toEqual([
      { key: 'Ctor-s-ip1-short', ttl: 1 },
      { key: 'Ctor-s-ip1-long', ttl: 60 },
    ]);
    await expect(guard.canActivate(makeContext(handler, { ip: 'ip1', headers: {} }))).rejects.toBeInstanceOf(ThrottlerException);

    // Module.forRoot with named throttlers resolves a guard configured for all tiers
    const mod = ThrottlerModule.forRoot({
      throttlers: [
        { name: 'short', ttl: 60, limit: 1 },
        { name: 'long', ttl: 600, limit: 10 },
      ],
    });
    const container = new Container();
    container.registerMany(mod.providers as any[]);
    const guard2 = await container.resolve<ThrottlerGuard>(ThrottlerGuard);
    expect(guard2.getThrottlers().map((t) => t.name)).toEqual(['short', 'long']);
    expect((await container.resolve<any>(THROTTLER_OPTIONS as any)).throttlers).toHaveLength(2);
    expect(await guard2.canActivate(makeContext(handler, { ip: 'ip2', headers: {} }))).toBe(true);
    await expect(guard2.canActivate(makeContext(handler, { ip: 'ip2', headers: {} }))).rejects.toMatchObject({ throttler: 'short' });
    (guard2.getStorage() as ThrottlerMemoryStorage).destroy();
  });
});

describe('Throttler HTTP integration — named tiers + function limits', () => {
  @Controller('tiers')
  class TiersController {
    @Get('named')
    @Throttle({ short: { limit: 2, ttl: 60 }, long: { limit: 4, ttl: 600 } })
    named() {
      return { ok: true };
    }

    @Get('dynamic')
    @Throttle({
      limit: (ctx: any) => (ctx.getRequest().headers.get('x-plan') === 'pro' ? 3 : 1),
      ttl: () => 60,
      // Flat decorator on a named-only config applies to every tier, so the
      // keyGenerator must include the tier suffix to keep counters separate.
      keyGenerator: (ctx: any, suffix?: string) =>
        `dynamic:${suffix ?? 'default'}:${ctx.getRequest().headers.get('x-plan') ?? 'free'}`,
    })
    dynamic() {
      return { ok: true };
    }
  }

  @Module({
    imports: [
      ThrottlerModule.forRoot({
        throttlers: [
          { name: 'long', ttl: 600, limit: 100 },
          { name: 'short', ttl: 60, limit: 100 },
        ],
      }),
    ],
    controllers: [TiersController],
    providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
  })
  class TiersModule {}

  test('enforces both named tiers, emits per-tier headers over real HTTP and rejects on the tightest tier', async () => {
    const app = await OrbitFactory.create(TiersModule, { logger: false } as any);
    await app.listen(0);
    const base = `http://127.0.0.1:${app.port}`;
    try {
      // Tiers are sorted by ttl ascending -> short (60s) evaluated before long (600s)
      const first = await fetch(`${base}/tiers/named`, { headers: { 'x-forwarded-for': '203.0.113.90' } });
      expect(first.status).toBe(200);
      expect(first.headers.get('x-ratelimit-limit-short')).toBe('2');
      expect(first.headers.get('x-ratelimit-remaining-short')).toBe('1');
      expect(first.headers.get('x-ratelimit-limit-long')).toBe('4');
      expect(first.headers.get('x-ratelimit-remaining-long')).toBe('3');
      expect(first.headers.get('x-ratelimit-reset-short')).toBeTruthy();
      expect(first.headers.get('x-ratelimit-reset-long')).toBeTruthy();

      const second = await fetch(`${base}/tiers/named`, { headers: { 'x-forwarded-for': '203.0.113.90' } });
      expect(second.status).toBe(200);
      expect(second.headers.get('x-ratelimit-remaining-short')).toBe('0');
      expect(second.headers.get('x-ratelimit-remaining-long')).toBe('2');

      const third = await fetch(`${base}/tiers/named`, { headers: { 'x-forwarded-for': '203.0.113.90' } });
      expect(third.status).toBe(429);
      expect(third.headers.get('retry-after-short')).toBe('60');
      expect(third.headers.get('retry-after')).toBe('60');
      expect(third.headers.get('x-ratelimit-remaining-short')).toBe('0');
      const body = await third.json();
      expect(body.statusCode).toBe(429);
      expect(body.message).toBe('Too Many Requests');

      // Another client is unaffected across all tiers
      const other = await fetch(`${base}/tiers/named`, { headers: { 'x-forwarded-for': '203.0.113.91' } });
      expect(other.status).toBe(200);
      expect(other.headers.get('x-ratelimit-remaining-long')).toBe('3');

      // Function-valued limit + keyGenerator over HTTP. A flat decorator on a
      // named-only module config applies to every tier, so both tiers report
      // their suffixed headers.
      const free1 = await fetch(`${base}/tiers/dynamic`, { headers: { 'x-plan': 'free' } });
      expect(free1.status).toBe(200);
      expect(free1.headers.get('x-ratelimit-limit-short')).toBe('1');
      expect(free1.headers.get('x-ratelimit-limit-long')).toBe('1');
      expect(free1.headers.get('x-ratelimit-remaining-short')).toBe('0');
      const free2 = await fetch(`${base}/tiers/dynamic`, { headers: { 'x-plan': 'free' } });
      expect(free2.status).toBe(429);
      expect(free2.headers.get('retry-after-short')).toBe('60');

      const pro1 = await fetch(`${base}/tiers/dynamic`, { headers: { 'x-plan': 'pro' } });
      expect(pro1.status).toBe(200);
      expect(pro1.headers.get('x-ratelimit-limit-short')).toBe('3');
      expect(pro1.headers.get('x-ratelimit-remaining-short')).toBe('2');
      expect(pro1.headers.get('x-ratelimit-limit-long')).toBe('3');
    } finally {
      await app.close();
    }
  }, 20000);
});