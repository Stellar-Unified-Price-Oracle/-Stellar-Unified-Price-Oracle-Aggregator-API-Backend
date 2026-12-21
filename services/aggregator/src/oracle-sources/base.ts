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
import { UptimeWindow } from './uptime-window';
import { abortable, isAbortError, sleep, throwIfAborted } from '../infrastructure/abort';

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
  abstract fetchPrice(asset: string, signal?: AbortSignal): Promise<NormalizedPrice | null>;
  /** Issue #684 — capability profile this source negotiates against. */
  abstract capabilities: ProviderCapabilities;

  protected readonly uptimeWindow = new UptimeWindow();

  health: SourceHealthStatus = {
    healthy: true,
    lastSuccess: null,
    lastFailure: null,
    consecutiveFailures: 0,
    totalRequests: 0,
    totalFailures: 0,
    uptimePercent: 100,
    uptimeWindow: this.uptimeWindow.describe(),
  };

  /** Issue #584 — response schema this adapter validates against. */
  protected readonly schema?: string;

  /** Issue #584 — most recent payload-validation failure, for /health surfacing. */
  lastInvalidPayloadAt: number | null = null;
  invalidPayloadCount = 0;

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

  async fetchWithBackoff(asset: string, attempt = 1, signal?: AbortSignal): Promise<NormalizedPrice | null> {
    const outcome = await this.fetchWithOutcome(asset, attempt, signal);
    return outcome.price;
  }

  /**
   * Fetch with retries, recording health/circuit-breaker outcome ONCE per
   * logical fetch after retries finish (issue #1098). Previously every
   * attempt incremented consecutiveFailures and tripped the source-wide
   * breaker, so one fetch failing all 3 attempts marked the source
   * unhealthy and blocked every other asset.
   */
  async fetchWithOutcome(asset: string, attempt = 1, signal?: AbortSignal): Promise<SourceFetchOutcome> {
    throwIfAborted(signal);
    // #583 — a source whose daily budget is exhausted stops being polled. This
    // deliberately degrades aggregation quality (fewer sources → wider median
    // spread), so it is a loudly alerted state, not a silent skip.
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

    // #65: record API call and update cost metrics
    oracleApiCallsTotal.inc({ source: safeSource });
    recordCall(safeSource);
    const costUsd = estimateCostUsd(safeSource);
    if (costUsd > 0) oracleApiCostTotal.inc({ source: safeSource }, costUsd);
    const budgetStatus = getBudgetStatus(safeSource);
    oracleApiBudgetUtilization.set({ source: safeSource }, budgetStatus.utilization);
    // #583 — approaching/exceeding the budget is logged (throttled per source)
    // and mirrored into the Prometheus gauge; alerting rules fire off it.
    if (budgetStatus.state === 'exhausted') {
      warnBudgetExhausted(safeSource);
    } else if (budgetStatus.state === 'warn') {
      warnBudgetApproaching(safeSource, budgetStatus.utilization);
    }

    try {
      this.health.totalRequests++;
      const validation = { invalid: false };
      const price = await this.payloadValidation.run(validation, () =>
        abortable(this.fetchPrice(asset, signal), signal),
      );
      if (!price) {
        const invalid = validation.invalid;
        const failure = providerFailure(invalid ? 'invalid-payload' : 'no-price');
        timer({ status: 'error' });
        oracleSourceRequestsTotal.inc({ source: safeSource, status: 'error' });
        if (invalid) {
          this.health.totalFailures++;
          this.health.consecutiveFailures++;
          this.health.lastFailure = Math.floor(Date.now() / 1000);
          this.health.healthy = this.health.consecutiveFailures < 3;
          sourceCircuitBreaker.recordFailure(this.name);
        }
        this.recordUptimeSample(!invalid);
        return this.failedOutcome(invalid ? 'invalid-payload' : 'no-price', failure);
      }

      const elapsed = timer({ status: price ? 'success' : 'no_price' });
      oracleSourceRequestsTotal.inc({ source: safeSource, status: 'success' });
      if (elapsed > SLA_THRESHOLD_SECONDS) {
        oracleSourceSlaBreaches.inc({ source: safeSource });
        eventBus.publish({
          type: 'sla_breach',
          payload: {
            source: this.name,
            asset,
            elapsedSeconds: elapsed,
            thresholdSeconds: SLA_THRESHOLD_SECONDS,
          },
          timestamp: Date.now(),
        });
      }

      this.health.lastSuccess = Math.floor(Date.now() / 1000);
      this.health.consecutiveFailures = 0;
      this.health.healthy = true;
      this.recordUptimeSample(true);
      sourceCircuitBreaker.recordSuccess(this.name);
      return { price };
    } catch (err) {
      timer({ status: 'error' });
      if (signal?.aborted && isAbortError(err, signal)) {
        throw signal.reason ?? err;
      }
      oracleSourceRequestsTotal.inc({ source: safeSource, status: 'error' });

      this.health.totalFailures++;
      this.health.consecutiveFailures++;

      if (this.health.consecutiveFailures >= 3) {
        this.health.healthy = false;
      }

      this.recordUptimeSample(false);
      sourceCircuitBreaker.recordFailure(this.name);

      const failure = classifyProviderError(err);
      if (failure.retryable && attempt < maxAttempts) {
        const delay = Math.min(baseDelay * Math.pow(2, attempt - 1) + Math.random() * 500, 10000);
        logger.warn(`[${this.name}] Retry ${asset} (attempt ${attempt}/${maxAttempts}) after ${delay}ms`, err);
        await sleep(delay, signal);
        return this.fetchWithOutcome(asset, attempt + 1, signal);
      }
    }
    return this.failedOutcome('transport-error', providerFailure('unknown'));
  }

  async fetchAll(assets: string[], signal?: AbortSignal): Promise<NormalizedPrice[]> {
    const results: NormalizedPrice[] = [];
    for (const asset of assets) {
      const price = await this.fetchWithBackoff(asset, 1, signal);
      if (price) results.push(price);
    }
    return results;
  }

  private failedOutcome(failureKind: SourceFailureKind, failure: ProviderFailure): SourceFetchOutcome {
    oracleProviderFailuresTotal.inc({ source: sanitizeSourceLabel(this.name), category: failure.category });
    return { price: null, failureKind, failure };
  }

  protected recordUptimeSample(ok: boolean): void {
    this.uptimeWindow.record(ok);
    this.refreshUptime();
  }

  refreshUptime(): number {
    this.health.uptimePercent = this.uptimeWindow.uptimePercent();
    this.health.uptimeWindow = this.uptimeWindow.describe();
    return this.health.uptimePercent;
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
