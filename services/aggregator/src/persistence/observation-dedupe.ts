import { sanitizeAssetLabel, sanitizeSourceLabel } from '../observability/cardinality';
import { historyDuplicateObservationsSkippedTotal } from '../observability/metrics';

export interface SourceObservation {
  source: string;
  timestamp: number;
}

function observationKey(asset: string, source: string): string {
  return `${asset.toUpperCase()}|${source.toLowerCase()}`;
}

/**
 * Tracks the last persisted observation per (asset, source), so a provider
 * that serves the same cached value on several polls is stored once and a
 * gap is measured against the same source's previous entry.
 */
export class ObservationDeduper {
  private readonly last = new Map<string, number>();

  lastTimestamp(asset: string, source: string): number | undefined {
    return this.last.get(observationKey(asset, source));
  }

  /**
   * A price is a repeat when the provider reported an observation time and it
   * equals the last one persisted for that source. Without a provider time
   * (`observedAt === null`) repeats cannot be told apart, so nothing is skipped.
   */
  isDuplicate(asset: string, source: string, observedAt: number | null | undefined): boolean {
    return observedAt !== null && observedAt !== undefined && this.lastTimestamp(asset, source) === observedAt;
  }

  record(asset: string, source: string, timestamp: number): void {
    const key = observationKey(asset, source);
    const previous = this.last.get(key);
    if (previous === undefined || timestamp >= previous) this.last.set(key, timestamp);
  }

  seed(asset: string, entries: SourceObservation[]): void {
    for (const entry of entries) this.record(asset, entry.source, entry.timestamp);
  }
}

export function recordDuplicateSkip(asset: string, source: string): void {
  historyDuplicateObservationsSkippedTotal.inc({
    asset: sanitizeAssetLabel(asset),
    source: sanitizeSourceLabel(source),
  });
}

/**
 * Drop every repeat of (asset, source, timestamp), keeping the first. Used by
 * backfill and restore so replayed history follows the same rule as the poll
 * loop.
 */
export function dedupeObservations<T extends SourceObservation>(
  entries: T[],
  assetOf: (entry: T) => string,
): { kept: T[]; duplicates: number } {
  const seen = new Set<string>();
  const kept: T[] = [];
  for (const entry of entries) {
    const key = `${observationKey(assetOf(entry), entry.source)}|${entry.timestamp}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(entry);
  }
  return { kept, duplicates: entries.length - kept.length };
}
