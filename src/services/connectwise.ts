import { config } from '../config.js';
import { connectWiseLimiter } from '../rate-limiter.js';
import { tenantCache } from '../cache.js';

interface ConnectWiseCompany {
  id: number;
  identifier: string;
  name: string;
  customFields?: Array<{
    id: number;
    caption: string;
    value: string;
  }>;
}

export function authHeader(): string {
  const credentials = `${config.connectWise.companyId}+${config.connectWise.publicKey}:${config.connectWise.privateKey}`;
  return `Basic ${Buffer.from(credentials).toString('base64')}`;
}

// 1 hour — company custom fields change infrequently
const COMPANY_CACHE_TTL = 60 * 60 * 1000;

export async function getCompanyByIdentifier(
  companyIdentifier: string,
): Promise<ConnectWiseCompany | null> {
  const cacheKey = `cw-company:${companyIdentifier}`;
  const cached = await tenantCache.get<ConnectWiseCompany | null>(cacheKey);
  if (cached !== undefined) return cached;

  const result = await connectWiseLimiter.execute(async () => {
    const url = new URL(
      `/v4_6_release/apis/3.0/company/companies`,
      config.connectWise.baseUrl,
    );
    url.searchParams.set('conditions', `identifier="${companyIdentifier}"`);
    url.searchParams.set('fields', 'id,identifier,name,customFields');

    const response = await fetch(url, {
      headers: {
        Authorization: authHeader(),
        'Content-Type': 'application/json',
        clientId: config.connectWise.clientId,
      },
    });

    if (!response.ok) {
      throw new Error(
        `ConnectWise API error: ${response.status} ${response.statusText}`,
      );
    }

    const companies: ConnectWiseCompany[] = await response.json();
    return companies[0] ?? null;
  });

  await tenantCache.set(cacheKey, result, COMPANY_CACHE_TTL);
  return result;
}

// 5 minutes for configuration data
const CONFIGURATIONS_CACHE_TTL = 5 * 60 * 1000;

export interface ConnectWiseConfiguration {
  id: number;
  name: string;
  type?: { name: string };
  status?: { name: string };
  company?: { identifier: string; name: string };
  contact?: { name: string };
  site?: { name: string };
  serialNumber?: string;
  manufacturer?: { name: string };
  model?: string;
  osType?: string;
  osInfo?: string;
  installedBy?: string;
  installationDate?: string;
  purchaseDate?: string;
  warrantyExpirationDate?: string;
  lastLoginName?: string;
}

/**
 * Fetch CWM configurations (hardware assets) for a company.
 */
export async function getConfigurations(
  companyIdentifier: string,
): Promise<ConnectWiseConfiguration[]> {
  const cacheKey = `cw-configs:${companyIdentifier}`;
  const cached = await tenantCache.get<ConnectWiseConfiguration[]>(cacheKey);
  if (cached) return cached;

  const company = await getCompanyByIdentifier(companyIdentifier);
  if (!company) return [];

  const configs = await connectWiseLimiter.execute(async () => {
    const url = new URL(
      `/v4_6_release/apis/3.0/company/configurations`,
      config.connectWise.baseUrl,
    );
    url.searchParams.set('conditions', `company/id=${company.id}`);
    url.searchParams.set(
      'fields',
      'id,name,type/name,status/name,contact/name,site/name,serialNumber,manufacturer/name,model,osType,osInfo,installationDate,purchaseDate,warrantyExpirationDate,lastLoginName',
    );
    url.searchParams.set('pageSize', '1000');
    url.searchParams.set('orderBy', 'name asc');

    const response = await fetch(url, {
      headers: {
        Authorization: authHeader(),
        'Content-Type': 'application/json',
        clientId: config.connectWise.clientId,
      },
    });

    if (!response.ok) {
      throw new Error(`ConnectWise configs API error: ${response.status} ${response.statusText}`);
    }

    return response.json() as Promise<ConnectWiseConfiguration[]>;
  });

  console.log(`[connectwise] Fetched ${configs.length} configurations for ${companyIdentifier}`);
  await tenantCache.set(cacheKey, configs, CONFIGURATIONS_CACHE_TTL);
  return configs;
}

export async function getCippDefaultDomainName(
  companyIdentifier: string,
): Promise<string | null> {
  const company = await getCompanyByIdentifier(companyIdentifier);
  if (!company) return null;

  // Match case-insensitively — the summary field uses "CIPP_DefaultDomainName"
  // while the company details field uses "CIPP_defaultDomainName"
  const field = company.customFields?.find(
    (f) => f.caption.toLowerCase() === 'cipp_defaultdomainname',
  );
  return field?.value ?? null;
}
