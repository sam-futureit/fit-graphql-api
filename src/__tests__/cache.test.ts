import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryCache } from '../cache.js';

describe('MemoryCache', () => {
  let cache: MemoryCache;

  beforeEach(() => {
    cache = new MemoryCache();
  });

  it('returns undefined for missing keys', async () => {
    expect(await cache.get('nonexistent')).toBeUndefined();
  });

  it('stores and retrieves values', async () => {
    await cache.set('key1', { foo: 'bar' });
    expect(await cache.get('key1')).toEqual({ foo: 'bar' });
  });

  it('stores typed values', async () => {
    await cache.set<number>('count', 42);
    const result = await cache.get<number>('count');
    expect(result).toBe(42);
  });

  it('overwrites existing values', async () => {
    await cache.set('key', 'first');
    await cache.set('key', 'second');
    expect(await cache.get('key')).toBe('second');
  });

  it('expires entries after TTL', async () => {
    vi.useFakeTimers();

    await cache.set('expiring', 'value', 1000);
    expect(await cache.get('expiring')).toBe('value');

    vi.advanceTimersByTime(999);
    expect(await cache.get('expiring')).toBe('value');

    vi.advanceTimersByTime(2);
    expect(await cache.get('expiring')).toBeUndefined();

    vi.useRealTimers();
  });

  it('uses default TTL of 5 minutes', async () => {
    vi.useFakeTimers();

    await cache.set('default-ttl', 'value');

    vi.advanceTimersByTime(299_999);
    expect(await cache.get('default-ttl')).toBe('value');

    vi.advanceTimersByTime(2);
    expect(await cache.get('default-ttl')).toBeUndefined();

    vi.useRealTimers();
  });

  it('handles multiple independent keys', async () => {
    await cache.set('a', 1);
    await cache.set('b', 2);
    await cache.set('c', 3);

    expect(await cache.get('a')).toBe(1);
    expect(await cache.get('b')).toBe(2);
    expect(await cache.get('c')).toBe(3);
  });

  it('cleans up expired entries on get', async () => {
    vi.useFakeTimers();

    await cache.set('short', 'gone', 100);
    await cache.set('long', 'stays', 10_000);

    vi.advanceTimersByTime(200);

    expect(await cache.get('short')).toBeUndefined();
    expect(await cache.get('long')).toBe('stays');

    vi.useRealTimers();
  });
});
