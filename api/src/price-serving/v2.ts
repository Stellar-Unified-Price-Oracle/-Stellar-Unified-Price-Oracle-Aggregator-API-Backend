import { z } from 'zod';
import { Router, Request, Response } from 'express';
import { AssetQuerySchema, HistoryQuerySchema, formatValidationResponse } from './validation';
import { readAssetPrices, readLatestPrice, readPriceHistory } from './price-store';
import { estimateRequestCost } from './cost-estimate';
import type { ApiPrice } from '@stellar-oracle/types';
import { HybridCache } from './cache';
import { batchCacheLookupsTotal, cacheHitTotal, cacheMissTotal, lastPriceTimestamp, priceQueriesTotal } from '../observability/metrics';
import { v2Ok, v2Fail } from '../infrastructure/response';
import { sendError } from '../infrastructure/error';
import { apiKeyManager } from '../governance/api-key-manager';
import { freshnessThresholdSeconds } from '@stellar-oracle/types';
import { buildPriceProvenance } from './consumer/price-provenance';
import { latencyFreshnessMiddleware } from './consumer/latency-freshness';

type PriceConfidence = 'high' | 'medium' | 'low';

type EnrichedPrice = Omit<ApiPrice, 'confidence'> & {
  sourceCount: number;
  confidence: PriceConfidence;
  consistency: ConsistencyObjective;
};

function priceConfidence(price: ApiPrice): PriceConfidence {
  const n = Array.isArray(price.sources) ? price.sources.length : 1;
  if (n >= 3) return 'high';
  if (n >= 2) return 'medium';
  return 'low';
}

// Live prices are served under the `live_prices` data-product objective. The
// metadata is attached to every price object so consumers can reason about
// freshness without knowing the internal thresholds.
function livePriceConsistency(price: ApiPrice): ConsistencyObjective {
  return evaluateConsistency('live_prices', price.timestamp);
}

function enrichPrice(price: ApiPrice): EnrichedPrice {
  return {
    ...price,
    sourceCount: Array.isArray(price.sources) ? price.sources.length : 1,
    confidence: priceConfidence(price),
    consistency: livePriceConsistency(price),
  };
}

const router = Router();
let pricesCache: HybridCache<unknown>;

export function initializeCacheV2(cache: HybridCache<unknown>): void {
  pricesCache = cache;
}

const BATCH_MAX_ASSETS = 50;

router.use(['/prices', '/prices/:asset'], latencyFreshnessMiddleware());

const BatchQuerySchema = z.object({
  assets: z
    .array(
      z.string().min(1).refine(
        (val) => /^[A-Z0-9]{1,12}$/.test(val) || (val.startsWith('C') && val.length === 56),
        { message: 'Invalid asset symbol' },
      ),
    )
    .min(1, 'At least one asset required')
    .max(BATCH_MAX_ASSETS, `Maximum ${BATCH_MAX_ASSETS} assets per batch request`),
});

// v2 root — lists available endpoints in the new envelope format
router.get('/', (_req: Request, res: Response) => {
  res.json({
    name: 'Stellar Unified Price Oracle & Aggregator API',
    version: '2.0.0',
    endpoints: {
      prices: '/api/v2/prices',
      price: '/api/v2/prices/:asset',
      batchPrices: 'POST /api/v2/prices/batch',
      costEstimate: 'GET /api/v2/prices/cost-estimate',
      assets: '/api/v2/assets',
      history: '/api/v2/history/:asset',
      sources: '/api/v2/sources',
      health: '/api/v2/health',
    },
    changes: [
      'Response envelope uses `meta` instead of top-level `success`',
      'Price objects include `confidence` and `sourceCount` fields',
      'Price objects include `consistency` metadata (objective, maxStalenessMs, ageMs, stale)',
      'Pagination supported on /prices and /history via `cursor`',
      'Batch endpoint accepts up to 50 assets',
      'Deterministic cost estimates via GET /prices/cost-estimate',
      'Asset metadata endpoint with filtering by status',
    ],
    consistencyObjectives: CONSISTENCY_OBJECTIVES,
  });
});

router.get('/assets', async (req: Request, res: Response) => {
  const status = (req.query.status as string)?.toLowerCase();
  const cacheKey = `v2:assets:${status || 'all'}`;
  const cached = await pricesCache.get(cacheKey);
  if (cached) {
    cacheHitTotal.inc();
    return res.json(v2Ok(cached, true));
  }
  cacheMissTotal.inc();

  const prices = await readAssetPrices();
  const assets = prices.map((p) => ({
    symbol: p.asset,
    decimals: p.decimals ?? 8,
    sources: Array.isArray(p.sources) ? p.sources : [p.sources],
    sourceCount: Array.isArray(p.sources) ? p.sources.length : 1,
    status: 'active',
    lastUpdate: p.timestamp,
    confidence: Array.isArray(p.sources) ? (p.sources.length >= 3 ? 'high' : p.sources.length >= 2 ? 'medium' : 'low') : 'low',
  }));

  const filtered = status === 'inactive' ? [] : assets;

  const response = {
    timestamp: Math.floor(Date.now() / 1000),
    count: filtered.length,
    status: status || 'all',
    assets: filtered,
  };

  await pricesCache.set(cacheKey, response, 'sources');
  res.json(v2Ok(response));
});

// Registered before '/prices/:asset' for the same reason as '/prices/batch'
// above: declaration order wins, so the literal "cost-estimate" segment must
// be bound before the ':asset' parameter route.
router.get('/prices/cost-estimate', (req: Request, res: Response) => {
  const operationParam = (req.query.operation as string) || '';
  const rawAssetCount = req.query.assetCount;
  const rawHistoryLimit = req.query.historyLimit;

  const params: {
    operation: string;
    assetCount?: number;
    historyLimit?: number;
  } = { operation: operationParam };

  // Cheap pre-validation so malformed selectors fail fast with a clean 400
  // before the model classifies the request: only plain decimal integer
  // strings are accepted, and absurdly long strings cannot be an integer.
  if (typeof rawAssetCount === 'string' && rawAssetCount.length > 0) {
    if (rawAssetCount.length > 12 || !/^[0-9]+$/.test(rawAssetCount)) {
      return res.status(400).json(
        v2Fail({
          code: 'VALIDATION_ERROR',
          message: 'assetCount must be a plain integer',
        }),
      );
    }
    params.assetCount = Number(rawAssetCount);
  } else if (rawAssetCount !== undefined) {
    return res.status(400).json(
      v2Fail({
        code: 'VALIDATION_ERROR',
        message: 'assetCount must be a plain integer',
      }),
    );
  }

  if (typeof rawHistoryLimit === 'string' && rawHistoryLimit.length > 0) {
    if (rawHistoryLimit.length > 10 || !/^[0-9]+$/.test(rawHistoryLimit)) {
      return res.status(400).json(
        v2Fail({
          code: 'VALIDATION_ERROR',
          message: 'historyLimit must be a plain integer',
        }),
      );
    }
    params.historyLimit = Number(rawHistoryLimit);
  } else if (rawHistoryLimit !== undefined) {
    return res.status(400).json(
      v2Fail({
        code: 'VALIDATION_ERROR',
        message: 'historyLimit must be a plain integer',
      }),
    );
  }

  // Deterministic by construction: the estimate is a pure function of these
  // query parameters and the static rule table — no time or per-key state.
  res.json(v2Ok(estimateRequestCost(params), false));
});

// v2 prices — enhanced envelope with confidence + source count
router.get('/prices', async (req: Request, res: Response) => {
  const query = AssetQuerySchema.safeParse(req.query);
  if (!query.success) {
    return res.status(400).json(v2Fail(formatValidationResponse(query.error).error));
  }

  const cacheKey = `v2:prices:${query.data.asset || '*'}`;
  const cached = await pricesCache.get(cacheKey);
  if (cached) {
    cacheHitTotal.inc();
    return res.json(v2Ok(cached, true));
  }
  cacheMissTotal.inc();

  const prices = await readAssetPrices();
  const result = query.data.asset
    ? prices.filter((p) => p.asset === query.data.asset?.toUpperCase())
    : prices;

  for (const p of result) {
    priceQueriesTotal.inc({ asset: p.asset });
    lastPriceTimestamp.set({ asset: p.asset }, p.timestamp);
  }

  const enriched = result.map((p) => enrichPrice(p));

  const aggregated = {
    timestamp: Math.floor(Date.now() / 1000),
    count: enriched.length,
    prices: enriched,
  };

  await pricesCache.set(cacheKey, aggregated, 'prices');
  res.json(v2Ok(aggregated));
});

// Registered before '/prices/:asset' on purpose: Express matches routes in
// declaration order, so a ':asset' route declared first swallows the literal
// "batch" segment and this endpoint is unreachable over GET.
const NOT_FOUND_SENTINEL = { notFound: true } as const;
const priceKey = (asset: string) => `v2:price:${asset}`;

function isNotFound(value: unknown): boolean {
  return typeof value === 'object' && value !== null && (value as { notFound?: unknown }).notFound === true;
}

/** Cached enriched price for one validated asset; misses read the O(1) latest-price index. */
async function loadPrice(asset: string): Promise<EnrichedPrice | undefined> {
  const price = await readLatestPrice(asset);
  if (!price) {
    await pricesCache.set(priceKey(asset), NOT_FOUND_SENTINEL, 'negative');
    return undefined;
  }
  priceQueriesTotal.inc({ asset });
  lastPriceTimestamp.set({ asset }, price.timestamp);
  const enriched = enrichPrice(price);
  await pricesCache.set(priceKey(asset), enriched, 'price');
  return enriched;
}

async function handleBatch(rawAssets: unknown, res: Response) {
  const body = BatchQuerySchema.safeParse({ assets: rawAssets });
  if (!body.success) {
    return res.status(400).json(v2Fail(formatValidationResponse(body.error).error));
  }

  const upperAssets = body.data.assets.map((a) => a.toUpperCase());
  const unique = [...new Set(upperAssets)];
  const cachedValues = await pricesCache.mget(unique.map(priceKey));

  const resolved = new Map<string, EnrichedPrice | undefined>();
  let hits = 0;
  for (let i = 0; i < unique.length; i++) {
    const cached = cachedValues[i];
    if (cached === undefined) continue;
    hits++;
    resolved.set(unique[i], isNotFound(cached) ? undefined : (cached as EnrichedPrice));
  }
  const misses = unique.filter((asset) => !resolved.has(asset));
  batchCacheLookupsTotal.inc({ result: 'hit' }, hits);
  batchCacheLookupsTotal.inc({ result: 'miss' }, misses.length);
  if (misses.length === 0) cacheHitTotal.inc();
  else cacheMissTotal.inc();

  for (const asset of misses) resolved.set(asset, await loadPrice(asset));

  const results = upperAssets.map((asset) => {
    const price = resolved.get(asset);
    return price ? { asset, price } : { asset, error: 'NOT_FOUND' };
  });

  res.json(v2Ok({
    timestamp: Math.floor(Date.now() / 1000),
    requested: upperAssets.length,
    found: results.filter((r) => 'price' in r).length,
    results,
  }, misses.length === 0));
}

// Registered before '/prices/:asset' on purpose: Express matches routes in
// declaration order, so a ':asset' route declared first swallows the literal
// "batch" segment and this endpoint is unreachable over GET.
router.get('/prices/batch', async (req: Request, res: Response) => {
  const assetsParam = req.query.assets as string;
  if (!assetsParam) {
    return res.status(400).json(
      v2Fail({
        code: 'INVALID_INPUT',
        message: 'Missing required "assets" query parameter (comma-separated)',
      }),
    );
  }
  return handleBatch(assetsParam.split(',').map((a) => a.trim()).filter((a) => a.length > 0), res);
});

router.post('/prices/batch', async (req: Request, res: Response) => handleBatch(req.body?.assets, res));

router.get('/prices/:asset', async (req: Request, res: Response) => {
  const parsed = AssetQuerySchema.safeParse({ asset: req.params.asset });
  if (!parsed.success || !parsed.data.asset) {
    return res.status(400).json(v2Fail(parsed.success
      ? { code: 'INVALID_INPUT', message: 'Asset is required' }
      : formatValidationResponse(parsed.error).error));
  }
  const asset = parsed.data.asset.toUpperCase();
  const cached = await pricesCache.get(priceKey(asset));
  if (cached !== undefined) {
    cacheHitTotal.inc();
    if (isNotFound(cached)) {
      return res.status(404).json(
        v2Fail({ code: 'NOT_FOUND', message: `No price data found for asset: ${asset}` }),
      );
    }
    return res.json(v2Ok(cached, true));
  }
  cacheMissTotal.inc();

  const enriched = await loadPrice(asset);
  if (!enriched) {
    return res.status(404).json(
      v2Fail({ code: 'NOT_FOUND', message: `No price data found for asset: ${asset}` }),
    );
  }
  res.json(v2Ok(enriched));
});

// GET /prices/:asset/provenance — price-provenance response (#718)
// Links a price to its catalog version, aggregation policy, source set, and
// observation-time semantics.
router.get('/prices/:asset/provenance', async (req: Request, res: Response) => {
  const parsed = AssetQuerySchema.safeParse({ asset: req.params.asset });
  if (!parsed.success || !parsed.data.asset) {
    return res.status(400).json(v2Fail({ code: 'INVALID_INPUT', message: 'Invalid asset' }));
  }
  const asset = parsed.data.asset.toUpperCase();
  const price = await readLatestPrice(asset);

  if (!price) {
    return res.status(404).json(
      v2Fail({ code: 'NOT_FOUND', message: `No price data found for asset: ${asset}` }),
    );
  }

  const provenance = buildPriceProvenance(
    {
      asset: price.asset,
      price: price.price,
      decimals: price.decimals,
      sources: price.sources,
      timestamp: price.timestamp,
      observedAt: price.observedAt,
      fetchedAt: price.fetchedAt,
    },
    '/api/v2',
  );

  res.json(v2Ok(provenance));
});

router.get('/history/:asset', async (req: Request, res: Response) => {
  const params = HistoryQuerySchema.safeParse({ ...req.params, ...req.query });
  if (!params.success) {
    return res.status(400).json(v2Fail(formatValidationResponse(params.error).error));
  }

  const { asset, from, to, limit } = params.data;
  const cacheKey = `v2:history:${asset.toUpperCase()}:${from || 0}:${to || 0}:${limit}`;
  const cached = await pricesCache.get(cacheKey);
  if (cached) {
    cacheHitTotal.inc();
    return res.json(v2Ok(cached, true));
  }
  cacheMissTotal.inc();

  let history: Awaited<ReturnType<typeof readPriceHistory>>;
  try {
    history = await readPriceHistory(asset.toUpperCase(), from, to, limit);
  } catch (err) {
    return sendError(res, err, { path: req.path, method: req.method, requestId: req.requestId });
  }
  const response = {
    asset: asset.toUpperCase(),
    from: from || null,
    to: to || null,
    count: history.length,
    consistency: evaluateConsistency('history', history.length > 0 ? history[history.length - 1].timestamp : undefined),
    prices: history,
  };

  await pricesCache.set(cacheKey, response, 'history');
  res.json(v2Ok(response));
});

router.get('/sources', async (_req: Request, res: Response) => {
  const cacheKey = 'v2:sources:all';
  const cached = await pricesCache.get(cacheKey);
  if (cached) {
    cacheHitTotal.inc();
    return res.json(v2Ok(cached, true));
  }
  cacheMissTotal.inc();

  const data = {
    sources: [
      { name: 'CryptoCompare', code: 'cryptocompare', aliases: ['chainlink'], active: true, type: 'off-chain', website: 'https://www.cryptocompare.com' },
      { name: 'Redstone', active: true, type: 'off-chain', website: 'https://redstone.finance' },
      { name: 'Band Protocol', active: true, type: 'off-chain', website: 'https://bandprotocol.com' },
      { name: 'Reflector', active: true, type: 'off-chain', website: 'https://reflector.xyz' },
    ],
    consistency: evaluateConsistency('catalog'),
  };

  await pricesCache.set(cacheKey, data, 'sources');
  res.json(v2Ok(data));
});

router.get('/health/live', (_req: Request, res: Response) => {
  res.json(v2Ok({ status: 'alive', uptime: process.uptime() }));
});

router.get('/health/ready', async (_req: Request, res: Response) => {
  const prices = await readAssetPrices();
  const ready = prices.length > 0;
  res.status(ready ? 200 : 503).json({
    meta: { version: '2', success: ready },
    data: {
      status: ready ? 'ready' : 'not_ready',
      assetsTracked: prices.length,
      keyStore: apiKeyManager.getBootstrapReport().health,
    },
  });
});

router.get('/health', async (req: Request, res: Response) => {
  const verbose = req.query.verbose === 'true';
  const cacheKey = `v2:health:status:${verbose}`;
  const cached = await pricesCache.get(cacheKey);
  if (cached) {
    cacheHitTotal.inc();
    return res.json({ meta: { version: '2', success: true, cached: true }, data: cached });
  }
  cacheMissTotal.inc();

  const prices = await readAssetPrices();
  const maxStalenessMs = CONSISTENCY_OBJECTIVES.live_prices.maxStalenessMs;
  const isStale = (p: ApiPrice) => Date.now() - p.timestamp * 1000 > Math.min(maxStalenessMs, freshnessThresholdSeconds(p.asset, maxStalenessMs / 1000) * 1000);
  const hasStale = prices.some(isStale);
  const status = prices.length === 0 ? 'unhealthy' : hasStale ? 'degraded' : 'healthy';

  const data: Record<string, unknown> = {
    service: 'stellar-price-oracle-api',
    version: '2',
    status,
    uptime: process.uptime(),
    timestamp: Math.floor(Date.now() / 1000),
    assetsTracked: prices.length,
    degradedAssets: prices.filter(isStale).map((p) => p.asset),
    consistencyObjectives: CONSISTENCY_OBJECTIVES,
  };

  if (verbose) {
    data.prices = prices.map((p) => ({
      asset: p.asset,
      timestamp: p.timestamp,
      sources: p.sources,
      stale: isStale(p),
      consistency: livePriceConsistency(p),
    }));
    data.processMemoryMb = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
    data.nodeVersion = process.version;
  }

  await pricesCache.set(cacheKey, data, 'health');
  res.status(status === 'unhealthy' ? 503 : 200).json({ meta: { version: '2', success: status !== 'unhealthy' }, data });
});

export default router;
