import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BaseSource } from '../src/oracle-sources/base';
import { UptimeWindow } from '../src/oracle-sources/uptime-window';
import type { NormalizedPrice } from '../src/infrastructure/types';
import type { ProviderCapabilities } from '../src/oracle-sources/capabilities';

vi.mock('../src/price-aggregation/source-circuit-breaker', () => ({
  sourceCircuitBreaker: {
    isAllowed: vi.fn(() => true),
    recordSuccess: vi.fn(),
    recordFailure: vi.fn(),
  },
}));

vi.mock('../src/domain-events', () => ({
  eventBus: { publish: vi.fn(), subscribe: vi.fn() },
}));

vi.mock('../src/oracle-sources/capabilities', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/oracle-sources/capabilities')>();
  return {
    ...actual,
    capabilityRegistry: { supportsAsset: vi.fn(() => true) },
  };
});

vi.mock('../src/infrastructure/cost-model', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/infrastructure/cost-model')>();
  return {
    ...actual,
    estimateCostUsd: vi.fn(() => 0),
    recordCall: vi.fn(),
    getBudgetStatus: vi.fn(() => ({ state: 'ok', utilization: 0 })),
  };
});

const WINDOW = 10;

class FlakySource extends BaseSource {
  name = 'chainlink' as const;
  capabilities = {} as ProviderCapabilities;
  failNext = 0;

  constructor(now?: () => number) {
    super();
    (this as unknown as { uptimeWindow: UptimeWindow }).uptimeWindow = new UptimeWindow({
      size: WINDOW,
      durationMs: 60_000,
      now,
    });
    this.refreshUptime();
  }

  async fetchPrice(asset: string): Promise<NormalizedPrice | null> {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error('provider exploded');
    }
    return this.normalize(asset, '100', 8, null);
  }
}

async function poll(source: FlakySource, times: number): Promise<void> {
  for (let i = 0; i < times; i++) await source.fetchWithBackoff('XLM');
}

describe('Issue #523: sliding-window uptime', () => {
  let source: FlakySource;

  beforeEach(() => {
    vi.clearAllMocks();
    source = new FlakySource();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('starts at 100% and reports the window in the health payload', () => {
    expect(source.health.uptimePercent).toBe(100);
    expect(source.health.uptimeWindow).toEqual({ size: WINDOW, durationMs: 60_000, samples: 0, failures: 0 });
  });

  it('drops during an outage', async () => {
    await poll(source, 5);
    source.failNext = 5;
    await poll(source, 5);

    expect(source.health.uptimePercent).toBe(50);
    expect(source.health.uptimeWindow).toMatchObject({ samples: 10, failures: 5 });
    expect(source.health.healthy).toBe(false);
  });

  it('returns to 100% after an outage followed by N successes', async () => {
    source.failNext = 20;
    await poll(source, 20);
    expect(source.health.uptimePercent).toBe(0);

    await poll(source, WINDOW);

    expect(source.health.uptimePercent).toBe(100);
    expect(source.health.uptimeWindow).toMatchObject({ samples: WINDOW, failures: 0 });
    expect(source.health.healthy).toBe(true);
    expect(source.health.totalFailures).toBe(20);
  });

  it('updates uptime on the success path, not only on failures', async () => {
    source.failNext = 1;
    await poll(source, 1);
    expect(source.health.uptimePercent).toBe(0);

    await poll(source, 1);
    expect(source.health.uptimePercent).toBe(50);

    await poll(source, 2);
    expect(source.health.uptimePercent).toBe(75);
  });

  it('does not report a lifetime ratio once the window has rolled past the outage', async () => {
    source.failNext = 50;
    await poll(source, 50);
    await poll(source, 50);

    const lifetime = Math.round((1 - source.health.totalFailures / source.health.totalRequests) * 100);
    expect(lifetime).toBe(50);
    expect(source.health.uptimePercent).toBe(100);
  });

  it('expires samples older than the time window', async () => {
    let now = 1_000_000;
    source = new FlakySource(() => now);
    source.failNext = 3;
    await poll(source, 3);
    expect(source.health.uptimePercent).toBe(0);

    now += 60_001;
    expect(source.refreshUptime()).toBe(100);
    expect(source.health.uptimeWindow).toMatchObject({ samples: 0, failures: 0 });
  });

  it('counts an invalid payload as a failed sample', async () => {
    vi.spyOn(source, 'fetchPrice').mockImplementationOnce(async () => {
      (source as unknown as { recordInvalidPayload(a: string, i: string): void }).recordInvalidPayload('XLM', 'bad');
      return null;
    });
    await poll(source, 1);
    expect(source.health.uptimeWindow).toMatchObject({ samples: 1, failures: 1 });
  });
});

describe('UptimeWindow', () => {
  it('keeps only the most recent `size` samples', () => {
    const w = new UptimeWindow({ size: 4, durationMs: 1e9 });
    [false, false, false, false, true, true, true, true].forEach((ok) => w.record(ok));
    expect(w.uptimePercent()).toBe(100);
    expect(w.describe()).toEqual({ size: 4, durationMs: 1e9, samples: 4, failures: 0 });
  });

  it('reads its bounds from the environment', () => {
    process.env.SOURCE_UPTIME_WINDOW_SIZE = '7';
    process.env.SOURCE_UPTIME_WINDOW_MS = '1234';
    try {
      const w = new UptimeWindow();
      expect(w.size).toBe(7);
      expect(w.durationMs).toBe(1234);
    } finally {
      delete process.env.SOURCE_UPTIME_WINDOW_SIZE;
      delete process.env.SOURCE_UPTIME_WINDOW_MS;
    }
  });
});
