import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedPrice } from '../src/infrastructure/types';
import type { ProviderCapabilities } from '../src/oracle-sources/capabilities';

vi.mock('../src/domain-events', () => ({
  eventBus: { publish: vi.fn(), subscribe: vi.fn() },
}));

vi.mock('../src/price-aggregation/source-circuit-breaker', () => ({
  sourceCircuitBreaker: { isAllowed: vi.fn(() => true), recordSuccess: vi.fn(), recordFailure: vi.fn() },
}));

vi.mock('../src/oracle-sources/capabilities', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/oracle-sources/capabilities')>();
  return { ...actual, capabilityRegistry: { supportsAsset: vi.fn(() => true) } };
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poll-abort-'));
process.env.HISTORY_DIR = tmpDir;

const { BaseSource } = await import('../src/oracle-sources/base');
const { PollLoop } = await import('../src/infrastructure/poll-loop');
const { PollDeadlineError, throwIfAborted, isAbortError } = await import('../src/infrastructure/abort');
const history = await import('../src/persistence/history');

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

class HangingSource extends BaseSource {
  name = 'chainlink' as const;
  capabilities = {} as ProviderCapabilities;
  receivedSignals: (AbortSignal | undefined)[] = [];
  latencyMs = 200;
  mode: 'ignore-signal' | 'fail-retryable' = 'ignore-signal';

  async fetchPrice(asset: string, signal?: AbortSignal): Promise<NormalizedPrice | null> {
    this.receivedSignals.push(signal);
    if (this.mode === 'fail-retryable') {
      throw Object.assign(new Error('upstream 503'), { response: { status: 503 } });
    }
    await delay(this.latencyMs);
    return this.normalize(asset, '0.12', 7, Math.floor(Date.now() / 1000));
  }
}

function makePoll(source: HangingSource, publisher: { publishAggregated: (p: NormalizedPrice[], o: { signal?: AbortSignal }) => Promise<void> }) {
  return async (signal: AbortSignal): Promise<NormalizedPrice[]> => {
    const prices = await source.fetchAll(['XLM'], signal);
    for (const price of prices) {
      throwIfAborted(signal);
      history.appendHistoricalPrice(price.asset, price.price.toString(), price.decimals, price.source, price.timestamp);
    }
    throwIfAborted(signal);
    await publisher.publishAggregated(prices, { signal });
    return prices;
  };
}

function recordingPublisher() {
  const submissions: NormalizedPrice[] = [];
  return {
    submissions,
    async publishAggregated(prices: NormalizedPrice[], { signal }: { signal?: AbortSignal }) {
      for (const p of prices) {
        throwIfAborted(signal);
        submissions.push(p);
      }
    },
  };
}

function historyEntries(): number {
  const file = history.HISTORY_FILE('XLM');
  return fs.existsSync(file) ? history.readHistoryFile(file).length : 0;
}

describe('Issue #575: poll deadline aborts the in-flight poll', () => {
  beforeAll(() => fs.mkdirSync(tmpDir, { recursive: true }));
  afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  beforeEach(() => {
    fs.rmSync(history.HISTORY_FILE('XLM'), { force: true });
  });

  it('aborts a poll that exceeds the deadline; no history write or submission happens afterwards', async () => {
    const source = new HangingSource();
    const publisher = recordingPublisher();
    const onResult = vi.fn();
    const onError = vi.fn();
    const loop = new PollLoop({
      intervalMs: 10_000,
      deadlineMs: 50,
      run: makePoll(source, publisher),
      onResult,
      onError,
    });

    const started = performance.now();
    await loop.runCycle();
    loop.stop();
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(source.latencyMs);
    expect(onResult).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toBeInstanceOf(PollDeadlineError);
    expect(onError.mock.calls[0][1]).toBe(true);
    expect(source.receivedSignals[0]?.aborted).toBe(true);

    await delay(source.latencyMs + 50);
    expect(historyEntries()).toBe(0);
    expect(publisher.submissions).toHaveLength(0);
    expect(source.health.totalFailures).toBe(0);
  });

  it('still persists and publishes when the poll finishes inside the deadline', async () => {
    const source = new HangingSource();
    source.latencyMs = 5;
    const publisher = recordingPublisher();
    const onResult = vi.fn();
    const loop = new PollLoop({ intervalMs: 10_000, deadlineMs: 500, run: makePoll(source, publisher), onResult });

    await loop.runCycle();
    loop.stop();

    expect(onResult).toHaveBeenCalledTimes(1);
    expect(historyEntries()).toBe(1);
    expect(publisher.submissions).toHaveLength(1);
  });

  it('aborts during retry backoff instead of sleeping it out', async () => {
    const source = new HangingSource();
    source.mode = 'fail-retryable';
    const controller = new AbortController();
    setTimeout(() => controller.abort(new PollDeadlineError(30)), 30);

    const started = performance.now();
    await expect(source.fetchAll(['XLM'], controller.signal)).rejects.toBeInstanceOf(PollDeadlineError);
    expect(performance.now() - started).toBeLessThan(500);
    expect(source.receivedSignals).toHaveLength(1);
  });

  it('makes overlapping cycles impossible even when the poll ignores its abort signal', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let completed = 0;
    const onOverrun = vi.fn();
    const onResult = vi.fn();
    const loop = new PollLoop({
      intervalMs: 10_000,
      deadlineMs: 30,
      onOverrun,
      onResult,
      run: async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await delay(200);
        inFlight--;
        completed++;
        return completed;
      },
    });

    const first = loop.runCycle();
    for (let i = 0; i < 6; i++) {
      await delay(25);
      expect(loop.isPolling).toBe(true);
      await loop.runCycle();
    }
    await first;
    loop.stop();

    expect(maxInFlight).toBe(1);
    expect(completed).toBe(1);
    expect(onOverrun).toHaveBeenCalledTimes(6);
    expect(onResult).not.toHaveBeenCalled();
    expect(loop.isPolling).toBe(false);
  });

  it('shutdown waits for the actual poll promise, not the deadline race', async () => {
    let finished = false;
    const loop = new PollLoop({
      intervalMs: 10_000,
      deadlineMs: 20,
      run: async () => {
        await delay(150);
        finished = true;
      },
    });

    const cycle = loop.runCycle();
    await delay(40);
    const started = performance.now();
    const drained = await loop.waitForIdle(1_000);
    loop.stop();
    await cycle;

    expect(drained).toBe(true);
    expect(finished).toBe(true);
    expect(performance.now() - started).toBeGreaterThanOrEqual(90);
  });

  it('shutdown aborts a poll that outlives the drain deadline so its writes are fenced', async () => {
    let seenSignal: AbortSignal | undefined;
    const loop = new PollLoop({
      intervalMs: 10_000,
      deadlineMs: 60_000,
      abortGraceMs: 50,
      run: async (signal) => {
        seenSignal = signal;
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        throwIfAborted(signal);
      },
    });

    const cycle = loop.runCycle();
    const drained = await loop.waitForIdle(30);
    loop.stop();
    await cycle;

    expect(drained).toBe(false);
    expect(seenSignal?.aborted).toBe(true);
    expect(isAbortError(seenSignal?.reason)).toBe(true);
    expect(loop.isPolling).toBe(false);
  });
});
