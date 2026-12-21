import { describe, it, expect, vi } from 'vitest';
vi.mock('../src/price-aggregation/source-circuit-breaker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/price-aggregation/source-circuit-breaker')>();
  return { ...actual, sourceCircuitBreaker: new actual.SourceCircuitBreaker({ failureThreshold: 3, cooldownMs: 30000, halfOpenSuccesses: 2 }) };
});
vi.mock('../src/observability/metrics', () => {
  const counter = () => ({ inc: vi.fn(), set: vi.fn() });
  return {
    oracleSourceLatency: { startTimer: vi.fn(() => vi.fn(() => 0)) },
    oracleSourceRequestsTotal: counter(), oracleSourceSlaBreaches: counter(),
    oracleSourceBudgetBlockedTotal: counter(), oracleSourceInvalidPayloadsTotal: counter(),
    oracleProviderFailuresTotal: counter(), oracleProviderFetchesTotal: counter(),
    oracleApiCallsTotal: counter(), oracleApiCostTotal: counter(), oracleApiBudgetUtilization: counter(),
  };
});
vi.mock('../src/infrastructure/cost-model', () => ({
  estimateCostUsd: vi.fn(() => 0), recordCall: vi.fn(),
  getBudgetStatus: vi.fn(() => ({ state: 'ok', utilization: 0 })), BUDGET_WARN_RATIO: 0.8,
}));
vi.mock('../src/domain-events', () => ({ eventBus: { publish: vi.fn() } }));
vi.mock('../src/observability/alert-manager', () => ({ default: class { checkInvalidPayload = vi.fn(); } }));
vi.mock('../src/infrastructure/http-client', () => ({ httpClient: { get: vi.fn() } }));
vi.mock('../src/infrastructure/config', () => ({ config: { sources: {
  cryptocompare: { baseUrl: 'https://min-api.cryptocompare.com/data', apiKey: 'test-key-123' },
  chainlink: { baseUrl: 'https://min-api.cryptocompare.com/data', apiKey: 'test-key-123' },
  redstone: { baseUrl: 'http://127.0.0.1:4010' }, band: { baseUrl: 'http://127.0.0.1:4010' }, reflector: { baseUrl: 'http://127.0.0.1:4010' },
} } }));
vi.mock('../src/persistence/provider-evidence-archive', () => ({ providerEvidenceArchive: { record: vi.fn() } }));
import { BaseSource, fetchSourcesConcurrently } from '../src/oracle-sources/base';
import { CryptoCompareSource } from '../src/oracle-sources/cryptocompare';
import { httpClient } from '../src/infrastructure/http-client';
import { sourceCircuitBreaker } from '../src/price-aggregation/source-circuit-breaker';
import type { NormalizedPrice } from '../src/infrastructure/types';

class MockSource extends BaseSource {
  name = 'cryptocompare' as const;
  capabilities = { source: 'cryptocompare' as const, supportedAssets: ['XLM','BTC','ETH','USDC','USDT'], updateCadenceMs: 1000, maxConcurrentFetches: 5,
    precision: { decimals: 8, minDecimals: 0, maxDecimals: 18 },
    historicalAvailability: { earliestUnixSeconds: null, retentionDays: 7, snapshots: false } };
  constructor(private delayMs = 200, private failAssets = new Set<string>()) { super(); }
  async fetchPrice(asset: string): Promise<NormalizedPrice | null> {
    await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.failAssets.has(asset)) throw Object.assign(new Error('unavailable'), { response: { status: 503 } });
    return this.normalize(asset, '100', 8, null);
  }
}

describe('Issue #521/#1097: concurrent source polling', () => {
  it('fetches assets concurrently, not sequentially', async () => {
    const sources = Array.from({ length: 4 }, () => new MockSource(200));
    const start = Date.now();
    const out = await fetchSourcesConcurrently(sources, ['XLM','BTC','ETH','USDC','USDT']);
    expect(Date.now() - start).toBeLessThan(2000);
    expect(out.every(({ prices }) => prices.length === 5)).toBe(true);
  });
  it('one hanging provider does not delay others (per-fetch timeout)', async () => {
    const hanging = new MockSource(5000);
    const fast = new MockSource(10);
    const start = Date.now();
    const out = await fetchSourcesConcurrently([hanging, fast], ['XLM'], { timeoutMs: 100, maxAttempts: 1 });
    expect(Date.now() - start).toBeLessThan(1000);
    expect(out[1].prices).toHaveLength(1);
    expect(out[0].prices).toHaveLength(0);
  });
});

describe('#1098 logical-fetch failure accounting', () => {
  it('consecutiveFailures increases by 1 per failed logical fetch; other assets not blocked', async () => {
    const source = new MockSource(1, new Set(['XLM']));
    // 404 is asset-level and non-retryable category-wise via classify (no-price);
    // use retryable 503 for the retry-count assertion on a second source.
    await source.fetchWithOutcome('XLM', { retryDelayMs: 1 });
    expect(source.health.consecutiveFailures).toBe(1);
    expect(source.health.totalRequests).toBe(1);
    expect(source.health.totalFailures).toBe(1);
    const ok = await source.fetchWithOutcome('BTC');
    expect(ok.price).not.toBeNull();
  });
  it('one asset failing all retries does not open breaker for other assets', async () => {
    class Flaky extends MockSource {
      async fetchPrice(asset: string): Promise<NormalizedPrice | null> {
        if (asset === 'XLM') throw Object.assign(new Error('bad gateway'), { response: { status: 404 } });
        return this.normalize(asset, '100', 8, null);
      }
    }
    const source = new Flaky(1);
    for (let i = 0; i < 3; i++) await source.fetchWithOutcome('XLM', { retryDelayMs: 1 });
    expect(sourceCircuitBreaker.isAllowedFor('cryptocompare', 'BTC')).toBe(true);
    expect((await source.fetchWithOutcome('BTC')).price).not.toBeNull();
  });
});

describe('#1095/#1096 CryptoCompare identity and credential handling', () => {
  it('emits cryptocompare source and sends key in Authorization header, not URL', async () => {
    vi.mocked(httpClient.get).mockResolvedValue({ status: 200, data: { USD: { PRICE: '0.12' } } } as never);
    const price = await new CryptoCompareSource().fetchPrice('XLM');
    expect(price?.source).toBe('cryptocompare');
    const [url, options] = vi.mocked(httpClient.get).mock.calls.at(-1)!;
    expect(url).not.toContain('test-key-123');
    expect(options?.params).toEqual({ fsym: 'XLM', tsym: 'USD' });
    expect(options?.headers).toEqual({ Authorization: 'Apikey test-key-123' });
  });
});
