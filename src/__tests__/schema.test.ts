import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createYoga } from 'graphql-yoga';

// Mock only low-level deps to avoid splitting graphql module realm
vi.mock('../config.js', () => ({
  config: {
    mspTenantId: 'msp-tenant-000',
    clientPortalKeys: new Map(),
  },
}));

vi.mock('../services/connectwise.js', () => ({
  getCippDefaultDomainName: vi.fn(),
}));

vi.mock('../services/cipp.js', () => ({
  getClientAppRegistration: vi.fn(),
}));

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

vi.mock('../cache.js', () => ({
  MemoryCache: vi.fn(),
  tenantCache: testCache,
}));

import { schema } from '../schema/index.js';
import { getCippDefaultDomainName } from '../services/connectwise.js';
import { getClientAppRegistration } from '../services/cipp.js';
import type { AppContext } from '../context.js';

function makeContext(overrides: Partial<AppContext> = {}): AppContext {
  return {
    currentUser: { sub: 'user-001', name: 'Test User', email: 'test@test.com' },
    authProfile: 'msp_staff',
    targetTenantId: 'msp-tenant-000',
    roles: ['Admin'],
    mappings: {
      connectWiseCompanyId: 'test-cw',
      cippDefaultDomainName: 'test.onmicrosoft.com',
      huntressOrganizationId: 'hunt-test',
      clientPortal: null,
    },
    ...overrides,
  };
}

async function executeQuery(
  query: string,
  context: AppContext,
): Promise<{ data?: Record<string, unknown>; errors?: Array<{ message: string }> }> {
  const yoga = createYoga({
    schema,
    context: () => context,
    maskedErrors: false,
  });

  const response = await yoga.fetch('http://localhost/graphql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  });

  return response.json();
}

describe('GraphQL Schema', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testCache.store.clear();
  });

  describe('generateLoginUrl', () => {
    function mockResolutionChain(clientPortal: {
      clientId: string;
      tenantId: string;
      certificateThumbprint: string;
    } | null = null) {
      vi.mocked(getCippDefaultDomainName).mockResolvedValueOnce('acme.onmicrosoft.com');
      vi.mocked(getClientAppRegistration).mockResolvedValueOnce(
        clientPortal
          ? { ...clientPortal, displayName: 'FIT CLIENT PORTAL' }
          : null,
      );
    }

    it('returns login info with client portal registration', async () => {
      mockResolutionChain({
        clientId: 'portal-client-id',
        tenantId: 'portal-tenant-id',
        certificateThumbprint: 'THUMB1',
      });

      const result = await executeQuery(
        `query {
          generateLoginUrl(connectWiseCompanyId: "acme") {
            loginUrl
            companyName
            cippDomain
            hasPortalRegistration
          }
        }`,
        makeContext(),
      );

      expect(result.errors).toBeUndefined();
      const data = result.data?.generateLoginUrl as Record<string, unknown>;
      expect(data.companyName).toBe('acme');
      expect(data.cippDomain).toBe('acme.onmicrosoft.com');
      expect(data.hasPortalRegistration).toBe(true);
      expect(data.loginUrl).toContain('portal-tenant-id');
      expect(data.loginUrl).toContain('client_id=portal-client-id');
    });

    it('errors when no client portal app registration exists', async () => {
      mockResolutionChain(null);

      const result = await executeQuery(
        `query {
          generateLoginUrl(connectWiseCompanyId: "acme") {
            loginUrl
            hasPortalRegistration
          }
        }`,
        makeContext(),
      );

      expect(result.errors).toBeDefined();
      expect(result.errors![0].message).toContain('No client portal app registration found');
    });

    it('includes state parameter with connectWiseCompanyId', async () => {
      mockResolutionChain({
        clientId: 'portal-client-id',
        tenantId: 'portal-tenant-id',
        certificateThumbprint: 'THUMB1',
      });

      const result = await executeQuery(
        `query { generateLoginUrl(connectWiseCompanyId: "acme") { loginUrl } }`,
        makeContext(),
      );

      const loginUrl = (result.data?.generateLoginUrl as Record<string, string>).loginUrl;
      expect(loginUrl).toContain('state=acme');
    });
  });

  describe('tickets', () => {
    it('returns tickets for authenticated MSP staff with internalNotes', async () => {
      const result = await executeQuery(
        `query {
          tickets {
            id
            summary
            status
            internalNotes
          }
        }`,
        makeContext({ authProfile: 'msp_staff' }),
      );

      expect(result.errors).toBeUndefined();
      const tickets = result.data?.tickets as Array<Record<string, unknown>>;
      expect(tickets).toHaveLength(1);
      expect(tickets[0].id).toBe(1001);
      expect(tickets[0].internalNotes).toBe('Internal: escalation pending');
    });

    it('returns null for internalNotes when user is a client', async () => {
      const result = await executeQuery(
        `query {
          tickets {
            id
            summary
            internalNotes
          }
        }`,
        makeContext({
          authProfile: 'client',
          targetTenantId: 'client-tenant-123',
        }),
      );

      expect(result.errors).toBeUndefined();
      const tickets = result.data?.tickets as Array<Record<string, unknown>>;
      expect(tickets[0].internalNotes).toBeNull();
    });

    it('returns null for internalNotes when user is automation', async () => {
      const result = await executeQuery(
        `query {
          tickets {
            id
            internalNotes
          }
        }`,
        makeContext({ authProfile: 'automation' }),
      );

      expect(result.errors).toBeUndefined();
      const tickets = result.data?.tickets as Array<Record<string, unknown>>;
      expect(tickets[0].internalNotes).toBeNull();
    });

    it('includes tenant ID in ticket summary', async () => {
      const result = await executeQuery(
        `query { tickets { summary } }`,
        makeContext({ targetTenantId: 'my-tenant-abc' }),
      );

      const tickets = result.data?.tickets as Array<Record<string, string>>;
      expect(tickets[0].summary).toContain('my-tenant-abc');
    });
  });

  describe('schema introspection', () => {
    it('exposes the expected query fields', async () => {
      const result = await executeQuery(
        `query {
          __type(name: "Query") {
            fields { name }
          }
        }`,
        makeContext(),
      );

      const fields = (result.data?.__type as { fields: Array<{ name: string }> }).fields;
      const fieldNames = fields.map((f) => f.name);
      expect(fieldNames).toContain('generateLoginUrl');
      expect(fieldNames).toContain('tickets');
    });

    it('exposes ConnectWiseTicket type with expected fields', async () => {
      const result = await executeQuery(
        `query {
          __type(name: "ConnectWiseTicket") {
            fields {
              name
              type { name kind }
            }
          }
        }`,
        makeContext(),
      );

      const fields = (result.data?.__type as { fields: Array<{ name: string }> }).fields;
      const fieldNames = fields.map((f) => f.name);
      expect(fieldNames).toContain('id');
      expect(fieldNames).toContain('summary');
      expect(fieldNames).toContain('status');
      expect(fieldNames).toContain('internalNotes');
    });

    it('exposes ClientLoginInfo type with expected fields', async () => {
      const result = await executeQuery(
        `query {
          __type(name: "ClientLoginInfo") {
            fields { name }
          }
        }`,
        makeContext(),
      );

      const fields = (result.data?.__type as { fields: Array<{ name: string }> }).fields;
      const fieldNames = fields.map((f) => f.name);
      expect(fieldNames).toContain('loginUrl');
      expect(fieldNames).toContain('companyName');
      expect(fieldNames).toContain('cippDomain');
      expect(fieldNames).toContain('hasPortalRegistration');
    });
  });
});
