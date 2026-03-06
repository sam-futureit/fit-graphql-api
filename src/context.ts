import { verifyToken, hasScope, type FitTokenClaims, type TenantGrant } from './auth/token.js';
import { tenantCache, MemoryCache } from './cache.js';
import { config } from './config.js';
import { getCippDefaultDomainName } from './services/connectwise.js';
import {
  getClientAppRegistration,
  type CippAppRegistration,
} from './services/cipp.js';

// Cache validated token contexts to avoid re-verifying the same JWT
const tokenCache = new MemoryCache();

// ---------------------------------------------------------------------------
// Tenant mapping resolution (used at token issuance time & admin lookups)
// ---------------------------------------------------------------------------

export interface TenantMappings {
  connectWiseCompanyId: string;
  cippDefaultDomainName: string;
  huntressOrganizationId: string;
  clientPortal: {
    clientId: string;
    tenantId: string;
    certificateThumbprint: string;
  } | null;
}

/**
 * Resolve a ConnectWise company identifier → full tenant mappings.
 * Used during token issuance (to embed in JWT) and by admin queries.
 */
export async function resolveTenantMappings(
  connectWiseCompanyId: string,
): Promise<TenantMappings> {
  const cacheKey = `tenant:${connectWiseCompanyId}`;
  const cached = await tenantCache.get<TenantMappings>(cacheKey);
  if (cached) return cached;

  console.log(`[tenant-resolve] Looking up CIPP domain for CW company: ${connectWiseCompanyId}`);
  const cippDomain = await getCippDefaultDomainName(connectWiseCompanyId);
  if (!cippDomain) {
    throw new Error(
      `No CIPP_defaultDomainName found for ConnectWise company: ${connectWiseCompanyId}`,
    );
  }
  console.log(`[tenant-resolve] Found CIPP domain: ${cippDomain}`);

  let clientPortal: CippAppRegistration | null = null;
  try {
    clientPortal = await getClientAppRegistration(cippDomain);
    console.log(
      `[tenant-resolve] CIPP app registration for ${cippDomain}:`,
      clientPortal ? `found (clientId: ${clientPortal.clientId})` : 'not found',
    );
  } catch (err) {
    console.warn(
      `[tenant-resolve] Could not resolve CIPP app registration for ${cippDomain}:`,
      err,
    );
  }

  if (clientPortal?.certificateThumbprint) {
    const hasCert = config.clientPortalKeys.has(clientPortal.certificateThumbprint);
    if (!hasCert) {
      console.warn(
        `Certificate thumbprint ${clientPortal.certificateThumbprint} ` +
          `for ${cippDomain} not found in CLIENT_PORTAL_CERT_* env vars`,
      );
    }
  }

  const mappings: TenantMappings = {
    connectWiseCompanyId,
    cippDefaultDomainName: cippDomain,
    huntressOrganizationId: `hunt-${connectWiseCompanyId}`, // TODO: resolve from Huntress API
    clientPortal: clientPortal
      ? {
          clientId: clientPortal.clientId,
          tenantId: clientPortal.tenantId,
          certificateThumbprint: clientPortal.certificateThumbprint,
        }
      : null,
  };

  await tenantCache.set(cacheKey, mappings);
  return mappings;
}

// ---------------------------------------------------------------------------
// App context (built from verified FIT JWT)
// ---------------------------------------------------------------------------

export interface AppContext {
  currentUser: {
    sub: string;
    name?: string;
    email?: string;
  };
  authMethod: FitTokenClaims['authMethod'] | 'anonymous';
  scopes: string[];
  tenants: TenantGrant[];
}

const ANONYMOUS_CONTEXT: AppContext = {
  currentUser: { sub: '' },
  authMethod: 'anonymous',
  scopes: [],
  tenants: [],
};

export async function createContext(request: Request): Promise<AppContext> {
  const authHeader = request.headers.get('authorization');

  // Allow unauthenticated requests (e.g. generateLoginUrl).
  // Protected fields use authScopes to enforce access.
  if (!authHeader?.startsWith('Bearer ')) {
    return ANONYMOUS_CONTEXT;
  }

  const token = authHeader.slice(7);

  // Check cache first
  const cacheKey = `token:${token}`;
  const cached = await tokenCache.get<AppContext>(cacheKey);
  if (cached) return cached;

  // Verify our own JWT (not Microsoft's — we issue our own at login)
  const claims = await verifyToken(token);

  const context: AppContext = {
    currentUser: {
      sub: claims.sub ?? '',
      name: claims.name,
      email: claims.email,
    },
    authMethod: claims.authMethod,
    scopes: claims.scopes ?? [],
    tenants: claims.tenants ?? [],
  };

  // Cache for 2 minutes
  await tokenCache.set(cacheKey, context, 120_000);
  return context;
}

// ---------------------------------------------------------------------------
// Helpers for resolvers
// ---------------------------------------------------------------------------

/**
 * Find a tenant grant from the user's token, or throw if no access.
 * Admin (admin:*) users bypass the check — the resolver should fall back
 * to resolveTenantMappings() for data it needs.
 */
export function requireTenantAccess(
  context: AppContext,
  companyId: string,
): TenantGrant | null {
  // Admin users can access any tenant
  if (hasScope(context.scopes, 'admin:*')) {
    return context.tenants.find((t) => t.companyId === companyId) ?? null;
  }

  const grant = context.tenants.find((t) => t.companyId === companyId);
  if (!grant) {
    throw new Error(`Access denied: no access to tenant ${companyId}`);
  }
  return grant;
}
