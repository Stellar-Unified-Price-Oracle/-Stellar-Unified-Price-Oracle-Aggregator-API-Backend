import { describe, expect, it } from 'vitest';
import { SourceBiasTracker } from '../src/price-aggregation/source-bias';
import type { NormalizedPrice } from '../src/infrastructure/types';

const price = (source: string, value: bigint, decimals = 0): NormalizedPrice => ({
  asset: 'XLM', source: source as NormalizedPrice['source'], price: value, decimals, timestamp: 0,
});

describe('source bias tracker', () => {
  it('waits for enough observations and flags persistent signed drift with its interval', () => {
    const tracker = new SourceBiasTracker(12, 10, 1);
    for (let i = 0; i < 9; i++) expect(tracker.observe('XLM', price('chainlink', 102n), [price('redstone', 100n), price('band', 100n)])).toBeNull();
    const estimate = tracker.observe('XLM', price('chainlink', 102n), [price('redstone', 100n), price('band', 100n)]);
    expect(estimate).toMatchObject({ observations: 10, significant: true });
    expect(estimate!.lower95).toBeGreaterThan(1);
    expect(estimate!.meanPercent).toBeCloseTo(2);
  });

  it('does not alert on balanced noise and ignores missing peer references', () => {
    const tracker = new SourceBiasTracker(10, 5, 1);
    const prices = [998n, 1002n, 999n, 1001n, 1000n];
    let result = null;
    for (const value of prices) result = tracker.observe('XLM', price('chainlink', value, 1), [price('redstone', 100n), price('band', 100n)]);
    expect(result?.significant).toBe(false);
    expect(tracker.observe('XLM', price('redstone', 100n), [price('band', 100n)])).toBeNull();
    expect(tracker.observe('XLM', price('redstone', 0n), [price('band', 100n), price('reflector', 101n)])).toBeNull();
  });

  it('identical prices at different decimals give ~0 bias and never report as significant (#1093)', () => {
    const tracker = new SourceBiasTracker(30, 10, 1);
    // $0.12 quoted at 18 decimals vs peers at 8 decimals.
    const source = price('band', 120_000_000_000_000_000n, 18);
    const peers = [price('chainlink', 12_000_000n, 8), price('redstone', 12_000_000n, 8)];
    let result = null;
    for (let i = 0; i < 15; i++) result = tracker.observe('XLM', source, peers);
    expect(result).not.toBeNull();
    expect(result!.meanPercent).toBeCloseTo(0);
    expect(result!.significant).toBe(false);
  });

  it('detects a source consistently 2% high across mixed decimals (#1093)', () => {
    const tracker = new SourceBiasTracker(30, 10, 1);
    // $0.1224 at 18 decimals vs $0.12 peers at 8 decimals.
    const source = price('band', 122_400_000_000_000_000n, 18);
    const peers = [price('chainlink', 12_000_000n, 8), price('redstone', 12_000_000n, 8)];
    let result = null;
    for (let i = 0; i < 10; i++) result = tracker.observe('XLM', source, peers);
    expect(result!.meanPercent).toBeCloseTo(2);
    expect(result!.significant).toBe(true);
  });
});
