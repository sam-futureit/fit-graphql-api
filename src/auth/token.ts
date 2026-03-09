import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import { getSigningKey, getVerifyKey } from './keys.js';

// ---------------------------------------------------------------------------
// Token claim types
// ---------------------------------------------------------------------------

export type AuthMethod = 'microsoft_sso' | 'certificate' | 'api_key';

/** Non-sensitive tenant identifiers embedded in the JWT to avoid lookups. */
export interface TenantGrant {
  companyId: string;          // ConnectWise company ID (e.g. "FutureIT")
  microsoftTenantId: string;  // Entra tenant GUID
  cippDomain: string;         // CIPP default domain name
  huntressOrgId: string;      // Huntress organization ID
}

/** Custom claims in a FIT-issued JWT. */
export interface FitTokenClaims extends JWTPayload {
  name?: string;
  email?: string;
  authMethod: AuthMethod;
  scopes: string[];
  tenants: TenantGrant[];
}

// ---------------------------------------------------------------------------
// Scopes
// ---------------------------------------------------------------------------

export const Scopes = {
  ASSETS_READ: 'assets:read',
  ASSETS_WRITE: 'assets:write',
  TICKETS_READ: 'tickets:read',
  TICKETS_WRITE: 'tickets:write',
  USERS_READ: 'users:read',
  FINANCIALS_READ: 'financials:read',
  REPORTS_READ: 'reports:read',
  REPORTS_WRITE: 'reports:write',
  REPORTS_PUBLISH: 'reports:publish',
  ADMIN: 'admin:*',
} as const;

export type Scope = (typeof Scopes)[keyof typeof Scopes];

/** Default scopes for a client user authenticating via Microsoft SSO. */
export const DEFAULT_CLIENT_SCOPES: Scope[] = [
  Scopes.ASSETS_READ,
  Scopes.TICKETS_READ,
  Scopes.TICKETS_WRITE,
  Scopes.USERS_READ,
  Scopes.REPORTS_READ,
];

/** Default scopes for MSP staff authenticating via Microsoft SSO. */
export const DEFAULT_MSP_SCOPES: Scope[] = [
  Scopes.ADMIN,
];

/** Check whether a user's scopes satisfy a required scope. admin:* is a wildcard. */
export function hasScope(userScopes: string[], required: string): boolean {
  if (userScopes.includes(Scopes.ADMIN)) return true;
  return userScopes.includes(required);
}

// ---------------------------------------------------------------------------
// Token issuance & verification
// ---------------------------------------------------------------------------

const ISSUER = 'fit-api';
const AUDIENCE = 'fit-portal';

export interface IssueTokenOptions {
  sub: string;
  name?: string;
  email?: string;
  authMethod: AuthMethod;
  scopes: string[];
  tenants: TenantGrant[];
  expiresIn?: string; // jose duration string: '1h', '24h', '7d'
}

export async function issueToken(
  opts: IssueTokenOptions,
): Promise<{ token: string; expiresIn: number }> {
  const expiresIn = opts.expiresIn ?? '1h';

  const token = await new SignJWT({
    name: opts.name,
    email: opts.email,
    authMethod: opts.authMethod,
    scopes: opts.scopes,
    tenants: opts.tenants,
  } satisfies Omit<FitTokenClaims, keyof JWTPayload>)
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setSubject(opts.sub)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .setJti(crypto.randomUUID())
    .sign(getSigningKey());

  return { token, expiresIn: durationToSeconds(expiresIn) };
}

export async function verifyToken(token: string): Promise<FitTokenClaims> {
  const { payload } = await jwtVerify(token, getVerifyKey(), {
    issuer: ISSUER,
    audience: AUDIENCE,
    algorithms: ['RS256'],
  });
  return payload as FitTokenClaims;
}

/**
 * Verify a token's signature and claims but allow it to be expired.
 * Used for token refresh — we accept tokens that expired within the grace window.
 */
export async function verifyTokenAllowExpired(
  token: string,
  maxAgeSeconds: number = 7 * 86400, // 7 days
): Promise<FitTokenClaims> {
  const { payload } = await jwtVerify(token, getVerifyKey(), {
    issuer: ISSUER,
    audience: AUDIENCE,
    algorithms: ['RS256'],
    // Allow expired tokens by setting a generous clockTolerance
    clockTolerance: maxAgeSeconds,
  });
  return payload as FitTokenClaims;
}

export { ISSUER, AUDIENCE };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function durationToSeconds(dur: string): number {
  const match = dur.match(/^(\d+)(s|m|h|d)$/);
  if (!match) return 3600;
  const n = parseInt(match[1], 10);
  const unit = match[2];
  const multipliers: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
  return n * (multipliers[unit] ?? 3600);
}
