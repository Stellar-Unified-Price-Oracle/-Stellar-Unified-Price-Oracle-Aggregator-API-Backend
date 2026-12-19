import { createHash } from 'node:crypto';
import { FreshnessPolicy, freshnessPolicySchema, freshnessBudget, isFresh, realizedVolatility } from '../price-quality/freshness';
import { NormalizedPrice, AggregatedPrice, DegradationLevel } from '../infrastructure/types';
import { config } from '../infrastructure/config';
import { logger } from '../observability/logger';
import { CircuitBreaker, CircuitBreakerConfig } from './circuit-breaker';
import { anomalyDetector } from './anomaly-detector';
import { medianOnCommonScale, isAgeVerified, toScale } from './median';

export interface AggregationEvidence {
  version: '1';
  id: string;
  asset: string;
  evaluatedAtMs: number;
  policy: { mode: 'legacy' | 'volatility-bounded'; budgetMs: number; hardMaxAgeMs: number | null; volatilityBps: number };
  observations: Array<{ source: string; price: string; decimals: number; observedAt: number | null;
    timestamp: number; normalizedPrice: string | null; included: boolean; reasons: string[] }>;
  quorum: { available: number; contributing: number; minimum: number; met: boolean };
  dispersion: { bps: number | null; toleranceBps: number; exceeded: boolean };
  decision: { publishable: boolean; blockers: string[] };
  ageVerified: boolean;
  observedAt: number | null;
  computedAt: number;
  fallback: 'none' | 'stale' | 'suspicious';
  result: AggregatedPrice | null;
}

/** Per-feed aggregation policy, mirroring the API feed catalog quorum. */
export interface AggregationFeedPolicy {
  /** Minimum distinct contributing sources required to publish on-chain. */
  minSources?: number;
  /** Maximum contributor spread around the median, in basis points. */
  maxDispersionBps?: number;
}

export interface AggregationEvent {
  type: 'quorum_not_met' | 'dispersion_exceeded' | 'stale_round' | 'suspicious_fallback';
  asset: string;
  contributing: number;
  minimum: number;
  dispersionBps: number | null;
  reason: string;
}

export interface AggregatorOptions extends AggregationFeedPolicy {
  /** Per-asset overrides, keyed by upper-case asset symbol. */
  feedPolicies?: Record<string, AggregationFeedPolicy>;
  /** Sink for blocked-round events (metrics/alerts wiring in the entrypoint). */
  onEvent?: (event: AggregationEvent) => void;
}

/** Default minimum contributors for anything published on-chain (#1087). */
export const DEFAULT_MIN_SOURCES = 2;
/** Default dispersion tolerance: 20% spread around the median (#1087). */
export const DEFAULT_MAX_DISPERSION_BPS = 2000;

function validateFeedPolicy(policy: AggregationFeedPolicy, label: string): void {
  if (policy.minSources !== undefined
    && (!Number.isInteger(policy.minSources) || policy.minSources < DEFAULT_MIN_SOURCES)) {
    throw new Error(`${label}.minSources must be an integer >= ${DEFAULT_MIN_SOURCES}`);
  }
  if (policy.maxDispersionBps !== undefined
    && (!Number.isFinite(policy.maxDispersionBps) || policy.maxDispersionBps <= 0)) {
    throw new Error(`${label}.maxDispersionBps must be a positive number`);
  }
}

export class PriceAggregator {
  private sources: Map<string, NormalizedPrice> = new Map();
  private circuitBreaker: CircuitBreaker;

  private evidence = new Map<string, AggregationEvidence>();
  private previous = new Map<string, { price: string; timestamp: number; volatilityBps: number }>();
  private freshnessPolicy?: FreshnessPolicy;
  private options: AggregatorOptions;

  constructor(cbConfig?: CircuitBreakerConfig, freshnessPolicy?: FreshnessPolicy, options: AggregatorOptions = {}) {
    this.freshnessPolicy = freshnessPolicy !== undefined ? freshnessPolicySchema.parse(freshnessPolicy) : undefined;
    validateFeedPolicy(options, 'aggregation');
    for (const [asset, policy] of Object.entries(options.feedPolicies ?? {})) {
      validateFeedPolicy(policy, `aggregation.feedPolicies.${asset}`);
    }
    this.options = options;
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

  private feedPolicy(asset: string): Required<AggregationFeedPolicy> {
    const perFeed = this.options.feedPolicies?.[asset] ?? {};
    return {
      minSources: perFeed.minSources ?? this.options.minSources ?? DEFAULT_MIN_SOURCES,
      maxDispersionBps: perFeed.maxDispersionBps ?? this.options.maxDispersionBps
        ?? DEFAULT_MAX_DISPERSION_BPS,
    };
  }

  private emit(event: AggregationEvent): void {
    logger.warn(`[Aggregator] ${event.type} for ${event.asset}: ${event.reason}`, { ...event });
    this.options.onEvent?.(event);
  }

  getLatestForAsset(asset: string): AggregatedPrice | null {
    const normalized = asset.toUpperCase();
    const prices = Array.from(this.sources.values())
      .filter((p) => p.asset === normalized);

    if (prices.length === 0) return null;

    const nowMs = Date.now();
    const computedAt = Math.floor(nowMs / 1000);
    const totalSources = prices.length;
    const previous = this.previous.get(normalized);
    const volatilityBps = previous?.volatilityBps ?? 0;
    const policy = this.feedPolicy(normalized);
    // One freshness code path (#1088): the volatility policy only changes
    // the budget, never the rule. Freshness is judged on the provider
    // observation time when reported, otherwise on the contributor
    // timestamp, with `ageVerified` recording which basis was used.
    const budgetMs = this.freshnessPolicy ? freshnessBudget(this.freshnessPolicy, volatilityBps) : config.stalenessThresholdMs;
    const effectiveObservedAt = (p: NormalizedPrice) => p.observedAt ?? p.timestamp;
    const validPrices = prices.filter(p => isFresh(effectiveObservedAt(p), nowMs, budgetMs));
    const suspicious = (p: NormalizedPrice) => this.circuitBreaker.getSourceState(`${p.asset}:${p.source}`)?.suspicious === true;
    const freshTrusted = validPrices.filter(p => !suspicious(p));

    let stale = false;
    let fallback: AggregationEvidence['fallback'] = 'none';
    let pricesToUse: NormalizedPrice[] = [];
    if (freshTrusted.length > 0) {
      pricesToUse = freshTrusted;
    } else if (validPrices.length > 0) {
      // Every fresh source is suspicious (#1089): no aggregate in either
      // freshness mode. Serving the median of suspicious prices is exactly
      // the manipulation/shared-fault scenario the breaker exists for.
      fallback = 'suspicious';
    } else {
      // No fresh observations (#1088): serve the last trusted observations
      // explicitly stale, stamped with their true observation time, and
      // never publish them on-chain. If those are all suspicious too,
      // there is nothing trustworthy to serve.
      const staleTrusted = prices.filter(p => !suspicious(p));
      if (staleTrusted.length > 0) {
        pricesToUse = staleTrusted;
        stale = true;
        fallback = 'stale';
      } else {
        fallback = 'suspicious';
      }
    }

    const contributing = new Set(pricesToUse.map(p => p.source)).size;
    const quorum = {
      available: totalSources,
      contributing,
      minimum: policy.minSources,
      met: contributing >= policy.minSources,
    };
    const ageVerified = pricesToUse.length > 0 && isAgeVerified(pricesToUse);
    // Median contributor observation time (#1090), documented here rather
    // than the oldest so one lagging provider does not age the aggregate,
    // and never the wall clock. Null when any contributor's observation
    // time is unverified; `timestamp` then uses the median contributor
    // timestamp with `ageVerified: false` propagated alongside.
    const sortedTimes = pricesToUse.map(effectiveObservedAt).sort((a, b) => a - b);
    const medianTime = sortedTimes.length === 0 ? null
      : sortedTimes.length % 2 === 1
        ? sortedTimes[Math.floor(sortedTimes.length / 2)]
        : Math.floor((sortedTimes[sortedTimes.length / 2 - 1] + sortedTimes[sortedTimes.length / 2]) / 2);
    const observedAt = ageVerified ? medianTime : null;

    // Dispersion rule (#1087): contributor spread on a common scale,
    // normalized by the median, against the feed tolerance.
    let dispersionBps: number | null = null;
    if (pricesToUse.length >= 2) {
      const { value: medianValue, decimals: commonDecimals } = medianOnCommonScale(pricesToUse);
      if (medianValue.gt(0)) {
        const scaled = pricesToUse.map(p => toScale(p, commonDecimals));
        const spread = scaled.reduce((max, v) => (v.gt(max) ? v : max), scaled[0])
          .minus(scaled.reduce((min, v) => (v.lt(min) ? v : min), scaled[0]));
        dispersionBps = spread.div(medianValue).times(10000).toNumber();
      }
    }
    const dispersionExceeded = dispersionBps !== null && dispersionBps > policy.maxDispersionBps;

    const blockers: string[] = [];
    if (fallback === 'suspicious') blockers.push('all_sources_suspicious');
    if (dispersionExceeded) blockers.push('dispersion_exceeded');
    if (stale) blockers.push('stale_observations');
    if (!quorum.met && pricesToUse.length > 0) blockers.push('quorum_not_met');
    const publishable = pricesToUse.length > 0 && blockers.length === 0;

    const capture = (result: AggregatedPrice | null) => {
      const content = {
        version: '1' as const, asset: normalized, evaluatedAtMs: nowMs,
        policy: { mode: this.freshnessPolicy ? 'volatility-bounded' as const : 'legacy' as const,
          budgetMs, hardMaxAgeMs: this.freshnessPolicy?.hardMaxAgeMs ?? null, volatilityBps },
        observations: prices.map(p => ({ source: p.source, price: p.price.toString(), decimals: p.decimals,
          observedAt: p.observedAt ?? null, timestamp: p.timestamp,
          normalizedPrice: result ? toScale(p, result.decimals).toFixed() : null,
          included: pricesToUse.includes(p), reasons: [
            ...(!validPrices.includes(p) ? ['outside-freshness-policy'] : []),
            ...(p.observedAt == null ? ['unverified-observation-time'] : []),
            ...(suspicious(p) ? ['suspicious'] : []),
          ] })),
        quorum,
        dispersion: { bps: dispersionBps, toleranceBps: policy.maxDispersionBps, exceeded: dispersionExceeded },
        decision: { publishable, blockers },
        ageVerified,
        observedAt,
        computedAt,
        fallback, result,
      };
      const id = createHash('sha256').update(JSON.stringify(content)).digest('hex');
      this.evidence.set(normalized, structuredClone({ ...content, id }));
    };

    if (fallback === 'suspicious') {
      capture(null);
      this.emit({ type: 'suspicious_fallback', asset: normalized, contributing, minimum: policy.minSources,
        dispersionBps, reason: 'every source is suspicious; no aggregate produced for publication' });
      return null;
    }
    if (dispersionExceeded) {
      capture(null);
      this.emit({ type: 'dispersion_exceeded', asset: normalized, contributing, minimum: policy.minSources,
        dispersionBps, reason: `contributor spread ${dispersionBps?.toFixed(1)}bps exceeds tolerance ${policy.maxDispersionBps}bps; round failed` });
      return null;
    }
    if (pricesToUse.length === 0) { capture(null); return null; }

    const { value: median, decimals } = medianOnCommonScale(pricesToUse);
    const sources = Array.from(new Set(pricesToUse.map((p) => p.source)));
    const confidence = pricesToUse.length / Math.max(totalSources, 1);

    const degradationLevel = this.computeDegradationLevel(pricesToUse.length, totalSources, stale, quorum.met);

    const medianFloat = parseFloat(median.toString()) / Math.pow(10, decimals);
    const anomaly = anomalyDetector.detect(normalized, medianFloat) ?? undefined;

    const result: AggregatedPrice = {
      asset: normalized,
      price: median.toString(),
      // The median is computed on a common scale, so it must be reported with
      // the scale it was computed on — not with the first source's decimals,
      // which only matched by coincidence when every source agreed.
      decimals,
      sources,
      timestamp: observedAt ?? medianTime ?? computedAt,
      observedAt,
      computedAt,
      confidence,
      degradationLevel,
      stale,
      ageVerified,
      quorumMet: quorum.met,
      quorum,
      publishable,
      publicationBlockers: blockers,
      fallback,
      dispersionBps,
      anomaly,
    };
    const latestObservation = Math.max(...pricesToUse.map(effectiveObservedAt));
    const humanPrice = median.shiftedBy(-decimals).toFixed();
    if (median.gt(0) && (!previous || latestObservation > previous.timestamp)) {
      this.previous.set(normalized, { price: humanPrice, timestamp: latestObservation,
        volatilityBps: previous ? realizedVolatility(previous.price, humanPrice) : 0 });
    }
    capture(result);
    if (!quorum.met) {
      this.emit({ type: 'quorum_not_met', asset: normalized, contributing, minimum: policy.minSources,
        dispersionBps, reason: `only ${contributing} of ${policy.minSources} required contributors; served with quorumMet=false, not published on-chain` });
    }
    if (stale) {
      this.emit({ type: 'stale_round', asset: normalized, contributing, minimum: policy.minSources,
        dispersionBps, reason: 'all observations are stale; served stale with true observation time, not published on-chain' });
    }
    return result;
  }

  getEvidence(asset: string): AggregationEvidence | null {
    const bundle = this.evidence.get(asset.toUpperCase());
    return bundle ? structuredClone(bundle) : null;
  }

  getSourcePricesForAsset(asset: string): NormalizedPrice[] {
    const normalized = asset.toUpperCase();
    return Array.from(this.sources.values()).filter((price) => price.asset === normalized);
  }

  getFreshSourcePricesForAsset(asset: string): NormalizedPrice[] {
    const now = Date.now();
    return this.getSourcePricesForAsset(asset).filter(
      (price) => now - price.timestamp * 1000 < config.stalenessThresholdMs,
    );
  }

  private computeDegradationLevel(activeCount: number, totalCount: number, stale: boolean, quorumMet = true): DegradationLevel {
    if (stale || activeCount === 0) return 'critical';
    const ratio = activeCount / Math.max(totalCount, 1);
    if (ratio < 0.5) return 'critical';
    if (ratio < 1.0 || !quorumMet) return 'degraded';
    return 'healthy';
  }

  getAllPrices(): AggregatedPrice[] {
    const assets = Array.from(
      new Set(Array.from(this.sources.values()).map((p) => p.asset)),
    );
    return assets
      .map((asset) => this.getLatestForAsset(asset))
      .filter((p): p is AggregatedPrice => p !== null);
  }

  getSourcePrices(asset: string): NormalizedPrice[] {
    const normalized = asset.toUpperCase();
    return Array.from(this.sources.values()).filter((p) => p.asset === normalized);
  }

  getSourceCount(): number {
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
