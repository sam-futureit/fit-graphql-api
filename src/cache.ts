export interface CacheProvider {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set<T = unknown>(key: string, value: T, ttlMs?: number): Promise<void>;
}

export class MemoryCache implements CacheProvider {
  private store = new Map<string, { value: unknown; expiresAt: number }>();

  async get<T = unknown>(key: string): Promise<T | undefined> {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  async set<T = unknown>(
    key: string,
    value: T,
    ttlMs: number = 300_000, // 5 minutes default
  ): Promise<void> {
    this.store.set(key, { value, expiresAt: Date.now() + ttlMs });
  }
}

// Swap this to a RedisCache implementation when ready for production:
//   import { RedisCache } from './cache-redis.js';
//   export const tenantCache: CacheProvider = new RedisCache(process.env.REDIS_URL!);
export const tenantCache: CacheProvider = new MemoryCache();
