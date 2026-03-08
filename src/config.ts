function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env var: ${name}`);
  return value;
}

function optional(name: string, fallback: string): string {
  return process.env[name] ?? fallback;
}

// Client portal private keys are loaded from env vars keyed by certificate thumbprint.
// Multiple client app registrations may share the same certificate/key pair.
// Env var format: CLIENT_PORTAL_CERT_<THUMBPRINT>=<base64-encoded PEM private key>
// The thumbprint identifies which key to use (matched against CIPP app registration),
// and the value is the private key used to sign JWT client assertions for the
// Microsoft Entra client credentials flow.
function loadClientPortalCertificates(): Map<string, string> {
  const prefix = 'CLIENT_PORTAL_CERT_';
  const certs = new Map<string, string>();
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith(prefix) && value) {
      const thumbprint = key.slice(prefix.length);
      certs.set(thumbprint, value);
    }
  }
  return certs;
}

// Service accounts for certificate-based authentication (automations).
// Env var format: SERVICE_ACCOUNT_<NAME>=<base64-encoded JSON>
// JSON shape: { publicKey: string (PEM), scopes: string[], tenants: TenantGrantConfig[] }
export interface ServiceAccountConfig {
  name: string;
  publicKey: string;  // PEM-encoded public key
  scopes: string[];
  tenants: Array<{
    companyId: string;
    microsoftTenantId: string;
    cippDomain: string;
    huntressOrgId: string;
  }>;
}

function loadServiceAccounts(): Map<string, ServiceAccountConfig> {
  const prefix = 'SERVICE_ACCOUNT_';
  const accounts = new Map<string, ServiceAccountConfig>();
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith(prefix) && value) {
      const name = key.slice(prefix.length).toLowerCase();
      try {
        const parsed = JSON.parse(Buffer.from(value, 'base64').toString());
        accounts.set(name, { name, ...parsed });
      } catch (err) {
        console.warn(`[config] Failed to parse service account ${name}:`, err);
      }
    }
  }
  return accounts;
}

export const config = {
  mspTenantId: optional('MSP_TENANT_ID', 'MSP_TENANT_ID_HERE'),

  // MSP's own Entra app registration - used for authenticating MSP staff
  // and the admin portal login flow
  mspEntra: {
    clientId: optional('MSP_CLIENT_ID', 'CLIENT_ID_HERE'),
    tenantId: optional('MSP_TENANT_ID', 'MSP_TENANT_ID_HERE'),
    certThumbprint: optional('MSP_CERT_THUMBPRINT', ''),
  },

  // ConnectWise Manage - shared MSP-level credentials
  connectWise: {
    companyId: required('CONNECTWISE_COMPANY_ID'),
    publicKey: required('CONNECTWISE_PUBLIC_KEY'),
    privateKey: required('CONNECTWISE_PRIVATE_KEY'),
    clientId: required('CONNECTWISE_CLIENT_ID'),
    baseUrl: optional('CONNECTWISE_BASE_URL', 'https://api-na.myconnectwise.net'),
  },

  // Huntress - shared MSP-level API credentials
  huntress: {
    apiKey: optional('HUNTRESS_API_KEY', ''),
    apiSecret: optional('HUNTRESS_API_SECRET', ''),
    accountId: optional('HUNTRESS_ACCOUNT_ID', ''),
    baseUrl: optional('HUNTRESS_BASE_URL', 'https://api.huntress.io'),
  },

  // CIPP - shared MSP-level credentials (Entra app registration against CIPP instance)
  cipp: {
    apiUrl: required('CIPP_API_URL'),
    clientId: required('CIPP_CLIENT_ID'),
    clientSecret: required('CIPP_CLIENT_SECRET'),
    tenantId: required('CIPP_TENANT_ID'),
    scope: optional('CIPP_SCOPE', ''),
  },

  // The Entra app registration display name to look for in each client tenant
  clientPortalAppName: optional('CLIENT_PORTAL_APP_NAME', 'FIT CLIENT PORTAL'),

  // OAuth redirect URI — localhost for dev, production URL when deployed
  clientPortalRedirectUri: optional('CLIENT_PORTAL_REDIRECT_URI', 'https://api.futureit.co.nz/auth/callback'),

  // Client portal certificates keyed by thumbprint
  clientPortalKeys: loadClientPortalCertificates(),

  // Service accounts for certificate-based automation auth
  serviceAccounts: loadServiceAccounts(),

  // GitHub - reports repository for human-in-the-loop review
  github: {
    token: optional('GITHUB_TOKEN', ''),
    owner: optional('GITHUB_REPO_OWNER', ''),
    repo: optional('GITHUB_REPORTS_REPO', 'fit-reports'),
    baseBranch: optional('GITHUB_BASE_BRANCH', 'main'),
  },

  // OpenRouter - LLM analysis for report generation
  openRouter: {
    apiKey: optional('OPENROUTER_API_KEY', ''),
    model: optional('OPENROUTER_MODEL', 'anthropic/claude-sonnet-4'),
    maxTokens: parseInt(optional('OPENROUTER_MAX_TOKENS', '4096'), 10),
    temperature: parseFloat(optional('OPENROUTER_TEMPERATURE', '0.3')),
  },

  // S3-compatible storage (Backblaze B2 / any S3 provider) for PDF reports
  s3: {
    endpoint: optional('S3_ENDPOINT', ''),
    region: optional('S3_REGION', 'us-west-004'),
    bucket: optional('S3_BUCKET', 'fit-reports'),
    accessKeyId: optional('S3_ACCESS_KEY_ID', ''),
    secretAccessKey: optional('S3_SECRET_ACCESS_KEY', ''),
  },
} as const;
