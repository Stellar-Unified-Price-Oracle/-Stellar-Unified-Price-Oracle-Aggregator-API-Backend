import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

const COMPARE_KEY = randomBytes(32);

export function secretsEqual(a: string, b: string): boolean {
  const ha = createHmac('sha256', COMPARE_KEY).update(a).digest();
  const hb = createHmac('sha256', COMPARE_KEY).update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function keyFingerprint(key: string): string;
export function keyFingerprint(key: string | undefined): string | undefined;
export function keyFingerprint(key: string | undefined): string | undefined {
  if (!key) return undefined;
  return `key#${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
}
