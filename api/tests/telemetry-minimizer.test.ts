import { describe, it, expect } from 'vitest';
import {
  loadTelemetryPolicy,
  truncateIp,
  minimizeIp,
  redactQuery,
  containsIdentifier,
  DEFAULT_RETENTION_DAYS,
} from '../src/privacy/telemetryMinimizer';

describe('telemetry minimizer', () => {
  it('defaults to truncated IPs and 30 day retention', () => {
    const p = loadTelemetryPolicy({} as NodeJS.ProcessEnv);
    expect(p.ip).toBe('truncate');
    expect(p.retentionDays).toBe(DEFAULT_RETENTION_DAYS);
  });

  it('ignores invalid configuration', () => {
    const p = loadTelemetryPolicy({ TELEMETRY_IP_MODE: 'bogus', TELEMETRY_RETENTION_DAYS: '-3' } as unknown as NodeJS.ProcessEnv);
    expect(p.ip).toBe('truncate');
    expect(p.retentionDays).toBe(DEFAULT_RETENTION_DAYS);
  });

  it.each([
    ['IPv4', '203.0.113.77', '203.0.113.0'],
    ['IPv4-mapped IPv6', '::ffff:203.0.113.77', '203.0.113.0'],
    ['hexadecimal IPv4-mapped IPv6', '::ffff:cb00:714d', '203.0.113.0'],
    ['compressed IPv6 with an early zero run', '2001::5:abcd:1234', '2001:0:0::'],
    ['compressed IPv6 loopback', '::1', '0:0:0::'],
    ['fully expanded IPv6', '2001:0db8:abcd:0001:0002:0003:0004:0005', '2001:db8:abcd::'],
    ['compressed IPv6', '2001:db8:abcd:12::1', '2001:db8:abcd::'],
    ['zone identifier', 'fe80::1%eth0', 'fe80:0:0::'],
    ['bracketed IPv6', '[2001:db8:abcd:1234::1]', '2001:db8:abcd::'],
  ])('minimizes %s to the correct network prefix', (_label, input, expected) => {
    expect(truncateIp(input)).toBe(expected);
  });

  it.each([undefined, 'not-an-ip', '2001:::1', '[2001:db8::1', '203.0.113.77%eth0', 'fe80::1%', 'fe80::1%eth0%extra'])(
    'returns unknown for invalid input %s',
    (input) => {
      expect(truncateIp(input)).toBe('unknown');
    },
  );

  it('drop mode emits nothing; full mode is explicit opt-in', () => {
    expect(minimizeIp('1.2.3.4', { ...loadTelemetryPolicy({} as NodeJS.ProcessEnv), ip: 'drop' })).toBeUndefined();
    expect(minimizeIp('1.2.3.4', { ...loadTelemetryPolicy({} as NodeJS.ProcessEnv), ip: 'full' })).toBe('1.2.3.4');
  });

  it('hash mode is salted and falls back to truncation without a salt', () => {
    const base = loadTelemetryPolicy({} as NodeJS.ProcessEnv);
    const a = minimizeIp('1.2.3.4', { ...base, ip: 'hash', hashSalt: 's1' });
    const b = minimizeIp('1.2.3.4', { ...base, ip: 'hash', hashSalt: 's2' });
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(a).not.toBe(b);
    expect(minimizeIp('1.2.3.4', { ...base, ip: 'hash' })).toBe('1.2.3.0');
  });

  it('redacts sensitive query keys case-insensitively without mutating input', () => {
    const q = { API_KEY: 'sk_abcdefabcdefabcdef', asset: 'XLM', Token: 'x' };
    const out = redactQuery(q);
    expect(out).toEqual({ API_KEY: '[redacted]', asset: 'XLM', Token: '[redacted]' });
    expect(q.API_KEY).toBe('sk_abcdefabcdefabcdef');
  });

  it('supports operator-added sensitive keys and non-object queries', () => {
    const p = loadTelemetryPolicy({ TELEMETRY_SENSITIVE_QUERY_KEYS: 'Wallet' } as unknown as NodeJS.ProcessEnv);
    expect(redactQuery({ wallet: 'G...' }, p)).toEqual({ wallet: '[redacted]' });
    expect(redactQuery(null)).toEqual({});
  });

  it('flags unmasked identifiers in emitted text', () => {
    expect(containsIdentifier('ip=203.0.113.77')).toBe(true);
    expect(containsIdentifier('ip=203.0.113.0')).toBe(false);
    expect(containsIdentifier('k=sk_abcdefabcdefabcdef')).toBe(true);
    expect(containsIdentifier('asset=XLM')).toBe(false);
  });
});
