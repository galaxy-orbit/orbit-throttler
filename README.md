# @galaxy-stack/orbit-throttler

[![npm version](https://img.shields.io/npm/v/@galaxy-stack/orbit-throttler.svg)](https://www.npmjs.com/package/@galaxy-stack/orbit-throttler)
[![docs](https://img.shields.io/badge/docs-galaxy--orbit--framework.vercel.app-blue)](https://galaxy-orbit-framework.vercel.app)

Part of the [Orbit framework](https://github.com/galaxy-orbit/packages) — a NestJS-style backend framework for [Bun](https://bun.sh).

## Installation

```bash
bun add @galaxy-stack/orbit-throttler
```
## Mô tả
Module rate limiting cho Orbit để bảo vệ API khỏi abuse.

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
}
```

### 2. Skip Throttle
```typescript
@SkipThrottle()  // Skip throttling for this route
@Get('health')
healthCheck() {
  return { status: 'ok' };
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

### Multiple Limits (NOT implemented)
> `throttlers: [...]` is not supported. Use one `{ limit, ttl }` per module and
> override per handler/controller with `@Throttle(limit, ttl)`.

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
also works.

### Redis Storage
```typescript
ThrottlerModule.forRoot({
  storage: new ThrottlerRedisStorage({
    url: 'redis://[:password@]host:port/db', // or host/port/password/db
    keyPrefix: 'throttler:',                   // default
    commandTimeoutMs: 5000,
  }),
  ttl: 60,
  limit: 100,
})
```
Storage interface: `increment(key, ttl)`, `get(key)`, `reset(key)`. Memory storage
also exposes `cleanup()` and `destroy()`.

## Throttle Options

```typescript
interface ThrottleOptions {
  limit: number;  // Max requests
  ttl: number;    // Time window (seconds)
}
```
Decorators accept both `@Throttle(limit, ttl)` and `@Throttle({ limit, ttl })`.
Handler options override class options, which override module defaults.

## Custom Tracker / Key

`keyGenerator` on `@Throttle` is not implemented. Configure `getTracker` (and
optionally `skipIf` / `ignoreUserAgents`) on the module instead, or subclass
`ThrottlerGuard` and override `generateKey(context, tracker)`:

```typescript
ThrottlerModule.forRoot({
  ttl: 60,
  limit: 100,
  getTracker: (request) => request.headers?.get?.('x-api-key') || request.ip || 'unknown',
})
```
Default tracker: `req.ip` → first IP of `x-forwarded-for` → `x-real-ip` → `'unknown'`.
Works with Nest-style request objects and Orbit Web `Request` (`Headers.get`).

## Response Headers

Set on `context.getResponse()` (OrbitResponse via `header()`/`setHeader()`, or a
plain `response.headers` bag for Nest-style mocks) and merged into the real HTTP
response (200 and 429):

```
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 95
X-RateLimit-Reset: 1640000000   # unix seconds
Retry-After: 45                 # only on 429
```

## Error Response (429)

`ThrottlerException` extends `HttpException` (status 429, `retryAfter` seconds).
HTTP body from the Orbit pipeline:

```json
{
  "statusCode": 429,
  "message": "Too Many Requests"
}
```
`errorMessage` accepts a string or `(context, retryAfter) => string`.
`exception.toJSON()` returns `{ statusCode: 429, message, error: 'Too Many Requests', retryAfter }`.

## Per-User Limits (NOT implemented)

```typescript
// NOT supported: limit as a function
@Throttle({
  limit: (context) => { /* ... */ },
  ttl: 60,
})
```
Subclass `ThrottlerGuard` and override `generateKey` or implement a custom
`ThrottlerStorage` if you need dynamic per-user limits.
