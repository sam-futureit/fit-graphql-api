import { createRemoteJWKSet, jwtVerify, decodeJwt, type JWTPayload } from 'jose';
import { tenantCache, MemoryCache } from './cache.js';
import { config } from './config.js';
import { getCippDefaultDomainName } from './services/connectwise.js';
import {
  getClientAppRegistration,
  type CippAppRegistration,
} from './services/cipp.js';

// Microsoft's JWKS endpoint — jose caches the key set internally and only
// re-fetches when it encounters an unknown kid, so this is efficient.
const JWKS = createRemoteJWKSet(
  new URL('https://login.microsoftonline.com/common/discovery/v2.0/keys'),
);

// Local cache for validated token claims — avoids re-verifying the same JWT
// signature on every request within the token's lifetime.
const tokenCache = new MemoryCache();

// Set of known valid client app audiences (clientIds). Populated from tenant
// mappings so we only accept id_tokens issued for our app registrations.
const knownAudiences = new Set<string>();

export type AuthProfile = 'automation' | 'msp_staff' | 'client';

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

export interface AppContext {
  currentUser: {
    sub: string;
    name?: string;
    email?: string;
  };
  authProfile: AuthProfile;
  targetTenantId: string;
  roles: string[];
  mappings: TenantMappings;
}

interface EntraTokenClaims extends JWTPayload {
  idtyp?: string;
  tid?: string;
  roles?: string[];
  name?: string;
  preferred_username?: string;
}

// Resolves a ConnectWise company identifier -> full tenant mappings
// via the CW custom field -> CIPP app registration chain
export async function resolveTenantMappings(
  connectWiseCompanyId: string,
): Promise<TenantMappings> {
  const cacheKey = `tenant:${connectWiseCompanyId}`;
  const cached = await tenantCache.get<TenantMappings>(cacheKey);
  if (cached) return cached;

  // Step 1: Get the CIPP default domain name from ConnectWise custom field
  console.log(`[tenant-resolve] Looking up CIPP domain for CW company: ${connectWiseCompanyId}`);
  const cippDomain = await getCippDefaultDomainName(connectWiseCompanyId);
  if (!cippDomain) {
    throw new Error(
      `No CIPP_defaultDomainName found for ConnectWise company: ${connectWiseCompanyId}`,
    );
  }
  console.log(`[tenant-resolve] Found CIPP domain: ${cippDomain}`);

  // Step 2: Query CIPP for the "FIT CLIENT PORTAL" app registration
  let clientPortal: CippAppRegistration | null = null;
  try {
    clientPortal = await getClientAppRegistration(cippDomain);
    console.log(`[tenant-resolve] CIPP app registration result for ${cippDomain}:`, clientPortal ? `found (clientId: ${clientPortal.clientId})` : 'not found');
  } catch (err) {
    // Log but don't fail - client portal app registration may not exist yet
    console.warn(
      `[tenant-resolve] Could not resolve CIPP app registration for ${cippDomain}:`,
      err,
    );
  }

  // Validate that we have the certificate for this registration
  if (clientPortal?.certificateThumbprint) {
    const hasCert = config.clientPortalKeys.has(
      clientPortal.certificateThumbprint,
    );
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

  // Register this client app's clientId as a valid audience so we accept
  // id_tokens issued for it during JWT verification.
  if (clientPortal?.clientId) {
    knownAudiences.add(clientPortal.clientId);
  }

  await tenantCache.set(cacheKey, mappings);
  return mappings;
}

const ANONYMOUS_CONTEXT: AppContext = {
  currentUser: { sub: '' },
  authProfile: 'client',
  targetTenantId: '',
  roles: [],
  mappings: {
    connectWiseCompanyId: '',
    cippDefaultDomainName: '',
    huntressOrganizationId: '',
    clientPortal: null,
  },
};

export async function createContext(request: Request): Promise<AppContext> {
  const authHeader = request.headers.get('authorization');

  // Allow unauthenticated requests (e.g. generateLoginUrl).
  // Protected queries/fields use authScopes to enforce access.
  if (!authHeader?.startsWith('Bearer ')) {
    return ANONYMOUS_CONTEXT;
  }

  const token = authHeader.slice(7);

  // Check if we've already validated this exact token recently
  const cacheKey = `token:${token}`;
  const cachedContext = await tokenCache.get<AppContext>(cacheKey);
  if (cachedContext) return cachedContext;

  // Decode without verification first to read the audience claim,
  // then do full cryptographic verification with audience validation.
  const unverified = decodeJwt(token);
  const audience = typeof unverified.aud === 'string' ? unverified.aud : unverified.aud?.[0];

  // Validate the audience is one of our registered client portal app clientIds.
  // For MSP staff tokens, the audience is the MSP app's clientId.
  const validAudiences = [...knownAudiences];
  if (config.mspEntra.clientId !== 'CLIENT_ID_HERE') {
    validAudiences.push(config.mspEntra.clientId);
  }

  if (!audience || !validAudiences.includes(audience)) {
    console.warn(`[auth] Rejected token with unknown audience: ${audience}`);
    throw new Error('Invalid token: unrecognized audience');
  }

  const { payload } = await jwtVerify(token, JWKS, {
    algorithms: ['RS256'],
    audience,
  });

  const claims = payload as EntraTokenClaims;

  const sub = claims.sub ?? 'unknown';
  const tid = claims.tid ?? '';
  const roles = claims.roles ?? [];

  let authProfile: AuthProfile;

  if (claims.idtyp === 'app') {
    authProfile = 'automation';
  } else if (tid === config.mspTenantId) {
    authProfile = 'msp_staff';
  } else {
    authProfile = 'client';
  }

  const targetTenantId = authProfile === 'client' ? tid : (claims.tid ?? tid);

  let mappings: TenantMappings;
  const reverseCacheKey = `tenant-by-tid:${targetTenantId}`;
  const cachedByTid = await tenantCache.get<TenantMappings>(reverseCacheKey);

  if (cachedByTid) {
    mappings = cachedByTid;
  } else {
    mappings = {
      connectWiseCompanyId: '',
      cippDefaultDomainName: '',
      huntressOrganizationId: '',
      clientPortal: null,
    };
  }

  const context: AppContext = {
    currentUser: {
      sub,
      name: claims.name,
      email: claims.preferred_username,
    },
    authProfile,
    targetTenantId,
    roles,
    mappings,
  };

  // Cache the validated context for 2 minutes — avoids re-verifying the
  // same token signature on rapid successive requests.
  await tokenCache.set(cacheKey, context, 120_000);

  return context;
}
