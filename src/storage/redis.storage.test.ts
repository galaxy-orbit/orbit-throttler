import { describe, test, expect, afterAll } from 'bun:test';
import 'reflect-metadata';
import { ThrottlerRedisStorage, parseRedisUrl } from './redis.storage';
import { ThrottlerGuard, ThrottlerException } from '../guards/throttler.guard';

/** In-memory fake RESP server wired through a fake socket. */
function attachFakeRedis(storage: ThrottlerRedisStorage) {
  const commands: string[][] = [];
  const replies: string[] = [];
  const fakeSocket = {
    written: [] as string[],
    end() { this.ended = true; },
    ended: false,
  };
  (storage as any).client = {
    write: (raw: string) => {
      fakeSocket.written.push(raw);
      // decode command back to args for assertions
      const args: string[] = [];
      let i = 0;
      const lines = raw.split('\r\n');
      const count = Number.parseInt(lines[0].slice(1), 10);
      let p = 1;
      for (let n = 0; n < count; n++) {
        const len = Number.parseInt(lines[p++].slice(1), 10);
        let value = lines[p++];
        // re-join if value contained CRLF (split broke it) — for tests values never contain CRLF
        args.push(value);
      }
      commands.push(args);
      const reply = replies.shift();
      if (reply !== undefined) {
        // deliver asynchronously, possibly fragmented, like a real socket
        queueMicrotask(() => storage.handleData(reply));
      }
    },
    end: () => { fakeSocket.ended = true; },
  };
  return { commands, replies, fakeSocket };
}

describe('parseRedisUrl', () => {
  test('parses host, port, password and db', () => {
    expect(parseRedisUrl('redis://:secret@redis.local:6380/2')).toEqual({
      host: 'redis.local',
      port: 6380,
      password: 'secret',
      db: 2,
    });
  });

  test('uses defaults and decodes password', () => {
    expect(parseRedisUrl('redis://:p%40ss@localhost')).toEqual({
      host: 'localhost',
      port: 6379,
      password: 'p@ss',
      db: undefined,
    });
  });

  test('returns null for missing/invalid/non-redis URLs', () => {
    expect(parseRedisUrl(undefined)).toBeNull();
    expect(parseRedisUrl('http://localhost:6379')).toBeNull();
    expect(parseRedisUrl('not a url')).toBeNull();
  });
});

describe('ThrottlerRedisStorage', () => {
  test('increment sends INCR, sets EXPIRE on first hit and reads TTL', async () => {
    const storage = new ThrottlerRedisStorage({ keyPrefix: 'rl:' });
    const fake = attachFakeRedis(storage);
    fake.replies.push(':1\r\n', ':1\r\n', ':59\r\n');

    const record = await storage.increment('ip:1', 60);
    expect(fake.commands).toEqual([
      ['INCR', 'rl:ip:1'],
      ['EXPIRE', 'rl:ip:1', '60'],
      ['TTL', 'rl:ip:1'],
    ]);
    expect(record.totalHits).toBe(1);
    expect(record.timeToExpire).toBe(59000);
    expect(record.expiresAt).toBeGreaterThan(Date.now());

    fake.replies.push(':2\r\n', ':30\r\n');
    const second = await storage.increment('ip:1', 60);
    expect(fake.commands.slice(3)).toEqual([
      ['INCR', 'rl:ip:1'],
      ['TTL', 'rl:ip:1'],
    ]);
    expect(second.totalHits).toBe(2);
    expect(second.timeToExpire).toBe(30000);
  });

  test('increment self-heals a key without expiry and falls back to ttl when the key vanishes', async () => {
    // TTL -1: key exists but has no expiry -> send EXPIRE to self-heal
    const storage = new ThrottlerRedisStorage();
    const fake = attachFakeRedis(storage);
    fake.replies.push(':1\r\n', ':1\r\n', ':-1\r\n', ':1\r\n');
    const record = await storage.increment('k', 45);
    expect(fake.commands).toEqual([
      ['INCR', 'throttler:k'],
      ['EXPIRE', 'throttler:k', '45'],
      ['TTL', 'throttler:k'],
      ['EXPIRE', 'throttler:k', '45'],
    ]);
    expect(record.timeToExpire).toBe(45000);

    // TTL -2: key vanished between INCR and TTL -> fall back to the window
    const storage2 = new ThrottlerRedisStorage();
    const fake2 = attachFakeRedis(storage2);
    fake2.replies.push(':1\r\n', ':1\r\n', ':-2\r\n');
    const record2 = await storage2.increment('gone', 30);
    expect(record2.timeToExpire).toBe(30000);
    expect(fake2.commands).toEqual([
      ['INCR', 'throttler:gone'],
      ['EXPIRE', 'throttler:gone', '30'],
      ['TTL', 'throttler:gone'],
    ]);
  });

  test('get returns undefined for missing key and record for present key', async () => {
    const storage = new ThrottlerRedisStorage();
    const fake = attachFakeRedis(storage);
    fake.replies.push('$-1\r\n');
    expect(await storage.get('nope')).toBeUndefined();
    expect(fake.commands[0]).toEqual(['GET', 'throttler:nope']);

    fake.replies.push('$1\r\n4\r\n', ':10\r\n');
    const record = await storage.get('present');
    expect(record).toMatchObject({ totalHits: 4, timeToExpire: 10000 });
  });

  test('reset sends DEL and disconnect ends the socket', async () => {
    const storage = new ThrottlerRedisStorage();
    const fake = attachFakeRedis(storage);
    fake.replies.push(':1\r\n');
    await storage.reset('key');
    expect(fake.commands[0]).toEqual(['DEL', 'throttler:key']);
    await storage.disconnect();
    expect(fake.fakeSocket.ended).toBe(true);
    expect((storage as any).client).toBeNull();
  });

  test('handles fragmented and coalesced RESP replies across concurrent commands', async () => {
    const storage = new ThrottlerRedisStorage();
    const writes: string[] = [];
    let pushed = false;
    (storage as any).client = {
      write(raw: string) {
        writes.push(raw);
        if (!pushed) {
          pushed = true;
          // reply to both commands in a single coalesced, split packet
          queueMicrotask(() => {
            storage.handleData(':1\r\n');
            storage.handleData(':2\r\n');
          });
        }
      },
      end() {},
    };

    const [a, b] = await Promise.all([
      (storage as any).sendCommand('PING'),
      (storage as any).sendCommand('PING'),
    ]);
    expect(a).toBe(1);
    expect(b).toBe(2);
    expect(writes).toHaveLength(2);
  });

  test('rejects pending commands on RESP error, socket error/close and malformed data', async () => {
    const storage = new ThrottlerRedisStorage();
    let fail: (msg: string) => void = () => {};
    (storage as any).client = {
      write() {
        queueMicrotask(() => fail('-ERR nope\r\n'));
      },
      end() {},
    };
    (storage as any).failPending = (storage as any).failPending.bind(storage);
    fail = (msg: string) => storage.handleData(msg);
    await expect((storage as any).sendCommand('PING')).rejects.toThrow('ERR nope');

    // malformed frame fails pending and resets parser
    const pending = (storage as any).sendCommand('PING');
    (storage as any).client.write = () => {};
    storage.handleData('?bad\r\n');
    await expect(pending).rejects.toThrow('Unknown RESP type');

    // new command works after reset
    (storage as any).client.write = () => queueMicrotask(() => storage.handleData('+PONG\r\n'));
    await expect((storage as any).sendCommand('PING')).resolves.toBe('PONG');
  });

  test('lazy-connects on first command; connection failures propagate and are not cached', async () => {
    const originalConnect = (Bun as any).connect;
    let attempts = 0;
    (Bun as any).connect = async () => {
      attempts++;
      throw new Error('ECONNREFUSED');
    };
    try {
      const storage = new ThrottlerRedisStorage({ host: '127.0.0.1', port: 1 });
      await expect((storage as any).sendCommand('PING')).rejects.toThrow('ECONNREFUSED');
      expect(attempts).toBe(1);
      expect((storage as any).client).toBeNull();
      // a later command retries the connection
      await expect(storage.increment('k', 1)).rejects.toThrow('ECONNREFUSED');
      expect(attempts).toBe(2);
    } finally {
      (Bun as any).connect = originalConnect;
    }
  });

  test('sendCommand throws when the client is cleared without reconnect', async () => {
    const storage = new ThrottlerRedisStorage({ url: 'redis://127.0.0.1:1/0', commandTimeoutMs: 50 });
    (storage as any).ensureConnected = async () => {};
    await expect((storage as any).sendCommand('PING')).rejects.toThrow('Redis not connected');
  });

  test('handles reply with no pending command (unsolicited heartbeat/extra data)', () => {
    const storage = new ThrottlerRedisStorage();
    expect(() => storage.handleData('+PONG\r\n')).not.toThrow();
  });

  test('connect uses url parts, authenticates (AUTH), selects db and parses replies', async () => {
    const storage = new ThrottlerRedisStorage({
      url: 'redis://:pw@10.0.0.5:6380/3',
      keyPrefix: 'p:',
    });
    const originalConnect = (Bun as any).connect;
    const seen: any[] = [];
    (Bun as any).connect = async (opts: any) => {
      seen.push(opts);
      const handlers = opts.socket;
      const socket = {
        written: [] as string[],
        write(raw: string) {
          this.written.push(raw);
          queueMicrotask(() => {
            if (raw.startsWith('*2\r\n$4\r\nAUTH')) handlers.data(this, '+OK\r\n');
            else if (raw.startsWith('*2\r\n$6\r\nSELECT')) handlers.data(this, '+OK\r\n');
            else handlers.data(this, ':1\r\n');
          });
        },
        end() {},
      };
      queueMicrotask(() => handlers.data(socket, '+OK\r\n'));
      return socket;
    };
    try {
      await storage.connect();
      expect(seen[0].hostname).toBe('10.0.0.5');
      expect(seen[0].port).toBe(6380);
      const client = (storage as any).client;
      expect(client.written[0]).toContain('AUTH');
      expect(client.written[0]).toContain('pw');
      expect(client.written[1]).toContain('SELECT');
      expect(client.written[1]).toContain('3');
      // second connect is a no-op
      (Bun as any).connect = async () => { throw new Error('should not reconnect'); };
      await storage.connect();
    } finally {
      (Bun as any).connect = originalConnect;
    }
  });
});

// ---------------------------------------------------------------------------
// Live Redis verification (opt-in when Redis is reachable)
// ---------------------------------------------------------------------------
// Default target: redis://127.0.0.1:6379/15 (db 15 is reserved for these tests).
// Override with ORBIT_TEST_REDIS_URL=redis://[:password@]host:port/db.
// Set ORBIT_TEST_REDIS=0 (or false/off/no) to force-skip.
// The suite skips cleanly when the server is unreachable. All keys use a
// unique per-run prefix; no live test ever calls FLUSHDB/FLUSHALL.
const LIVE_REDIS_URL = process.env.ORBIT_TEST_REDIS_URL || 'redis://127.0.0.1:6379/15';
const liveForcedOff = ['0', 'false', 'off', 'no'].includes(
  String(process.env.ORBIT_TEST_REDIS ?? '').toLowerCase()
);

/** Fast Redis reachability probe: raw TCP PING with a short timeout (Bun.RedisClient can hang ~30s on a closed port). */
async function probeRedisUrl(url: string, timeoutMs = 750): Promise<{ ok: boolean; host: string; port: number }> {
  let host = '127.0.0.1';
  let port = 6379;
  try {
    const parsed = new URL(url);
    host = parsed.hostname || host;
    port = parsed.port ? Number.parseInt(parsed.port, 10) : 6379;
  } catch {
    return { ok: false, host, port };
  }
  const ok = await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean, socket?: any) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket?.end?.(); } catch { /* ignore */ }
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    (timer as any).unref?.();
    Bun.connect({
      hostname: host,
      port,
      socket: {
        open(socket) {
          try { socket.write('*1\r\n$4\r\nPING\r\n'); } catch { finish(false, socket); }
        },
        data(socket, data) {
          if (Buffer.from(data).toString().includes('PONG')) finish(true, socket);
        },
        error() { finish(false); },
        close() { finish(false); },
      },
    }).catch(() => finish(false));
  });
  return { ok, host, port };
}

const throttlerRedisLive = liveForcedOff ? false : (await probeRedisUrl(LIVE_REDIS_URL)).ok;
// A password-protected Redis rejects the anonymous PING used by the gate; allow
// forcing live tests on via ORBIT_TEST_REDIS=1 when credentials come from the URL.
const forceThrottlerLive = ['1', 'true', 'on', 'yes'].includes(String(process.env.ORBIT_TEST_REDIS ?? '').toLowerCase());
const throttlerLiveEnabled = liveForcedOff ? false : (throttlerRedisLive || forceThrottlerLive);

describe.skipIf(!throttlerLiveEnabled)('ThrottlerRedisStorage — live Redis', () => {
  const runId = `${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const PREFIX = `orbit:test:throttler:${runId}:`;

  async function withRaw<T>(fn: (client: any) => Promise<T>): Promise<T> {
    const raw = new Bun.RedisClient(LIVE_REDIS_URL);
    await raw.connect();
    try {
      return await fn(raw);
    } finally {
      raw.close();
    }
  }

  function makeStorage(extra: Record<string, any> = {}): ThrottlerRedisStorage {
    return new ThrottlerRedisStorage({
      url: LIVE_REDIS_URL,
      keyPrefix: PREFIX,
      commandTimeoutMs: 2000,
      ...extra,
    });
  }

  test('lazy connect, PING, SELECT db 15 and keyPrefix isolation', async () => {
    const storage = makeStorage({ keyPrefix: PREFIX + 'basic:' });
    expect((storage as any).client).toBeNull();
    expect(await storage.ping()).toBe('PONG');
    expect((storage as any).client).not.toBeNull();

    const record = await storage.increment('ip:1', 10);
    expect(record.totalHits).toBe(1);
    expect(record.expiresAt).toBeGreaterThan(Date.now());
    expect(record.timeToExpire).toBeGreaterThan(0);
    expect(record.timeToExpire).toBeLessThanOrEqual(10000);

    const keys: string[] = await withRaw((raw) => raw.send('KEYS', [PREFIX + 'basic:*']));
    expect(keys).toEqual([PREFIX + 'basic:ip:1']);
    const ttl: number = await withRaw((raw) => raw.send('TTL', [PREFIX + 'basic:ip:1']));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(10);

    await storage.disconnect();
  });

  test('increment counts within a fixed window and resets after expiry', async () => {
    const storage = makeStorage({ keyPrefix: PREFIX + 'window:' });
    const first = await storage.increment('client-a', 2);
    const second = await storage.increment('client-a', 2);
    const third = await storage.increment('client-a', 2);
    expect([first.totalHits, second.totalHits, third.totalHits]).toEqual([1, 2, 3]);
    // Different key counts independently
    expect((await storage.increment('client-b', 2)).totalHits).toBe(1);

    await Bun.sleep(2200);
    // Window expired: counter restarts at 1
    const afterExpiry = await storage.increment('client-a', 2);
    expect(afterExpiry.totalHits).toBe(1);
    expect(await storage.get('client-a')).toMatchObject({ totalHits: 1 });
    await storage.reset('client-a');
    expect(await storage.get('client-a')).toBeUndefined();
    await storage.reset('client-b');
    await storage.disconnect();
  });

  test('get returns record with remaining ttl and undefined after reset/expiry', async () => {
    const storage = makeStorage({ keyPrefix: PREFIX + 'get:' });
    expect(await storage.get('missing')).toBeUndefined();
    await storage.increment('k', 3);
    await storage.increment('k', 3);
    const record = await storage.get('k');
    expect(record?.totalHits).toBe(2);
    expect(record?.timeToExpire).toBeGreaterThan(0);
    expect(record?.timeToExpire).toBeLessThanOrEqual(3000);
    expect(record?.expiresAt).toBeGreaterThan(Date.now());
    expect(record?.isBlocked).toBe(false);

    await storage.reset('k');
    expect(await storage.get('k')).toBeUndefined();
    await storage.disconnect();
  });

  test('concurrent increments never lose counts (INCR atomicity)', async () => {
    const storage = makeStorage({ keyPrefix: PREFIX + 'concurrent:' });
    const batch = 30;
    const records = await Promise.all(
      Array.from({ length: batch }, () => storage.increment('shared', 30))
    );
    const hits = records.map((r) => r.totalHits).sort((a, b) => a - b);
    expect(hits).toEqual(Array.from({ length: batch }, (_, i) => i + 1));
    expect(await storage.get('shared')).toMatchObject({ totalHits: batch });
    // Only the first hit sets the expiry (no repeated EXPIRE extending the window)
    const ttl: number = await withRaw((raw) => raw.send('TTL', [PREFIX + 'concurrent:shared']));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(30);
    await storage.reset('shared');
    await storage.disconnect();
  });

  test('self-heals a counter that exists without an expiry (TTL -1)', async () => {
    const storage = makeStorage({ keyPrefix: PREFIX + 'heal:' });
    await withRaw((raw) => raw.send('SET', [PREFIX + 'heal:orphan', '7']));
    const before: number = await withRaw((raw) => raw.send('TTL', [PREFIX + 'heal:orphan']));
    expect(before).toBe(-1);

    const record = await storage.increment('orphan', 5);
    expect(record.totalHits).toBe(8);
    expect(record.timeToExpire).toBeGreaterThan(0);
    expect(record.timeToExpire).toBeLessThanOrEqual(5000);
    const after: number = await withRaw((raw) => raw.send('TTL', [PREFIX + 'heal:orphan']));
    expect(after).toBeGreaterThan(0);

    await storage.reset('orphan');
    await storage.disconnect();
  });

  test('guard integration: enforces named limits over Redis across guard instances', async () => {
    const storageA = makeStorage({ keyPrefix: PREFIX + 'guard:' });
    const storageB = makeStorage({ keyPrefix: PREFIX + 'guard:' });
    const config = {
      throttlers: [
        { name: 'short', ttl: 1, limit: 2 },
        { name: 'long', ttl: 30, limit: 5 },
      ],
    };
    const guardA = new ThrottlerGuard({ ...config, storage: storageA });
    const guardB = new ThrottlerGuard({ ...config, storage: storageB });
    const handler = function endpoint() {};
    const request = { ip: '203.0.113.77', headers: {} };
    const makeCtx = (resp: any) => ({
      getHandler: () => handler,
      getClass: () => function C() {},
      getRequest: () => request,
      getResponse: () => resp,
    });

    // Request 1 through guard A, request 2 through guard B — shared Redis counters.
    const r1 = { headers: {} as Record<string, string> };
    expect(await guardA.canActivate(makeCtx(r1))).toBe(true);
    expect(r1.headers['X-RateLimit-Limit-short']).toBe('2');
    const r2 = { headers: {} as Record<string, string> };
    expect(await guardB.canActivate(makeCtx(r2))).toBe(true);
    expect(r2.headers['X-RateLimit-Remaining-short']).toBe('0');

    // Request 3 (guard A) is rejected by the short tier; Retry-After present.
    const r3 = { headers: {} as Record<string, string> };
    await expect(guardA.canActivate(makeCtx(r3))).rejects.toBeInstanceOf(ThrottlerException);
    expect(r3.headers['Retry-After-short']).toBe('1');
    expect(r3.headers['Retry-After']).toBe('1');
    const blocked = await storageB.get('C-endpoint-203.0.113.77-short');
    expect(blocked?.totalHits).toBe(3);

    // Another client is unaffected
    const otherReq = { ip: '203.0.113.78', headers: {} };
    expect(
      await guardA.canActivate({
        getHandler: () => handler,
        getClass: () => function C() {},
        getRequest: () => otherReq,
        getResponse: () => ({ headers: {} }),
      })
    ).toBe(true);

    // Window expiry frees the short tier while the long tier keeps counting.
    // The blocked 3rd request stopped at the short tier, so long only counted 2
    // hits before this request and is now at 3.
    await Bun.sleep(1200);
    const r4 = { headers: {} as Record<string, string> };
    expect(await guardA.canActivate(makeCtx(r4))).toBe(true);
    expect(r4.headers['X-RateLimit-Remaining-short']).toBe('1');
    expect((await storageA.get('C-endpoint-203.0.113.77-long'))?.totalHits).toBe(3);

    // reset() clears the Redis key for the default guard helper too
    await guardA.reset('C-endpoint-203.0.113.77-short');
    expect(await storageB.get('C-endpoint-203.0.113.77-short')).toBeUndefined();
    await guardA.reset('C-endpoint-203.0.113.77-long');
    await guardA.reset('C-endpoint-203.0.113.78-short');
    await guardA.reset('C-endpoint-203.0.113.78-long');

    await storageA.disconnect();
    await storageB.disconnect();
  });

  test('reset() only removes the prefixed key and leaves other prefixes/db keys intact', async () => {
    const storage = makeStorage({ keyPrefix: PREFIX + 'reset:' });
    await storage.increment('a', 30);
    await storage.increment('b', 30);
    await withRaw((raw) => raw.send('SET', [PREFIX + 'reset:untouched', 'x']));
    await storage.reset('a');
    expect(await storage.get('a')).toBeUndefined();
    expect(await storage.get('b')).toMatchObject({ totalHits: 1 });
    expect(await withRaw<string>((raw) => raw.send('GET', [PREFIX + 'reset:untouched']))).toBe('x');
    await storage.reset('b');
    await withRaw((raw) => raw.send('DEL', [PREFIX + 'reset:untouched']));
    await storage.disconnect();
  });

  test('disconnect/reconnect: lazy reconnect after disconnect and idempotent connect()', async () => {
    const storage = makeStorage({ keyPrefix: PREFIX + 'reconnect:' });
    await storage.increment('persisted', 30);
    await storage.disconnect();
    expect((storage as any).client).toBeNull();
    // Next command transparently reconnects
    expect(await storage.get('persisted')).toMatchObject({ totalHits: 1 });
    expect((storage as any).client).not.toBeNull();
    const first = (storage as any).client;
    await storage.connect();
    expect((storage as any).client).toBe(first);
    await storage.reset('persisted');
    await storage.disconnect();

    // Explicit connect on a fresh storage works before any command
    const fresh = makeStorage({ keyPrefix: PREFIX + 'reconnect2:' });
    await fresh.connect();
    expect((await fresh.increment('x', 5)).totalHits).toBe(1);
    await fresh.reset('x');
    await fresh.disconnect();
  });

  test('invalid credentials / unreachable port fail cleanly without poisoning state', async () => {
    const badAuth = new ThrottlerRedisStorage({
      url: LIVE_REDIS_URL,
      password: 'definitely-wrong-password',
      keyPrefix: PREFIX + 'bad:',
      commandTimeoutMs: 1000,
    });
    await expect(badAuth.increment('k', 1)).rejects.toThrow();
    expect((badAuth as any).client).toBeNull();

    const refused = new ThrottlerRedisStorage({
      url: 'redis://127.0.0.1:1/15',
      commandTimeoutMs: 500,
    });
    await expect(refused.increment('k', 1)).rejects.toThrow();
    expect((refused as any).client).toBeNull();
  });

  test('command timeout fires on a stalled socket', async () => {
    const storage = makeStorage({ keyPrefix: PREFIX + 'timeout:', commandTimeoutMs: 30 });
    const original = (storage as any).client;
    if (original) original.end();
    (storage as any).client = { write() {}, end() {} };
    await expect(storage.increment('slow', 1)).rejects.toThrow('Redis command timed out');
    (storage as any).client = null;
  });

  afterAll(async () => {
    await withRaw(async (raw) => {
      const keys: string[] = await raw.send('KEYS', [PREFIX + '*']);
      for (const key of keys) await raw.send('DEL', [key]);
    });
  });
});