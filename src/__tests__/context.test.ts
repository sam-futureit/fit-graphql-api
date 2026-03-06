import { describe, it, expect, vi, beforeEach } from 'vitest';

// Use vi.hoisted so the cache is available inside vi.mock factories
const { testCache } = vi.hoisted(() => {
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
    serviceAccounts: new Map(),
  },
}));

vi.mock('../services/connectwise.js', () => ({
  getCippDefaultDomainName: vi.fn(),
}));

vi.mock('../services/cipp.js', () => ({
  getClientAppRegistration: vi.fn(),
}));

// Mock our own token verification
vi.mock('../auth/token.js', async () => {
  const actual = await vi.importActual<typeof import('../auth/token.js')>('../auth/token.js');
  return {
    ...actual,
    verifyToken: vi.fn(),
  };
});

vi.mock('../cache.js', () => {
  // MemoryCache needs to be a constructor — use a class that delegates to testCache
  class MockMemoryCache {
    get = testCache.get;
    set = testCache.set;
  }
  return {
    MemoryCache: MockMemoryCache,
    tenantCache: testCache,
  };
});

import { createContext, resolveTenantMappings, requireTenantAccess, type AppContext } from '../context.js';
import { verifyToken } from '../auth/token.js';
import { getCippDefaultDomainName } from '../services/connectwise.js';
import { getClientAppRegistration } from '../services/cipp.js';
import type { FitTokenClaims } from '../auth/token.js';

describe('context', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testCache.store.clear();
  });

  describe('createContext', () => {
    function mockVerifyToken(claims: Partial<FitTokenClaims>) {
      vi.mocked(verifyToken).mockResolvedValueOnce({
        sub: 'user-001',
        iss: 'fit-api',
        aud: 'fit-portal',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
        authMethod: 'microsoft_sso',
        scopes: [],
        tenants: [],
        ...claims,
      } as FitTokenClaims);
    }

    function makeRequest(token?: string): Request {
      const headers: Record<string, string> = {};
      if (token) headers.authorization = `Bearer ${token}`;
      return new Request('https://api.test.local/graphql', { headers });
    }

    it('returns anonymous context when Authorization header is missing', async () => {
      const ctx = await createContext(makeRequest());
      expect(ctx.currentUser.sub).toBe('');
      expect(ctx.authMethod).toBe('anonymous');
      expect(ctx.scopes).toEqual([]);
      expect(ctx.tenants).toEqual([]);
    });

    it('returns anonymous context when Authorization header is not Bearer', async () => {
      const req = new Request('https://api.test.local/graphql', {
        headers: { authorization: 'Basic abc123' },
      });
      const ctx = await createContext(req);
      expect(ctx.authMethod).toBe('anonymous');
    });

    it('extracts auth method from verified token', async () => {
      mockVerifyToken({
        sub: 'svc:monitoring',
        authMethod: 'certificate',
        scopes: ['assets:read'],
      });

      const ctx = await createContext(makeRequest('fake-token'));
      expect(ctx.authMethod).toBe('certificate');
      expect(ctx.scopes).toEqual(['assets:read']);
    });

    it('extracts user info from verified token', async () => {
      mockVerifyToken({
        sub: 'sam@futureit.co.nz',
        name: 'Sam Staff',
        email: 'sam@futureit.co.nz',
        authMethod: 'microsoft_sso',
        scopes: ['admin:*'],
      });

      const ctx = await createContext(makeRequest('fake-token'));
      expect(ctx.currentUser.sub).toBe('sam@futureit.co.nz');
      expect(ctx.currentUser.name).toBe('Sam Staff');
      expect(ctx.currentUser.email).toBe('sam@futureit.co.nz');
    });

    it('extracts tenant grants from verified token', async () => {
      const tenants = [{
        companyId: 'FutureIT',
        microsoftTenantId: 'tenant-guid-123',
        cippDomain: 'futureit.onmicrosoft.com',
        huntressOrgId: 'hunt-futureit',
      }];

      mockVerifyToken({
        sub: 'user@futureit.co.nz',
        tenants,
        scopes: ['assets:read', 'tickets:read'],
      });

      const ctx = await createContext(makeRequest('fake-token'));
      expect(ctx.tenants).toEqual(tenants);
      expect(ctx.scopes).toEqual(['assets:read', 'tickets:read']);
    });

    it('defaults sub to empty when missing in token', async () => {
      mockVerifyToken({ sub: undefined });
      const ctx = await createContext(makeRequest('fake-token'));
      expect(ctx.currentUser.sub).toBe('');
    });
  });

  describe('requireTenantAccess', () => {
    it('returns grant for matching tenant', () => {
      const ctx: AppContext = {
        currentUser: { sub: 'user' },
        authMethod: 'microsoft_sso',
        scopes: ['assets:read'],
        tenants: [{ companyId: 'acme', microsoftTenantId: 't1', cippDomain: 'd1', huntressOrgId: 'h1' }],
      };

      const grant = requireTenantAccess(ctx, 'acme');
      expect(grant?.companyId).toBe('acme');
    });

    it('throws for non-matching tenant when user is not admin', () => {
      const ctx: AppContext = {
        currentUser: { sub: 'user' },
        authMethod: 'microsoft_sso',
        scopes: ['assets:read'],
        tenants: [{ companyId: 'acme', microsoftTenantId: 't1', cippDomain: 'd1', huntressOrgId: 'h1' }],
      };

      expect(() => requireTenantAccess(ctx, 'other-co')).toThrow('Access denied');
    });

    it('allows admin:* scope to access any tenant', () => {
      const ctx: AppContext = {
        currentUser: { sub: 'admin' },
        authMethod: 'microsoft_sso',
        scopes: ['admin:*'],
        tenants: [],
      };

      // Admin without matching grant returns null (resolver falls back)
      const grant = requireTenantAccess(ctx, 'any-company');
      expect(grant).toBeNull();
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
