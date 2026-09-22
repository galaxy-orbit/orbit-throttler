import type { ThrottlerStorage, ThrottlerStorageRecord } from '../interfaces/throttler.interface';

export interface ThrottlerRedisOptions {
  host?: string;
  port?: number;
  password?: string;
  db?: number;
  keyPrefix?: string;
}

export class ThrottlerRedisStorage implements ThrottlerStorage {
  private client: any = null;
  private readonly options: ThrottlerRedisOptions;
  private readonly keyPrefix: string;
  private pendingResponses: Array<{ resolve: Function; reject: Function }> = [];

  constructor(options: ThrottlerRedisOptions = {}) {
    this.options = options;
    this.keyPrefix = options.keyPrefix || 'throttler:';
  }

  async connect(): Promise<void> {
    const socket = await Bun.connect({
      hostname: this.options.host || 'localhost',
      port: this.options.port || 6379,
      socket: {
        data: (socket, data) => {
          this.handleResponse(data);
        },
        error: (socket, error) => {
          console.error('Redis error:', error);
        },
        close: () => {
          this.client = null;
        },
      },
    });

    this.client = socket;

    if (this.options.password) {
      await this.sendCommand('AUTH', this.options.password);
    }

    if (this.options.db) {
      await this.sendCommand('SELECT', String(this.options.db));
    }
  }

  private handleResponse(data: Buffer): void {
    const response = data.toString();
    const pending = this.pendingResponses.shift();
    
    if (pending) {
      if (response.startsWith('-')) {
        pending.reject(new Error(response.slice(1).trim()));
      } else if (response.startsWith(':')) {
        pending.resolve(parseInt(response.slice(1), 10));
      } else if (response.startsWith('$')) {
        const lines = response.split('\r\n');
        const length = parseInt(lines[0].slice(1), 10);
        pending.resolve(length === -1 ? null : lines[1]);
      } else {
        pending.resolve(response);
      }
    }
  }

  private async sendCommand(...args: string[]): Promise<any> {
    if (!this.client) {
      throw new Error('Redis not connected');
    }

    return new Promise((resolve, reject) => {
      this.pendingResponses.push({ resolve, reject });
      
      const command = `*${args.length}\r\n${args.map(arg => 
        `$${Buffer.byteLength(arg)}\r\n${arg}`
      ).join('\r\n')}\r\n`;
      
      this.client.write(command);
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
    
    const ttlRemaining = await this.sendCommand('TTL', prefixedKey);
    const now = Date.now();
    
    return {
      totalHits: hits,
      expiresAt: now + (ttlRemaining * 1000),
      isBlocked: false,
      timeToExpire: ttlRemaining * 1000,
    };
  }

  async get(key: string): Promise<ThrottlerStorageRecord | undefined> {
    const prefixedKey = this.prefixKey(key);
    
    const hits = await this.sendCommand('GET', prefixedKey);
    
    if (hits === null) {
      return undefined;
    }
    
    const ttlRemaining = await this.sendCommand('TTL', prefixedKey);
    const now = Date.now();
    
    return {
      totalHits: parseInt(hits, 10),
      expiresAt: now + (ttlRemaining * 1000),
      isBlocked: false,
      timeToExpire: ttlRemaining * 1000,
    };
  }

  async reset(key: string): Promise<void> {
    await this.sendCommand('DEL', this.prefixKey(key));
  }

  async disconnect(): Promise<void> {
    if (this.client) {
      this.client.end();
      this.client = null;
    }
  }
}
