import SchemaBuilder from '@pothos/core';
import ScopeAuthPlugin from '@pothos/plugin-scope-auth';
import type { AppContext } from './context.js';

export const builder = new SchemaBuilder<{
  Context: AppContext;
  AuthScopes: {
    isAuthenticated: boolean;
    isMspStaff: boolean;
    isAutomation: boolean;
    isClient: boolean;
    canReadFinancials: boolean;
  };
}>({
  plugins: [ScopeAuthPlugin],
  scopeAuth: {
    authScopes: (context) => ({
      isAuthenticated: !!context.currentUser.sub,
      isMspStaff: context.authProfile === 'msp_staff',
      isAutomation: context.authProfile === 'automation',
      isClient: context.authProfile === 'client',
      canReadFinancials:
        context.authProfile === 'msp_staff' &&
        context.roles.includes('Financials.Read'),
    }),
  },
});
