# @galaxy-stack/orbit-throttler

[![npm version](https://img.shields.io/npm/v/@galaxy-stack/orbit-throttler.svg)](https://www.npmjs.com/package/@galaxy-stack/orbit-throttler)
[![docs](https://img.shields.io/badge/docs-galaxy--orbit--framework.vercel.app-blue)](https://galaxy-orbit-framework.vercel.app)

Part of the [Orbit framework](https://github.com/galaxy-orbit/packages) — a NestJS-style backend framework for [Bun](https://bun.sh).

## Installation

```bash
bun add @galaxy-stack/orbit-throttler
```

# @galaxy-stack/orbit-throttler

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

### Multiple Limits
```typescript
ThrottlerModule.forRoot({
  throttlers: [
    { name: 'short', ttl: 1, limit: 3 },     // 3 req/sec
    { name: 'medium', ttl: 60, limit: 100 }, // 100 req/min
    { name: 'long', ttl: 3600, limit: 1000 }, // 1000 req/hour
  ],
})
```

### Redis Storage
```typescript
ThrottlerModule.forRoot({
  storage: new RedisThrottlerStorage({
    url: 'redis://localhost:6379',
  }),
  ttl: 60,
  limit: 100,
})
```

## Throttle Options

```typescript
interface ThrottleOptions {
  limit: number;  // Max requests
  ttl: number;    // Time window (seconds)
  key?: string;   // Custom key generator
}
```

## Custom Key Generator

```typescript
@Throttle({
  limit: 10,
  ttl: 60,
  keyGenerator: (context) => {
    const request = context.switchToHttp().getRequest();
    return request.user?.id || request.ip;
  },
})
```

## Response Headers

```
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 95
X-RateLimit-Reset: 1640000000
```

## Error Response (429)

```json
{
  "statusCode": 429,
  "message": "Too Many Requests",
  "retryAfter": 45
}
```

## Per-User Limits

```typescript
@Throttle({
  limit: (context) => {
    const user = context.switchToHttp().getRequest().user;
    return user?.isPremium ? 1000 : 100;
  },
  ttl: 60,
})
```
