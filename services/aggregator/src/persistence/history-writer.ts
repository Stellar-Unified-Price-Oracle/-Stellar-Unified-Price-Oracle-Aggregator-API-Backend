import fs from 'fs';
import path from 'path';
import { logger } from '../observability/logger';
import {
  DATA_DIR,
  HISTORY_FILE,
  HISTORY_JOURNAL_FILE,
  QUARANTINE_DIR,
  HistoryReadError,
  HistoryWriteError,
  buildReadError,
  describeCause,
  mergeSnapshotAndJournal,
  parseJournal,
  parseSnapshotPayload,
  pruneHistory,
  recordIntegrityFailure,
  serializeJournalLine,
  serializeSnapshot,
  type HistoricalPriceEntry,
  type HistoryFailureReason,
} from './history';

const fsp = fs.promises;

export const DEFAULT_COMPACT_EVERY = 500;
const WRITE_MAX_ATTEMPTS = 3;
const WRITE_RETRY_BASE_DELAY_MS = 50;

function compactEveryFromEnv(): number {
  const parsed = Number(process.env.HISTORY_JOURNAL_COMPACT_EVERY);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_COMPACT_EVERY;
}

export interface HistoryRoundEntry {
  asset: string;
  entry: HistoricalPriceEntry;
}

export interface HistoryRoundFailure {
  entries: HistoricalPriceEntry[];
  error: unknown;
}

export interface HistoryRoundResult {
  written: Map<string, HistoricalPriceEntry[]>;
  failed: Map<string, HistoryRoundFailure>;
}

export interface HistoryBatchWriterOptions {
  /** Journal entries per asset before they are folded into the snapshot. */
  compactEvery?: number;
}

interface AssetState {
  journalEntries: number;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fsp.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readIfExists(filePath: string): Promise<string | null> {
  try {
    return await fsp.readFile(filePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

async function writeAtomicAsync(filePath: string, payload: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    const handle = await fsp.open(tmpPath, 'w');
    try {
      await handle.writeFile(payload);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsp.rename(tmpPath, filePath);
  } catch (err) {
    await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
  const readBack = await fsp.readFile(filePath, 'utf-8');
  if (readBack !== payload) {
    throw new HistoryWriteError(`Post-write verification failed for ${filePath}`, filePath);
  }
}

/**
 * Append `payload` and fdatasync it. The append is confirmed by the file
 * growing by exactly the payload's size; on any failure the file is cut back
 * to its previous length so a retry can never leave a duplicate or a torn
 * line behind.
 */
async function appendDurably(filePath: string, payload: string): Promise<void> {
  const bytes = Buffer.byteLength(payload);
  let lastError: unknown;
  for (let attempt = 1; attempt <= WRITE_MAX_ATTEMPTS; attempt++) {
    let handle: fs.promises.FileHandle | undefined;
    let before = 0;
    try {
      handle = await fsp.open(filePath, 'a');
      before = (await handle.stat()).size;
      await handle.appendFile(payload);
      await handle.datasync();
      const after = (await handle.stat()).size;
      if (after !== before + bytes) {
        throw new HistoryWriteError(
          `Journal append verification failed for ${filePath}: expected ${before + bytes} bytes, found ${after}`,
          filePath,
        );
      }
      await handle.close();
      return;
    } catch (err) {
      lastError = err;
      if (handle) {
        await handle.truncate(before).catch(() => undefined);
        await handle.close().catch(() => undefined);
      }
      const willRetry = attempt < WRITE_MAX_ATTEMPTS;
      logger.warn('History journal append attempt failed', {
        filePath,
        attempt,
        maxAttempts: WRITE_MAX_ATTEMPTS,
        willRetry,
        errorMessage: describeCause(err),
      });
      if (willRetry) await new Promise((r) => setTimeout(r, WRITE_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1)));
    }
  }
  throw lastError;
}

async function quarantine(
  filePath: string,
  asset: string,
  reason: HistoryFailureReason,
  kind: 'snapshot' | 'journal',
): Promise<string> {
  await fsp.mkdir(QUARANTINE_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = kind === 'journal'
    ? path.join(QUARANTINE_DIR, `history-${asset.toLowerCase()}-journal-${reason}-${stamp}.jsonl`)
    : path.join(QUARANTINE_DIR, `history-${asset.toLowerCase()}-${reason}-${stamp}.json`);
  await fsp.rename(filePath, target);
  return target;
}

/**
 * Issue #524 — asynchronous, batched, crash-safe history writer.
 *
 * Each poll round is written with one append per asset to an append-only
 * journal (`history-<asset>.jsonl`), so an append never reads, parses or
 * rewrites existing history and its cost does not grow with retention. Every
 * `compactEvery` journal entries the journal is folded into the JSON snapshot
 * (`history-<asset>.json`) that readers already understand, using the same
 * atomic write, read-back verification and quarantine rules as issue #589.
 *
 * All work on one asset is serialized; different assets proceed concurrently.
 */
export class HistoryBatchWriter {
  readonly compactEvery: number;
  private readonly locks = new Map<string, Promise<void>>();
  private readonly assets = new Map<string, AssetState>();

  constructor(options: HistoryBatchWriterOptions = {}) {
    this.compactEvery = options.compactEvery ?? compactEveryFromEnv();
  }

  /** Run `fn` with exclusive access to one asset's history files. */
  withAssetLock<T>(asset: string, fn: () => Promise<T>): Promise<T> {
    const key = asset.toLowerCase();
    const previous = this.locks.get(key) ?? Promise.resolve();
    const run = previous.then(fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(key, tail);
    void tail.then(() => {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    });
    return run;
  }

  async writeRound(items: HistoryRoundEntry[]): Promise<HistoryRoundResult> {
    const byAsset = new Map<string, { asset: string; entries: HistoricalPriceEntry[] }>();
    for (const { asset, entry } of items) {
      const key = asset.toLowerCase();
      const group = byAsset.get(key) ?? { asset, entries: [] };
      group.entries.push(entry);
      byAsset.set(key, group);
    }

    const result: HistoryRoundResult = { written: new Map(), failed: new Map() };
    await Promise.all(
      [...byAsset.values()].map(async ({ asset, entries }) => {
        try {
          await this.withAssetLock(asset, () => this.appendLocked(asset, entries));
          result.written.set(asset, entries);
        } catch (error) {
          result.failed.set(asset, { entries, error });
        }
      }),
    );
    return result;
  }

  compact(asset: string): Promise<void> {
    return this.withAssetLock(asset, () => this.compactLocked(asset));
  }

  async compactAll(assets: string[]): Promise<void> {
    await Promise.all(assets.map((asset) => this.compact(asset)));
  }

  /**
   * Replace an asset's whole history under its lock: `fn` receives snapshot
   * plus journal and returns the new history (or null to leave it alone). The
   * result is written as the snapshot and the journal is cleared.
   */
  rewrite(
    asset: string,
    fn: (current: HistoricalPriceEntry[]) => Promise<HistoricalPriceEntry[] | null> | HistoricalPriceEntry[] | null,
  ): Promise<boolean> {
    return this.withAssetLock(asset, async () => {
      const state = await this.open(asset);
      const current = mergeSnapshotAndJournal(
        await this.loadSnapshot(asset),
        await this.loadJournal(asset, { repairTornTail: false }),
      );
      const next = await fn(current);
      if (next === null) return false;
      await writeAtomicAsync(HISTORY_FILE(asset), serializeSnapshot(next));
      await fsp.rm(HISTORY_JOURNAL_FILE(asset), { force: true });
      state.journalEntries = 0;
      return true;
    });
  }

  /** Journal entries not yet folded into the snapshot (after recovery). */
  pendingJournalEntries(asset: string): number {
    return this.assets.get(asset.toLowerCase())?.journalEntries ?? 0;
  }

  private async appendLocked(asset: string, entries: HistoricalPriceEntry[]): Promise<void> {
    const state = await this.open(asset);
    const journalPath = HISTORY_JOURNAL_FILE(asset);
    try {
      await appendDurably(journalPath, entries.map(serializeJournalLine).join(''));
    } catch (err) {
      recordIntegrityFailure('write', asset, 'unreadable', journalPath);
      throw err instanceof HistoryWriteError
        ? err
        : new HistoryWriteError(`Failed to append to history journal ${journalPath}: ${describeCause(err)}`, journalPath, err);
    }
    state.journalEntries += entries.length;

    if (state.journalEntries >= this.compactEvery) {
      try {
        await this.compactLocked(asset);
      } catch (err) {
        logger.error('History compaction failed; entries remain durable in the journal', {
          asset,
          journalEntries: state.journalEntries,
          errorMessage: describeCause(err),
          severity: 'error',
          alert: 'history-file-integrity',
        });
      }
    }
  }

  /**
   * First touch of an asset in this process: make sure the snapshot exists and
   * is readable, and recover the journal from a crash (drop a torn final line,
   * quarantine a corrupt one).
   */
  private async open(asset: string): Promise<AssetState> {
    const key = asset.toLowerCase();
    const known = this.assets.get(key);
    if (known) return known;

    await fsp.mkdir(DATA_DIR, { recursive: true });
    await this.loadSnapshot(asset);
    if (!(await exists(HISTORY_FILE(asset)))) {
      await writeAtomicAsync(HISTORY_FILE(asset), serializeSnapshot([]));
    }
    const journal = await this.loadJournal(asset, { repairTornTail: true });
    const state: AssetState = { journalEntries: journal.length };
    this.assets.set(key, state);
    return state;
  }

  private async compactLocked(asset: string): Promise<void> {
    const state = await this.open(asset);
    const snapshotPath = HISTORY_FILE(asset);
    const journalPath = HISTORY_JOURNAL_FILE(asset);

    const snapshot = await this.loadSnapshot(asset);
    const journal = await this.loadJournal(asset, { repairTornTail: false });
    const merged = pruneHistory(mergeSnapshotAndJournal(snapshot, journal));

    try {
      await writeAtomicAsync(snapshotPath, serializeSnapshot(merged));
    } catch (err) {
      recordIntegrityFailure('write', asset, 'unreadable', snapshotPath);
      throw err;
    }
    await fsp.rm(journalPath, { force: true });
    state.journalEntries = 0;
  }

  /** Reads the snapshot; an unreadable one is quarantined, never overwritten. */
  private async loadSnapshot(asset: string): Promise<HistoricalPriceEntry[]> {
    const snapshotPath = HISTORY_FILE(asset);
    let raw: string | null;
    try {
      raw = await readIfExists(snapshotPath);
    } catch (err) {
      const error = buildReadError(snapshotPath, err);
      recordIntegrityFailure('read', asset, error.reason, snapshotPath);
      throw error;
    }
    if (raw === null) return [];

    const status = parseSnapshotPayload(raw, snapshotPath);
    if (status.state === 'ok') return status.entries;
    if (status.state !== 'unreadable') return [];

    recordIntegrityFailure('read', asset, status.reason, snapshotPath);
    let quarantinePath: string;
    try {
      quarantinePath = await quarantine(snapshotPath, asset, status.reason, 'snapshot');
    } catch (err) {
      recordIntegrityFailure('write', asset, status.reason, snapshotPath);
      throw new HistoryReadError(
        `Refusing to overwrite unreadable history file ${snapshotPath} and quarantine failed: ${describeCause(err)}`,
        status.reason,
        snapshotPath,
        err,
      );
    }
    recordIntegrityFailure('quarantine', asset, status.reason, quarantinePath);
    logger.error('Quarantined unreadable history snapshot', {
      asset,
      reason: status.reason,
      originalPath: snapshotPath,
      quarantinePath,
      errorMessage: status.error.message,
      severity: 'error',
      alert: 'history-file-integrity',
    });
    await writeAtomicAsync(snapshotPath, serializeSnapshot([]));
    return [];
  }

  private async loadJournal(asset: string, options: { repairTornTail: boolean }): Promise<HistoricalPriceEntry[]> {
    const journalPath = HISTORY_JOURNAL_FILE(asset);
    const raw = await readIfExists(journalPath);
    if (raw === null) return [];

    let parsed: ReturnType<typeof parseJournal>;
    try {
      parsed = parseJournal(raw);
    } catch (err) {
      const error = buildReadError(journalPath, err);
      recordIntegrityFailure('read', asset, error.reason, journalPath);
      let quarantinePath: string;
      try {
        quarantinePath = await quarantine(journalPath, asset, error.reason, 'journal');
      } catch (renameErr) {
        recordIntegrityFailure('write', asset, error.reason, journalPath);
        throw new HistoryReadError(
          `Refusing to append to unreadable history journal ${journalPath} and quarantine failed: ${describeCause(renameErr)}`,
          error.reason,
          journalPath,
          renameErr,
        );
      }
      recordIntegrityFailure('quarantine', asset, error.reason, quarantinePath);
      logger.error('Quarantined unreadable history journal', {
        asset,
        reason: error.reason,
        originalPath: journalPath,
        quarantinePath,
        errorMessage: error.message,
        severity: 'error',
        alert: 'history-file-integrity',
      });
      return [];
    }

    if (parsed.tornTail && options.repairTornTail) {
      await fsp.truncate(journalPath, parsed.validBytes);
      logger.warn('Dropped a torn trailing line from the history journal (interrupted append)', {
        asset,
        journalPath,
        keptBytes: parsed.validBytes,
      });
    }
    return parsed.entries;
  }
}

export const historyWriter = new HistoryBatchWriter();
