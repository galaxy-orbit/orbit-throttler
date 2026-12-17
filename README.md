# @galaxy-stack/orbit-throttler

[![npm version](https://img.shields.io/npm/v/@galaxy-stack/orbit-throttler.svg)](https://www.npmjs.com/package/@galaxy-stack/orbit-throttler)
[![docs](https://img.shields.io/badge/docs-galaxy--orbit--framework.vercel.app-blue)](https://galaxy-orbit-framework.vercel.app)

Part of the [Orbit framework](https://github.com/galaxy-orbit/packages) — a NestJS-style backend framework for [Bun](https://bun.sh).

## Installation

```bash
bun add @galaxy-stack/orbit-throttler
```
## Mô tả
Module rate limiting cho Orbit để bảo vệ API khỏi abuse: fixed-window counter, nhiều tier theo tên, key/tracker tuỳ biến và storage memory hoặc Redis.

## Tính năng chính

### 1. Throttle Decorator
```typescript
import { Throttle, UseGuards, ThrottlerGuard } from '@galaxy-stack/orbit-throttler';

@Controller('api')
@UseGuards(ThrottlerGuard)
class ApiController {
  @Get('data')
  @Throttle({ limit: 10, ttl: 60 })  // 10 requests per 60 seconds
  getData() {
    return { data: 'value' };
  }

  @Get('short')
  @Throttle(5, 10)                  // numeric form: limit 5 / ttl 10s
  short() {
    return { ok: true };
  }
}
```

### 2. Skip Throttle
```typescript
@SkipThrottle()  // Skip throttling for this route (all tiers)
@Get('health')
healthCheck() {
  return { status: 'ok' };
}

@SkipThrottle({ short: true })  // Skip only the named "short" tier
@Get('cached')
cached() {
  return { ok: true };
}
```

## Cấu hình Module

### Basic
```typescript
import { ThrottlerModule } from '@galaxy-stack/orbit-throttler';

@Module({
  imports: [
    ThrottlerModule.forRoot({
      ttl: 60,     // Time window in seconds
      limit: 100,  // Max requests per window
    }),
  ],
})
class AppModule {}
```

### Multiple / Named Limits
```typescript
ThrottlerModule.forRoot({
  throttlers: [
    { name: 'short', ttl: 1, limit: 3 },      // 3 req / 1s
    { name: 'medium', ttl: 60, limit: 100 },  // 100 req / 60s
    { name: 'long', ttl: 3600, limit: 1000 }, // 1000 req / hour
  ],
})
```
Every tier is enforced; a request is rejected with 429 as soon as any tier is
exceeded. Tiers are sorted by `ttl` ascending (function-valued `ttl` last) and
evaluated in that order (the tightest window first, so a 429 reports the tier
that tripped first). Entries require both `limit` and `ttl`; `name` defaults to
`"default"`. `throttlers` cannot be combined with top-level `limit`/`ttl`, and
duplicate names are rejected. Names may only contain letters, digits, `_` and
`-` (they are used in storage keys and response headers).

Per-tier overrides use the named map form of `@Throttle`:
```typescript
@Throttle({
  short: { limit: 3, ttl: 1 },  // 3 requests per 1 second
  long: { limit: 10, ttl: 60 },  // 10 requests per 60 seconds (ttl is always seconds)
})
findAll() {}
```
`@Throttle({ limit, ttl })` (flat form) overrides the `default` tier. When the
module configures **only** named tiers (no `default`), a flat decorator applies
to every configured tier — including its `keyGenerator`, which receives the
tier `suffix` as its second argument; include that suffix in the key (e.g.
`tier:${suffix}:${tenant}`) so the tiers keep separate counters, otherwise all
tiers share one key and the limit is effectively multiplied. Class-level decorators are merged per tier with
method-level decorators (method wins). Named entries whose tier is not
configured in `throttlers` are ignored. `@SkipThrottle({ tierName: true })` skips
individual tiers; `@SkipThrottle()` / `@SkipThrottle(false)` target all tiers.

### Function-valued limit / ttl
`limit` and `ttl` may be numbers or functions resolved per request from the
execution context (module options, named tiers and `@Throttle`):
```typescript
@Throttle({
  limit: (ctx) => (ctx.getRequest().headers['x-plan'] === 'pro' ? 1000 : 50),
  ttl: async () => 60,
})
search() {}
```
The resolved value is validated at request time: `limit` must be a finite
number `>= 0` (`0` blocks every request), `ttl` must be a finite number `> 0`
(seconds). Invalid values throw a descriptive error instead of producing NaN
expiries.

### Module-level common options
```typescript
ThrottlerModule.forRoot({
  throttlers: [{ name: 'short', ttl: 1, limit: 3 }],
  skipIf: (context) => context.getRequest().headers['x-internal'] === '1',
  ignoreUserAgents: [/healthcheck-bot/],
  getTracker: (request) => request.headers?.get?.('x-api-key') || request.ip || 'unknown',
  keyGenerator: (context, suffix) => `tier:${suffix ?? 'default'}:${context.getRequest().ip}`,
  errorMessage: (context, retryAfter, detail) =>
    `${detail.throttler} limit exceeded; retry after ${retryAfter}s`,
})
```
Precedence per tier: decorator option > named tier option > module option >
built-in default. `skipIf` / `getTracker` / `keyGenerator` may be synchronous
or async; `getTracker` and `keyGenerator` must return a non-empty string.

### Global guard (DI)
```typescript
@Module({
  imports: [ThrottlerModule.forRoot({ limit: 100, ttl: 60 })],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
})
class AppModule {}
```
`ThrottlerGuard` is `@Injectable()` and injects `THROTTLER_OPTIONS` (optional;
bare `new ThrottlerGuard()` defaults to 100 req / 60 s). `useExisting: ThrottlerGuard`
also works. Invalid module options fail fast in `ThrottlerModule.forRoot`.

### Redis Storage
```typescript
ThrottlerModule.forRoot({
  storage: new ThrottlerRedisStorage({
    url: 'redis://[:password@]host:port/db', // or host/port/password/db
    keyPrefix: 'throttler:',                   // default
    commandTimeoutMs: 5000,
  }),
  throttlers: [
    { name: 'short', ttl: 1, limit: 3 },
    { name: 'long', ttl: 60, limit: 100 },
  ],
})
```
Storage interface: `increment(key, ttl)`, `get(key)`, `reset(key)` (plus `ping()`
on `ThrottlerRedisStorage`). Memory storage also exposes `cleanup()` and
`destroy()`. Redis storage connects lazily on the first command (or call
`connect()` explicitly), runs `AUTH`/`SELECT` when configured, self-heals a
counter with no expiry (TTL `-1` re-applies `EXPIRE`), has a per-command timeout
and a reconnect-on-next-command path after the socket closes.

## Throttle Options

```typescript
interface ThrottleOptions {
  limit?: number | ((context) => number | Promise<number>);
  ttl?: number | ((context) => number | Promise<number>); // seconds
  keyGenerator?: (context, suffix?) => string | Promise<string>;
  getTracker?: (request, context?) => string | Promise<string>;
  skipIf?: (context) => boolean | Promise<boolean>;
  ignoreUserAgents?: RegExp[];
}
```
Decorators accept `@Throttle(limit, ttl)`, `@Throttle({ limit, ttl, ... })` and
the named map `@Throttle({ short: { limit, ttl }, long: { ... } })`. Unknown
option keys, invalid numbers, non-function hooks and non-RegExp agents throw
eagerly at decoration time. Handler options override class options, which
override module defaults.

## Custom Key / Tracker

`getTracker` decides the client identity; `keyGenerator` decides the storage
key and overrides the tracker (it receives `(context, suffix)` where `suffix`
is `undefined` for the `default` tier and the tier name otherwise):

```typescript
@Throttle({
  keyGenerator: (context, suffix) =>
    `api:${suffix ?? 'default'}:${context.getRequest().headers['x-tenant'] ?? 'anon'}`,
})
handler() {}
```
Default tracker: `req.ip` → first IP of `x-forwarded-for` → `x-real-ip` → `'unknown'`
(works with Nest-style request objects and Orbit Web `Request`/`Headers.get`).
Default key: `<Class>-<handler>-<tracker>` for `default`, and
`<Class>-<handler>-<tracker>-<tierName>` for named tiers. The `default` key format
is unchanged from earlier releases. `keyGenerator` takes precedence over
`getTracker` (if you only need to change the identity, use `getTracker`; if
you need full control over the storage key, use `keyGenerator`).

Example `getTracker`:
```typescript
ThrottlerModule.forRoot({
  ttl: 60,
  limit: 100,
  getTracker: (request) => request.headers?.get?.('x-api-key') || request.ip || 'unknown',
})
```

## Response Headers

Set on `context.getResponse()` (OrbitResponse via `header()`/`setHeader()`, or a
plain `response.headers` bag for Nest-style mocks) and merged into the real HTTP
response (200 and 429).

Single/default tier (unchanged):
```
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 95
X-RateLimit-Reset: 1640000000   # unix seconds
Retry-After: 45                 # seconds, only on 429
```
Named tiers use per-tier suffixes after the header name:
```
X-RateLimit-Limit-short: 3
X-RateLimit-Remaining-short: 2
X-RateLimit-Reset-short: 1640000001
X-RateLimit-Limit-long: 100
X-RateLimit-Remaining-long: 95
X-RateLimit-Reset-long: 1640000060
Retry-After-short: 1          # only on 429, for the tier that rejected
Retry-After: 1                # standard header, always mirrored on 429
```
A tier's headers are written right after that tier is counted, so on a 429 the
rejecting tier's headers are present while later tiers were not evaluated.
There is no single "tightest remaining" aggregate header — each tier is
addressable by its suffix. (`default` and single-tier configs emit the
unsuffixed headers exactly as before.)

## Error Response (429)

`ThrottlerException` extends `HttpException` (status 429, `retryAfter` seconds,
`throttler` = rejecting tier name). HTTP body from the Orbit pipeline:

```json
{
  "statusCode": 429,
  "message": "Too Many Requests"
}
```
`errorMessage` accepts a string or `(context, retryAfter, detail) => string`
where `detail` is `{ throttler, limit, ttl, key, tracker, totalHits, timeToExpire, retryAfter }`.
`exception.toJSON()` returns `{ statusCode: 429, message, error: 'Too Many Requests', retryAfter }`.

## Live Redis tests

The default test run includes Redis integration tests that skip automatically
when Redis is unreachable:

```bash
# Uses redis://127.0.0.1:6379/15 by default (db 15 is reserved; no FLUSHDB)
bun test packages/throttler/src/storage/redis.storage.test.ts

# Point at another server / database
ORBIT_TEST_REDIS_URL=redis://:pass@127.0.0.1:6379/15 bun test packages/throttler/src/storage/redis.storage.test.ts

# Force-skip the live block without stopping Redis
ORBIT_TEST_REDIS=0 bun test packages/throttler/src/storage/redis.storage.test.ts

# Force-enable when the server requires AUTH (gate PING is anonymous) 
ORBIT_TEST_REDIS=1 ORBIT_TEST_REDIS_URL=redis://:pass@host:6379/15 bun test ...
```
Live tests use a unique per-run key prefix and delete only their own keys.
