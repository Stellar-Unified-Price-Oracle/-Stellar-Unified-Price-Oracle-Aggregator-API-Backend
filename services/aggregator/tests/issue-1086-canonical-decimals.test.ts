import { describe, it, expect } from 'vitest';
import { PriceAggregator } from '../src/price-aggregation/aggregator';
import {
  medianOnCommonScale,
  CANONICAL_OUTPUT_DECIMALS,
} from '../src/price-aggregation/median';
import type { NormalizedPrice } from '../src/infrastructure/types';

const now = () => Math.floor(Date.now() / 1000);
function price(
  over: Partial<NormalizedPrice> & Pick<NormalizedPrice, 'price' | 'decimals' | 'source'>,
): NormalizedPrice {
  return { asset: 'XLM', timestamp: now(), observedAt: now(), fetchedAt: now(), ...over };
}

// $0.12 at 8 dp (chainlink-style) and at 18 dp (redstone-style).
const at8 = () => price({ price: 12_000_000n, decimals: 8, source: 'chainlink' });
const at18 = () =>
  price({ price: 120_000_000_000_000_000n, decimals: 18, source: 'redstone' });

describe('Issue #1086: canonical output decimals', () => {
  it('output decimals stay constant when the highest-precision source drops out', () => {
    const round1 = medianOnCommonScale([at8(), at18()], CANONICAL_OUTPUT_DECIMALS);
    const round2 = medianOnCommonScale([at8()], CANONICAL_OUTPUT_DECIMALS);
    expect(round1.decimals).toBe(CANONICAL_OUTPUT_DECIMALS);
    expect(round2.decimals).toBe(round1.decimals);
    expect(round1.value.toString()).toBe('12000000');
    expect(round2.value.toString()).toBe('12000000');
  });

  it('aggregator publishes a constant scale across rounds, so the second submission is not rejected for decimals', () => {
    const aggregator = new PriceAggregator();
    aggregator.updateSourcePrice(at8());
    aggregator.updateSourcePrice(at18());
    const first = aggregator.getLatestForAsset('XLM')!;

    // Simulate the contract rule from #569: a submission whose decimals
    // differ from the stored price is rejected with InvalidDecimals.
    const storedDecimals = first.decimals;
    const submit = (decimals: number) => decimals === storedDecimals;

    // Round 2: the 18-dp source is gone (stale/suspicious). A fresh
    // aggregator with only the 8-dp source stands in for that round.
    const round2 = new PriceAggregator();
    round2.updateSourcePrice(at8());
    const second = round2.getLatestForAsset('XLM')!;

    expect(second.decimals).toBe(first.decimals);
    expect(submit(second.decimals)).toBe(true);
  });

  it('honours a per-feed canonical scale from the catalog', () => {
    const aggregator = new PriceAggregator(undefined, undefined, { XLM: 7 });
    aggregator.updateSourcePrice(at18());
    const result = aggregator.getLatestForAsset('XLM')!;
    expect(result.decimals).toBe(7);
    expect(result.price).toBe('1200000'); // $0.12 at 7 dp
  });

  it('rounds half-up when rescaling down to the canonical scale', () => {
    // 0.123456785 at 9 dp -> 12345679 at 8 dp (half-up, documented).
    const { value, decimals } = medianOnCommonScale(
      [price({ price: 123_456_785n, decimals: 9, source: 'band' })],
      8,
    );
    expect(decimals).toBe(8);
    expect(value.toString()).toBe('12345679');
  });

  it('rejects an out-of-range canonical scale', () => {
    expect(() => medianOnCommonScale([at8()], 19)).toThrow(/0\.\.=18/);
  });
});
