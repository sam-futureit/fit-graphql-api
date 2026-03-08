import { SignJWT, importPKCS8 } from 'jose';
import { config } from '../config.js';
import { tenantCache } from '../cache.js';
import { resolveTenantMappings } from '../context.js';
import {
  issueToken,
  DEFAULT_CLIENT_SCOPES,
  DEFAULT_MSP_SCOPES,
  type TenantGrant,
} from '../auth/token.js';

interface TokenExchangeResult {
  accessToken: string;
  expiresIn: number;
  displayName: string;
}

/**
 * Resolve a tenant domain (e.g. oceaniafootball.com) to its Azure AD GUID
 * via Microsoft's OpenID discovery endpoint. Result is cached for 24 hours.
 */
async function resolveTenantGuid(tenantDomainOrGuid: string): Promise<string> {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenantDomainOrGuid)) {
    return tenantDomainOrGuid;
  }

  const cacheKey = `tenant-guid:${tenantDomainOrGuid}`;
  const cached = await tenantCache.get<string>(cacheKey);
  if (cached) return cached;

  const url = `https://login.microsoftonline.com/${tenantDomainOrGuid}/.well-known/openid-configuration`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to resolve tenant GUID for ${tenantDomainOrGuid}: ${response.status}`);
  }

  const data = await response.json();
  const guid = data.token_endpoint?.match(
    /\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i,
  )?.[1];
  if (!guid) {
    throw new Error(`Could not extract tenant GUID from OpenID config for ${tenantDomainOrGuid}`);
  }

  await tenantCache.set(cacheKey, guid, 24 * 60 * 60 * 1000);
  return guid;
}

/**
 * Exchange an OAuth authorization code for a FIT-issued JWT.
 *
 * Flow: auth code → Microsoft token endpoint → validate MS id_token →
 * resolve tenant mappings → determine scopes → sign and return our own JWT.
 */
export async function exchangeAuthCode(
  code: string,
  connectWiseCompanyId: string,
): Promise<TokenExchangeResult> {
  const isAdmin = connectWiseCompanyId.toUpperCase() === 'ADMIN';

  // Resolve credentials: admin uses MSP Entra app, clients use per-tenant CIPP app
  let clientId: string;
  let tenantId: string;
  let certificateThumbprint: string;
  let cippDomain = '';
  let huntressOrgId = '';

  if (isAdmin) {
    clientId = config.mspEntra.clientId;
    tenantId = config.mspEntra.tenantId;
    certificateThumbprint = config.mspEntra.certThumbprint;

    if (!clientId || clientId === 'CLIENT_ID_HERE') {
      throw new Error('Admin login is not configured');
    }
    if (!certificateThumbprint) {
      throw new Error('MSP_CERT_THUMBPRINT is not configured');
    }
  } else {
    const mappings = await resolveTenantMappings(connectWiseCompanyId);

    if (!mappings.clientPortal) {
      throw new Error(
        `No client portal app registration for company: ${connectWiseCompanyId}`,
      );
    }

    clientId = mappings.clientPortal.clientId;
    tenantId = mappings.clientPortal.tenantId;
    certificateThumbprint = mappings.clientPortal.certificateThumbprint;
    cippDomain = mappings.cippDefaultDomainName;
    huntressOrgId = mappings.huntressOrganizationId;
  }

  if (!certificateThumbprint) {
    throw new Error(
      `No certificate thumbprint for ${isAdmin ? 'admin' : `company: ${connectWiseCompanyId}`}`,
    );
  }

  const privateKeyPem = config.clientPortalKeys.get(certificateThumbprint);
  if (!privateKeyPem) {
    throw new Error(
      `Certificate ${certificateThumbprint} not found in CLIENT_PORTAL_CERT_* env vars`,
    );
  }

  const expectedTenantGuid = await resolveTenantGuid(tenantId);
  console.log(`[token-exchange] Expected tenant GUID for ${tenantId}: ${expectedTenantGuid}`);

  // Build JWT client assertion (RFC 7523) for Microsoft token endpoint
  const clientAssertion = await buildClientAssertion(
    clientId,
    tenantId,
    certificateThumbprint,
    privateKeyPem,
  );

  const tokenUrl = `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`;

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: config.clientPortalRedirectUri,
    client_id: clientId,
    client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    client_assertion: clientAssertion,
    scope: 'openid profile email',
  });

  console.log(`[token-exchange] Exchanging code for ${tenantId} (client: ${clientId})`);

  const response = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });

  if (!response.ok) {
    const errorBody = await response.text();
    console.error('[token-exchange] Token exchange error:', errorBody);
    throw new Error(`Token exchange failed: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();

  // Decode the MS id_token to get user info and validate tenant
  const idTokenPayload = JSON.parse(
    Buffer.from(data.id_token.split('.')[1], 'base64url').toString(),
  );

  // Validate user is a MEMBER of the expected tenant (not a guest)
  const userTid = idTokenPayload.tid;
  const identityProvider: string | undefined = idTokenPayload.idp;

  if (!userTid) {
    throw new Error('ID token missing tid claim');
  }

  if (userTid !== expectedTenantGuid) {
    console.warn(
      `[token-exchange] BLOCKED: user tid=${userTid} does not match expected tenant ${expectedTenantGuid} (${tenantId}). ` +
      `User ${idTokenPayload.preferred_username} is not from this organization.`,
    );
    throw new Error(
      'Access denied: your account does not belong to this organization',
    );
  }

  // Block guest users (idp differs from resource tenant)
  if (identityProvider) {
    const idpTenantGuid = identityProvider.match(
      /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
    )?.[1];

    if (idpTenantGuid && idpTenantGuid !== expectedTenantGuid) {
      console.warn(
        `[token-exchange] BLOCKED GUEST: user ${idTokenPayload.preferred_username} ` +
        `is a guest (home tenant: ${idpTenantGuid}, resource tenant: ${expectedTenantGuid}).`,
      );
      throw new Error(
        'Access denied: guest accounts are not permitted',
      );
    }
  }

  // Admin flow: strictly reject anyone not from the MSP tenant
  if (isAdmin) {
    const mspTenantGuid = await resolveTenantGuid(config.mspTenantId);
    if (userTid !== mspTenantGuid) {
      console.warn(
        `[token-exchange] BLOCKED ADMIN: user ${idTokenPayload.preferred_username} ` +
        `tid=${userTid} is not from MSP tenant ${mspTenantGuid}`,
      );
      throw new Error('Access denied: admin access is restricted to MSP staff');
    }
  }

  console.log(
    `[token-exchange] MS validation OK: ${idTokenPayload.name ?? idTokenPayload.preferred_username} ` +
    `(tenant: ${userTid}, idp: ${identityProvider ?? 'same'}, admin: ${isAdmin})`,
  );

  // Determine scopes: admin gets MSP scopes, client users get client scopes,
  // MSP staff logging into a client tenant also get MSP scopes
  const isMspStaff = isAdmin || userTid === (await resolveTenantGuid(config.mspTenantId));
  const scopes = isMspStaff ? [...DEFAULT_MSP_SCOPES] : [...DEFAULT_CLIENT_SCOPES];

  // Build tenant grant with non-sensitive mapping data embedded in the JWT
  const tenantGrant: TenantGrant = {
    companyId: connectWiseCompanyId,
    microsoftTenantId: expectedTenantGuid,
    cippDomain,
    huntressOrgId,
  };

  const displayName = idTokenPayload.name ?? idTokenPayload.preferred_username ?? '';
  const email = idTokenPayload.preferred_username ?? idTokenPayload.email ?? '';

  // Issue our own FIT JWT (replaces passing through the MS id_token)
  const { token, expiresIn } = await issueToken({
    sub: idTokenPayload.preferred_username ?? idTokenPayload.sub ?? 'unknown',
    name: displayName,
    email,
    authMethod: 'microsoft_sso',
    scopes,
    tenants: [tenantGrant],
    expiresIn: '1h',
  });

  console.log(
    `[token-exchange] Issued FIT JWT for ${displayName} ` +
    `(scopes: ${scopes.join(', ')}, tenant: ${connectWiseCompanyId})`,
  );

  return {
    accessToken: token,
    expiresIn,
    displayName,
  };
}

/**
 * Authenticate a service account using a signed JWT assertion (certificate auth).
 * The assertion must be signed with the service account's private key.
 */
export async function authenticateWithCertificate(
  assertion: string,
): Promise<TokenExchangeResult> {
  // Decode the assertion header to get the key identifier
  const headerB64 = assertion.split('.')[0];
  const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString());
  const kid = header.kid || header.x5t;

  if (!kid) {
    throw new Error('Certificate assertion missing kid or x5t header');
  }

  // Find the matching service account
  let matchedAccount: (typeof config.serviceAccounts extends Map<string, infer V> ? V : never) | undefined;
  for (const account of config.serviceAccounts.values()) {
    // Match by name (kid should be the service account name)
    if (account.name === kid) {
      matchedAccount = account;
      break;
    }
  }

  if (!matchedAccount) {
    throw new Error(`Unknown service account: ${kid}`);
  }

  // Verify the assertion signature using the service account's public key
  const { importSPKI, jwtVerify } = await import('jose');
  const publicKey = await importSPKI(matchedAccount.publicKey, 'RS256');

  const { payload } = await jwtVerify(assertion, publicKey, {
    algorithms: ['RS256'],
  });

  if (!payload.sub) {
    throw new Error('Certificate assertion missing sub claim');
  }

  // Issue our FIT JWT for this service account
  const { token, expiresIn } = await issueToken({
    sub: `svc:${matchedAccount.name}`,
    name: matchedAccount.name,
    authMethod: 'certificate',
    scopes: matchedAccount.scopes,
    tenants: matchedAccount.tenants,
    expiresIn: '24h',
  });

  console.log(
    `[cert-auth] Issued FIT JWT for service account: ${matchedAccount.name} ` +
    `(scopes: ${matchedAccount.scopes.join(', ')})`,
  );

  return {
    accessToken: token,
    expiresIn,
    displayName: matchedAccount.name,
  };
}

async function buildClientAssertion(
  clientId: string,
  tenantId: string,
  thumbprint: string,
  privateKeyBase64: string,
): Promise<string> {
  const pemString = Buffer.from(privateKeyBase64, 'base64').toString('utf-8');
  const privateKey = await importPKCS8(pemString, 'RS256');

  const thumbprintBytes = Buffer.from(thumbprint, 'hex');
  const x5t = thumbprintBytes.toString('base64url');

  const audience = `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`;

  return new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', x5t })
    .setIssuer(clientId)
    .setSubject(clientId)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime('10m')
    .setJti(crypto.randomUUID())
    .sign(privateKey);
}
