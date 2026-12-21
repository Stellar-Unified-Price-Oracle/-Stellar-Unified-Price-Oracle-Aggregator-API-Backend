import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type HistoryModule = typeof import('../src/persistence/history');
type WriterModule = typeof import('../src/persistence/history-writer');
type DedupeModule = typeof import('../src/persistence/observation-dedupe');
type Entry = import('../src/persistence/history').HistoricalPriceEntry;

let tmpDir = '';
let history: HistoryModule;
let writerModule: WriterModule;
let dedupe: DedupeModule;

async function load(): Promise<void> {
  vi.resetModules();
  process.env.HISTORY_DIR = tmpDir;
  history = await import('../src/persistence/history');
  writerModule = await import('../src/persistence/history-writer');
  dedupe = await import('../src/persistence/observation-dedupe');
}

function entry(source: string, timestamp: number, price = '1200000'): Entry {
  return { price, decimals: 7, source, timestamp };
}

function observed(source: string, observedAt: number) {
  return { asset: 'XLM', observedAt, entry: entry(source, observedAt) };
}

async function metric(name: string, labels: string): Promise<number> {
  const { register } = await import('../src/observability/metrics');
  const line = (await register.metrics()).split('\n').find((l) => l.startsWith(`${name}{${labels}}`));
  return line ? Number(line.split(' ').pop()) : 0;
}

describe('history dedupe of repeated observations and per-source gaps', () => {
  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'history-dedupe-'));
    await load();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.HISTORY_DIR;
  });

  it('three polls returning the same observation persist one entry', async () => {
    const writer = new writerModule.HistoryBatchWriter({ compactEvery: 10_000 });
    const observedAt = Math.floor(Date.now() / 1000) - 30;

    const results = [];
    for (let poll = 0; poll < 3; poll++) results.push(await writer.writeRound([observed('chainlink', observedAt)]));

    expect(history.readHistoryFile(history.HISTORY_FILE('XLM'))).toEqual([entry('chainlink', observedAt)]);
    expect(results.map((r) => r.skipped.length)).toEqual([0, 1, 1]);
    expect(await metric('history_duplicate_observations_skipped_total', 'asset="XLM",source="chainlink"')).toBe(2);
  });

  it('keys the skip on the source: the same observation time from another source is stored', async () => {
    const writer = new writerModule.HistoryBatchWriter({ compactEvery: 10_000 });
    const observedAt = Math.floor(Date.now() / 1000);
    await writer.writeRound([observed('chainlink', observedAt), observed('redstone', observedAt)]);
    await writer.writeRound([observed('chainlink', observedAt), observed('redstone', observedAt + 60)]);

    const stored = history.readHistoryFile(history.HISTORY_FILE('XLM'));
    expect(stored.map((e) => `${e.source}@${e.timestamp - observedAt}`)).toEqual([
      'chainlink@0',
      'redstone@0',
      'redstone@60',
    ]);
  });

  it('does not skip prices without a provider observation time', async () => {
    const writer = new writerModule.HistoryBatchWriter({ compactEvery: 10_000 });
    const t = Math.floor(Date.now() / 1000);
    await writer.writeRound([{ asset: 'XLM', observedAt: null, entry: entry('band', t) }]);
    const result = await writer.writeRound([{ asset: 'XLM', observedAt: null, entry: entry('band', t) }]);
    expect(result.skipped).toHaveLength(0);
    expect(history.readHistoryFile(history.HISTORY_FILE('XLM'))).toHaveLength(2);
  });

  it('remembers the last persisted observation across a restart', async () => {
    const observedAt = Math.floor(Date.now() / 1000);
    await new writerModule.HistoryBatchWriter({ compactEvery: 10_000 }).writeRound([observed('chainlink', observedAt)]);

    const restarted = new writerModule.HistoryBatchWriter({ compactEvery: 10_000 });
    const result = await restarted.writeRound([observed('chainlink', observedAt)]);

    expect(result.skipped).toHaveLength(1);
    expect(history.readHistoryFile(history.HISTORY_FILE('XLM'))).toHaveLength(1);
  });

  it('detects a per-source gap even when another source keeps writing', async () => {
    const writer = new writerModule.HistoryBatchWriter({ compactEvery: 10_000, gapAlertSeconds: 300 });
    const t0 = Math.floor(Date.now() / 1000) - 3600;

    await writer.writeRound([observed('chainlink', t0), observed('redstone', t0)]);
    const gaps = [];
    for (let i = 1; i <= 10; i++) {
      const round = [observed('redstone', t0 + i * 60)];
      if (i === 10) round.push(observed('chainlink', t0 + 600));
      gaps.push(...(await writer.writeRound(round)).gaps);
    }

    expect(gaps).toEqual([
      { asset: 'XLM', source: 'chainlink', lastTimestamp: t0, timestamp: t0 + 600, elapsedSeconds: 600 },
    ]);
    expect(await metric('history_source_gaps_detected_total', 'asset="XLM",source="chainlink"')).toBe(1);
    expect(await metric('history_source_gaps_detected_total', 'asset="XLM",source="redstone"')).toBe(0);
  });

  it('gap reports per source catch what the asset-wide report misses', () => {
    const from = 1_800_000_000;
    const to = from + 600;
    const entries: Entry[] = [];
    for (let ts = from; ts <= to; ts += 60) entries.push(entry('redstone', ts));
    entries.push(entry('chainlink', from), entry('chainlink', to));

    const assetWide = history.findHistoryGaps('XLM', from, to, { entries, cadenceSeconds: 60, thresholdSeconds: 300 });
    const bySource = history.findHistoryGapsBySource('XLM', from, to, { entries, cadenceSeconds: 60, thresholdSeconds: 300 });

    expect(assetWide.ok).toBe(true);
    expect(Object.keys(bySource)).toEqual(['chainlink', 'redstone']);
    expect(bySource.redstone.ok).toBe(true);
    expect(bySource.chainlink.ok).toBe(false);
    expect(bySource.chainlink.largestGapSeconds).toBe(540);
  });

  it('backfill-style dedupe keeps the first of each (asset, source, observedAt)', () => {
    const rows = [entry('chainlink', 1), entry('chainlink', 1, '999'), entry('redstone', 1), entry('chainlink', 2)];
    const { kept, duplicates } = dedupe.dedupeObservations(rows, () => 'XLM');
    expect(duplicates).toBe(1);
    expect(kept).toEqual([entry('chainlink', 1), entry('redstone', 1), entry('chainlink', 2)]);
  });

  it('ObservationDeduper only treats the last persisted observation as a repeat', () => {
    const d = new dedupe.ObservationDeduper();
    d.record('XLM', 'chainlink', 100);
    expect(d.isDuplicate('xlm', 'Chainlink', 100)).toBe(true);
    d.record('XLM', 'chainlink', 160);
    expect(d.isDuplicate('XLM', 'chainlink', 100)).toBe(false);
    expect(d.isDuplicate('XLM', 'chainlink', 160)).toBe(true);
    expect(d.isDuplicate('XLM', 'chainlink', null)).toBe(false);
  });
});
