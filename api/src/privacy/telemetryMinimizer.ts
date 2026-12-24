import crypto from 'crypto';
import { isIP } from 'net';

/**
 * Minimization rules for consumer-identifying telemetry (issue #754).
 * Policy and field inventory: docs/privacy/telemetry-retention.md
 */

export type TelemetryMode = 'full' | 'truncate' | 'hash' | 'drop';

export interface TelemetryPolicy {
  /** How client IP addresses are emitted. Default: truncate. */
  ip: TelemetryMode;
  /** Query-string keys whose values are replaced with [redacted]. */
  sensitiveQueryKeys: string[];
  /** Salt for hash mode. Without one, hash mode falls back to truncate so unsalted hashes are never emitted. */
  hashSalt?: string;
  /** Retention in days for logs that carry the minimized fields. */
  retentionDays: number;
}

export const DEFAULT_RETENTION_DAYS = 30;

export const SENSITIVE_QUERY_KEYS = [
  'api_key', 'apikey', 'key', 'token', 'access_token', 'secret', 'password', 'signature', 'authorization', 'email',
];

export function loadTelemetryPolicy(env: NodeJS.ProcessEnv = process.env): TelemetryPolicy {
  const mode = (env.TELEMETRY_IP_MODE || 'truncate').toLowerCase();
  const ip: TelemetryMode = ['full', 'truncate', 'hash', 'drop'].includes(mode) ? (mode as TelemetryMode) : 'truncate';
  const days = Number(env.TELEMETRY_RETENTION_DAYS);
  const extra = (env.TELEMETRY_SENSITIVE_QUERY_KEYS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return {
    ip,
    sensitiveQueryKeys: [...new Set([...SENSITIVE_QUERY_KEYS, ...extra])],
    hashSalt: env.TELEMETRY_HASH_SALT || undefined,
    retentionDays: Number.isFinite(days) && days > 0 ? Math.floor(days) : DEFAULT_RETENTION_DAYS,
  };
}

/** Zeroes the host part: IPv4 -> /24, IPv6 -> /48. Unparseable values become 'unknown'. */
export function truncateIp(ip: string | undefined): string {
  if (!ip) return 'unknown';
  // Accept URI-style brackets and IPv6 zone identifiers, but never include either in output.
  let address = ip.trim();
  if (address.startsWith('[') && address.endsWith(']')) {
    address = address.slice(1, -1);
  }
  if (address.includes('%')) {
    const zoneSeparator = address.indexOf('%');
    const zone = address.slice(zoneSeparator + 1);
    if (!address.includes(':') || !zone || zone.includes('%')) return 'unknown';
    address = address.slice(0, zoneSeparator);
  }

  if (isIP(address) === 4) {
    const octets = address.split('.');
    return `${octets[0]}.${octets[1]}.${octets[2]}.0`;
  }
  if (isIP(address) !== 6) return 'unknown';

  // Convert an optional dotted-quad tail into the final two 16-bit groups.
  const groups = address.split(':');
  const last = groups[groups.length - 1];
  if (last.includes('.')) {
    if (isIP(last) !== 4) return 'unknown';
    const octets = last.split('.').map(Number);
    groups.splice(
      groups.length - 1,
      1,
      ((octets[0] << 8) | octets[1]).toString(16),
      ((octets[2] << 8) | octets[3]).toString(16),
    );
  }

  const compressionIndex = groups.indexOf('');
  let expanded: string[];
  if (compressionIndex >= 0) {
    // A valid IPv6 address has at most one "::"; net.isIP has already validated it.
    const left = groups.slice(0, compressionIndex);
    const right = groups.slice(compressionIndex + 1).filter(Boolean);
    expanded = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  } else {
    expanded = groups;
  }
  if (expanded.length !== 8) return 'unknown';

  const normalized = expanded.map((group) => Number.parseInt(group, 16).toString(16));

  // IPv4-mapped IPv6 uses the IPv4 /24 minimization rule, including hexadecimal tails.
  if (normalized.slice(0, 5).every((group) => group === '0') && normalized[5] === 'ffff') {
    const high = Number.parseInt(normalized[6], 16);
    const low = Number.parseInt(normalized[7], 16);
    return `${high >> 8}.${high & 0xff}.${low >> 8}.0`;
  }

  return `${normalized.slice(0, 3).join(':')}::`;
}

export function minimizeIp(ip: string | undefined, policy: TelemetryPolicy = loadTelemetryPolicy()): string | undefined {
  switch (policy.ip) {
    case 'full':
      return ip;
    case 'drop':
      return undefined;
    case 'hash':
      if (!policy.hashSalt || !ip) return truncateIp(ip);
      return crypto.createHmac('sha256', policy.hashSalt).update(ip).digest('hex').slice(0, 16);
    default:
      return truncateIp(ip);
  }
}

/** Replaces values of sensitive keys; non-sensitive values pass through. Does not mutate the input. */
export function redactQuery(query: unknown, policy: TelemetryPolicy = loadTelemetryPolicy()): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!query || typeof query !== 'object') return out;
  const sensitive = new Set(policy.sensitiveQueryKeys.map((k) => k.toLowerCase()));
  for (const [k, v] of Object.entries(query as Record<string, unknown>)) {
    out[k] = sensitive.has(k.toLowerCase()) ? '[redacted]' : v;
  }
  return out;
}

/** Last-line guard for approved-path checks: true if the text still contains an unmasked IPv4 address or key-like token. */
export function containsIdentifier(text: string): boolean {
  const ipv4 = /\b(?!0\.0\.0\.0\b)(\d{1,3}\.){2}\d{1,3}\.(?!0\b)\d{1,3}\b/;
  const keyLike = /\b(sk|pk|key)_[A-Za-z0-9]{16,}\b/;
  return ipv4.test(text) || keyLike.test(text);
}
