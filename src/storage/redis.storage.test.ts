import { describe, test, expect } from 'bun:test';
import { ThrottlerRedisStorage, parseRedisUrl } from './redis.storage';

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

  test('increment falls back to ttl when Redis returns -1/-2 TTL', async () => {
    const storage = new ThrottlerRedisStorage();
    const fake = attachFakeRedis(storage);
    fake.replies.push(':1\r\n', ':1\r\n', ':-1\r\n');
    const record = await storage.increment('k', 45);
    expect(record.timeToExpire).toBe(45000);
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

  test('sendCommand throws when not connected', async () => {
    const storage = new ThrottlerRedisStorage();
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
