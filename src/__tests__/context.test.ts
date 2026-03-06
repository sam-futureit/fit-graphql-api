import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as jose from 'jose';

// Use vi.hoisted so the cache is available inside vi.mock factories
const { testCache } = vi.hoisted(() => {
  // Inline a minimal cache for test use (avoids importing MemoryCache in hoisted scope)
  const store = new Map<string, { value: unknown; expiresAt: number }>();
  return {
    testCache: {
      store,
      async get<T = unknown>(key: string): Promise<T | undefined> {
        const entry = store.get(key);
        if (!entry) return undefined;
        if (Date.now() > entry.expiresAt) {
          store.delete(key);
          return undefined;
        }
        return entry.value as T;
      },
      async set<T = unknown>(key: string, value: T, ttlMs = 300_000): Promise<void> {
        store.set(key, { value, expiresAt: Date.now() + ttlMs });
      },
    },
  };
});

// Mock external dependencies
vi.mock('../config.js', () => ({
  config: {
    mspTenantId: 'msp-tenant-000',
    clientPortalKeys: new Map([['THUMB1', 'cert-data']]),
    mspEntra: { clientId: 'msp-client-id', tenantId: 'msp-tenant-000' },
  },
}));

vi.mock('../services/connectwise.js', () => ({
  getCippDefaultDomainName: vi.fn(),
}));

vi.mock('../services/cipp.js', () => ({
  getClientAppRegistration: vi.fn(),
}));

// Mock jose - we can't verify real JWTs in tests
vi.mock('jose', async () => {
  const actual = await vi.importActual<typeof jose>('jose');
  return {
    ...actual,
    createRemoteJWKSet: vi.fn(() => vi.fn()),
    jwtVerify: vi.fn(),
  };
});

vi.mock('../cache.js', () => ({
  MemoryCache: vi.fn(),
  tenantCache: testCache,
}));

import { createContext, resolveTenantMappings } from '../context.js';
import { getCippDefaultDomainName } from '../services/connectwise.js';
import { getClientAppRegistration } from '../services/cipp.js';

describe('context', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testCache.store.clear();
  });

  describe('createContext', () => {
    function mockJwtVerify(claims: Record<string, unknown>) {
      vi.mocked(jose.jwtVerify).mockResolvedValueOnce({
        payload: claims,
        protectedHeader: { alg: 'RS256' },
      } as jose.JWTVerifyResult & jose.ResolvedKey);
    }

    function makeRequest(token?: string): Request {
      const headers: Record<string, string> = {};
      if (token) headers.authorization = `Bearer ${token}`;
      return new Request('https://api.test.local/graphql', { headers });
    }

    it('returns anonymous context when Authorization header is missing', async () => {
      const req = makeRequest();
      const ctx = await createContext(req);
      expect(ctx.currentUser.sub).toBe('');
      expect(ctx.targetTenantId).toBe('');
      expect(ctx.roles).toEqual([]);
    });

    it('returns anonymous context when Authorization header is not Bearer', async () => {
      const req = new Request('https://api.test.local/graphql', {
        headers: { authorization: 'Basic abc123' },
      });
      const ctx = await createContext(req);
      expect(ctx.currentUser.sub).toBe('');
      expect(ctx.targetTenantId).toBe('');
    });

    it('identifies automation profile for service principals', async () => {
      mockJwtVerify({
        sub: 'sp-001',
        tid: 'some-other-tenant',
        idtyp: 'app',
        roles: ['Tickets.Read', 'Companies.Read'],
      });

      const ctx = await createContext(makeRequest('fake-token'));

      expect(ctx.authProfile).toBe('automation');
      expect(ctx.currentUser.sub).toBe('sp-001');
      expect(ctx.roles).toEqual(['Tickets.Read', 'Companies.Read']);
    });

    it('identifies MSP staff when tid matches MSP tenant', async () => {
      mockJwtVerify({
        sub: 'user-001',
        tid: 'msp-tenant-000',
        name: 'Sam Staff',
        preferred_username: 'sam@futureit.co.nz',
        roles: ['Admin', 'Financials.Read'],
      });

      const ctx = await createContext(makeRequest('fake-token'));

      expect(ctx.authProfile).toBe('msp_staff');
      expect(ctx.currentUser.name).toBe('Sam Staff');
      expect(ctx.currentUser.email).toBe('sam@futureit.co.nz');
      expect(ctx.targetTenantId).toBe('msp-tenant-000');
    });

    it('identifies client profile for external tenant users', async () => {
      mockJwtVerify({
        sub: 'client-user-001',
        tid: 'client-tenant-123',
        name: 'Client User',
        preferred_username: 'user@contoso.com',
        roles: [],
      });

      const ctx = await createContext(makeRequest('fake-token'));

      expect(ctx.authProfile).toBe('client');
      expect(ctx.targetTenantId).toBe('client-tenant-123');
      expect(ctx.roles).toEqual([]);
    });

    it('defaults sub to "unknown" when missing', async () => {
      mockJwtVerify({ tid: 'msp-tenant-000' });
      const ctx = await createContext(makeRequest('fake-token'));
      expect(ctx.currentUser.sub).toBe('unknown');
    });

    it('defaults roles to empty array when missing', async () => {
      mockJwtVerify({ sub: 'user', tid: 'msp-tenant-000' });
      const ctx = await createContext(makeRequest('fake-token'));
      expect(ctx.roles).toEqual([]);
    });

    it('uses cached tenant mappings when available', async () => {
      await testCache.set('tenant-by-tid:client-tenant-456', {
        connectWiseCompanyId: 'cached-cw',
        cippDefaultDomainName: 'cached.onmicrosoft.com',
        huntressOrganizationId: 'cached-hunt',
        clientPortal: null,
      });

      mockJwtVerify({
        sub: 'user',
        tid: 'client-tenant-456',
        name: 'Cached User',
      });

      const ctx = await createContext(makeRequest('fake-token'));

      expect(ctx.mappings.connectWiseCompanyId).toBe('cached-cw');
      expect(ctx.mappings.cippDefaultDomainName).toBe('cached.onmicrosoft.com');
    });

    it('returns empty mappings when no cache entry exists', async () => {
      mockJwtVerify({
        sub: 'user',
        tid: 'unknown-tenant',
      });

      const ctx = await createContext(makeRequest('fake-token'));

      expect(ctx.mappings.connectWiseCompanyId).toBe('');
      expect(ctx.mappings.clientPortal).toBeNull();
    });

    it('automation profile with idtyp=app takes precedence over MSP tid match', async () => {
      mockJwtVerify({
        sub: 'sp-in-msp',
        tid: 'msp-tenant-000',
        idtyp: 'app',
        roles: ['Automation.Role'],
      });

      const ctx = await createContext(makeRequest('fake-token'));
      expect(ctx.authProfile).toBe('automation');
    });
  });

  describe('resolveTenantMappings', () => {
    it('resolves full chain: CW -> CIPP domain -> app registration', async () => {
      vi.mocked(getCippDefaultDomainName).mockResolvedValueOnce(
        'contoso.onmicrosoft.com',
      );
      vi.mocked(getClientAppRegistration).mockResolvedValueOnce({
        clientId: 'portal-client-id',
        tenantId: 'portal-tenant-id',
        certificateThumbprint: 'THUMB1',
        displayName: 'FIT CLIENT PORTAL',
      });

      const mappings = await resolveTenantMappings('contoso-inc');

      expect(mappings.connectWiseCompanyId).toBe('contoso-inc');
      expect(mappings.cippDefaultDomainName).toBe('contoso.onmicrosoft.com');
      expect(mappings.clientPortal).toEqual({
        clientId: 'portal-client-id',
        tenantId: 'portal-tenant-id',
        certificateThumbprint: 'THUMB1',
      });
    });

    it('throws when CIPP_defaultDomainName is not found', async () => {
      vi.mocked(getCippDefaultDomainName).mockResolvedValueOnce(null);

      await expect(resolveTenantMappings('unknown-co')).rejects.toThrow(
        'No CIPP_defaultDomainName found for ConnectWise company: unknown-co',
      );
    });

    it('sets clientPortal to null when CIPP registration fails', async () => {
      vi.mocked(getCippDefaultDomainName).mockResolvedValueOnce(
        'contoso.onmicrosoft.com',
      );
      vi.mocked(getClientAppRegistration).mockRejectedValueOnce(
        new Error('CIPP unavailable'),
      );

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const mappings = await resolveTenantMappings('contoso-inc');

      expect(mappings.clientPortal).toBeNull();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Could not resolve CIPP app registration'),
        expect.any(Error),
      );
    });

    it('sets clientPortal to null when FIT CLIENT PORTAL not found', async () => {
      vi.mocked(getCippDefaultDomainName).mockResolvedValueOnce(
        'contoso.onmicrosoft.com',
      );
      vi.mocked(getClientAppRegistration).mockResolvedValueOnce(null);

      const mappings = await resolveTenantMappings('contoso-inc');
      expect(mappings.clientPortal).toBeNull();
    });

    it('warns when certificate thumbprint is not loaded', async () => {
      vi.mocked(getCippDefaultDomainName).mockResolvedValueOnce(
        'contoso.onmicrosoft.com',
      );
      vi.mocked(getClientAppRegistration).mockResolvedValueOnce({
        clientId: 'portal-id',
        tenantId: 'tenant-id',
        certificateThumbprint: 'UNKNOWN_THUMB',
        displayName: 'FIT CLIENT PORTAL',
      });

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await resolveTenantMappings('contoso-inc');

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('UNKNOWN_THUMB'),
      );
    });

    it('does not warn when certificate thumbprint is loaded', async () => {
      vi.mocked(getCippDefaultDomainName).mockResolvedValueOnce(
        'contoso.onmicrosoft.com',
      );
      vi.mocked(getClientAppRegistration).mockResolvedValueOnce({
        clientId: 'portal-id',
        tenantId: 'tenant-id',
        certificateThumbprint: 'THUMB1',
        displayName: 'FIT CLIENT PORTAL',
      });

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await resolveTenantMappings('contoso-inc');

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('caches resolved mappings', async () => {
      vi.mocked(getCippDefaultDomainName).mockResolvedValue(
        'contoso.onmicrosoft.com',
      );
      vi.mocked(getClientAppRegistration).mockResolvedValue(null);

      await resolveTenantMappings('acme');
      await resolveTenantMappings('acme');

      // Should only call CW once - second call uses cache
      expect(getCippDefaultDomainName).toHaveBeenCalledTimes(1);
    });

    it('sets huntress organization ID based on CW company ID', async () => {
      vi.mocked(getCippDefaultDomainName).mockResolvedValueOnce(
        'contoso.onmicrosoft.com',
      );
      vi.mocked(getClientAppRegistration).mockResolvedValueOnce(null);

      const mappings = await resolveTenantMappings('acme-corp');
      expect(mappings.huntressOrganizationId).toBe('hunt-acme-corp');
    });
  });
});
