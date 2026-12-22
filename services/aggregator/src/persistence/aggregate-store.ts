import path from 'path';
import type { AggregatedPrice, NormalizedPrice } from '@stellar-oracle/types';
import { encrypt } from '../infrastructure/crypto';
import { logger } from '../observability/logger';
import type { DatabaseClient } from './database';
import { DATA_DIR, describeCause, historyEncryptionEnabled } from './history';
import { writeAtomicAsync } from './history-writer';

export type StoredAggregate = AggregatedPrice & { fetchedAt: number | null };

export const AGGREGATE_FILE = (asset: string) =>
  path.join(DATA_DIR, `aggregate-${asset.toLowerCase()}.json`);

/** Adds the latest fetch time among the sources that contributed to the aggregate. */
export function toStoredAggregate(
  aggregate: AggregatedPrice,
  sourcePrices: NormalizedPrice[],
): StoredAggregate {
  const fetchTimes = sourcePrices
    .filter((price) => aggregate.sources.includes(price.source))
    .flatMap((price) => (price.fetchedAt === undefined ? [] : [price.fetchedAt]));
  return { ...aggregate, fetchedAt: fetchTimes.length > 0 ? Math.max(...fetchTimes) : null };
}

/**
 * Persist the round's aggregates for the API. A failure leaves the previous
 * aggregate, with its own timestamps, in place and never fails the poll.
 */
export async function saveAggregates(
  aggregates: StoredAggregate[],
  db: DatabaseClient | null,
): Promise<void> {
  await Promise.all(
    aggregates.map(async (aggregate) => {
      try {
        if (db && db.isInitialized()) {
          await db.saveAggregate(aggregate);
          return;
        }
        const json = JSON.stringify(aggregate);
        await writeAtomicAsync(
          AGGREGATE_FILE(aggregate.asset),
          historyEncryptionEnabled() ? encrypt(json) : json,
        );
      } catch (err) {
        logger.error('Failed to persist aggregate', { asset: aggregate.asset, error: describeCause(err) });
      }
    }),
  );
}
