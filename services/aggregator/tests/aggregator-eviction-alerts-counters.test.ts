import { describe, expect, it, vi, afterEach } from 'vitest';
import { PriceAggregator } from '../src/price-aggregation/aggregator';
import AlertManager from '../src/observability/alert-manager';
import { PriceUpdateCounters } from '../src/observability/price-update-counters';
import type { NormalizedPrice } from '../src/infrastructure/types';

const price = (asset: string, source: string, value: bigint, decimals: number, timestamp: number): NormalizedPrice => ({
  asset, source: source as NormalizedPrice['source'], price: value, decimals, timestamp,
});

afterEach(() => {
  vi.useRealTimers();
});

describe('aggregator source eviction (#1091)', () => {
  it('removing an asset from the active set drops it from getAllPrices within one poll', () => {
    const now = Math.floor(Date.now() / 1000);
    const aggregator = new PriceAggregator();
    aggregator.updateSourcePrice(price('XLM', 'chainlink', 12_000_000n, 8, now));
    aggregator.updateSourcePrice(price('BTC', 'chainlink', 6_500_000_000_000n, 8, now));
    expect(aggregator.getAllPrices(['XLM', 'BTC']).map((p) => p.asset).sort()).toEqual(['BTC', 'XLM']);

    // BTC removed from config/cell assignment: gone on the next poll, and
    // its retained source prices/evidence are evicted, not just filtered.
    expect(aggregator.getAllPrices(['XLM']).map((p) => p.asset)).toEqual(['XLM']);
    expect(aggregator.getSourcePricesForAsset('BTC')).toEqual([]);
    expect(aggregator.getEvidence('BTC')).toBeNull();
  });

  it('a source down longer than the hard maximum age does not count towards available', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000_000);
    const aggregator = new PriceAggregator(undefined, {
      minAgeMs: 5_000, baseAgeMs: 30_000, hardMaxAgeMs: 60_000, sensitivity: 0,
    });
    const t0 = 1_000_000;
    aggregator.updateSourcePrice({ ...price('XLM', 'chainlink', 12_000_000n, 8, t0), observedAt: t0 });
    aggregator.updateSourcePrice({ ...price('XLM', 'redstone', 12_000_000n, 8, t0), observedAt: t0 });
    expect(aggregator.getEvidence('XLM')).toBeNull();
    aggregator.getLatestForAsset('XLM');
    expect(aggregator.getEvidence('XLM')!.quorum.available).toBe(2);

    // 61s later only chainlink reports; redstone is past the hard max age
    // and must be evicted rather than counted as available.
    vi.setSystemTime(1_061_000_000);
    aggregator.updateSourcePrice({ ...price('XLM', 'chainlink', 12_000_000n, 8, t0 + 61), observedAt: t0 + 61 });
    const result = aggregator.getLatestForAsset('XLM');
    expect(result).not.toBeNull();
    expect(result!.sources).toEqual(['chainlink']);
    expect(aggregator.getEvidence('XLM')!.quorum.available).toBe(1);
    expect(aggregator.getSourcePricesForAsset('XLM').map((p) => p.source)).toEqual(['chainlink']);
  });

  it('excludes open-circuit sources from contribution and the available count', () => {
    const now = Math.floor(Date.now() / 1000);
    const aggregator = new PriceAggregator(undefined, undefined, {
      isSourceCircuitOpen: (source) => source === 'band',
    });
    aggregator.updateSourcePrice(price('XLM', 'chainlink', 12_000_000n, 8, now));
    aggregator.updateSourcePrice(price('XLM', 'band', 12_000_000n, 8, now));
    const result = aggregator.getLatestForAsset('XLM');
    expect(result).not.toBeNull();
    expect(result!.sources).toEqual(['chainlink']);
    expect(result!.confidence).toBe(1);
    const evidence = aggregator.getEvidence('XLM')!;
    expect(evidence.quorum.available).toBe(1);
    expect(evidence.observations.find((o) => o.source === 'band')!.reasons).toContain('circuit-open');
  });
});

describe('source disagreement alerts (#1092)', () => {
  const manager = () => new AlertManager({
    enableConsoleLog: false,
    enableFileLog: false,
    alertHistoryPath: undefined,
    sourceDisagreementThresholdPercent: 5,
  });

  it('8-dp and 18-dp sources quoting identical prices produce 0% spread and no alert', async () => {
    const alerts = manager();
    const now = Math.floor(Date.now() / 1000);
    const spread = await alerts.checkSourceDisagreement('XLM', [
      price('XLM', 'chainlink', 12_000_000n, 8, now),
      price('XLM', 'band', 120_000_000_000_000_000n, 18, now),
    ]);
    expect(spread).toBe(0);
    expect(alerts.getAlertHistory()).toEqual([]);
  });

  it('a real 6% spread across mixed decimals alerts', async () => {
    const alerts = manager();
    const now = Math.floor(Date.now() / 1000);
    const spread = await alerts.checkSourceDisagreement('XLM', [
      price('XLM', 'chainlink', 12_000_000n, 8, now),
      // $0.1272 at 18 decimals = 6% above $0.12.
      price('XLM', 'band', 127_200_000_000_000_000n, 18, now),
    ]);
    expect(spread).toBeCloseTo(6);
    expect(alerts.getAlertHistory()).toHaveLength(1);
    expect(alerts.getAlertHistory()[0].deviationPercent).toBeCloseTo(6);
  });
});

describe('price update counters (#1094)', () => {
  it('one round with 3 contributing sources increments each counter exactly once', () => {
    const counters = new PriceUpdateCounters();
    const sources = ['chainlink', 'redstone', 'band'];
    // One poll round: each source is fetched once, then contributes once.
    for (const source of sources) counters.recordFetch('XLM', source);
    counters.recordContributions('XLM', sources);
    for (const source of sources) {
      expect(counters.fetchCount('XLM', source)).toBe(1);
      expect(counters.contributionCount('XLM', source)).toBe(1);
    }
    // A fetched-but-not-contributing source is not inflated either.
    counters.recordFetch('XLM', 'reflector');
    expect(counters.fetchCount('XLM', 'reflector')).toBe(1);
    expect(counters.contributionCount('XLM', 'reflector')).toBe(0);
    // Duplicate names in one round still count once.
    counters.recordContributions('XLM', ['chainlink', 'chainlink']);
    expect(counters.contributionCount('XLM', 'chainlink')).toBe(2);
  });
});
