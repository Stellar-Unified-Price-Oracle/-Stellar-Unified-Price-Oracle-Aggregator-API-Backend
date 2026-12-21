import { describe, it, expect, vi, afterEach } from 'vitest';
import { PriceAggregator, AggregationEvent } from '../src/price-aggregation/aggregator';
import type { NormalizedPrice } from '../src/infrastructure/types';

vi.mock('../src/infrastructure/config', () => ({ config: { stalenessThresholdMs: 60000 } }));
vi.mock('../src/observability/logger', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

const policy = { minAgeMs: 5000, baseAgeMs: 30000, hardMaxAgeMs: 60000, sensitivity: 10 };

function price(over: Partial<NormalizedPrice> & Pick<NormalizedPrice, 'source' | 'price'>): NormalizedPrice {
  return { asset: 'XLM', decimals: 0, timestamp: 100, observedAt: 100, fetchedAt: 100, ...over };
}

afterEach(() => vi.useRealTimers());

describe('issues #1087-#1090: quorum, dispersion, freshness, observation time', () => {
  it('#1087: 1 of 4 sources is served with quorumMet=false and is not publishable', () => {
    vi.useFakeTimers(); vi.setSystemTime(100_000);
    const events: AggregationEvent[] = [];
    const aggregator = new PriceAggregator(undefined, undefined, { onEvent: (e) => events.push(e) });
    aggregator.updateSourcePrice(price({ source: 'chainlink', price: 100n }));
    aggregator.updateSourcePrice(price({ source: 'redstone', price: 100n, timestamp: 1, observedAt: 1 }));
    aggregator.updateSourcePrice(price({ source: 'band', price: 100n, timestamp: 1, observedAt: 1 }));
    aggregator.updateSourcePrice(price({ source: 'reflector', price: 100n, timestamp: 1, observedAt: 1 }));

    const result = aggregator.getLatestForAsset('XLM')!;
    expect(result.quorumMet).toBe(false);
    expect(result.publishable).toBe(false);
    expect(result.publicationBlockers).toContain('quorum_not_met');
    expect(aggregator.getEvidence('XLM')!.quorum).toEqual(
      { available: 4, contributing: 1, minimum: 2, met: false });
    expect(events.map((e) => e.type)).toContain('quorum_not_met');
  });

  it('#1087: 3 sources with excessive spread fail the round with a reason', () => {
    vi.useFakeTimers(); vi.setSystemTime(100_000);
    const events: AggregationEvent[] = [];
    const aggregator = new PriceAggregator({ deviationThreshold: 1000, recoveryRequiredSuccesses: 1 },
      undefined, { onEvent: (e) => events.push(e) });
    aggregator.updateSourcePrice(price({ source: 'chainlink', price: 100n }));
    aggregator.updateSourcePrice(price({ source: 'redstone', price: 101n }));
    aggregator.updateSourcePrice(price({ source: 'band', price: 300n }));

    expect(aggregator.getLatestForAsset('XLM')).toBeNull();
    const evidence = aggregator.getEvidence('XLM')!;
    expect(evidence.decision).toEqual({ publishable: false, blockers: ['dispersion_exceeded'] });
    expect(evidence.dispersion.exceeded).toBe(true);
    expect(events.map((e) => e.type)).toContain('dispersion_exceeded');
  });

  it('#1087: per-feed policy raises the quorum for one asset only', () => {
    vi.useFakeTimers(); vi.setSystemTime(100_000);
    const aggregator = new PriceAggregator(undefined, undefined,
      { feedPolicies: { XLM: { minSources: 3 } } });
    aggregator.updateSourcePrice(price({ source: 'chainlink', price: 100n }));
    aggregator.updateSourcePrice(price({ source: 'redstone', price: 100n }));
    expect(aggregator.getLatestForAsset('XLM')!.quorum).toMatchObject({ minimum: 3, met: false });
    expect(() => new PriceAggregator(undefined, undefined, { minSources: 1 })).toThrow();
  });

  it('#1088: all-stale round is served stale with the true observation time, in both modes', () => {
    for (const freshness of [undefined, policy]) {
      vi.useFakeTimers(); vi.setSystemTime(1_000_000);
      const aggregator = new PriceAggregator(undefined, freshness);
      aggregator.updateSourcePrice(price({ source: 'chainlink', price: 100n, timestamp: 400, observedAt: 400 }));
      aggregator.updateSourcePrice(price({ source: 'redstone', price: 102n, timestamp: 410, observedAt: 410 }));
      const result = aggregator.getLatestForAsset('XLM')!;
      expect(result.stale).toBe(true);
      expect(result.publishable).toBe(false);
      expect(result.publicationBlockers).toContain('stale_observations');
      expect(result.timestamp).toBe(405); // median observation, not wall clock (1000)
      expect(result.observedAt).toBe(405);
      expect(result.computedAt).toBe(1000);
      vi.useRealTimers();
    }
  });

  it('#1089: all-suspicious round returns null in legacy mode and emits the fallback event', () => {
    vi.useFakeTimers(); vi.setSystemTime(100_000);
    const events: AggregationEvent[] = [];
    const aggregator = new PriceAggregator(undefined, undefined, { onEvent: (e) => events.push(e) });
    // Two sources far apart: the breaker flags the deviating source; then
    // move the trusted one stale so only the suspicious source is fresh.
    aggregator.updateSourcePrice(price({ source: 'chainlink', price: 100n }));
    aggregator.updateSourcePrice(price({ source: 'redstone', price: 100n }));
    aggregator.updateSourcePrice(price({ source: 'band', price: 1000n }));
    expect(aggregator.getLatestForAsset('XLM')!.price).toBe('100');
    vi.setSystemTime(200_000);
    aggregator.updateSourcePrice(price({ source: 'band', price: 1000n, timestamp: 200, observedAt: 200 }));
    expect(aggregator.getLatestForAsset('XLM')).toBeNull();
    expect(aggregator.getEvidence('XLM')).toMatchObject(
      { fallback: 'suspicious', result: null, decision: { publishable: false } });
    expect(events.map((e) => e.type)).toContain('suspicious_fallback');
  });

  it('#1090: aggregate built from 60-second-old observations is stamped 60 seconds in the past', () => {
    vi.useFakeTimers(); vi.setSystemTime(160_000);
    const aggregator = new PriceAggregator();
    aggregator.updateSourcePrice(price({ source: 'chainlink', price: 100n, timestamp: 100, observedAt: 100, fetchedAt: 160 }));
    aggregator.updateSourcePrice(price({ source: 'redstone', price: 101n, timestamp: 100, observedAt: 100, fetchedAt: 160 }));
    const result = aggregator.getLatestForAsset('XLM')!;
    expect(result.timestamp).toBe(100);
    expect(result.observedAt).toBe(100);
    expect(result.computedAt).toBe(160);
    expect(result.ageVerified).toBe(true);
    expect(result.publishable).toBe(true);
  });

  it('#1090: unverified observation times propagate ageVerified=false to result and evidence', () => {
    vi.useFakeTimers(); vi.setSystemTime(100_000);
    const aggregator = new PriceAggregator();
    aggregator.updateSourcePrice(price({ source: 'chainlink', price: 100n, observedAt: null }));
    aggregator.updateSourcePrice(price({ source: 'redstone', price: 101n, observedAt: null }));
    const result = aggregator.getLatestForAsset('XLM')!;
    expect(result.ageVerified).toBe(false);
    expect(result.observedAt).toBeNull();
    expect(aggregator.getEvidence('XLM')!.ageVerified).toBe(false);
  });
});
