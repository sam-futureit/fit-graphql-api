import { config } from '../config.js';
import { cippLimiter } from '../rate-limiter.js';
import { tenantCache } from '../cache.js';

export interface CippAppRegistration {
  clientId: string;
  tenantId: string;
  certificateThumbprint: string;
  displayName: string;
}

interface CippTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
}

// Graph API application response shape (subset of fields we care about)
interface GraphApplication {
  appId: string;
  displayName: string;
  keyCredentials?: Array<{
    customKeyIdentifier?: string;
    thumbprint?: string;
    displayName?: string;
    endDateTime?: string;
    type?: string;
    usage?: string;
  }>;
}

const CIPP_TOKEN_CACHE_KEY = 'cipp-token';

async function getCippAccessToken(): Promise<string> {
  const cached = await tenantCache.get<string>(CIPP_TOKEN_CACHE_KEY);
  if (cached) return cached;

  const tokenUrl = `https://login.microsoftonline.com/${config.cipp.tenantId}/oauth2/v2.0/token`;

  const scope = config.cipp.scope || `api://${config.cipp.clientId}/.default`;

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: config.cipp.clientId,
    client_secret: config.cipp.clientSecret,
    scope,
  });

  const response = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });

  if (!response.ok) {
    const errorBody = await response.text();
    console.error('CIPP token error body:', errorBody);
    throw new Error(`CIPP token error: ${response.status} ${response.statusText}`);
  }

  const data: CippTokenResponse = await response.json();
  const ttlMs = (data.expires_in - 60) * 1000;
  await tenantCache.set(CIPP_TOKEN_CACHE_KEY, data.access_token, ttlMs);
  return data.access_token;
}

/**
 * Query CIPP's Graph proxy to list Entra app registrations for a tenant,
 * then find the "FIT CLIENT PORTAL" app and extract its credentials.
 *
 * Uses /api/ListGraphRequest with Endpoint=applications (Graph v1.0).
 */
// 24 hours — app registrations rarely change
const APP_REGISTRATION_CACHE_TTL = 24 * 60 * 60 * 1000;

// 5 minutes for device data
const DEVICES_CACHE_TTL = 5 * 60 * 1000;

export interface CippManagedDevice {
  id: string;
  deviceName: string;
  managedDeviceOwnerType: string;
  operatingSystem: string;
  osVersion: string;
  complianceState: string;
  lastSyncDateTime: string;
  enrolledDateTime: string;
  userPrincipalName: string;
  userDisplayName: string;
  manufacturer: string;
  model: string;
  serialNumber: string;
  deviceType: string;
}

/**
 * Fetch Intune managed devices for a tenant via CIPP's Graph proxy.
 * If CIPP is too slow, this can be swapped to direct Graph API calls
 * using the tenant's own app registration + certificate auth.
 */
export async function getManagedDevices(
  cippDefaultDomainName: string,
): Promise<CippManagedDevice[]> {
  const cacheKey = `cipp-devices:${cippDefaultDomainName}`;
  const cached = await tenantCache.get<CippManagedDevice[]>(cacheKey);
  if (cached) return cached;

  const devices = await cippLimiter.execute(async () => {
    const token = await getCippAccessToken();

    const url = new URL('/api/ListGraphRequest', config.cipp.apiUrl);
    url.searchParams.set('tenantFilter', cippDefaultDomainName);
    url.searchParams.set('Endpoint', 'deviceManagement/managedDevices');
    url.searchParams.set(
      '$select',
      'id,deviceName,managedDeviceOwnerType,operatingSystem,osVersion,complianceState,lastSyncDateTime,enrolledDateTime,userPrincipalName,userDisplayName,manufacturer,model,serialNumber,deviceType',
    );
    url.searchParams.set('$top', '999');

    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
      throw new Error(`CIPP devices API error: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();
    const results: CippManagedDevice[] = Array.isArray(data)
      ? data
      : (data?.value ?? data?.Results ?? []);

    console.log(`[cipp] Fetched ${results.length} managed devices for ${cippDefaultDomainName}`);
    return results;
  });

  await tenantCache.set(cacheKey, devices, DEVICES_CACHE_TTL);
  return devices;
}

// ---------------------------------------------------------------------------
// Standards compliance
// ---------------------------------------------------------------------------

// 15 minutes for standards data (changes infrequently, but we want reasonably fresh data)
const STANDARDS_CACHE_TTL = 15 * 60 * 1000;

/**
 * A single CIPP standard applied to a tenant.
 * The shape is derived from CIPP's /api/ListStandards response.
 */
export interface CippStandard {
  displayName: string;
  standardName: string;
  appliedBy: string;
  settings: Record<string, unknown>;
}

/**
 * A device compliance entry from CIPP's /api/ListAllTenantDeviceCompliance.
 */
export interface CippDeviceCompliance {
  deviceName: string;
  userPrincipalName: string;
  complianceState: string;
  operatingSystem: string;
  osVersion: string;
  lastSyncDateTime: string;
  deviceId: string;
  manufacturer: string;
  model: string;
}

/**
 * Fetch configured CIPP standards for a tenant.
 * Returns the list of standards applied to this tenant,
 * each with its settings/policy checks.
 */
export async function getStandards(
  cippDefaultDomainName: string,
): Promise<CippStandard[]> {
  const cacheKey = `cipp-standards:${cippDefaultDomainName}`;
  const cached = await tenantCache.get<CippStandard[]>(cacheKey);
  if (cached) return cached;

  const standards = await cippLimiter.execute(async () => {
    const token = await getCippAccessToken();

    const url = new URL('/api/ListStandards', config.cipp.apiUrl);
    url.searchParams.set('TenantFilter', cippDefaultDomainName);

    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
      throw new Error(`CIPP standards API error: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();
    const results: CippStandard[] = Array.isArray(data)
      ? data
      : (data?.value ?? data?.Results ?? []);

    console.log(`[cipp] Fetched ${results.length} standards for ${cippDefaultDomainName}`);
    return results;
  });

  await tenantCache.set(cacheKey, standards, STANDARDS_CACHE_TTL);
  return standards;
}

/**
 * Fetch detailed device compliance data for a tenant via CIPP.
 * This gives richer compliance detail than the basic managedDevices endpoint.
 */
export async function getDeviceCompliance(
  cippDefaultDomainName: string,
): Promise<CippDeviceCompliance[]> {
  const cacheKey = `cipp-device-compliance:${cippDefaultDomainName}`;
  const cached = await tenantCache.get<CippDeviceCompliance[]>(cacheKey);
  if (cached) return cached;

  const devices = await cippLimiter.execute(async () => {
    const token = await getCippAccessToken();

    const url = new URL('/api/ListAllTenantDeviceCompliance', config.cipp.apiUrl);
    url.searchParams.set('TenantFilter', cippDefaultDomainName);

    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
      throw new Error(`CIPP device compliance API error: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();
    const results: CippDeviceCompliance[] = Array.isArray(data)
      ? data
      : (data?.value ?? data?.Results ?? []);

    console.log(`[cipp] Fetched ${results.length} device compliance entries for ${cippDefaultDomainName}`);
    return results;
  });

  await tenantCache.set(cacheKey, devices, DEVICES_CACHE_TTL);
  return devices;
}

export async function getClientAppRegistration(
  cippDefaultDomainName: string,
): Promise<CippAppRegistration | null> {
  const cacheKey = `cipp-app:${cippDefaultDomainName}`;
  const cached = await tenantCache.get<CippAppRegistration | null>(cacheKey);
  if (cached !== undefined) return cached;

  const result = await cippLimiter.execute(async () => {
    const token = await getCippAccessToken();

    const url = new URL('/api/ListGraphRequest', config.cipp.apiUrl);
    url.searchParams.set('tenantFilter', cippDefaultDomainName);
    url.searchParams.set('Endpoint', 'applications');
    url.searchParams.set('$select', 'appId,displayName,keyCredentials');
    url.searchParams.set('$count', 'true');
    url.searchParams.set('$top', '999');

    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
      throw new Error(`CIPP API error: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();

    // Response may be an array directly or have a value/Results property
    const applications: GraphApplication[] = Array.isArray(data)
      ? data
      : (data?.value ?? data?.Results ?? []);

    console.log(`[cipp] Raw response type: ${Array.isArray(data) ? 'array' : typeof data}, keys: ${Array.isArray(data) ? '(array)' : Object.keys(data ?? {}).join(',')}`);
    console.log(`[cipp] Applications for ${cippDefaultDomainName} (${applications.length} total):`,
      applications.map((a) => a.displayName).join(', ') || '(none)');

    const targetName = config.clientPortalAppName.toLowerCase();
    const portalApp = applications.find(
      (app) => app.displayName?.toLowerCase() === targetName,
    );

    if (!portalApp) return null;

    // Extract certificate thumbprint from keyCredentials
    const now = new Date();
    const validCert = portalApp.keyCredentials?.find((cred) => {
      if (cred.endDateTime) {
        return new Date(cred.endDateTime) > now;
      }
      return true;
    });

    const thumbprint = validCert?.customKeyIdentifier ?? validCert?.thumbprint ?? '';

    // Entra accepts both domain and GUID in the /authorize URL path.
    return {
      clientId: portalApp.appId,
      tenantId: cippDefaultDomainName,
      certificateThumbprint: thumbprint,
      displayName: portalApp.displayName,
    } as CippAppRegistration;
  });

  await tenantCache.set(cacheKey, result, APP_REGISTRATION_CACHE_TTL);
  return result;
}
