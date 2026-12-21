/**
 * Separate fetch and contribution counters (#1094).
 *
 * A source price is fetched once per poll round and, when it is used, also
 * contributes to that round's aggregate. Counting both events in one series
 * inflated contributing sources by 2x per round and distorted comparisons
 * with stale/suspicious sources (counted once). Fetches and contributions
 * are therefore tracked as distinct series:
 * `oracle_source_fetches_total` and `oracle_aggregate_contributions_total`.
 */
export class PriceUpdateCounters {
  private readonly fetches = new Map<string, number>();
  private readonly contributions = new Map<string, number>();

  private static key(asset: string, source: string): string {
    return `${asset.toUpperCase()}:${source}`;
  }

  private static increment(map: Map<string, number>, asset: string, source: string): number {
    const key = PriceUpdateCounters.key(asset, source);
    const next = (map.get(key) ?? 0) + 1;
    map.set(key, next);
    return next;
  }

  /** Record one fetched source price. Returns the new fetch count. */
  recordFetch(asset: string, source: string): number {
    return PriceUpdateCounters.increment(this.fetches, asset, source);
  }

  /**
   * Record the sources that contributed to one aggregate round. Duplicate
   * source names within the round are counted once.
   */
  recordContributions(asset: string, sources: Iterable<string>): void {
    for (const source of new Set(sources)) {
      PriceUpdateCounters.increment(this.contributions, asset, source);
    }
  }

  fetchCount(asset: string, source: string): number {
    return this.fetches.get(PriceUpdateCounters.key(asset, source)) ?? 0;
  }

  contributionCount(asset: string, source: string): number {
    return this.contributions.get(PriceUpdateCounters.key(asset, source)) ?? 0;
  }
}
