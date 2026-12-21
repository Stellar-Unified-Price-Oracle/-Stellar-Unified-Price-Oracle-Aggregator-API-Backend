import crypto from 'crypto';
import type { Request } from 'express';

export const ANONYMOUS_TENANT = 'anonymous';
export const DISPLAY_PREFIX_LENGTH = 12;

/**
 * Tenant identity is the key's stored `tenantId` (kept across rotations) or,
 * for a key that was never rotated, its hash. It is never a slice of the
 * secret: every free-tier key starts with the same characters.
 */
export function resolveTenantId(
  apiKey: string,
  metadata?: { tenantId?: string },
): string {
  return metadata?.tenantId ?? crypto.createHash('sha256').update(apiKey).digest('hex');
}

export function tenantOf(req: Request): string {
  if (req.tenantId) return req.tenantId;
  return req.apiKey ? resolveTenantId(req.apiKey) : ANONYMOUS_TENANT;
}

/** For logs and display only; two keys can share it. */
export function displayPrefix(apiKey: string): string {
  return apiKey.substring(0, DISPLAY_PREFIX_LENGTH);
}

/** Caller attribution fields for an audit entry. */
export function callerIdentity(req: Request): { tenantId?: string; apiKeyPrefix?: string } {
  if (!req.apiKey) return {};
  return { tenantId: tenantOf(req), apiKeyPrefix: displayPrefix(req.apiKey) };
}
