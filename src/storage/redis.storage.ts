import type { ThrottlerStorage, ThrottlerStorageRecord } from '../interfaces/throttler.interface';
import { RespParser, encodeRespCommand, type RespValue } from './resp-parser';

export interface ThrottlerRedisOptions {
  host?: string;
  port?: number;
  password?: string;
  db?: number;
  keyPrefix?: string;
  /** Optional `redis://[:password@]host:port[/db]` URL. Explicit host/port/password/db win when set. */
  url?: string;
  /** Per-command timeout in milliseconds (default 5000). */
  commandTimeoutMs?: number;
}

export interface ParsedRedisUrl {
  host: string;
  port: number;
  password?: string;
  db?: number;
}

/** Parse a `redis://` URL into connection parts. Returns null for unparseable URLs. */
export function parseRedisUrl(url: string | undefined): ParsedRedisUrl | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') return null;
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : 6379;
    const dbSegment = parsed.pathname.replace(/^\//, '');
    const db = dbSegment ? Number.parseInt(dbSegment, 10) : undefined;
    return {
      host: parsed.hostname || 'localhost',
      port: Number.isNaN(port) ? 6379 : port,
      password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
      db: db !== undefined && !Number.isNaN(db) ? db : undefined,
    };
  } catch {
    return null;
  }
}

export class ThrottlerRedisStorage implements ThrottlerStorage {
  private client: any = null;
  private connecting: Promise<void> | null = null;
  private readonly options: ThrottlerRedisOptions;
  private readonly keyPrefix: string;
  private readonly parser = new RespParser();
  private pendingResponses: Array<{ resolve: (value: any) => void; reject: (reason: any) => void }> = [];
  private readonly timeoutMs: number;

  constructor(options: ThrottlerRedisOptions = {}) {
    this.options = options;
    this.keyPrefix = options.keyPrefix || 'throttler:';
    this.timeoutMs = options.commandTimeoutMs ?? 5000;
  }

  private connectionTarget(): { hostname: string; port: number; password?: string; db?: number } {
    const fromUrl = parseRedisUrl(this.options.url);
    return {
      hostname: this.options.host || fromUrl?.host || 'localhost',
      port: this.options.port || fromUrl?.port || 6379,
      password: this.options.password ?? fromUrl?.password,
      db: this.options.db ?? fromUrl?.db,
    };
  }

  async connect(): Promise<void> {
    if (this.client) return;
    const target = this.connectionTarget();
    let socketRef: any = null;
    const socket = await Bun.connect({
      hostname: target.hostname,
      port: target.port,
      socket: {
        data: (_socket, data) => {
          // Ignore frames from a socket that was replaced by a reconnect.
          if (socketRef && this.client !== socketRef) return;
          this.handleData(data);
        },
        error: (_socket, error) => {
          if (socketRef && this.client !== socketRef) return;
          this.failPending(error instanceof Error ? error : new Error(String(error)));
        },
        close: () => {
          // A stale socket closing after a reconnect must not tear down the new client.
          if (socketRef && this.client !== socketRef) return;
          this.client = null;
          this.parser.reset();
          this.failPending(new Error('Redis connection closed'));
        },
      },
    });

    socketRef = socket;
    this.client = socket;
    this.parser.reset();

    try {
      if (target.password) {
        await this.sendCommand('AUTH', target.password);
      }

      if (target.db) {
        await this.sendCommand('SELECT', String(target.db));
      }
    } catch (error) {
      // AUTH/SELECT failure must not leave a half-configured client cached.
      await this.disconnect();
      throw error;
    }
  }

  /** Feed raw socket bytes through the incremental RESP parser. */
  handleData(data: Uint8Array | string): void {
    try {
      this.parser.append(data);
      let value: RespValue | undefined;
      while ((value = this.parser.parse()) !== undefined) {
        const pending = this.pendingResponses.shift();
        if (!pending) continue;
        if (value instanceof Error) {
          pending.reject(value);
        } else {
          pending.resolve(value);
        }
      }
    } catch (error) {
      this.parser.reset();
      this.failPending(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private failPending(error: Error): void {
    const pending = this.pendingResponses;
    this.pendingResponses = [];
    for (const entry of pending) {
      entry.reject(error);
    }
  }

  /** Connect once, coalescing concurrent first commands onto the same connect attempt. */
  private async ensureConnected(): Promise<void> {
    if (this.client) return;
    if (!this.connecting) {
      this.connecting = this.connect().finally(() => {
        this.connecting = null;
      });
    }
    await this.connecting;
  }

  private async sendCommand(...args: string[]): Promise<any> {
    if (!this.client) {
      await this.ensureConnected();
    }
    if (!this.client) {
      throw new Error('Redis not connected');
    }

    return new Promise((resolve, reject) => {
      const entry = {
        resolve: (value: any) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (reason: any) => {
          clearTimeout(timer);
          reject(reason);
        },
      };
      const timer = setTimeout(() => {
        const index = this.pendingResponses.indexOf(entry);
        if (index !== -1) this.pendingResponses.splice(index, 1);
        reject(new Error(`Redis command timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      (timer as any)?.unref?.();

      this.pendingResponses.push(entry);

      try {
        this.client.write(encodeRespCommand(args));
      } catch (error) {
        const index = this.pendingResponses.indexOf(entry);
        if (index !== -1) this.pendingResponses.splice(index, 1);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  private prefixKey(key: string): string {
    return this.keyPrefix + key;
  }

  async increment(key: string, ttl: number): Promise<ThrottlerStorageRecord> {
    const prefixedKey = this.prefixKey(key);

    const hits = await this.sendCommand('INCR', prefixedKey);

    if (hits === 1) {
      await this.sendCommand('EXPIRE', prefixedKey, String(ttl));
    }

    let ttlRemaining: number = await this.sendCommand('TTL', prefixedKey);
    if (ttlRemaining === -1) {
      // The key exists without an expiry (e.g. EXPIRE was lost after INCR).
      // Self-heal so counters cannot linger forever.
      await this.sendCommand('EXPIRE', prefixedKey, String(ttl));
      ttlRemaining = ttl;
    } else if (typeof ttlRemaining !== 'number' || ttlRemaining < 0) {
      // Key vanished between INCR and TTL: fall back to the window.
      ttlRemaining = ttl;
    }
    const now = Date.now();

    return {
      totalHits: typeof hits === 'number' ? hits : Number.parseInt(String(hits), 10) || 0,
      expiresAt: now + (ttlRemaining * 1000),
      isBlocked: false,
      timeToExpire: ttlRemaining * 1000,
    };
  }

  async get(key: string): Promise<ThrottlerStorageRecord | undefined> {
    const prefixedKey = this.prefixKey(key);

    const hits = await this.sendCommand('GET', prefixedKey);

    if (hits === null || hits === undefined) {
      return undefined;
    }

    let ttlRemaining: number = await this.sendCommand('TTL', prefixedKey);
    if (typeof ttlRemaining !== 'number' || ttlRemaining < 0) {
      ttlRemaining = 0;
    }
    const now = Date.now();

    return {
      totalHits: Number.parseInt(String(hits), 10) || 0,
      expiresAt: now + (ttlRemaining * 1000),
      isBlocked: false,
      timeToExpire: ttlRemaining * 1000,
    };
  }

  async reset(key: string): Promise<void> {
    await this.sendCommand('DEL', this.prefixKey(key));
  }

  /** PING the server (connects if needed). Useful for health checks and live test gating. */
  async ping(): Promise<string> {
    const result = await this.sendCommand('PING');
    return typeof result === 'string' ? result : String(result);
  }

  async disconnect(): Promise<void> {
    if (this.client) {
      this.client.end();
      this.client = null;
    }
    this.failPending(new Error('Redis connection closed'));
  }
}