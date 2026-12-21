import BigNumber from 'bignumber.js';
import { NormalizedPrice } from '../infrastructure/types';

export interface CommonScaleMedian {
  value: BigNumber;
  decimals: number;
}

/**
 * Median of source prices reduced to a single scale.
 *
 * Each source scales its integer by its own `decimals`, so a median taken over
 * the raw integers compares prices denominated in different units and produces
 * a number that matches no asset's actual price. Everything is shifted to the
 * highest precision present first, and the scale is returned alongside the
 * value so callers label the result with the scale they actually used.
 *
 * The result is rounded back to an integer at that scale, preserving the
 * "price is a bigint scaled by `decimals`" contract every consumer relies on.
 */
/**
 * Canonical output scale for aggregated prices (issue #1086).
 *
 * Every feed publishes at this scale unless the feed catalog overrides it
 * per asset (see `PriceAggregator`'s `outputDecimalsByAsset`). The scale is
 * a property of the feed, never of the contributing source set: deriving it
 * from the maximum contributor decimals meant that when an 18-dp source
 * went stale or was flagged suspicious, the next aggregate came out at 8 dp
 * and the contract rejected every submission with `InvalidDecimals`.
 */
export const CANONICAL_OUTPUT_DECIMALS = 8;

export function medianOnCommonScale(
  prices: NormalizedPrice[],
  outputDecimals?: number,
): CommonScaleMedian {
  if (
    outputDecimals !== undefined &&
    (!Number.isInteger(outputDecimals) || outputDecimals < 0 || outputDecimals > 18)
  ) {
    throw new Error(`outputDecimals must be an integer in 0..=18, got ${outputDecimals}`);
  }
  if (prices.length === 0) {
    return { value: new BigNumber(0), decimals: outputDecimals ?? 0 };
  }

  // Internal comparison scale: highest contributor precision, so ordering
  // and the median itself lose nothing. This scale is never published.
  const internalDecimals = prices.reduce((max, p) => Math.max(max, p.decimals), 0);
  const sorted = prices
    .map((p) => toScale(p, internalDecimals))
    .sort((a, b) => a.comparedTo(b) ?? 0);

  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0
      ? sorted[mid - 1]
          .plus(sorted[mid])
          .dividedBy(2)
          .decimalPlaces(0, BigNumber.ROUND_HALF_UP)
      : sorted[mid];

  if (outputDecimals === undefined) {
    return { value: median, decimals: internalDecimals };
  }
  // Rescale to the feed's canonical scale. Rounding is round-half-up at the
  // canonical scale (documented in docs/PRICE_READ_POLICY.md): dropping
  // precision below 1 ulp of the published scale is the price of a stable
  // scale, and it is bounded and deterministic across rounds.
  const value = median
    .shiftedBy(outputDecimals - internalDecimals)
    .decimalPlaces(0, BigNumber.ROUND_HALF_UP);
  return { value, decimals: outputDecimals };
}

/** Re-express a single source price at `decimals`. */
export function toScale(price: NormalizedPrice, decimals: number): BigNumber {
  return new BigNumber(price.price.toString()).shiftedBy(decimals - price.decimals);
}

/**
 * Whether every contributing price carried its own provider-reported
 * observation time. When false, freshness rests on local fetch times and a
 * provider serving cached data would go unnoticed.
 */
export function isAgeVerified(prices: NormalizedPrice[]): boolean {
  return prices.every((p) => p.observedAt !== null && p.observedAt !== undefined);
}
