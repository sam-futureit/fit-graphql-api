import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from '@azure/functions';
import { createYoga } from 'graphql-yoga';
import { useResponseCache } from '@envelop/response-cache';
import { schema } from './schema/index.js';
import { createContext, type AppContext } from './context.js';

const yoga = createYoga<{ req: HttpRequest }>({
  schema,
  context: ({ req }) => createContext(req as unknown as Request),
  cors: {
    origin: process.env.NODE_ENV === 'production'
      ? []
      : ['http://localhost:4321', 'http://localhost:5173'],
    credentials: true,
    methods: ['GET', 'POST', 'OPTIONS'],
  },
  plugins: [
    useResponseCache({
      session: (context) => {
        const ctx = context as unknown as AppContext;
        if (!ctx.targetTenantId) return null;
        return `${ctx.targetTenantId}-${ctx.authProfile}-${ctx.roles.join(',')}`;
      },
      ttl: 60_000,
    }),
  ],
  graphiql: process.env.NODE_ENV !== 'production',
});

async function graphqlHandler(
  req: HttpRequest,
  _context: InvocationContext,
): Promise<HttpResponseInit> {
  const url = new URL(req.url);
  const headers = new Headers();
  req.headers.forEach((value, key) => {
    headers.set(key, value);
  });

  const body = req.method !== 'GET' ? req.body as BodyInit : undefined;
  const fetchRequest = new Request(url, {
    method: req.method,
    headers,
    body,
    ...(body ? { duplex: 'half' } : {}),
  } as RequestInit);

  const response = await yoga.fetch(fetchRequest, { req });

  const responseHeaders: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    responseHeaders[key] = value;
  });

  return {
    status: response.status,
    headers: responseHeaders,
    body: await response.text(),
  };
}

app.http('graphql', {
  methods: ['GET', 'POST', 'OPTIONS'],
  authLevel: 'anonymous',
  route: 'graphql',
  handler: graphqlHandler,
});
