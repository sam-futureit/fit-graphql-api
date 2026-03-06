import { GraphQLError } from 'graphql';
import { builder } from '../builder.js';
import { config } from '../config.js';
import { resolveTenantMappings } from '../context.js';
import { exchangeAuthCode } from '../services/token-exchange.js';
import { getUnifiedAssets, type UnifiedAsset } from '../services/assets.js';
import type { AssetWarning as AssetWarningShape } from '../services/asset-warnings.js';

// -- ConnectWise Ticket type (extending what Mesh will generate) --

const ConnectWiseTicket = builder.objectRef<{
  id: number;
  summary: string;
  status: string;
  internalNotes: string | null;
}>('ConnectWiseTicket');

ConnectWiseTicket.implement({
  fields: (t) => ({
    id: t.exposeInt('id'),
    summary: t.exposeString('summary'),
    status: t.exposeString('status'),
    internalNotes: t.string({
      nullable: true,
      authScopes: { isMspStaff: true },
      unauthorizedResolver: () => null,
      resolve: (parent) => parent.internalNotes,
    }),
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

// -- Queries --

builder.queryType({
  fields: (t) => ({
    generateLoginUrl: t.field({
      type: ClientLoginInfo,
      args: {
        connectWiseCompanyId: t.arg.string({ required: true }),
      },
      resolve: async (_root, args) => {
        // Resolve the full mapping chain: CW company -> CIPP domain -> app registration
        const mappings = await resolveTenantMappings(
          args.connectWiseCompanyId,
        );

        // Client portal login requires the client's own Entra app registration.
        // The MSP app registration is NOT used here — that's for the admin portal.
        if (!mappings.clientPortal) {
          throw new GraphQLError(
            `No client portal app registration found for company: ${args.connectWiseCompanyId}`,
          );
        }

        const redirectUri = encodeURIComponent(config.clientPortalRedirectUri);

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
      authScopes: { isAuthenticated: true },
      resolve: (_root, _args, context) => {
        // TODO: Replace with real Mesh/ConnectWise data source
        return [
          {
            id: 1001,
            summary: `Mock ticket for tenant ${context.targetTenantId}`,
            status: 'Open',
            internalNotes: 'Internal: escalation pending',
          },
        ];
      },
    }),

    assets: t.field({
      type: [Asset],
      args: {
        connectWiseCompanyId: t.arg.string({ required: true }),
      },
      resolve: async (_root, args) => {
        const mappings = await resolveTenantMappings(args.connectWiseCompanyId);
        return getUnifiedAssets(mappings.cippDefaultDomainName, args.connectWiseCompanyId);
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
  }),
});

export const schema = builder.toSchema();
