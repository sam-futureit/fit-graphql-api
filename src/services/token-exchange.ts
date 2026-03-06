import { SignJWT, importPKCS8 } from 'jose';
import { config } from '../config.js';
import { tenantCache } from '../cache.js';
import { resolveTenantMappings } from '../context.js';

interface TokenExchangeResult {
  accessToken: string;   // This is the Microsoft id_token (used as our portal bearer token)
  expiresIn: number;
  displayName: string;
}

/**
 * Resolve a tenant domain (e.g. oceaniafootball.com) to its Azure AD GUID
 * via Microsoft's OpenID discovery endpoint. Result is cached for 24 hours.
 */
async function resolveTenantGuid(tenantDomainOrGuid: string): Promise<string> {
  // If it's already a GUID, return as-is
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
  // Extract tenant GUID from token_endpoint which is always:
  // https://login.microsoftonline.com/{guid}/oauth2/token
  // (More reliable than issuer which varies between v1.0 and v2.0)
  const guid = data.token_endpoint?.match(
    /\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i,
  )?.[1];
  if (!guid) {
    throw new Error(`Could not extract tenant GUID from OpenID config for ${tenantDomainOrGuid}`);
  }

  // Cache for 24 hours — tenant GUIDs don't change
  await tenantCache.set(cacheKey, guid, 24 * 60 * 60 * 1000);
  return guid;
}

/**
 * Exchange an OAuth authorization code for tokens using the client's
 * Entra app registration and our certificate-based client assertion.
 */
export async function exchangeAuthCode(
  code: string,
  connectWiseCompanyId: string,
): Promise<TokenExchangeResult> {
  const mappings = await resolveTenantMappings(connectWiseCompanyId);

  if (!mappings.clientPortal) {
    throw new Error(
      `No client portal app registration for company: ${connectWiseCompanyId}`,
    );
  }

  const { clientId, tenantId, certificateThumbprint } = mappings.clientPortal;

  if (!certificateThumbprint) {
    throw new Error(
      `No certificate thumbprint for company: ${connectWiseCompanyId}`,
    );
  }

  const privateKeyPem = config.clientPortalKeys.get(certificateThumbprint);
  if (!privateKeyPem) {
    throw new Error(
      `Certificate ${certificateThumbprint} not found in CLIENT_PORTAL_CERT_* env vars`,
    );
  }

  // Resolve the expected tenant GUID before the exchange so we can validate
  const expectedTenantGuid = await resolveTenantGuid(tenantId);
  console.log(`[token-exchange] Expected tenant GUID for ${tenantId}: ${expectedTenantGuid}`);

  // Build JWT client assertion (RFC 7523)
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

  // Decode the id_token to get user info and validate tenant
  const idTokenPayload = JSON.parse(
    Buffer.from(data.id_token.split('.')[1], 'base64url').toString(),
  );

  // Validate the user is a MEMBER of the expected tenant (not a guest).
  // Guest users (e.g. MSP staff invited to client tenants) have an `idp`
  // claim pointing to their home tenant. Members either have no `idp` or
  // it matches the resource tenant.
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

  // Check for guest users: if `idp` is present and differs from the
  // expected tenant, the user is a guest (e.g. MSP staff). Block them.
  if (identityProvider) {
    const idpTenantGuid = identityProvider.match(
      /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
    )?.[1];

    if (idpTenantGuid && idpTenantGuid !== expectedTenantGuid) {
      console.warn(
        `[token-exchange] BLOCKED GUEST: user ${idTokenPayload.preferred_username} ` +
        `is a guest (home tenant: ${idpTenantGuid}, resource tenant: ${expectedTenantGuid}). ` +
        `Only member accounts are allowed.`,
      );
      throw new Error(
        'Access denied: guest accounts are not permitted on the client portal',
      );
    }
  }

  console.log(`[token-exchange] Success for user: ${idTokenPayload.name ?? idTokenPayload.preferred_username} (tenant: ${userTid}, idp: ${identityProvider ?? 'same'})`);

  // Return the Microsoft id_token as our portal bearer token.
  // Unlike the access_token (which is opaque / meant for Graph), the id_token
  // is a standard JWT signed by Microsoft that we can verify via their JWKS.
  return {
    accessToken: data.id_token,
    expiresIn: data.expires_in,
    displayName: idTokenPayload.name ?? idTokenPayload.preferred_username ?? '',
  };
}

async function buildClientAssertion(
  clientId: string,
  tenantId: string,
  thumbprint: string,
  privateKeyBase64: string,
): Promise<string> {
  // The private key is stored base64-encoded in the env var
  const pemString = Buffer.from(privateKeyBase64, 'base64').toString('utf-8');
  const privateKey = await importPKCS8(pemString, 'RS256');

  // x5t is the base64url-encoded SHA-1 thumbprint of the certificate
  // The thumbprint from CIPP is already hex — convert to base64url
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
