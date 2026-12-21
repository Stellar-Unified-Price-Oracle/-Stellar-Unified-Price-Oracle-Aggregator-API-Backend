import crypto from 'crypto';
import { config } from './config';

/**
 * Single-use CSRF tokens for WebSocket upgrades (issue #40).
 *
 * A token is `issuedAt.nonce.signature`, where the HMAC also covers the API key
 * it was issued to and the `Origin` of the issuing request. It must be
 * presented (as the `token` query parameter) on an upgrade with the same key
 * and origin. Used nonces are held in process memory until the token expires,
 * so single use is enforced per replica.
 */

export interface WsCsrfBinding {
  apiKey: string | null;
  origin: string | undefined;
}

const usedNonces = new Map<string, number>();

export function isCsrfEnabled(): boolean {
  return config.ws.csrfSecret.length > 0;
}

export function issueWsCsrfToken(binding: WsCsrfBinding): string {
  const issuedAt = Date.now().toString();
  const nonce = crypto.randomBytes(16).toString('hex');
  const signature = sign(issuedAt, nonce, binding);
  return Buffer.from(`${issuedAt}.${nonce}.${signature}`).toString('base64url');
}

/** Verifies a token against the upgrade's key and origin, and consumes it when valid. */
export function verifyWsCsrfToken(token: string | undefined, binding: WsCsrfBinding): boolean {
  if (!isCsrfEnabled()) return true;
  if (!token || !binding.apiKey) return false;

  const [issuedAt, nonce, signature] = Buffer.from(token, 'base64url').toString('utf-8').split('.');
  if (!issuedAt || !nonce || !signature) return false;
  if (!timingSafeEqual(signature, sign(issuedAt, nonce, binding))) return false;

  const now = Date.now();
  const age = now - parseInt(issuedAt, 10);
  if (!Number.isFinite(age) || age < 0 || age > config.ws.csrfTtlMs) return false;

  for (const [usedNonce, expiresAt] of usedNonces) {
    if (expiresAt < now) usedNonces.delete(usedNonce);
  }
  if (usedNonces.has(nonce)) return false;
  usedNonces.set(nonce, now - age + config.ws.csrfTtlMs);
  return true;
}

function sign(issuedAt: string, nonce: string, { apiKey, origin }: WsCsrfBinding): string {
  return crypto
    .createHmac('sha256', config.ws.csrfSecret)
    .update(JSON.stringify([issuedAt, nonce, apiKey, origin ?? '']))
    .digest('hex');
}

function timingSafeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
