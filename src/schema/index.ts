import { GraphQLError } from 'graphql';
import { builder } from '../builder.js';
import { config } from '../config.js';
import { resolveTenantMappings, requireTenantAccess } from '../context.js';
import { exchangeAuthCode, authenticateWithCertificate } from '../services/token-exchange.js';
import { verifyTokenAllowExpired, issueToken } from '../auth/token.js';
import { getUnifiedAssets, type UnifiedAsset } from '../services/assets.js';
import {
  getTickets,
  getTicketById,
  getTicketNotes,
  type ConnectWiseTicket as CWTicket,
  type ConnectWiseTicketNote as CWTicketNote,
} from '../services/tickets.js';
import {
  getContacts,
  type ConnectWiseContact as CWContact,
} from '../services/contacts.js';
import {
  getStandards,
  getManagedDevices,
  type CippStandard as CippStandardShape,
  type CippManagedDevice,
} from '../services/cipp.js';
import type { AssetWarning as AssetWarningShape } from '../services/asset-warnings.js';
import { Scopes } from '../auth/token.js';

// Register report types & resolvers (modular schema extension)
import './reports.js';
import './templates.js';

// -- ConnectWise Ticket type --

const ConnectWiseTicket = builder.objectRef<CWTicket>('ConnectWiseTicket');

ConnectWiseTicket.implement({
  fields: (t) => ({
    id: t.exposeInt('id'),
    summary: t.exposeString('summary'),
    board: t.string({ resolve: (p) => p.board?.name ?? '' }),
    status: t.string({ resolve: (p) => p.status?.name ?? '' }),
    priority: t.string({ resolve: (p) => p.priority?.name ?? '' }),
    severity: t.string({ nullable: true, resolve: (p) => p.severity ?? null }),
    impact: t.string({ nullable: true, resolve: (p) => p.impact ?? null }),
    contactName: t.string({ resolve: (p) => p.contactName || p.contact?.name || '' }),
    contactEmail: t.string({ resolve: (p) => p.contactEmailAddress || '' }),
    siteName: t.string({ resolve: (p) => p.site?.name ?? '' }),
    typeName: t.string({ resolve: (p) => p.type?.name ?? '' }),
    subTypeName: t.string({ resolve: (p) => p.subType?.name ?? '' }),
    owner: t.string({ resolve: (p) => p.owner?.name ?? '' }),
    resources: t.string({ resolve: (p) => p.resources ?? '' }),
    closedFlag: t.boolean({ resolve: (p) => p.closedFlag ?? false }),
    closedDate: t.string({ nullable: true, resolve: (p) => p.closedDate ?? null }),
    requiredDate: t.string({ nullable: true, resolve: (p) => p.requiredDate ?? null }),
    dateEntered: t.string({
      resolve: (p) => p._info?.dateEntered ?? '',
    }),
    lastUpdated: t.string({
      resolve: (p) => p._info?.lastUpdated ?? '',
    }),
    actualHours: t.float({ nullable: true, resolve: (p) => p.actualHours ?? null }),
  }),
});

// -- Ticket Note type --

const TicketNote = builder.objectRef<CWTicketNote>('TicketNote');

TicketNote.implement({
  fields: (t) => ({
    id: t.exposeInt('id'),
    text: t.string({ resolve: (p) => p.text ?? '' }),
    createdBy: t.string({ resolve: (p) => p.createdBy ?? '' }),
    dateCreated: t.string({ resolve: (p) => p.dateCreated ?? '' }),
    isDescription: t.boolean({ resolve: (p) => p.detailDescriptionFlag ?? false }),
    isResolution: t.boolean({ resolve: (p) => p.resolutionFlag ?? false }),
  }),
});

// -- Contact type --

interface ResolvedContact {
  id: number;
  firstName: string;
  lastName: string;
  fullName: string;
  title: string;
  email: string;
  phone: string;
  siteName: string;
  department: string;
  types: string[];
}

function resolveContact(c: CWContact): ResolvedContact {
  const comms = c.communicationItems ?? [];
  const email = comms.find((ci) => ci.communicationType === 'Email')?.value ?? '';
  const phone =
    comms.find((ci) => ci.communicationType === 'Phone' && ci.defaultFlag)?.value ??
    comms.find((ci) => ci.communicationType === 'Phone')?.value ??
    '';
  return {
    id: c.id,
    firstName: c.firstName ?? '',
    lastName: c.lastName ?? '',
    fullName: [c.firstName, c.lastName].filter(Boolean).join(' '),
    title: c.title ?? '',
    email,
    phone,
    siteName: c.site?.name ?? '',
    department: c.department?.name ?? '',
    types: c.types?.map((t) => t.name) ?? [],
  };
}

const Contact = builder.objectRef<ResolvedContact>('Contact');

Contact.implement({
  fields: (t) => ({
    id: t.exposeInt('id'),
    firstName: t.exposeString('firstName'),
    lastName: t.exposeString('lastName'),
    fullName: t.exposeString('fullName'),
    title: t.exposeString('title'),
    email: t.exposeString('email'),
    phone: t.exposeString('phone'),
    siteName: t.exposeString('siteName'),
    department: t.exposeString('department'),
    types: t.exposeStringList('types'),
  }),
});

// -- Client Login Info type --

const ClientLoginInfo = builder.objectRef<{
  loginUrl: string;
  companyName: string;
  cippDomain: string;
  hasPortalRegistration: boolean;
}>('ClientLoginInfo');

ClientLoginInfo.implement({
  fields: (t) => ({
    loginUrl: t.exposeString('loginUrl'),
    companyName: t.exposeString('companyName'),
    cippDomain: t.exposeString('cippDomain'),
    hasPortalRegistration: t.exposeBoolean('hasPortalRegistration'),
  }),
});

// -- Auth Result type --

const AuthResult = builder.objectRef<{
  accessToken: string;
  expiresIn: number;
  displayName: string;
}>('AuthResult');

AuthResult.implement({
  fields: (t) => ({
    accessToken: t.exposeString('accessToken'),
    expiresIn: t.exposeInt('expiresIn'),
    displayName: t.exposeString('displayName'),
  }),
});

// -- Asset Warning type --

const AssetWarning = builder.objectRef<AssetWarningShape>('AssetWarning');

AssetWarning.implement({
  fields: (t) => ({
    code: t.exposeString('code'),
    severity: t.exposeString('severity'),
    message: t.exposeString('message'),
  }),
});

// -- Unified Asset type (merged Intune + CWM) --

const Asset = builder.objectRef<UnifiedAsset>('Asset');

Asset.implement({
  fields: (t) => ({
    id: t.exposeString('id'),
    source: t.exposeString('source'),
    name: t.exposeString('name'),
    deviceType: t.exposeString('deviceType'),
    operatingSystem: t.exposeString('operatingSystem'),
    osVersion: t.exposeString('osVersion'),
    serialNumber: t.exposeString('serialNumber'),
    manufacturer: t.exposeString('manufacturer'),
    model: t.exposeString('model'),
    userPrincipalName: t.exposeString('userPrincipalName'),
    userDisplayName: t.exposeString('userDisplayName'),
    assignedContact: t.exposeString('assignedContact'),
    siteName: t.exposeString('siteName'),
    lastContactedDateTime: t.exposeString('lastContactedDateTime'),
    enrolledDateTime: t.exposeString('enrolledDateTime'),
    warrantyExpiry: t.exposeString('warrantyExpiry'),
    installDate: t.exposeString('installDate'),
    purchaseDate: t.exposeString('purchaseDate'),
    complianceState: t.exposeString('complianceState'),
    cwmId: t.exposeInt('cwmId'),
    cwmStatus: t.exposeString('cwmStatus'),
    warnings: t.field({
      type: [AssetWarning],
      resolve: (parent) => parent.warnings,
    }),
  }),
});

// -- CIPP Standard type --

const CippStandard = builder.objectRef<CippStandardShape>('CippStandard');

CippStandard.implement({
  fields: (t) => ({
    displayName: t.exposeString('displayName'),
    standardName: t.exposeString('standardName'),
    appliedBy: t.exposeString('appliedBy'),
    settingsJson: t.string({
      resolve: (p) => JSON.stringify(p.settings ?? {}),
    }),
  }),
});

// -- CIPP Device Compliance type --

const CippDeviceComplianceEntry = builder.objectRef<CippManagedDevice>('CippDeviceCompliance');

CippDeviceComplianceEntry.implement({
  fields: (t) => ({
    deviceId: t.string({ resolve: (d) => d.id }),
    deviceName: t.exposeString('deviceName'),
    userPrincipalName: t.exposeString('userPrincipalName'),
    complianceState: t.exposeString('complianceState'),
    operatingSystem: t.exposeString('operatingSystem'),
    osVersion: t.exposeString('osVersion'),
    lastSyncDateTime: t.exposeString('lastSyncDateTime'),
    manufacturer: t.exposeString('manufacturer'),
    model: t.exposeString('model'),
  }),
});

// -- Queries --

builder.queryType({
  fields: (t) => ({
    generateLoginUrl: t.field({
      type: ClientLoginInfo,
      args: {
        connectWiseCompanyId: t.arg.string({ required: true }),
      },
      resolve: async (_root, args) => {
        const redirectUri = encodeURIComponent(config.clientPortalRedirectUri);

        // Admin login uses the MSP's own Entra app registration
        if (args.connectWiseCompanyId.toUpperCase() === 'ADMIN') {
          const { clientId, tenantId } = config.mspEntra;
          if (!clientId || clientId === 'CLIENT_ID_HERE') {
            throw new GraphQLError('Admin login is not configured');
          }

          const loginUrl =
            `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/authorize` +
            `?client_id=${clientId}` +
            `&response_type=code` +
            `&redirect_uri=${redirectUri}` +
            `&scope=openid%20profile%20email` +
            `&state=ADMIN`;

          return {
            loginUrl,
            companyName: 'ADMIN',
            cippDomain: '',
            hasPortalRegistration: true,
          };
        }

        const mappings = await resolveTenantMappings(args.connectWiseCompanyId);

        if (!mappings.clientPortal) {
          throw new GraphQLError(
            `No client portal app registration found for company: ${args.connectWiseCompanyId}`,
          );
        }

        const loginUrl =
          `https://login.microsoftonline.com/${mappings.clientPortal.tenantId}/oauth2/v2.0/authorize` +
          `?client_id=${mappings.clientPortal.clientId}` +
          `&response_type=code` +
          `&redirect_uri=${redirectUri}` +
          `&scope=openid%20profile%20email` +
          `&state=${args.connectWiseCompanyId}`;

        return {
          loginUrl,
          companyName: args.connectWiseCompanyId,
          cippDomain: mappings.cippDefaultDomainName,
          hasPortalRegistration: true,
        };
      },
    }),

    tickets: t.field({
      type: [ConnectWiseTicket],
      authScopes: { hasScope: Scopes.TICKETS_READ },
      args: {
        connectWiseCompanyId: t.arg.string({ required: true }),
        includeClosed: t.arg.boolean({ required: false }),
      },
      resolve: async (_root, args, context) => {
        requireTenantAccess(context, args.connectWiseCompanyId);
        return getTickets(args.connectWiseCompanyId, {
          closedFlag: args.includeClosed ?? false,
        });
      },
    }),

    ticket: t.field({
      type: ConnectWiseTicket,
      nullable: true,
      authScopes: { hasScope: Scopes.TICKETS_READ },
      args: {
        ticketId: t.arg.int({ required: true }),
        connectWiseCompanyId: t.arg.string({ required: true }),
      },
      resolve: async (_root, args, context) => {
        requireTenantAccess(context, args.connectWiseCompanyId);
        return getTicketById(args.ticketId);
      },
    }),

    ticketNotes: t.field({
      type: [TicketNote],
      authScopes: { hasScope: Scopes.TICKETS_READ },
      args: {
        ticketId: t.arg.int({ required: true }),
        connectWiseCompanyId: t.arg.string({ required: true }),
      },
      resolve: async (_root, args, context) => {
        requireTenantAccess(context, args.connectWiseCompanyId);
        const isAdmin = context.scopes.includes(Scopes.ADMIN);
        return getTicketNotes(args.ticketId, { includeInternal: isAdmin });
      },
    }),

    contacts: t.field({
      type: [Contact],
      authScopes: { hasScope: Scopes.USERS_READ },
      args: {
        connectWiseCompanyId: t.arg.string({ required: true }),
      },
      resolve: async (_root, args, context) => {
        requireTenantAccess(context, args.connectWiseCompanyId);
        const raw = await getContacts(args.connectWiseCompanyId);
        return raw.map(resolveContact);
      },
    }),

    assets: t.field({
      type: [Asset],
      authScopes: { hasScope: Scopes.ASSETS_READ },
      args: {
        connectWiseCompanyId: t.arg.string({ required: true }),
      },
      resolve: async (_root, args, context) => {
        // Check tenant access — returns grant with cached data, or null for admin
        const grant = requireTenantAccess(context, args.connectWiseCompanyId);

        // Use tenant data from JWT if available, otherwise resolve from source
        if (grant?.cippDomain) {
          return getUnifiedAssets(grant.cippDomain, args.connectWiseCompanyId);
        }

        // Admin users or missing data in token: resolve from source
        const mappings = await resolveTenantMappings(args.connectWiseCompanyId);
        return getUnifiedAssets(mappings.cippDefaultDomainName, args.connectWiseCompanyId);
      },
    }),

    standards: t.field({
      type: [CippStandard],
      authScopes: { hasScope: Scopes.ASSETS_READ },
      args: {
        connectWiseCompanyId: t.arg.string({ required: true }),
      },
      resolve: async (_root, args, context) => {
        const grant = requireTenantAccess(context, args.connectWiseCompanyId);

        if (grant?.cippDomain) {
          return getStandards(grant.cippDomain);
        }

        const mappings = await resolveTenantMappings(args.connectWiseCompanyId);
        return getStandards(mappings.cippDefaultDomainName);
      },
    }),

    deviceCompliance: t.field({
      type: [CippDeviceComplianceEntry],
      authScopes: { hasScope: Scopes.ASSETS_READ },
      args: {
        connectWiseCompanyId: t.arg.string({ required: true }),
      },
      resolve: async (_root, args, context) => {
        const grant = requireTenantAccess(context, args.connectWiseCompanyId);

        if (grant?.cippDomain) {
          return getManagedDevices(grant.cippDomain);
        }

        const mappings = await resolveTenantMappings(args.connectWiseCompanyId);
        return getManagedDevices(mappings.cippDefaultDomainName);
      },
    }),
  }),
});

// -- Mutations --

builder.mutationType({
  fields: (t) => ({
    exchangeAuthCode: t.field({
      type: AuthResult,
      args: {
        code: t.arg.string({ required: true }),
        connectWiseCompanyId: t.arg.string({ required: true }),
      },
      resolve: async (_root, args) => {
        try {
          return await exchangeAuthCode(args.code, args.connectWiseCompanyId);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Token exchange failed';
          throw new GraphQLError(message);
        }
      },
    }),

    refreshToken: t.field({
      type: AuthResult,
      args: {
        token: t.arg.string({ required: true }),
      },
      resolve: async (_root, args) => {
        try {
          const claims = await verifyTokenAllowExpired(args.token);

          const result = await issueToken({
            sub: claims.sub!,
            name: claims.name,
            email: claims.email,
            authMethod: claims.authMethod,
            scopes: claims.scopes,
            tenants: claims.tenants,
            expiresIn: claims.authMethod === 'certificate' ? '24h' : '1h',
          });

          return {
            accessToken: result.token,
            expiresIn: result.expiresIn,
            displayName: claims.name ?? claims.email ?? claims.sub ?? '',
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Token refresh failed';
          throw new GraphQLError(message);
        }
      },
    }),

    authenticateWithCertificate: t.field({
      type: AuthResult,
      args: {
        assertion: t.arg.string({ required: true }),
      },
      resolve: async (_root, args) => {
        try {
          return await authenticateWithCertificate(args.assertion);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Certificate authentication failed';
          throw new GraphQLError(message);
        }
      },
    }),
  }),
});

export const schema = builder.toSchema();
