import type { ThrottlerStorage, ThrottlerStorageRecord } from '../interfaces/throttler.interface';

interface StorageEntry {
  totalHits: number;
  expiresAt: number;
}

export class ThrottlerMemoryStorage implements ThrottlerStorage {
  private storage: Map<string, StorageEntry> = new Map();
  private cleanupInterval: Timer | null = null;

  constructor(cleanupIntervalMs: number = 60000) {
    this.cleanupInterval = setInterval(() => this.cleanup(), cleanupIntervalMs);
    // Do not keep the process alive because of the cleanup timer.
    (this.cleanupInterval as any)?.unref?.();
  }

  async increment(key: string, ttl: number): Promise<ThrottlerStorageRecord> {
    const now = Date.now();
    const ttlMs = ttl * 1000;

    let entry = this.storage.get(key);

    if (!entry || now > entry.expiresAt) {
      entry = {
        totalHits: 1,
        expiresAt: now + ttlMs,
      };
    } else {
      entry.totalHits++;
    }

    this.storage.set(key, entry);

    return {
      totalHits: entry.totalHits,
      expiresAt: entry.expiresAt,
      isBlocked: false,
      timeToExpire: Math.max(0, entry.expiresAt - now),
    };
  }

  async get(key: string): Promise<ThrottlerStorageRecord | undefined> {
    const entry = this.storage.get(key);

    if (!entry) {
      return undefined;
    }

    const now = Date.now();

    if (now > entry.expiresAt) {
      this.storage.delete(key);
      return undefined;
    }

    return {
      totalHits: entry.totalHits,
      expiresAt: entry.expiresAt,
      isBlocked: false,
      timeToExpire: Math.max(0, entry.expiresAt - now),
    };
  }

  async reset(key: string): Promise<void> {
    this.storage.delete(key);
  }

  /** Remove expired entries. Exposed so applications/tests can reclaim memory deterministically. */
  cleanup(): void {
    const now = Date.now();
    for (const [key, entry] of this.storage.entries()) {
      if (now > entry.expiresAt) {
        this.storage.delete(key);
      }
    }
  }

  destroy(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
    this.storage.clear();
  }
}
