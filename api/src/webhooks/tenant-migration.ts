export interface AttributionKey {
  keyHash: string;
  keyPrefix: string;
  tenantId?: string;
  createdAt: number;
}

export interface OwnedRecord {
  apiKeyPrefix: string;
  createdAt: number;
  tenantId?: string;
  quarantinedAt?: number;
}

/**
 * The tenant that owns a record written when ownership was an 8-character key
 * prefix, or null when it cannot be pinned to one key. A generated `sk_` prefix
 * has almost no entropy, so its only surviving match must also predate the
 * record: otherwise the owner may be a key that has since been deleted.
 */
export function attributeLegacyRecord(record: OwnedRecord, keys: AttributionKey[]): string | null {
  if (!record.apiKeyPrefix) return null;
  const matches = keys.filter((key) => key.keyPrefix.startsWith(record.apiKeyPrefix));
  if (matches.length !== 1) return null;
  const [key] = matches;
  if (record.apiKeyPrefix.startsWith('sk_') && key.createdAt > record.createdAt) return null;
  return key.tenantId ?? key.keyHash;
}

export function needsAttribution(record: OwnedRecord): boolean {
  return !record.tenantId && !record.quarantinedAt;
}
