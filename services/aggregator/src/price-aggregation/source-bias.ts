import { NormalizedPrice } from '../infrastructure/types';
import { medianOnCommonScale, toScale } from './median';

export interface BiasEstimate { meanPercent: number; lower95: number; upper95: number; observations: number; significant: boolean; }

export class SourceBiasTracker {
  private readonly history = new Map<string, number[]>();
  constructor(private readonly windowSize = 30, private readonly minObservations = 10, private readonly thresholdPercent = 1) {}

  /**
   * Observe one source against its peers (#1093). Prices are NormalizedPrice
   * objects so each raw integer is re-expressed on a common scale before any
   * comparison; bare numbers would mix scales and flag high-precision
   * sources as biased.
   */
  observe(asset: string, sourcePrice: NormalizedPrice, independentPrices: NormalizedPrice[]): BiasEstimate | null {
    const peers = independentPrices.filter((price) => price.price > 0n);
    if (peers.length < 2 || sourcePrice.price <= 0n) return null;
    const { value: reference, decimals } = medianOnCommonScale(peers);
    if (!reference.isFinite() || reference.lte(0)) return null;
    const scaled = toScale(sourcePrice, decimals);
    const key = `${asset.toUpperCase()}:${sourcePrice.source}`;
    const values = this.history.get(key) ?? [];
    values.push(scaled.minus(reference).dividedBy(reference).times(100).toNumber());
    if (values.length > this.windowSize) values.shift();
    this.history.set(key, values);
    if (values.length < this.minObservations) return null;
    const meanPercent = values.reduce((sum, value) => sum + value, 0) / values.length;
    const variance = values.reduce((sum, value) => sum + (value - meanPercent) ** 2, 0) / (values.length - 1);
    const margin = 1.96 * Math.sqrt(variance / values.length);
    const lower95 = meanPercent - margin, upper95 = meanPercent + margin;
    return { meanPercent, lower95, upper95, observations: values.length,
      significant: (lower95 > this.thresholdPercent || upper95 < -this.thresholdPercent) };
  }
}
