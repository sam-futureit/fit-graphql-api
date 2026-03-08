import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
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

const DEV_KEY_FILE = resolve(process.cwd(), '.dev-jwk.json');

/**
 * Initialize JWT signing keys. Must be called once at startup.
 *
 * - Production: set JWT_SIGNING_KEY env var (base64-encoded RSA JWK, private key).
 * - Dev: generates an RSA keypair and persists it to .dev-jwk.json so tokens survive restarts.
 */
export async function initSigningKeys(): Promise<void> {
  if (_initialized) return;

  const envKey = process.env.JWT_SIGNING_KEY;
  if (envKey) {
    const jwk = JSON.parse(Buffer.from(envKey, 'base64').toString()) as JWK;
    await loadFromJwk(jwk);
    console.log('[auth] Loaded JWT signing key from environment');
  } else {
    // Dev mode: persist key to disk so tokens survive restarts
    let jwk: JWK;
    if (existsSync(DEV_KEY_FILE)) {
      jwk = JSON.parse(readFileSync(DEV_KEY_FILE, 'utf-8')) as JWK;
      console.log('[auth] Loaded dev JWT signing key from .dev-jwk.json');
    } else {
      const pair = await generateKeyPair('RS256');
      jwk = await exportJWK(pair.privateKey);
      writeFileSync(DEV_KEY_FILE, JSON.stringify(jwk, null, 2), 'utf-8');
      console.log('[auth] Generated dev JWT signing key → .dev-jwk.json');
    }
    await loadFromJwk(jwk);
  }

  _initialized = true;
}

async function loadFromJwk(jwk: JWK): Promise<void> {
  _privateKey = (await importJWK(jwk, 'RS256')) as KeyLike;
  const { d, p, q, dp, dq, qi, ...publicComponents } = jwk;
  _publicKey = (await importJWK(publicComponents, 'RS256')) as KeyLike;
  _publicJwk = publicComponents;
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
