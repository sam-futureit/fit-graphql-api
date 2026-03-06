import {
  generateKeyPair,
  importJWK,
  exportJWK,
  type KeyLike,
  type JWK,
} from 'jose';

let _privateKey: KeyLike;
let _publicKey: KeyLike;
let _publicJwk: JWK;
let _initialized = false;

/**
 * Initialize JWT signing keys. Must be called once at startup.
 *
 * - Production: set JWT_SIGNING_KEY env var (base64-encoded RSA JWK, private key).
 * - Dev: auto-generates an ephemeral keypair (tokens won't survive restarts).
 */
export async function initSigningKeys(): Promise<void> {
  if (_initialized) return;

  const envKey = process.env.JWT_SIGNING_KEY;
  if (envKey) {
    const jwk = JSON.parse(Buffer.from(envKey, 'base64').toString()) as JWK;
    _privateKey = (await importJWK(jwk, 'RS256')) as KeyLike;

    // Extract public components from the private JWK
    const { d, p, q, dp, dq, qi, ...publicComponents } = jwk;
    _publicKey = (await importJWK(publicComponents, 'RS256')) as KeyLike;
    _publicJwk = publicComponents;
    console.log('[auth] Loaded JWT signing key from environment');
  } else {
    console.warn(
      '[auth] No JWT_SIGNING_KEY configured — generating ephemeral keypair (dev only)',
    );
    const pair = await generateKeyPair('RS256');
    _privateKey = pair.privateKey;
    _publicKey = pair.publicKey;
    _publicJwk = await exportJWK(pair.publicKey);
  }

  _initialized = true;
}

function assertInitialized() {
  if (!_initialized) {
    throw new Error(
      'Signing keys not initialized — call initSigningKeys() at startup',
    );
  }
}

export function getSigningKey(): KeyLike {
  assertInitialized();
  return _privateKey;
}

export function getVerifyKey(): KeyLike {
  assertInitialized();
  return _publicKey;
}

/** Public JWK for a future /.well-known/jwks.json endpoint */
export function getPublicJwk(): JWK {
  assertInitialized();
  return { ..._publicJwk, kid: 'fit-api-1', use: 'sig', alg: 'RS256' };
}
