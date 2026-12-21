import fs from 'fs';
import os from 'os';
import path from 'path';
import { monitorEventLoopDelay } from 'perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type HistoryModule = typeof import('../src/persistence/history');
type WriterModule = typeof import('../src/persistence/history-writer');
type Entry = import('../src/persistence/history').HistoricalPriceEntry;

const SOURCES = ['chainlink', 'redstone', 'band', 'reflector'];

let tmpDir = '';
let history: HistoryModule;
let writerModule: WriterModule;

async function load(): Promise<void> {
  vi.resetModules();
  process.env.HISTORY_DIR = tmpDir;
  history = await import('../src/persistence/history');
  writerModule = await import('../src/persistence/history-writer');
}

function entry(source: string, timestamp: number, price = '1000000'): Entry {
  return { price, decimals: 7, source, timestamp };
}

function round(assets: string[], timestamp: number) {
  return assets.flatMap((asset) => SOURCES.map((source) => ({ asset, entry: entry(source, timestamp) })));
}

function seedSnapshot(asset: string, count: number): void {
  const base = Math.floor(Date.now() / 1000) - count;
  const entries = Array.from({ length: count }, (_, i) => entry(SOURCES[i % 4], base + i));
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(history.HISTORY_FILE(asset), JSON.stringify(entries));
}

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function quarantined(prefix: string): string[] {
  if (!fs.existsSync(history.QUARANTINE_DIR)) return [];
  return fs.readdirSync(history.QUARANTINE_DIR).filter((f) => f.startsWith(prefix));
}

describe('issue #524 — async batched, append-only history writer', () => {
  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'history-writer-'));
    delete process.env.ENCRYPT_HISTORY;
    delete process.env.ENCRYPTION_KEY;
    await load();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.HISTORY_DIR;
    delete process.env.ENCRYPT_HISTORY;
    delete process.env.ENCRYPTION_KEY;
  });

  it('writes each asset file once per round, appending without rewriting history', async () => {
    const writer = new writerModule.HistoryBatchWriter({ compactEvery: 10_000 });
    const now = Math.floor(Date.now() / 1000);
    await writer.writeRound(round(['XLM', 'BTC', 'ETH'], now));

    const open = vi.spyOn(fs.promises, 'open');
    const rename = vi.spyOn(fs.promises, 'rename');
    const result = await writer.writeRound(round(['XLM', 'BTC', 'ETH'], now + 60));

    const appends = open.mock.calls.filter(([, flags]) => flags === 'a');
    expect(appends.map(([p]) => path.basename(String(p))).sort()).toEqual([
      'history-btc.jsonl',
      'history-eth.jsonl',
      'history-xlm.jsonl',
    ]);
    expect(rename).not.toHaveBeenCalled();
    expect(result.failed.size).toBe(0);
    expect(result.written.get('XLM')).toHaveLength(4);

    const lines = fs.readFileSync(history.HISTORY_JOURNAL_FILE('XLM'), 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(8);
    expect(history.readHistoryFile(history.HISTORY_FILE('XLM'))).toHaveLength(8);
    expect(history.getHistoricalPrices('XLM', undefined, undefined, 100)).toHaveLength(8);
  });

  it('creates an empty snapshot so snapshot-only readers still see the asset', async () => {
    const writer = new writerModule.HistoryBatchWriter({ compactEvery: 10_000 });
    await writer.writeRound([{ asset: 'XLM', entry: entry('chainlink', Math.floor(Date.now() / 1000)) }]);
    expect(fs.readFileSync(history.HISTORY_FILE('XLM'), 'utf-8')).toBe('[]');
  });

  it('folds the journal into the snapshot every `compactEvery` entries', async () => {
    seedSnapshot('XLM', 3);
    const writer = new writerModule.HistoryBatchWriter({ compactEvery: 8 });
    const now = Math.floor(Date.now() / 1000);
    await writer.writeRound(round(['XLM'], now + 1));
    expect(fs.existsSync(history.HISTORY_JOURNAL_FILE('XLM'))).toBe(true);
    await writer.writeRound(round(['XLM'], now + 2));

    expect(fs.existsSync(history.HISTORY_JOURNAL_FILE('XLM'))).toBe(false);
    expect(writer.pendingJournalEntries('XLM')).toBe(0);
    const snapshot = JSON.parse(fs.readFileSync(history.HISTORY_FILE('XLM'), 'utf-8')) as Entry[];
    expect(snapshot).toHaveLength(11);
    expect(snapshot.at(-1)).toEqual(entry('reflector', now + 2));
    const leftovers = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp'));
    expect(leftovers).toHaveLength(0);
  });

  it('benchmark: append latency does not grow with history length', async () => {
    const measure = async (asset: string, historyLength: number): Promise<number> => {
      seedSnapshot(asset, historyLength);
      const writer = new writerModule.HistoryBatchWriter({ compactEvery: 1_000_000 });
      const now = Math.floor(Date.now() / 1000);
      await writer.writeRound(round([asset], now));
      const samples: number[] = [];
      for (let i = 1; i <= 15; i++) {
        const started = performance.now();
        await writer.writeRound(round([asset], now + i));
        samples.push(performance.now() - started);
      }
      return median(samples);
    };

    const small = await measure('SMALL', 100);
    const large = await measure('LARGE', 100_000);

    expect(large).toBeLessThan(small * 3 + 5);
  });

  it('does not block the event loop for more than 50ms during a round', async () => {
    const assets = Array.from({ length: 10 }, (_, i) => `A${i}`);
    for (const asset of assets) seedSnapshot(asset, 20_000);
    const writer = new writerModule.HistoryBatchWriter({ compactEvery: 1_000_000 });
    const now = Math.floor(Date.now() / 1000);
    await writer.writeRound(round(assets, now));

    const histogram = monitorEventLoopDelay({ resolution: 1 });
    histogram.enable();
    for (let i = 1; i <= 10; i++) {
      await writer.writeRound(round(assets, now + i));
      await new Promise((r) => setImmediate(r));
    }
    histogram.disable();

    expect(histogram.max / 1e6).toBeLessThan(50);
  });

  it('drops a torn final line left by a crash mid-append and keeps every complete entry', async () => {
    const now = Math.floor(Date.now() / 1000);
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(history.HISTORY_FILE('XLM'), '[]');
    fs.writeFileSync(
      history.HISTORY_JOURNAL_FILE('XLM'),
      `${JSON.stringify(entry('chainlink', now))}\n${JSON.stringify(entry('redstone', now))}\n{"price":"12`,
    );
    expect(history.readHistoryFile(history.HISTORY_FILE('XLM'))).toHaveLength(2);

    const writer = new writerModule.HistoryBatchWriter({ compactEvery: 10_000 });
    await writer.writeRound([{ asset: 'XLM', entry: entry('band', now + 60) }]);

    const entries = history.readHistoryFile(history.HISTORY_FILE('XLM'));
    expect(entries.map((e) => e.source)).toEqual(['chainlink', 'redstone', 'band']);
    expect(fs.readFileSync(history.HISTORY_JOURNAL_FILE('XLM'), 'utf-8').endsWith('\n')).toBe(true);
  });

  it('quarantines a corrupt journal instead of appending to it', async () => {
    const now = Math.floor(Date.now() / 1000);
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(history.HISTORY_FILE('XLM'), '[]');
    const corrupt = `${JSON.stringify(entry('chainlink', now))}\nnot-json\n`;
    fs.writeFileSync(history.HISTORY_JOURNAL_FILE('XLM'), corrupt);

    expect(() => history.readHistoryFile(history.HISTORY_FILE('XLM'))).toThrow(history.HistoryReadError);

    const writer = new writerModule.HistoryBatchWriter({ compactEvery: 10_000 });
    const result = await writer.writeRound([{ asset: 'XLM', entry: entry('band', now + 60) }]);
    expect(result.failed.size).toBe(0);

    const files = quarantined('history-xlm-journal-malformed-');
    expect(files).toHaveLength(1);
    expect(fs.readFileSync(path.join(history.QUARANTINE_DIR, files[0]), 'utf-8')).toBe(corrupt);
    expect(history.readHistoryFile(history.HISTORY_FILE('XLM'))).toEqual([entry('band', now + 60)]);

    const { register } = await import('../src/observability/metrics');
    const text = await register.metrics();
    expect(text).toContain('history_file_quarantines_total{asset="xlm",reason="malformed"} 1');
  });

  it('quarantines an unreadable snapshot (issue #589) before appending', async () => {
    const truncated = '[{"price":"100","decimals":7,"source":"chainlink","timestamp":1},{"price":"101"';
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(history.HISTORY_FILE('XLM'), truncated);

    const writer = new writerModule.HistoryBatchWriter({ compactEvery: 10_000 });
    const now = Math.floor(Date.now() / 1000);
    await writer.writeRound([{ asset: 'XLM', entry: entry('band', now) }]);

    const files = quarantined('history-xlm-malformed-');
    expect(files).toHaveLength(1);
    expect(fs.readFileSync(path.join(history.QUARANTINE_DIR, files[0]), 'utf-8')).toBe(truncated);
    expect(history.readHistoryFile(history.HISTORY_FILE('XLM'))).toEqual([entry('band', now)]);
  });

  it('rolls a failed append back before retrying, so no line is duplicated or torn', async () => {
    const writer = new writerModule.HistoryBatchWriter({ compactEvery: 10_000 });
    const now = Math.floor(Date.now() / 1000);
    await writer.writeRound([{ asset: 'XLM', entry: entry('chainlink', now) }]);

    const realOpen = fs.promises.open.bind(fs.promises);
    let failed = false;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await realOpen(...args);
      if (args[1] === 'a' && !failed) {
        failed = true;
        handle.datasync = async () => {
          throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
        };
      }
      return handle;
    });

    const result = await writer.writeRound([{ asset: 'XLM', entry: entry('redstone', now + 60) }]);
    expect(failed).toBe(true);
    expect(result.failed.size).toBe(0);
    expect(history.readHistoryFile(history.HISTORY_FILE('XLM')).map((e) => e.source)).toEqual(['chainlink', 'redstone']);
  });

  it('encrypts journal lines at rest and reads them back', async () => {
    process.env.ENCRYPT_HISTORY = 'true';
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    await load();

    const writer = new writerModule.HistoryBatchWriter({ compactEvery: 10_000 });
    const now = Math.floor(Date.now() / 1000);
    await writer.writeRound(round(['XLM'], now));

    const raw = fs.readFileSync(history.HISTORY_JOURNAL_FILE('XLM'), 'utf-8');
    expect(raw).not.toContain('chainlink');
    expect(raw.trim().split('\n').every((line) => line.startsWith('enc:v1:'))).toBe(true);
    expect(history.readHistoryFile(history.HISTORY_FILE('XLM'))).toHaveLength(4);
  });

  it('does not double-count entries when a crash left them in both snapshot and journal', () => {
    const now = Math.floor(Date.now() / 1000);
    const entries = [entry('chainlink', now), entry('redstone', now)];
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(history.HISTORY_FILE('XLM'), JSON.stringify(entries));
    fs.writeFileSync(history.HISTORY_JOURNAL_FILE('XLM'), entries.map((e) => `${JSON.stringify(e)}\n`).join(''));
    expect(history.readHistoryFile(history.HISTORY_FILE('XLM'))).toEqual(entries);
  });

  it('archival rewrites go through the writer and clear the journal', async () => {
    const writer = new writerModule.HistoryBatchWriter({ compactEvery: 10_000 });
    const now = Math.floor(Date.now() / 1000);
    await writer.writeRound([
      { asset: 'XLM', entry: entry('chainlink', 1) },
      { asset: 'XLM', entry: entry('chainlink', now) },
    ]);
    await writer.rewrite('XLM', (current) => current.filter((e) => e.timestamp > 1));

    expect(fs.existsSync(history.HISTORY_JOURNAL_FILE('XLM'))).toBe(false);
    expect(history.readHistoryFile(history.HISTORY_FILE('XLM'))).toEqual([entry('chainlink', now)]);
  });
});
