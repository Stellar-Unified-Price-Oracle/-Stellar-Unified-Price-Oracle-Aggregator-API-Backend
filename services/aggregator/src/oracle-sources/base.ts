import { AsyncLocalStorage } from 'async_hooks';
import { classifyProviderError, providerFailure, type ProviderFailure } from './provider-errors';
import BigNumber from 'bignumber.js';
import { logger } from '../observability/logger';
import { NormalizedPrice, OracleSourceName, SourceHealthStatus } from '../infrastructure/types';
import { sourceCircuitBreaker } from '../price-aggregation/source-circuit-breaker';
import { eventBus } from '../domain-events';
import {
  oracleSourceLatency,
  oracleProviderFailuresTotal,
  oracleSourceRequestsTotal,
  oracleSourceSlaBreaches,
  oracleSourceBudgetBlockedTotal,
  oracleSourceInvalidPayloadsTotal,
  oracleProviderFetchesTotal,
  oracleApiCallsTotal,
  oracleApiCostTotal,
  oracleApiBudgetUtilization,
} from '../observability/metrics';
import {
  estimateCostUsd,
  recordCall,
  getBudgetStatus,
  BUDGET_WARN_RATIO,
} from '../infrastructure/cost-model';
import { sanitizeAssetLabel, sanitizeSourceLabel } from '../observability/cardinality';
import {
  scaleValidatedPrice,
  type ProviderFetchResult,
} from './response-validation';
import { capabilityRegistry, type ProviderCapabilities } from './capabilities';
import AlertManager from '../observability/alert-manager';

const SLA_THRESHOLD_SECONDS = 5;

// #583 — throttled per-source budget warnings so a tight polling interval
// cannot flood the logs while the budget state lasts.
const budgetWarnTimestamps = new Map<string, number>();
const BUDGET_WARN_THROTTLE_MS = 60_000;

export function isBudgetBlocked(source: string): boolean {
  return getBudgetStatus(source).state === 'exhausted';
}

function warnBudgetExhausted(source: string): void {
  const now = Date.now();
  const last = budgetWarnTimestamps.get(`exhausted:${source}`) ?? 0;
  if (now - last >= BUDGET_WARN_THROTTLE_MS) {
    budgetWarnTimestamps.set(`exhausted:${source}`, now);
    logger.error(
      `[${source}] Daily API budget exhausted (utilization ≥ 100%) — source polling stopped until UTC rollover`,
    );
  }
}

function warnBudgetApproaching(source: string, utilization: number): void {
  const now = Date.now();
  const last = budgetWarnTimestamps.get(`warn:${source}`) ?? 0;
  if (now - last >= BUDGET_WARN_THROTTLE_MS) {
    budgetWarnTimestamps.set(`warn:${source}`, now);
    logger.warn(
      `[${source}] Daily API budget ${(utilization * 100).toFixed(1)}% utilized (≥ ${BUDGET_WARN_RATIO * 100}%) — approaching exhaustion`,
    );
  }
}

// Issue #584 — adapter-scoped invalid-payload alerter. A provider schema
// change must page, not degrade quietly; a shared instance keeps the
// per-source rate windows consistent across assets.
const invalidPayloadAlerter = new AlertManager({
  enableConsoleLog: true,
  enableFileLog: false,
});

export type SourceFailureKind = 'transport-error' | 'invalid-payload' | 'no-price';

export interface FetchOptions {
  /** Per-fetch timeout; a fraction of the round deadline in the poll loop (#1097). */
  timeoutMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
  concurrency?: number;
}

export interface SourceFetchOutcome {
  price: NormalizedPrice | null;
  failureKind?: SourceFailureKind;
  failure?: ProviderFailure;
}

export abstract class BaseSource {
  abstract name: OracleSourceName;
  abstract fetchPrice(asset: string): Promise<NormalizedPrice | null>;
  /** Issue #684 — capability profile this source negotiates against. */
  abstract capabilities: ProviderCapabilities;

  health: SourceHealthStatus = {
    healthy: true,
    lastSuccess: null,
    lastFailure: null,
    consecutiveFailures: 0,
    totalRequests: 0,
    totalFailures: 0,
    uptimePercent: 100,
  };

  /** Issue #584 — response schema this adapter validates against. */
  protected readonly schema?: string;

  /** Issue #584 — most recent payload-validation failure, for /health surfacing. */
  lastInvalidPayloadAt: number | null = null;
  invalidPayloadCount = 0;

  private startedAt = Date.now();
  private readonly payloadValidation = new AsyncLocalStorage<{ invalid: boolean }>();

  protected normalize(
    asset: string,
    rawPrice: string | number | BigNumber,
    decimals: number,
    observedAt: number | null,
  ): NormalizedPrice {
    const bn = new BigNumber(rawPrice);
    const scaled = bn.multipliedBy(new BigNumber(10).pow(decimals));
    const fetchedAt = Math.floor(Date.now() / 1000);
    return {
      asset: asset.toUpperCase(),
      price: BigInt(scaled.toFixed(0)),
      decimals,
      source: this.name,
      // Pass `null` when the provider reports no observation time. Stamping the
      // local fetch time into `timestamp` made every staleness check vacuous for
      // such a source, so the distinction is kept explicit instead.
      timestamp: observedAt ?? fetchedAt,
      observedAt,
      fetchedAt,
    };
  }

  /**
   * Records an adapter-level schema violation: counted, health-marked, and
   * (at a sustained rate) alerted (issue #584).
   */
  protected recordInvalidPayload(asset: string, issues: string): void {
    const validation = this.payloadValidation.getStore();
    if (validation) validation.invalid = true;
    oracleSourceInvalidPayloadsTotal.inc({ source: sanitizeSourceLabel(this.name) });
    this.lastInvalidPayloadAt = Math.floor(Date.now() / 1000);
    void invalidPayloadAlerter.checkInvalidPayload(this.name, asset, issues);
  }

  /**
   * Normalizes a *validated* provider result. Non-finite or out-of-range
   * values are rejected before scaling (issue #584) instead of relying on
   * `BigInt` throwing.
   */
  protected normalizeValidated(
    asset: string,
    result: Extract<ProviderFetchResult, { kind: 'ok' }>,
  ): NormalizedPrice | null {
    const scaled = scaleValidatedPrice(result.price, result.decimals);
    if (!scaled.ok) {
      logger.error(`[${this.name}] Rejected ${asset} price before scaling: ${scaled.reason}`, {
        source: this.name,
        asset,
        price: String(result.price),
        decimals: result.decimals,
      });
      this.recordInvalidPayload(asset, scaled.reason);
      return null;
    }
    const fetchedAt = Math.floor(Date.now() / 1000);
    return {
      asset: asset.toUpperCase(),
      price: scaled.scaled,
      decimals: result.decimals,
      source: this.name,
      timestamp: result.observedAt ?? fetchedAt,
      observedAt: result.observedAt,
      fetchedAt,
    };
  }

  async fetchWithBackoff(
    asset: string,
    attemptOrOptions: number | FetchOptions = 1,
  ): Promise<NormalizedPrice | null> {
    const outcome = await this.fetchWithOutcome(asset, attemptOrOptions);
    return outcome.price;
  }

  /**
   * Fetch with retries, recording health/circuit-breaker outcome ONCE per
   * logical fetch after retries finish (issue #1098). Previously every
   * attempt incremented consecutiveFailures and tripped the source-wide
   * breaker, so one fetch failing all 3 attempts marked the source
   * unhealthy and blocked every other asset.
   */
  async fetchWithOutcome(
    asset: string,
    attemptOrOptions: number | FetchOptions = 1,
  ): Promise<SourceFetchOutcome> {
    const options: FetchOptions = typeof attemptOrOptions === 'number' ? {} : attemptOrOptions;
    const startAttempt = typeof attemptOrOptions === 'number' ? attemptOrOptions : 1;
    if (isBudgetBlocked(this.name)) {
      oracleSourceBudgetBlockedTotal.inc({ source: sanitizeSourceLabel(this.name) });
      logger.error(`[${this.name}] Daily API budget exhausted — skipping fetch for ${asset} until UTC rollover`);
      return this.failedOutcome('transport-error', providerFailure('budget-exhausted'));
    }
    // Source-level breaker (transport failures) and (source, asset) breaker
    // (asset-level failures) are checked independently (#1098). Mocked
    // breakers in older tests may only implement isAllowed(source).
    const breaker = sourceCircuitBreaker as typeof sourceCircuitBreaker & {
      isAllowedFor?: (s: string, a?: string) => boolean;
      recordFailureFor?: (s: string, a: string, scope: 'asset' | 'source') => void;
      recordSuccessFor?: (s: string, a?: string) => void;
    };
    const allowed = breaker.isAllowedFor
      ? breaker.isAllowedFor(this.name, asset)
      : sourceCircuitBreaker.isAllowed(this.name);
    if (!allowed) {
      logger.warn(`[${this.name}] Circuit breaker OPEN — skipping fetch for ${asset}`);
      return this.failedOutcome('transport-error', providerFailure('circuit-open'));
    }
    if (!capabilityRegistry.supportsAsset(this.name, asset)) {
      logger.debug(`[${this.name}] Asset ${asset} not in supported capability set — skipping fetch`);
      return this.failedOutcome('no-price', providerFailure('no-price'));
    }

    const maxAttempts = options.maxAttempts ?? 3;
    const baseDelay = options.retryDelayMs ?? 1000;
    const safeAsset = sanitizeAssetLabel(asset);
    const safeSource = sanitizeSourceLabel(this.name);
    const timer = oracleSourceLatency.startTimer({ source: safeSource, asset: safeAsset });
    // Logical-fetch accounting: requests and failures share one basis (#1098).
    this.health.totalRequests++;

    const recordLogicalFailure = (scope: 'asset' | 'source'): void => {
      this.health.totalFailures++;
      this.health.consecutiveFailures++;
      this.health.lastFailure = Math.floor(Date.now() / 1000);
      this.health.healthy = this.health.consecutiveFailures < 3;
      this.health.uptimePercent = this.calcUptime();
      if (breaker.recordFailureFor) breaker.recordFailureFor(this.name, asset, scope);
      else sourceCircuitBreaker.recordFailure(this.name);
    };

    for (let attempt = startAttempt; attempt <= maxAttempts; attempt++) {
      // Per-attempt API-call/cost accounting (actual upstream calls).
      oracleApiCallsTotal.inc({ source: safeSource });
      recordCall(safeSource);
      const costUsd = estimateCostUsd(safeSource);
      if (costUsd > 0) oracleApiCostTotal.inc({ source: safeSource }, costUsd);
      const budgetStatus = getBudgetStatus(safeSource);
      oracleApiBudgetUtilization.set({ source: safeSource }, budgetStatus.utilization);
      if (budgetStatus.state === 'exhausted') warnBudgetExhausted(safeSource);
      else if (budgetStatus.state === 'warn') warnBudgetApproaching(safeSource, budgetStatus.utilization);

      try {
        const validation = { invalid: false };
        const fetchPromise = this.payloadValidation.run(validation, () => this.fetchPrice(asset));
        const price = options.timeoutMs
          ? await Promise.race([
              fetchPromise,
              new Promise<never>((_, reject) =>
                setTimeout(() => reject(Object.assign(new Error(`fetch timed out after ${options.timeoutMs}ms`), { code: 'ETIMEDOUT' })), options.timeoutMs),
              ),
            ])
          : await fetchPromise;
        if (!price) {
          const invalid = validation.invalid;
          timer({ status: 'error' });
          oracleSourceRequestsTotal.inc({ source: safeSource, status: 'error' });
          if (invalid) recordLogicalFailure('asset');
          return this.failedOutcome(invalid ? 'invalid-payload' : 'no-price', providerFailure(invalid ? 'invalid-payload' : 'no-price'));
        }
        const elapsed = timer({ status: 'success' });
        oracleSourceRequestsTotal.inc({ source: safeSource, status: 'success' });
        if (elapsed > SLA_THRESHOLD_SECONDS) {
          oracleSourceSlaBreaches.inc({ source: safeSource });
          eventBus.publish({ type: 'sla_breach', payload: { source: this.name, asset, elapsedSeconds: elapsed, thresholdSeconds: SLA_THRESHOLD_SECONDS }, timestamp: Date.now() });
        }
        this.health.lastSuccess = Math.floor(Date.now() / 1000);
        this.health.consecutiveFailures = 0;
        this.health.healthy = true;
        this.health.uptimePercent = this.calcUptime();
        if (breaker.recordSuccessFor) breaker.recordSuccessFor(this.name, asset);
        else sourceCircuitBreaker.recordSuccess(this.name);
        return { price };
      } catch (err) {
        const failure = classifyProviderError(err);
        if (failure.retryable && attempt < maxAttempts) {
          const delay = Math.min(baseDelay * Math.pow(2, attempt - 1) + Math.random() * 500, 10000);
          logger.warn(`[${this.name}] Retry ${asset} (attempt ${attempt}/${maxAttempts}) after ${delay}ms`, err);
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        timer({ status: 'error' });
        oracleSourceRequestsTotal.inc({ source: safeSource, status: 'error' });
        oracleProviderFetchesTotal.inc({ source: safeSource, asset: safeAsset, outcome: 'error' });
        // Transport-level failures (DNS/TLS/5xx/timeout/auth/rate-limit) key
        // the breaker by source; asset-level ones by (source, asset) (#1098).
        const transport = ['timeout', 'unavailable', 'authentication', 'rate-limited', 'policy-blocked'].includes(failure.category);
        recordLogicalFailure(transport ? 'source' : 'asset');
        logger.error(`[${this.name}] Failed to fetch ${asset} after ${attempt} attempt(s)`, err);
        return this.failedOutcome('transport-error', failure);
      }
    }
    return this.failedOutcome('transport-error', providerFailure('unknown'));
  }

  /**
   * Fetch all assets with bounded per-provider concurrency (issue #1097),
   * preserving input order. Concurrency comes from the provider capability
   * profile; each fetch gets the caller's per-fetch timeout so one hanging
   * asset/provider cannot consume the whole polling round.
   */
  async fetchAll(assets: string[], options: FetchOptions = {}): Promise<NormalizedPrice[]> {
    const concurrency = Math.max(1, options.concurrency ?? this.capabilities?.maxConcurrentFetches ?? 5);
    const results: Array<NormalizedPrice | null> = new Array(assets.length).fill(null);
    let next = 0;
    const workers = Array.from({ length: Math.min(concurrency, assets.length) }, async () => {
      while (next < assets.length) {
        const index = next++;
        results[index] = await this.fetchWithBackoff(assets[index], options);
      }
    });
    await Promise.all(workers);
    return results.filter((p): p is NormalizedPrice => p !== null);
  }

  private failedOutcome(failureKind: SourceFailureKind, failure: ProviderFailure): SourceFetchOutcome {
    oracleProviderFailuresTotal.inc({ source: sanitizeSourceLabel(this.name), category: failure.category });
    return { price: null, failureKind, failure };
  }

  private calcUptime(): number {
    const elapsed = Date.now() - this.startedAt;
    if (elapsed === 0) return 100;
    const failureRatio = this.health.totalFailures / Math.max(this.health.totalRequests, 1);
    return Math.round((1 - failureRatio) * 100);
  }
}

/**
 * Poll every source concurrently (issue #1097): round latency is bounded by
 * the slowest source (with its per-fetch timeout), not the sum over
 * sources x assets x retries. Results keep source order.
 */
export async function fetchSourcesConcurrently(
  sources: BaseSource[],
  assets: string[],
  options: FetchOptions = {},
): Promise<Array<{ source: BaseSource; prices: NormalizedPrice[] }>> {
  return Promise.all(
    sources.map(async (source) => ({ source, prices: await source.fetchAll(assets, options) })),
  );
}
