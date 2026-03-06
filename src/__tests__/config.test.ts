import { describe, it, expect, beforeEach, afterEach } from 'vitest';

describe('config', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    // Reset module cache so config re-evaluates env vars
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  function setRequiredEnvVars() {
    process.env.CONNECTWISE_COMPANY_ID = 'test-cw-company';
    process.env.CONNECTWISE_PUBLIC_KEY = 'test-pub';
    process.env.CONNECTWISE_PRIVATE_KEY = 'test-priv';
    process.env.CONNECTWISE_CLIENT_ID = 'test-cw-client-id';
    process.env.HUNTRESS_API_KEY = 'test-hunt-key';
    process.env.HUNTRESS_API_SECRET = 'test-hunt-secret';
    process.env.CIPP_API_URL = 'https://cipp.test.local';
    process.env.CIPP_CLIENT_ID = 'test-cipp-client';
    process.env.CIPP_CLIENT_SECRET = 'test-cipp-secret';
    process.env.CIPP_TENANT_ID = 'test-cipp-tenant';
  }

  it('throws when required env vars are missing', async () => {
    delete process.env.CONNECTWISE_COMPANY_ID;
    // Re-import to force re-evaluation
    await expect(
      import('../config.js?miss=' + Date.now()),
    ).rejects.toThrow('Missing required env var: CONNECTWISE_COMPANY_ID');
  });

  it('loads all required env vars successfully', async () => {
    setRequiredEnvVars();
    const { config } = await import('../config.js?ok=' + Date.now());

    expect(config.connectWise.companyId).toBe('test-cw-company');
    expect(config.connectWise.publicKey).toBe('test-pub');
    expect(config.connectWise.privateKey).toBe('test-priv');
    expect(config.huntress.apiKey).toBe('test-hunt-key');
    expect(config.huntress.apiSecret).toBe('test-hunt-secret');
    expect(config.cipp.apiUrl).toBe('https://cipp.test.local');
    expect(config.cipp.clientId).toBe('test-cipp-client');
    expect(config.cipp.clientSecret).toBe('test-cipp-secret');
    expect(config.cipp.tenantId).toBe('test-cipp-tenant');
  });

  it('uses fallback for optional env vars', async () => {
    setRequiredEnvVars();
    delete process.env.MSP_TENANT_ID;
    delete process.env.ENTRA_CLIENT_ID;
    const { config } = await import('../config.js?fallback=' + Date.now());

    expect(config.mspTenantId).toBe('MSP_TENANT_ID_HERE');
    expect(config.mspEntra.clientId).toBe('CLIENT_ID_HERE');
    expect(config.connectWise.baseUrl).toBe('https://api-na.myconnectwise.net');
    expect(config.huntress.baseUrl).toBe('https://api.huntress.io');
  });

  it('uses provided values for optional env vars', async () => {
    setRequiredEnvVars();
    process.env.MSP_TENANT_ID = 'my-tenant';
    process.env.CONNECTWISE_BASE_URL = 'https://custom.cw.local';
    const { config } = await import('../config.js?custom=' + Date.now());

    expect(config.mspTenantId).toBe('my-tenant');
    expect(config.connectWise.baseUrl).toBe('https://custom.cw.local');
  });

  it('loads client portal certificates from env vars', async () => {
    setRequiredEnvVars();
    process.env.CLIENT_PORTAL_CERT_ABC123 = 'base64-cert-data-1';
    process.env.CLIENT_PORTAL_CERT_DEF456 = 'base64-cert-data-2';
    const { config } = await import('../config.js?certs=' + Date.now());

    expect(config.clientPortalKeys.size).toBe(2);
    expect(config.clientPortalKeys.get('ABC123')).toBe('base64-cert-data-1');
    expect(config.clientPortalKeys.get('DEF456')).toBe('base64-cert-data-2');
  });

  it('ignores empty certificate env vars', async () => {
    setRequiredEnvVars();
    process.env.CLIENT_PORTAL_CERT_EMPTY = '';
    const { config } = await import('../config.js?empty=' + Date.now());

    expect(config.clientPortalKeys.has('EMPTY')).toBe(false);
  });

  it('returns empty map when no certificates are configured', async () => {
    setRequiredEnvVars();
    const { config } = await import('../config.js?nocerts=' + Date.now());

    expect(config.clientPortalKeys.size).toBe(0);
  });
});
