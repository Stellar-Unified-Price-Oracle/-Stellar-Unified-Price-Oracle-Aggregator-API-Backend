import { createHash } from 'node:crypto';
import { FreshnessPolicy, freshnessPolicySchema, freshnessBudget, isFresh, realizedVolatility } from '../price-quality/freshness';
import { NormalizedPrice, AggregatedPrice, DegradationLevel } from '../infrastructure/types';
import { config } from '../infrastructure/config';
import { logger } from '../observability/logger';
import { anomaliesDetectedTotal } from '../observability/metrics';
import { CircuitBreaker, CircuitBreakerConfig } from './circuit-breaker';
import { anomalyDetector } from './anomaly-detector';
import { medianOnCommonScale, isAgeVerified, toScale, CANONICAL_OUTPUT_DECIMALS } from './median';

export interface AggregationEvidence {
  version: '1';
  id: string;
  asset: string;
  evaluatedAtMs: number;
  policy: { mode: 'legacy' | 'volatility-bounded'; budgetMs: number; hardMaxAgeMs: number | null; volatilityBps: number };
  observations: Array<{ source: string; price: string; decimals: number; observedAt: number | null;
    timestamp: number; normalizedPrice: string | null; included: boolean; reasons: string[] }>;
  quorum: { available: number; contributing: number; minimum: number; met: boolean };
  fallback: 'none' | 'stale' | 'suspicious';
  result: AggregatedPrice | null;
}

export interface PriceAggregatorOptions {
  /**
   * Whether a source's fetch circuit is currently open (#1091). Open-circuit
   * sources are excluded from aggregation and from the available-source
   * count used for confidence/degradation. Injected so the aggregator does
   * not depend on the process-wide source circuit breaker singleton.
   */
  isSourceCircuitOpen?: (source: string) => boolean;
}

export class PriceAggregator {
  private sources: Map<string, NormalizedPrice> = new Map();
  private circuitBreaker: CircuitBreaker;
  private readonly isSourceCircuitOpen: (source: string) => boolean;

  private evidence = new Map<string, AggregationEvidence>();
  private previous = new Map<string, { price: string; timestamp: number; volatilityBps: number }>();
  private freshnessPolicy?: FreshnessPolicy;

  private outputDecimalsByAsset: Record<string, number>;

  constructor(
    cbConfig?: CircuitBreakerConfig,
    freshnessPolicy?: FreshnessPolicy,
    // Issue #1086: per-feed canonical output scale from the feed catalog.
    // Assets not listed publish at CANONICAL_OUTPUT_DECIMALS. The scale must
    // only change through a governed catalog migration, because the
    // contract rejects submissions whose decimals differ from the stored
    // price.
    outputDecimalsByAsset: Record<string, number> = {},
  ) {
    this.outputDecimalsByAsset = Object.fromEntries(
      Object.entries(outputDecimalsByAsset).map(([asset, decimals]) => [
        asset.toUpperCase(),
        decimals,
      ]),
    );
    this.freshnessPolicy = freshnessPolicy !== undefined ? freshnessPolicySchema.parse(freshnessPolicy) : undefined;
    const circuitBreakerConfig: CircuitBreakerConfig = {
      deviationThreshold: 20, // 20% deviation threshold
      recoveryRequiredSuccesses: 3, // 3 consecutive successes to recover
      ...cbConfig,
    };
    this.circuitBreaker = new CircuitBreaker(circuitBreakerConfig);
  }

  updateSourcePrice(price: NormalizedPrice): void {
    const key = `${price.source}:${price.asset}`;
    this.sources.set(key, price);

    // Evaluate with circuit breaker
    const allPrices = Array.from(this.sources.values());
    const evaluation = this.circuitBreaker.evaluatePrice(price, allPrices);

    if (evaluation.isSuspicious) {
      logger.warn(
        `Source ${price.source} is suspicious for ${price.asset} (deviation: ${evaluation.deviation.toFixed(2)}%)`,
      );
    }
  }

  /** Hard maximum age for a retained source price (#1091). */
  private hardMaxAgeMs(): number {
    return this.freshnessPolicy?.hardMaxAgeMs
      ?? (config as { hardMaxAgeMs?: number }).hardMaxAgeMs
      ?? config.stalenessThresholdMs;
  }

  /**
   * Evict retained source prices that must no longer contribute (#1091):
   * entries for assets outside `activeAssets` (when given, i.e. removed from
   * config or from this cell's assignment) and entries older than the hard
   * maximum age. Returns the number of entries evicted. Evidence/previous
   * state for assets left with no sources is dropped as well, so a removed
   * asset disappears from getAllPrices() within one poll.
   */
  pruneSources(activeAssets?: Iterable<string>, nowMs: number = Date.now()): number {
    const active = activeAssets === undefined
      ? null
      : new Set(Array.from(activeAssets, (a) => a.toUpperCase()));
    const hardMaxAgeMs = this.hardMaxAgeMs();
    let evicted = 0;
    for (const [key, price] of this.sources) {
      const observedMs = (price.observedAt ?? price.timestamp) * 1000;
      if ((active !== null && !active.has(price.asset.toUpperCase()))
        || nowMs - observedMs > hardMaxAgeMs) {
        this.sources.delete(key);
        evicted++;
      }
    }
    if (evicted > 0) {
      const retained = new Set(Array.from(this.sources.values(), (p) => p.asset));
      for (const asset of Array.from(this.evidence.keys())) {
        if (!retained.has(asset)) this.evidence.delete(asset);
      }
      for (const asset of Array.from(this.previous.keys())) {
        if (!retained.has(asset)) this.previous.delete(asset);
      }
    }
    return evicted;
  }

  getLatestForAsset(asset: string): AggregatedPrice | null {
    const normalized = asset.toUpperCase();
    // Evict anything past the hard maximum age before aggregating so a
    // source that has been down longer than that cannot contribute to, or
    // be counted as available for, this round (#1091).
    this.pruneSources();
    const prices = Array.from(this.sources.values())
      .filter((p) => p.asset === normalized);

    if (prices.length === 0) return null;

    const nowMs = Date.now();
    // Sources whose fetch circuit is open are unavailable: they neither
    // contribute nor count towards confidence/degradation (#1091).
    const circuitOpen = (p: NormalizedPrice) => this.isSourceCircuitOpen(p.source);
    const availablePrices = prices.filter((p) => !circuitOpen(p));
    const totalSources = availablePrices.length;
    const previous = this.previous.get(normalized);
    const volatilityBps = previous?.volatilityBps ?? 0;
    const budgetMs = this.freshnessPolicy ? freshnessBudget(this.freshnessPolicy, volatilityBps) : config.stalenessThresholdMs;
    const validPrices = availablePrices.filter(p => this.freshnessPolicy
      ? isFresh(p.observedAt, nowMs, budgetMs)
      : nowMs - p.timestamp * 1000 < budgetMs);
    const stale = validPrices.length === 0;
    const activePrices = stale && !this.freshnessPolicy ? availablePrices : validPrices;
    const suspicious = (p: NormalizedPrice) => this.circuitBreaker.getSourceState(`${p.asset}:${p.source}`)?.suspicious === true;
    const trustedPrices = activePrices.filter(p => !suspicious(p));
    const pricesToUse = trustedPrices.length > 0 ? trustedPrices : this.freshnessPolicy ? [] : activePrices;
    const fallback = stale && !this.freshnessPolicy ? 'stale'
      : trustedPrices.length === 0 && pricesToUse.length > 0 ? 'suspicious' : 'none';
    const capture = (result: AggregatedPrice | null) => {
      const content = {
        version: '1' as const, asset: normalized, evaluatedAtMs: nowMs,
        policy: { mode: this.freshnessPolicy ? 'volatility-bounded' as const : 'legacy' as const,
          budgetMs, hardMaxAgeMs: this.hardMaxAgeMs(), volatilityBps },
        observations: prices.map(p => ({ source: p.source, price: p.price.toString(), decimals: p.decimals,
          observedAt: p.observedAt ?? null, timestamp: p.timestamp,
          normalizedPrice: result ? toScale(p, result.decimals).toFixed() : null,
          included: pricesToUse.includes(p), reasons: [
            ...(!validPrices.includes(p) ? ['outside-freshness-policy'] : []),
            ...(p.observedAt == null ? ['unverified-observation-time'] : []),
            ...(suspicious(p) ? ['suspicious'] : []),
            ...(circuitOpen(p) ? ['circuit-open'] : []),
          ] })),
        quorum: { available: totalSources, contributing: pricesToUse.length, minimum: 1, met: pricesToUse.length >= 1 },
        fallback, result,
      };
      const id = createHash('sha256').update(JSON.stringify(content)).digest('hex');
      this.evidence.set(normalized, structuredClone({ ...content, id }));
    };
    if (pricesToUse.length === 0) { capture(null); return null; }

    const outputDecimals =
      this.outputDecimalsByAsset[normalized] ?? CANONICAL_OUTPUT_DECIMALS;
    const { value: median, decimals } = medianOnCommonScale(pricesToUse, outputDecimals);
    const sources = Array.from(new Set(pricesToUse.map((p) => p.source)));
    const confidence = pricesToUse.length / Math.max(totalSources, 1);

    const degradationLevel = this.computeDegradationLevel(pricesToUse.length, totalSources, stale);

    const medianFloat = parseFloat(median.toString()) / Math.pow(10, decimals);
    const anomaly = anomalyDetector.detect(normalized, medianFloat) ?? undefined;
    if (anomaly) anomaliesDetectedTotal.inc({ asset: normalized });

    const result: AggregatedPrice = {
      asset: normalized,
      price: median.toString(),
      // Issue #1086: canonical feed scale, constant across rounds whatever
      // the contributor set — never derived from the surviving sources.
      decimals,
      sources,
      timestamp: Math.floor(nowMs / 1000),
      confidence,
      degradationLevel,
      stale,
      ageVerified: isAgeVerified(pricesToUse),
      anomaly,
    };
    const latestObservation = Math.max(...pricesToUse.map(p => p.observedAt ?? p.timestamp));
    const humanPrice = median.shiftedBy(-decimals).toFixed();
    if (median.gt(0) && (!previous || latestObservation > previous.timestamp)) {
      this.previous.set(normalized, { price: humanPrice, timestamp: latestObservation,
        volatilityBps: previous ? realizedVolatility(previous.price, humanPrice) : 0 });
    }
    capture(result);
    return result;
  }

  getEvidence(asset: string): AggregationEvidence | null {
    const bundle = this.evidence.get(asset.toUpperCase());
    return bundle ? structuredClone(bundle) : null;
  }

  getSourcePricesForAsset(asset: string): NormalizedPrice[] {
    this.pruneSources();
    const normalized = asset.toUpperCase();
    return Array.from(this.sources.values()).filter((price) => price.asset === normalized);
  }

  getFreshSourcePricesForAsset(asset: string): NormalizedPrice[] {
    const now = Date.now();
    return this.getSourcePricesForAsset(asset).filter(
      (price) => now - price.timestamp * 1000 < config.stalenessThresholdMs,
    );
  }

  private computeDegradationLevel(activeCount: number, totalCount: number, stale: boolean): DegradationLevel {
    if (stale || activeCount === 0) return 'critical';
    const ratio = activeCount / Math.max(totalCount, 1);
    if (ratio < 0.5) return 'critical';
    if (ratio < 1.0) return 'degraded';
    return 'healthy';
  }

  getAllPrices(activeAssets?: Iterable<string>): AggregatedPrice[] {
    // Rebuild the active asset set from config/cell assignment on every
    // poll and drop the rest, plus anything past the hard maximum age.
    this.pruneSources(activeAssets);
    const assets = Array.from(
      new Set(Array.from(this.sources.values()).map((p) => p.asset)),
    );
    return assets
      .map((asset) => this.getLatestForAsset(asset))
      .filter((p): p is AggregatedPrice => p !== null);
  }

  getSourcePrices(asset: string): NormalizedPrice[] {
    return this.getSourcePricesForAsset(asset);
  }

  getSourceCount(): number {
    this.pruneSources();
    return Array.from(
      new Set(Array.from(this.sources.values()).map((p) => p.source)),
    ).length;
  }

  getCircuitBreakerMetrics() {
    return this.circuitBreaker.getMetrics();
  }

  getSuspiciousSources() {
    return this.circuitBreaker.getSuspiciousSources();
  }

  resetCircuitBreaker(sourceKey?: string) {
    if (sourceKey) {
      this.circuitBreaker.resetSource(sourceKey);
    } else {
      this.circuitBreaker.resetAll();
    }
  }
}
