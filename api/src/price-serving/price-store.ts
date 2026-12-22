import fs from 'fs';
import path from 'path';
import type { AggregatedPrice, ApiPrice, HistoricalPriceEntry, OracleSourceName } from '@stellar-oracle/types';
import { DatabaseClient, type PriceHistory } from '../infrastructure/database';
import { decrypt, encrypt, isEncrypted, isEncryptionConfigured } from '../governance/crypto';
import { decodeCursor } from './pagination';
import { AppError } from '../infrastructure/app-error';
import { ErrorCode } from '../infrastructure/catalog';
import { logger } from '../observability/logger';
import { dataSourceFallbacksTotal, historyFileReadFailuresTotal } from '../observability/metrics';
import { requestContext } from '../observability/request-id';
import {
  CONSISTENCY_OBJECTIVES,
  evaluateObjective,
  type ConsistencyObjectiveName,
  type ObjectiveEvaluation,
} from '../governance/consistency-objectives';

// HISTORY_DIR lets the integration-test orchestrator point both services at the
// same directory without a filesystem symlink. Falls back to the default
// relative path when the variable is absent so existing deployments are unaffected.
const DATA_DIR = process.env.HISTORY_DIR
  ? path.resolve(process.env.HISTORY_DIR)
  : path.resolve(__dirname, '../../data');
const AGGREGATED_FILE = path.join(DATA_DIR, 'aggregated-prices.json');
const HISTORY_FILE = (asset: string) => path.join(DATA_DIR, `history-${asset.toLowerCase()}.json`);
let db: DatabaseClient | null = null;

export const SANDBOX_ASSETS = ['XLM', 'USDC', 'BTC', 'ETH', 'USDT'] as const;

export type HistoryFailureReason = 'unreadable' | 'undecryptable' | 'malformed';

/**
 * Issue #746 — consumer-visible consistency metadata attached to every
 * price-serving payload. `objective` names the data-product objective that
 * governs the read, `maxStalenessSeconds` is its freshness bound and
 * `observedAgeSeconds` is how old the freshest returned record is.
 */
export interface ConsistencyMetadata {
  objective: ConsistencyObjectiveName;
  maxStalenessSeconds: number;
  observedAgeSeconds: number | null;
  withinObjective: boolean;
  evaluatedAt: number;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function toConsistencyMetadata(evaluation: ObjectiveEvaluation): ConsistencyMetadata {
  return {
    objective: evaluation.objective,
    maxStalenessSeconds: evaluation.maxStalenessSeconds,
    observedAgeSeconds: evaluation.observedAgeSeconds,
    withinObjective: evaluation.withinObjective,
    evaluatedAt: evaluation.evaluatedAt,
  };
}

/** Build metadata for a read whose freshest record is `latestTimestamp`. */
export function priceConsistencyMetadata(
  objective: ConsistencyObjectiveName,
  latestTimestamp: number | null | undefined,
): ConsistencyMetadata {
  return toConsistencyMetadata(evaluateObjective(objective, latestTimestamp, nowSeconds()));
}

function describeCause(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function classifyFailure(err: unknown): HistoryFailureReason {
  const message = describeCause(err);
  if (/No encryption key available|authentication tag|Malformed encrypted payload|Unsupported encryption/i.test(message)) {
    return 'undecryptable';
  }
  if (err instanceof SyntaxError) return 'malformed';
  return 'unreadable';
}

/** Issue #589 — surfaces a stored-but-unreadable history file as a typed fault. */
function toHistoryReadError(filePath: string, asset: string, err: unknown): AppError {
  const reason = classifyFailure(err);
  historyFileReadFailuresTotal.inc({ asset: asset.toLowerCase(), reason });
  logger.error('History file read failure', {
    asset,
    reason,
    filePath,
    message: describeCause(err),
    severity: 'error',
    alert: 'history-file-integrity',
  });
  return new AppError(
    ErrorCode.DATA_INTEGRITY_ERROR,
    `History file for ${asset} is ${reason}: ${describeCause(err)}`,
    { asset, reason, filePath },
  );
}

export function assertSandboxIsolation(): void {
  if (path.resolve(SANDBOX_DATA_DIR) === path.resolve(LIVE_DATA_DIR)) {
    throw new Error('SANDBOX_DATA_DIR must differ from the live HISTORY_DIR');
  }
}

export const SANDBOX_FIXTURE_PRICES: Record<string, string> = {
  XLM: '1200000', USDC: '10000000', BTC: '680000000000',
  ETH: '35000000000', USDT: '10000000',
};

/** Replace sandbox data with deterministic, recent fixtures. Never touches the live data directory. */
export function resetSandboxData(now = Math.floor(Date.now() / 1000)): void {
  assertSandboxIsolation();
  fs.mkdirSync(SANDBOX_DATA_DIR, { recursive: true });
  for (const asset of SANDBOX_ASSETS) {
    const history: HistoricalPriceEntry[] = Array.from({ length: 10 }, (_, index) => ({
      price: SANDBOX_FIXTURE_PRICES[asset], decimals: 7, source: 'sandbox-fixture', timestamp: now - (9 - index) * 60,
    }));
    const serialized = JSON.stringify(history, null, 2);
    const target = historyFile(SANDBOX_DATA_DIR, asset);
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, isEncryptionConfigured() ? encrypt(serialized) : serialized);
    fs.renameSync(tmp, target);
  }
}

function readSnapshot(filePath: string): unknown[] {
  const raw = fs.readFileSync(filePath, 'utf-8');
  if (!raw.trim()) return [];
  const contents = isEncrypted(raw) ? decrypt(raw) : raw;
  const parsed = JSON.parse(contents) as unknown;
  if (!Array.isArray(parsed)) {
    throw new SyntaxError('history file does not contain a JSON array');
  }
  return parsed;
}

/**
 * The aggregator appends each round to `history-<asset>.jsonl` and folds it
 * into the `.json` snapshot periodically (issue #524). Only complete lines
 * count: a final line without its newline is an append still in progress.
 */
function readJournal(snapshotPath: string): Record<string, unknown>[] {
  const journalPath = `${snapshotPath.replace(/\.json$/, '')}.jsonl`;
  if (!fs.existsSync(journalPath)) return [];
  const raw = fs.readFileSync(journalPath, 'utf-8');
  const complete = raw.slice(0, raw.lastIndexOf('\n') + 1);
  const entries: Record<string, unknown>[] = [];
  for (const line of complete.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = JSON.parse(isEncrypted(trimmed) ? decrypt(trimmed) : trimmed) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new SyntaxError('history journal line is not a price entry');
    }
    entries.push(parsed as Record<string, unknown>);
  }
  return entries;
}

/** Read the snapshot plus its journal, transparently decrypting if encrypted at rest. */
function readHistoryFile(filePath: string): unknown[] {
  const snapshot = readSnapshot(filePath);
  const journal = readJournal(filePath);
  if (journal.length === 0) return snapshot;
  const key = (e: Record<string, unknown>) => `${e.source}|${e.timestamp}|${e.price}`;
  const seen = new Set((snapshot as Record<string, unknown>[]).map(key));
  return [...snapshot, ...journal.filter((e) => !seen.has(key(e)))];
}

const FILE_FALLBACK_MAX_AGE_SECONDS = parseInt(process.env.FILE_FALLBACK_MAX_AGE_SECONDS || '300', 10);
const FALLBACK_RETRY_AFTER_SECONDS = 30;

function markDataSource(source: 'db' | 'file'): void {
  const store = requestContext.getStore();
  if (store) store.dataSource = source;
}

function recordDbFallback(operation: string, err: unknown): void {
  dataSourceFallbacksTotal.inc({ backend: 'db', operation });
  logger.error('Database read failed, attempting file fallback', {
    operation,
    requestId: requestContext.getStore()?.requestId,
    message: describeCause(err),
    severity: 'critical',
    alert: 'data-source-fallback',
  });
}

function assertFilesCurrent(operation: string, watermark: number | null): void {
  const age = watermark === null ? Infinity : nowSeconds() - watermark;
  if (age <= FILE_FALLBACK_MAX_AGE_SECONDS) return;
  logger.error('File fallback refused: history files are staler than the freshness watermark', {
    operation,
    requestId: requestContext.getStore()?.requestId,
    watermark,
    maxAgeSeconds: FILE_FALLBACK_MAX_AGE_SECONDS,
  });
  throw new AppError(ErrorCode.SERVICE_UNAVAILABLE, 'Primary data store unavailable and fallback data is stale', {
    retryAfterSeconds: FALLBACK_RETRY_AFTER_SECONDS,
  });
}

function latestTimestamp(entries: { timestamp?: unknown }[]): number | null {
  let max: number | null = null;
  for (const e of entries) {
    const ts = Number(e.timestamp);
    if (Number.isFinite(ts) && (max === null || ts > max)) max = ts;
  }
  return max;
}

export function setDatabase(database: DatabaseClient | null): void {
  db = database;
}

/**
 * Issue #746 — expose the objective registry so catalog and analytics reads
 * (and their consumers) can attach the same consumer-visible semantics.
 */
export function consistencyObjectiveFor(
  name: ConsistencyObjectiveName,
): ConsistencyMetadata {
  const objective = CONSISTENCY_OBJECTIVES[name];
  return {
    objective: objective.name,
    maxStalenessSeconds: objective.maxStalenessSeconds,
    observedAgeSeconds: null,
    withinObjective: true,
    evaluatedAt: nowSeconds(),
  };
}

function toAggregateApiPrice(row: Record<string, unknown>): ApiPrice {
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  const timestamp = Number(row.timestamp);
  const quorum = typeof row.quorum === 'string' ? JSON.parse(row.quorum) : row.quorum;
  return {
    asset: String(row.asset),
    price: String(row.price),
    decimals: Number(row.decimals),
    source: 'aggregate',
    sources: (row.sources ?? []) as ApiPrice['sources'],
    timestamp,
    observedAt: num(row.observedAt ?? row.observed_at),
    computedAt: num(row.computedAt ?? row.computed_at) ?? undefined,
    confidence: Number(row.confidence),
    degradationLevel: (row.degradationLevel ?? row.degradation_level) as ApiPrice['degradationLevel'],
    stale: Boolean(row.stale),
    quorumMet: (row.quorumMet ?? row.quorum_met ?? undefined) as boolean | undefined,
    publishable: (row.publishable ?? undefined) as boolean | undefined,
    ...(quorum ? { quorum } : {}),
    consistency: priceConsistencyMetadata('live-prices', timestamp),
  } as ApiPrice;
}

/**
 * Issue #1106 — the latest aggregated median per asset, as computed and
 * persisted by the aggregator. Raw per-source rows are served only by
 * `readRawSourcePrices`.
 */
export async function readAssetPrices(): Promise<ApiPrice[]> {
  let dbFailed = false;
  if (db && db.isInitialized()) {
    try {
      const rows = await db.getAllLatestAggregates();
      return rows.map(toAggregateApiPrice);
    } catch (err) {
      logger.error('Failed to read aggregated prices from database, falling back to files', {
        message: describeCause(err),
      });
    }
  }

  if (!fs.existsSync(AGGREGATED_FILE)) return [];
  try {
    const raw = fs.readFileSync(AGGREGATED_FILE, 'utf-8').trim();
    const parsed = JSON.parse(isEncrypted(raw) ? decrypt(raw) : raw) as Record<string, Record<string, unknown>>;
    return Object.values(parsed).map(toAggregateApiPrice);
  } catch (err) {
    logger.error('Unreadable aggregated price snapshot', {
      reason: classifyFailure(err),
      message: describeCause(err),
      alert: 'history-file-integrity',
    });
    historyFileReadFailuresTotal.inc({ asset: 'aggregated', reason: classifyFailure(err) });
    return [];
  }
}

/** Raw per-source observations: the newest single source row per asset. */
export async function readRawSourcePrices(): Promise<ApiPrice[]> {
  if (db && db.isInitialized()) {
    try {
      const prices = await db.getAllLatestPrices();
      markDataSource('db');
      return prices.map((p: PriceHistory) => ({
        asset: p.asset,
        price: p.price,
        decimals: p.decimals,
        source: p.source,
        sources: [p.source as OracleSourceName],
        timestamp: p.timestamp,
        consistency: priceConsistencyMetadata('live-prices', p.timestamp),
      }));
    } catch (err) {
      dbFailed = true;
      recordDbFallback('readAssetPrices', err);
    }
  }

  const dir = DATA_DIR;
  if (!fs.existsSync(dir)) {
    if (dbFailed) assertFilesCurrent('readAssetPrices', null);
    return [];
  }

  const files = fs.readdirSync(dir).filter((f) => f.startsWith('history-') && f.endsWith('.json'));
  const assets = new Map<string, ApiPrice>();

  for (const file of files) {
    try {
      const asset = file.replace('history-', '').replace('.json', '').toUpperCase();
      const latest = latestFromFile(path.join(dir, file));
      if (latest) assets.set(asset, toApiPrice(asset, latest));
    } catch (err) {
      logger.error('Skipping unreadable history file while listing assets', {
        file,
        reason: classifyFailure(err),
        message: describeCause(err),
        severity: 'error',
        alert: 'history-file-integrity',
      });
      historyFileReadFailuresTotal.inc({ asset: file, reason: classifyFailure(err) });
    }
  }

  const result = Array.from(assets.values());
  if (dbFailed) assertFilesCurrent('readAssetPrices', latestTimestamp(result));
  markDataSource('file');
  return result;
}

export const HISTORY_DECIMALS = 18;
export const AGGREGATE_SOURCE = 'aggregate';
const MAX_ROWS_PER_ROUND = 16;

function scaleTo(price: string, decimals: number, target: number): bigint {
  const value = BigInt(price);
  if (decimals === target) return value;
  if (decimals < target) return value * 10n ** BigInt(target - decimals);
  return value / 10n ** BigInt(decimals - target);
}

export function aggregateRounds(rows: HistoricalPriceEntry[]): HistoricalPriceEntry[] {
  const rounds = new Map<number, bigint[]>();
  for (const row of rows) {
    let scaled: bigint;
    try {
      scaled = scaleTo(String(row.price), Number(row.decimals), HISTORY_DECIMALS);
    } catch {
      continue;
    }
    const bucket = rounds.get(row.timestamp);
    if (bucket) bucket.push(scaled);
    else rounds.set(row.timestamp, [scaled]);
  }
  return [...rounds.entries()]
    .sort(([a], [b]) => a - b)
    .map(([timestamp, values]) => {
      values.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const mid = Math.floor(values.length / 2);
      const median = values.length % 2 === 1 ? values[mid] : (values[mid - 1] + values[mid]) / 2n;
      return {
        price: median.toString(),
        decimals: HISTORY_DECIMALS,
        source: AGGREGATE_SOURCE,
        timestamp,
      };
    });
}

function normalizeRow(row: HistoricalPriceEntry): HistoricalPriceEntry {
  if (row.source === AGGREGATE_SOURCE) {
    return { price: String(row.price), decimals: row.decimals, source: row.source, timestamp: row.timestamp };
  }
  return {
    price: scaleTo(String(row.price), Number(row.decimals), HISTORY_DECIMALS).toString(),
    decimals: HISTORY_DECIMALS,
    source: row.source,
    timestamp: row.timestamp,
  };
}

interface RowWindow {
  rows: HistoricalPriceEntry[];
  truncated: boolean;
}

async function loadAscendingRows(
  asset: string,
  from: number | undefined,
  to: number | undefined,
  cap: number,
  source?: string,
): Promise<RowWindow> {
  if (db && db.isInitialized()) {
    try {
      const rows = await db.getHistoryAscending(asset, from, to, cap, source);
      return {
        rows: rows.map((h: PriceHistory) => ({
          price: h.price,
          decimals: h.decimals,
          source: h.source,
          timestamp: h.timestamp,
        })),
        truncated: rows.length >= cap,
      };
    } catch (err) {
      dbFailed = true;
      recordDbFallback('readPriceHistory', err);
    }
  }

  const filePath = path.join(DATA_DIR, `history-${asset.toLowerCase()}.json`);
  if (!fs.existsSync(filePath)) return { rows: [], truncated: false };

  try {
    const all = (readHistoryFile(filePath) as HistoricalPriceEntry[])
      .map((row, seq) => ({ row, seq }))
      .filter(({ row }) =>
        (from === undefined || row.timestamp >= from) &&
        (to === undefined || row.timestamp <= to) &&
        (source === undefined || row.source === source))
      .sort((a, b) =>
        a.row.timestamp - b.row.timestamp ||
        (a.row.source < b.row.source ? -1 : a.row.source > b.row.source ? 1 : 0) ||
        a.seq - b.seq)
      .map(({ row }) => row);
    return { rows: all.slice(0, cap), truncated: all.length > cap };
  } catch (err) {
    throw toHistoryReadError(filePath, asset, err);
  }
}

function dropCompleteRounds(rows: HistoricalPriceEntry[], truncated: boolean): HistoricalPriceEntry[] {
  if (!truncated || rows.length === 0) return rows;
  const lastTs = rows[rows.length - 1].timestamp;
  const kept = rows.filter((r) => r.timestamp !== lastTs);
  return kept.length > 0 ? kept : rows;
}

export async function readPriceHistory(
  asset: string,
  from?: number,
  to?: number,
  limit = 100,
  source?: string,
): Promise<HistoricalPriceEntry[]> {
  if (from !== undefined && to !== undefined && from > to) return [];
  const window = await loadAscendingRows(asset, from || undefined, to || undefined, Number.MAX_SAFE_INTEGER, source);
  const series = source ? window.rows.map(normalizeRow) : aggregateRounds(window.rows);
  return withHistoryConsistency(series.slice(-limit));
}

export function historyConsistency(entries: HistoricalPriceEntry[]): ConsistencyMetadata {
  const latest = entries.reduce<number | null>(
    (acc, entry) => (acc === null || entry.timestamp > acc ? entry.timestamp : acc),
    null,
  );
  return priceConsistencyMetadata('history', latest);
}

function withHistoryConsistency(entries: HistoricalPriceEntry[]): HistoricalPriceEntry[] {
  const consistency = historyConsistency(entries);
  return entries.map((entry) => ({ ...entry, consistency }));
}

/**
 * Cursor-based history fetch, ascending by (timestamp, source, id/seq) on both
 * backends. The cursor carries the last timestamp and how many entries at that
 * timestamp were already returned, so ties at a page boundary are never skipped.
 * Returns up to limit + 1 entries so callers can detect a next page.
 */
export async function readPriceHistoryCursor(
  asset: string,
  cursor: string | undefined,
  limit: number,
  to?: number,
  source?: string,
): Promise<HistoricalPriceEntry[]> {
  const after = cursor ? decodeCursor(cursor) : null;
  if (cursor && !after) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid or expired history cursor; restart pagination without a cursor');
  }
  if (after && to !== undefined && after.ts > to) return [];

  const want = limit + 1;
  const skip = after?.n ?? 0;
  let series: HistoricalPriceEntry[];
  if (source) {
    const window = await loadAscendingRows(asset, after?.ts, to, skip + want, source);
    series = window.rows.map(normalizeRow);
  } else {
    const window = await loadAscendingRows(asset, after?.ts, to, (skip + want + 1) * MAX_ROWS_PER_ROUND);
    series = aggregateRounds(dropCompleteRounds(window.rows, window.truncated));
  }
  if (after) {
    let dropped = 0;
    series = series.filter((e) => {
      if (e.timestamp === after.ts && dropped < after.n) {
        dropped++;
        return false;
      }
      return true;
    });
  }
  return withHistoryConsistency(series.slice(0, want));
}
