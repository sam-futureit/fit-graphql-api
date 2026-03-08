import { config } from '../config.js';
import { connectWiseLimiter } from '../rate-limiter.js';
import { tenantCache } from '../cache.js';
import { getCompanyByIdentifier, authHeader } from './connectwise.js';

// 5 minutes — contacts don't change very often
const CONTACTS_CACHE_TTL = 5 * 60 * 1000;

export interface ConnectWiseContact {
  id: number;
  firstName?: string;
  lastName?: string;
  title?: string;
  company?: { identifier: string; name: string };
  site?: { name: string };
  department?: { name: string };
  communicationItems?: Array<{
    type: { name: string };
    value: string;
    defaultFlag?: boolean;
    communicationType: string;
  }>;
  inactiveFlag?: boolean;
  types?: Array<{ name: string }>;
}

/**
 * Fetch active contacts for a company from ConnectWise Manage.
 */
export async function getContacts(
  companyIdentifier: string,
): Promise<ConnectWiseContact[]> {
  const cacheKey = `cw-contacts:${companyIdentifier}`;
  const cached = await tenantCache.get<ConnectWiseContact[]>(cacheKey);
  if (cached) return cached;

  const company = await getCompanyByIdentifier(companyIdentifier);
  if (!company) return [];

  const contacts = await connectWiseLimiter.execute(async () => {
    const url = new URL(
      `/v4_6_release/apis/3.0/company/contacts`,
      config.connectWise.baseUrl,
    );

    url.searchParams.set(
      'conditions',
      `company/id=${company.id} AND inactiveFlag=false`,
    );
    url.searchParams.set(
      'fields',
      'id,firstName,lastName,title,company/identifier,company/name,site/name,department/name,communicationItems,inactiveFlag,types',
    );
    url.searchParams.set('pageSize', '1000');
    url.searchParams.set('orderBy', 'firstName asc');

    const response = await fetch(url, {
      headers: {
        Authorization: authHeader(),
        'Content-Type': 'application/json',
        clientId: config.connectWise.clientId,
      },
    });

    if (!response.ok) {
      throw new Error(
        `ConnectWise contacts API error: ${response.status} ${response.statusText}`,
      );
    }

    return response.json() as Promise<ConnectWiseContact[]>;
  });

  console.log(
    `[connectwise] Fetched ${contacts.length} contacts for ${companyIdentifier}`,
  );
  await tenantCache.set(cacheKey, contacts, CONTACTS_CACHE_TTL);
  return contacts;
}
