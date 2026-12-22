import fsp from 'fs/promises';
import path from 'path';
import type { AggregatedPrice } from '../infrastructure/types';
import { DATA_DIR } from './history';

export const AGGREGATED_FILE = path.join(DATA_DIR, 'aggregated-prices.json');

export interface StoredAggregate {
  asset: string;
  price: string;
  decimals: number;
  sources: string[];
  timestamp: number;
  observedAt: number | null;
  computedAt: number | null;
  confidence: number;
  degradationLevel: string;
  stale: boolean;
  ageVerified: boolean | null;
  quorumMet: boolean | null;
  quorum: AggregatedPrice['quorum'] | null;
  publishable: boolean | null;
}

export function toStoredAggregate(p: AggregatedPrice): StoredAggregate {
  return {
    asset: p.asset, price: p.price, decimals: p.decimals, sources: [...p.sources],
    timestamp: p.timestamp, observedAt: p.observedAt ?? null, computedAt: p.computedAt ?? null,
    confidence: p.confidence, degradationLevel: p.degradationLevel, stale: p.stale,
    ageVerified: (p as { ageVerified?: boolean }).ageVerified ?? null, quorumMet: p.quorumMet ?? null,
    quorum: p.quorum ?? null, publishable: p.publishable ?? null,
  };
}

/** Issue #1106 — latest aggregate per asset, the file equivalent of `aggregated_prices`. */
export async function writeAggregatedSnapshot(prices: AggregatedPrice[], file = AGGREGATED_FILE): Promise<void> {
  if (prices.length === 0) return;
  let current: Record<string, StoredAggregate> = {};
  try {
    current = JSON.parse(await fsp.readFile(file, 'utf-8')) as Record<string, StoredAggregate>;
  } catch {
    current = {};
  }
  for (const p of prices) current[p.asset] = toStoredAggregate(p);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  await fsp.writeFile(tmp, JSON.stringify(current));
  await fsp.rename(tmp, file);
}
