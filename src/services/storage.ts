import { config } from '../config.js';

// ---------------------------------------------------------------------------
// S3-compatible storage client (Backblaze B2 / MinIO / AWS S3)
// Uses raw HTTP with AWS Signature V4 — no SDK dependency.
// ---------------------------------------------------------------------------

/**
 * Generate a pre-signed GET URL for a PDF report.
 * Valid for the specified duration (default 1 hour).
 */
export async function getPresignedUrl(
  key: string,
  expiresInSeconds = 3600,
): Promise<string> {
  const { endpoint, region, bucket, accessKeyId, secretAccessKey } = config.s3;
  if (!endpoint || !accessKeyId || !secretAccessKey) {
    throw new Error('S3 storage is not configured');
  }

  const host = new URL(endpoint).host;
  const now = new Date();
  const dateStamp = formatDate(now);
  const amzDate = formatAmzDate(now);
  const credential = `${accessKeyId}/${dateStamp}/${region}/s3/aws4_request`;

  const queryParams = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': credential,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresInSeconds),
    'X-Amz-SignedHeaders': 'host',
  });

  const canonicalRequest = [
    'GET',
    `/${bucket}/${key}`,
    queryParams.toString(),
    `host:${host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    `${dateStamp}/${region}/s3/aws4_request`,
    await sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = await deriveSigningKey(secretAccessKey, dateStamp, region);
  const signature = await hmacHex(signingKey, stringToSign);

  queryParams.set('X-Amz-Signature', signature);

  return `${endpoint}/${bucket}/${key}?${queryParams.toString()}`;
}

/**
 * Upload a file to S3-compatible storage.
 */
export async function uploadFile(
  key: string,
  body: ArrayBuffer,
  contentType = 'application/pdf',
): Promise<void> {
  const { endpoint, region, bucket, accessKeyId, secretAccessKey } = config.s3;
  if (!endpoint || !accessKeyId || !secretAccessKey) {
    throw new Error('S3 storage is not configured');
  }

  const host = new URL(endpoint).host;
  const now = new Date();
  const dateStamp = formatDate(now);
  const amzDate = formatAmzDate(now);
  const bodyBytes = new Uint8Array(body);
  const payloadHash = await sha256Hex(bodyBytes);

  const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = [
    'PUT',
    `/${bucket}/${key}`,
    '', // no query params
    `content-type:${contentType}`,
    `host:${host}`,
    `x-amz-content-sha256:${payloadHash}`,
    `x-amz-date:${amzDate}`,
    '', // trailing newline
    signedHeaders,
    payloadHash,
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    `${dateStamp}/${region}/s3/aws4_request`,
    await sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = await deriveSigningKey(secretAccessKey, dateStamp, region);
  const signature = await hmacHex(signingKey, stringToSign);

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${dateStamp}/${region}/s3/aws4_request, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const response = await fetch(`${endpoint}/${bucket}/${key}`, {
    method: 'PUT',
    headers: {
      Authorization: authorization,
      'Content-Type': contentType,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    },
    body: bodyBytes,
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`S3 upload failed ${response.status}: ${text}`);
  }
}

/**
 * Check if a file exists in S3.
 */
export async function fileExists(key: string): Promise<boolean> {
  const { endpoint, region, bucket, accessKeyId, secretAccessKey } = config.s3;
  if (!endpoint || !accessKeyId || !secretAccessKey) return false;

  const host = new URL(endpoint).host;
  const now = new Date();
  const dateStamp = formatDate(now);
  const amzDate = formatAmzDate(now);

  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = [
    'HEAD',
    `/${bucket}/${key}`,
    '',
    `host:${host}`,
    `x-amz-content-sha256:UNSIGNED-PAYLOAD`,
    `x-amz-date:${amzDate}`,
    '',
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    `${dateStamp}/${region}/s3/aws4_request`,
    await sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = await deriveSigningKey(secretAccessKey, dateStamp, region);
  const signature = await hmacHex(signingKey, stringToSign);

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${dateStamp}/${region}/s3/aws4_request, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const response = await fetch(`${endpoint}/${bucket}/${key}`, {
    method: 'HEAD',
    headers: {
      Authorization: authorization,
      'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
      'x-amz-date': amzDate,
      host,
    },
  });

  return response.ok;
}

// ---------------------------------------------------------------------------
// AWS Signature V4 helpers (using Web Crypto)
// ---------------------------------------------------------------------------

function formatDate(d: Date): string {
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}

function formatAmzDate(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const input = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const hash = await crypto.subtle.digest('SHA-256', input as BufferSource);
  return bufToHex(new Uint8Array(hash));
}

async function hmac(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(data) as BufferSource);
}

async function hmacHex(key: ArrayBuffer | Uint8Array, data: string): Promise<string> {
  const sig = await hmac(key, data);
  return bufToHex(new Uint8Array(sig));
}

async function deriveSigningKey(
  secretKey: string,
  dateStamp: string,
  region: string,
): Promise<ArrayBuffer> {
  const kDate = await hmac(new TextEncoder().encode(`AWS4${secretKey}`), dateStamp);
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, 's3');
  return hmac(kService, 'aws4_request');
}

function bufToHex(buf: Uint8Array): string {
  return Array.from(buf)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
