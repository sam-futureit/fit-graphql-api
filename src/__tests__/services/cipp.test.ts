import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { getClientAppRegistration as GetFn } from '../../services/cipp.js';

// Mock config - vi.mock is hoisted so this applies before any import
vi.mock('../../config.js', () => ({
  config: {
    cipp: {
      apiUrl: 'https://cipp.test.local',
      clientId: 'cipp-client-id',
      clientSecret: 'cipp-secret',
      tenantId: 'cipp-tenant-id',
      scope: '',
    },
    clientPortalAppName: 'FIT CLIENT PORTAL',
  },
}));

// Mock rate limiter to execute immediately (no delays in tests)
vi.mock('../../rate-limiter.js', () => ({
  cippLimiter: { execute: <T>(fn: () => Promise<T>) => fn() },
}));

// Use a fresh in-memory cache per test (cleared in beforeEach)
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

function mockTokenResponse() {
  return new Response(
    JSON.stringify({
      access_token: 'test-access-token',
      token_type: 'Bearer',
      expires_in: 3600,
    }),
    { status: 200 },
  );
}

// Graph API application response matching what CIPP's ListGraphRequest returns
function mockGraphApplications(apps: Array<{
  appId: string;
  displayName: string;
  keyCredentials?: Array<{
    customKeyIdentifier?: string;
    endDateTime?: string;
  }>;
}>) {
  return new Response(JSON.stringify(apps), { status: 200 });
}

describe('CIPP Service', () => {
  let getClientAppRegistration: typeof GetFn;

  beforeEach(async () => {
    vi.restoreAllMocks();
    testCache.store.clear();
    // Reset module to clear any module-level state between tests
    vi.resetModules();
    const mod = await import('../../services/cipp.js');
    getClientAppRegistration = mod.getClientAppRegistration;
  });

  it('acquires a token and returns the FIT CLIENT PORTAL registration', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(mockTokenResponse())
      .mockResolvedValueOnce(
        mockGraphApplications([
          { displayName: 'Some Other App', appId: 'other-app-id' },
          {
            displayName: 'FIT CLIENT PORTAL',
            appId: 'portal-client-id',
            keyCredentials: [
              { customKeyIdentifier: 'ABC123', endDateTime: '2030-01-01T00:00:00Z' },
            ],
          },
        ]),
      );

    const result = await getClientAppRegistration('contoso.onmicrosoft.com');

    expect(result).toEqual({
      clientId: 'portal-client-id',
      tenantId: 'contoso.onmicrosoft.com',
      certificateThumbprint: 'ABC123',
      displayName: 'FIT CLIENT PORTAL',
    });

    // Verify token request
    const tokenCall = fetchSpy.mock.calls[0];
    expect(tokenCall[0]).toBe(
      'https://login.microsoftonline.com/cipp-tenant-id/oauth2/v2.0/token',
    );

    // Verify Graph request via CIPP proxy
    const regCall = fetchSpy.mock.calls[1];
    const regUrl = new URL(regCall[0] as string);
    expect(regUrl.pathname).toBe('/api/ListGraphRequest');
    expect(regUrl.searchParams.get('tenantFilter')).toBe('contoso.onmicrosoft.com');
    expect(regUrl.searchParams.get('Endpoint')).toBe('applications');

    const regHeaders = regCall[1]?.headers as Record<string, string>;
    expect(regHeaders.Authorization).toBe('Bearer test-access-token');
  });

  it('returns null when FIT CLIENT PORTAL is not found', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(mockTokenResponse())
      .mockResolvedValueOnce(
        mockGraphApplications([
          { displayName: 'Other App', appId: 'x' },
        ]),
      );

    const result = await getClientAppRegistration('contoso.onmicrosoft.com');
    expect(result).toBeNull();
  });

  it('handles missing keyCredentials', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(mockTokenResponse())
      .mockResolvedValueOnce(
        mockGraphApplications([
          { displayName: 'FIT CLIENT PORTAL', appId: 'portal-id' },
        ]),
      );

    const result = await getClientAppRegistration('test.onmicrosoft.com');
    expect(result?.certificateThumbprint).toBe('');
    expect(result?.tenantId).toBe('test.onmicrosoft.com');
  });

  it('skips expired certificates', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(mockTokenResponse())
      .mockResolvedValueOnce(
        mockGraphApplications([
          {
            displayName: 'FIT CLIENT PORTAL',
            appId: 'portal-id',
            keyCredentials: [
              { customKeyIdentifier: 'EXPIRED', endDateTime: '2020-01-01T00:00:00Z' },
              { customKeyIdentifier: 'VALID', endDateTime: '2030-01-01T00:00:00Z' },
            ],
          },
        ]),
      );

    const result = await getClientAppRegistration('test.onmicrosoft.com');
    expect(result?.certificateThumbprint).toBe('VALID');
  });

  it('throws on token acquisition failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('Forbidden', { status: 403, statusText: 'Forbidden' }),
    );

    await expect(
      getClientAppRegistration('test.onmicrosoft.com'),
    ).rejects.toThrow('CIPP token error: 403 Forbidden');
  });

  it('throws on CIPP API failure', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(mockTokenResponse())
      .mockResolvedValueOnce(
        new Response('Server Error', { status: 500, statusText: 'Internal Server Error' }),
      );

    await expect(
      getClientAppRegistration('test.onmicrosoft.com'),
    ).rejects.toThrow('CIPP API error: 500 Internal Server Error');
  });

  it('caches the access token across calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      // First call: token + registration
      .mockResolvedValueOnce(mockTokenResponse())
      .mockResolvedValueOnce(
        new Response(JSON.stringify([]), { status: 200 }),
      )
      // Second call: only registration (token should be cached)
      .mockResolvedValueOnce(
        new Response(JSON.stringify([]), { status: 200 }),
      );

    await getClientAppRegistration('first.onmicrosoft.com');
    await getClientAppRegistration('second.onmicrosoft.com');

    // Should have 3 fetch calls total: 1 token + 2 registrations
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('sends correct token request body', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(mockTokenResponse())
      .mockResolvedValueOnce(
        new Response(JSON.stringify([]), { status: 200 }),
      );

    await getClientAppRegistration('test.onmicrosoft.com');

    const tokenCall = vi.mocked(fetch).mock.calls[0];
    const body = tokenCall[1]?.body as URLSearchParams;
    expect(body.get('grant_type')).toBe('client_credentials');
    expect(body.get('client_id')).toBe('cipp-client-id');
    expect(body.get('client_secret')).toBe('cipp-secret');
    expect(body.get('scope')).toBe('api://cipp-client-id/.default');
  });

  it('handles response with value wrapper', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(mockTokenResponse())
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            value: [
              {
                displayName: 'FIT CLIENT PORTAL',
                appId: 'wrapped-id',
                keyCredentials: [{ customKeyIdentifier: 'THUMB' }],
              },
            ],
          }),
          { status: 200 },
        ),
      );

    const result = await getClientAppRegistration('test.onmicrosoft.com');
    expect(result?.clientId).toBe('wrapped-id');
    expect(result?.certificateThumbprint).toBe('THUMB');
  });
});
