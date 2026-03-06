import SchemaBuilder from '@pothos/core';
import ScopeAuthPlugin from '@pothos/plugin-scope-auth';
import type { AppContext } from './context.js';
import { hasScope } from './auth/token.js';

export const builder = new SchemaBuilder<{
  Context: AppContext;
  AuthScopes: {
    isAuthenticated: boolean;
    hasScope: string;
  };
}>({
  plugins: [ScopeAuthPlugin],
  scopeAuth: {
    authScopes: (context) => ({
      isAuthenticated: context.authMethod !== 'anonymous',
      hasScope: (scope: string) => hasScope(context.scopes, scope),
    }),
  },
});
