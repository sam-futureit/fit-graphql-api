import { config } from '../config.js';
import { connectWiseLimiter } from '../rate-limiter.js';
import { tenantCache } from '../cache.js';
import { getCompanyByIdentifier, authHeader } from './connectwise.js';

// 2 minutes — tickets change frequently
const TICKETS_CACHE_TTL = 2 * 60 * 1000;

export interface ConnectWiseTicket {
  id: number;
  summary: string;
  board?: { name: string };
  status?: { name: string };
  company?: { identifier: string; name: string };
  contact?: { name: string };
  contactName?: string;
  contactEmailAddress?: string;
  site?: { name: string };
  type?: { name: string };
  subType?: { name: string };
  priority?: { name: string };
  severity?: 'Low' | 'Medium' | 'High';
  impact?: 'Low' | 'Medium' | 'High';
  owner?: { identifier: string; name: string };
  resources?: string;
  closedFlag?: boolean;
  closedDate?: string;
  dateResolved?: string;
  dateResponded?: string;
  requiredDate?: string;
  actualHours?: number;
  _info?: Record<string, string>;
}

/**
 * Fetch open service tickets for a company from ConnectWise Manage.
 */
export async function getTickets(
  companyIdentifier: string,
  options?: { closedFlag?: boolean },
): Promise<ConnectWiseTicket[]> {
  const includeClosed = options?.closedFlag ?? false;
  const cacheKey = `cw-tickets:${companyIdentifier}:closed=${includeClosed}`;
  const cached = await tenantCache.get<ConnectWiseTicket[]>(cacheKey);
  if (cached) return cached;

  const company = await getCompanyByIdentifier(companyIdentifier);
  if (!company) return [];

  const tickets = await connectWiseLimiter.execute(async () => {
    const url = new URL(
      `/v4_6_release/apis/3.0/service/tickets`,
      config.connectWise.baseUrl,
    );

    const conditions = [`company/id=${company.id}`, 'board/name="Service"'];
    if (!includeClosed) {
      conditions.push('closedFlag=false');
    }
    url.searchParams.set('conditions', conditions.join(' AND '));
    url.searchParams.set(
      'fields',
      'id,summary,board/name,status/name,company/identifier,company/name,contact/name,contactName,contactEmailAddress,site/name,type/name,subType/name,priority/name,severity,impact,owner/identifier,owner/name,resources,closedFlag,closedDate,dateResolved,dateResponded,requiredDate,actualHours,_info',
    );
    url.searchParams.set('pageSize', '1000');
    url.searchParams.set('orderBy', 'id desc');

    const response = await fetch(url, {
      headers: {
        Authorization: authHeader(),
        'Content-Type': 'application/json',
        clientId: config.connectWise.clientId,
      },
    });

    if (!response.ok) {
      throw new Error(
        `ConnectWise tickets API error: ${response.status} ${response.statusText}`,
      );
    }

    return response.json() as Promise<ConnectWiseTicket[]>;
  });

  console.log(
    `[connectwise] Fetched ${tickets.length} tickets for ${companyIdentifier} (includeClosed=${includeClosed})`,
  );
  await tenantCache.set(cacheKey, tickets, TICKETS_CACHE_TTL);
  return tickets;
}

/**
 * Fetch a single ticket by ID.
 */
export async function getTicketById(
  ticketId: number,
): Promise<ConnectWiseTicket | null> {
  const cacheKey = `cw-ticket:${ticketId}`;
  const cached = await tenantCache.get<ConnectWiseTicket | null>(cacheKey);
  if (cached !== undefined) return cached;

  const ticket = await connectWiseLimiter.execute(async () => {
    const url = new URL(
      `/v4_6_release/apis/3.0/service/tickets/${ticketId}`,
      config.connectWise.baseUrl,
    );

    const response = await fetch(url, {
      headers: {
        Authorization: authHeader(),
        'Content-Type': 'application/json',
        clientId: config.connectWise.clientId,
      },
    });

    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(
        `ConnectWise ticket API error: ${response.status} ${response.statusText}`,
      );
    }

    return response.json() as Promise<ConnectWiseTicket>;
  });

  await tenantCache.set(cacheKey, ticket, TICKETS_CACHE_TTL);
  return ticket;
}

export interface ConnectWiseTicketNote {
  id: number;
  text: string;
  detailDescriptionFlag?: boolean;
  internalAnalysisFlag?: boolean;
  resolutionFlag?: boolean;
  internalFlag?: boolean;
  externalFlag?: boolean;
  member?: { identifier: string; name: string };
  contact?: { name: string };
  createdBy?: string;
  dateCreated?: string;
}

/**
 * Fetch notes for a ticket. Only returns external (customer-visible) notes
 * unless includeInternal is true.
 */
export async function getTicketNotes(
  ticketId: number,
  options?: { includeInternal?: boolean },
): Promise<ConnectWiseTicketNote[]> {
  const includeInternal = options?.includeInternal ?? false;
  const cacheKey = `cw-ticket-notes:${ticketId}:internal=${includeInternal}`;
  const cached = await tenantCache.get<ConnectWiseTicketNote[]>(cacheKey);
  if (cached) return cached;

  const notes = await connectWiseLimiter.execute(async () => {
    const url = new URL(
      `/v4_6_release/apis/3.0/service/tickets/${ticketId}/notes`,
      config.connectWise.baseUrl,
    );
    url.searchParams.set(
      'fields',
      'id,text,detailDescriptionFlag,internalAnalysisFlag,resolutionFlag,internalFlag,externalFlag,member/identifier,member/name,contact/name,createdBy,dateCreated',
    );
    url.searchParams.set('pageSize', '1000');
    url.searchParams.set('orderBy', 'id asc');

    const response = await fetch(url, {
      headers: {
        Authorization: authHeader(),
        'Content-Type': 'application/json',
        clientId: config.connectWise.clientId,
      },
    });

    if (!response.ok) {
      throw new Error(
        `ConnectWise ticket notes API error: ${response.status} ${response.statusText}`,
      );
    }

    return response.json() as Promise<ConnectWiseTicketNote[]>;
  });

  // Filter to external-only for client portal users
  // Exclude any note marked as internal, even if it also has other flags set
  const filtered = includeInternal
    ? notes
    : notes.filter((n) => !n.internalFlag && !n.internalAnalysisFlag && (n.externalFlag || n.detailDescriptionFlag));

  await tenantCache.set(cacheKey, filtered, TICKETS_CACHE_TTL);
  return filtered;
}
