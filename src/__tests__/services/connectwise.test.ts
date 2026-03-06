import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock config before importing the module under test
vi.mock('../../config.js', () => ({
  config: {
    connectWise: {
      companyId: 'test-company',
      publicKey: 'pub-key',
      privateKey: 'priv-key',
      clientId: 'test-client-id',
      baseUrl: 'https://cw.test.local',
    },
  },
}));

// Mock rate limiter to execute immediately
vi.mock('../../rate-limiter.js', () => ({
  connectWiseLimiter: { execute: <T>(fn: () => Promise<T>) => fn() },
}));

// Fresh in-memory cache per test
const { testCache } = vi.hoisted(() => {
  const store = new Map<string, { value: unknown; expiresAt: number }>();
  return {
    testCache: {
      store,
      async get<T = unknown>(key: string): Promise<T | undefined> {
        const entry = store.get(key);
        if (!entry) return undefined;
        if (Date.now() > entry.expiresAt) { store.delete(key); return undefined; }
        return entry.value as T;
      },
      async set<T = unknown>(key: string, value: T, ttlMs = 300_000): Promise<void> {
        store.set(key, { value, expiresAt: Date.now() + ttlMs });
      },
    },
  };
});

vi.mock('../../cache.js', () => ({
  MemoryCache: vi.fn(),
  tenantCache: testCache,
}));

import {
  getCompanyByIdentifier,
  getCippDefaultDomainName,
} from '../../services/connectwise.js';

describe('ConnectWise Service', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    testCache.store.clear();
  });

  describe('getCompanyByIdentifier', () => {
    it('returns the first matching company', async () => {
      const mockCompany = {
        id: 1,
        identifier: 'acme',
        name: 'Acme Corp',
        customFields: [
          { id: 10, caption: 'CIPP_defaultDomainName', value: 'acme.onmicrosoft.com' },
        ],
      };

      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify([mockCompany]), { status: 200 }),
      );

      const result = await getCompanyByIdentifier('acme');

      expect(result).toEqual(mockCompany);
      expect(fetch).toHaveBeenCalledOnce();

      const call = vi.mocked(fetch).mock.calls[0];
      const url = new URL(call[0] as string);
      expect(url.pathname).toBe('/v4_6_release/apis/3.0/company/companies');
      expect(url.searchParams.get('conditions')).toBe('identifier="acme"');
      expect(url.searchParams.get('fields')).toBe('id,identifier,name,customFields');
    });

    it('returns null when no company matches', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify([]), { status: 200 }),
      );

      const result = await getCompanyByIdentifier('nonexistent');
      expect(result).toBeNull();
    });

    it('throws on API error', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response('Unauthorized', { status: 401, statusText: 'Unauthorized' }),
      );

      await expect(getCompanyByIdentifier('acme')).rejects.toThrow(
        'ConnectWise API error: 401 Unauthorized',
      );
    });

    it('sends correct auth header', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify([]), { status: 200 }),
      );

      await getCompanyByIdentifier('test');

      const call = vi.mocked(fetch).mock.calls[0];
      const headers = call[1]?.headers as Record<string, string>;

      const expectedCredentials = Buffer.from('test-company+pub-key:priv-key').toString('base64');
      expect(headers.Authorization).toBe(`Basic ${expectedCredentials}`);
      expect(headers.clientId).toBe('test-client-id');
    });
  });

  describe('getCippDefaultDomainName', () => {
    it('returns the CIPP_defaultDomainName custom field value', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              id: 1,
              identifier: 'acme',
              name: 'Acme Corp',
              customFields: [
                { id: 5, caption: 'SomeOtherField', value: 'irrelevant' },
                { id: 10, caption: 'CIPP_defaultDomainName', value: 'acme.onmicrosoft.com' },
              ],
            },
          ]),
          { status: 200 },
        ),
      );

      const result = await getCippDefaultDomainName('acme');
      expect(result).toBe('acme.onmicrosoft.com');
    });

    it('matches CIPP_DefaultDomainName case-insensitively', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              id: 1,
              identifier: 'ofc',
              name: 'Oceania FC',
              customFields: [
                { id: 10, caption: 'CIPP_DefaultDomainName', value: 'oceaniafootball.com' },
              ],
            },
          ]),
          { status: 200 },
        ),
      );

      const result = await getCippDefaultDomainName('ofc');
      expect(result).toBe('oceaniafootball.com');
    });

    it('returns null when company not found', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify([]), { status: 200 }),
      );

      const result = await getCippDefaultDomainName('nonexistent');
      expect(result).toBeNull();
    });

    it('returns null when custom field is missing', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              id: 1,
              identifier: 'acme',
              name: 'Acme Corp',
              customFields: [
                { id: 5, caption: 'SomeOtherField', value: 'irrelevant' },
              ],
            },
          ]),
          { status: 200 },
        ),
      );

      const result = await getCippDefaultDomainName('acme');
      expect(result).toBeNull();
    });

    it('returns null when customFields is undefined', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify([{ id: 1, identifier: 'acme', name: 'Acme Corp' }]),
          { status: 200 },
        ),
      );

      const result = await getCippDefaultDomainName('acme');
      expect(result).toBeNull();
    });
  });
});
