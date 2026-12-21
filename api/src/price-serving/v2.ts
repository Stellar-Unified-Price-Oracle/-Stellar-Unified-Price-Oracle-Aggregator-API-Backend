import { z } from 'zod';
import { Router, Request, Response } from 'express';
import { AssetQuerySchema, HistoryQuerySchema, assetParam, isValidAsset, formatValidationResponse } from './validation';
import { readAssetPrices, readPriceHistory } from './price-store';
import { estimateRequestCost } from './cost-estimate';
import type { ApiPrice } from '@stellar-oracle/types';
import { HybridCache } from './cache';
import { cacheHitTotal, cacheMissTotal, lastPriceTimestamp, priceQueriesTotal } from '../observability/metrics';
import { v2Ok, v2Fail } from '../infrastructure/response';
import { sendError } from '../infrastructure/error';
import { apiKeyManager } from '../governance/api-key-manager';
import { freshnessThresholdSeconds } from '@stellar-oracle/types';
import { buildPriceProvenance } from './consumer/price-provenance';
import { latencyFreshnessMiddleware } from './consumer/latency-freshness';

type PriceConfidence = 'high' | 'medium' | 'low' | 'unknown';

type EnrichedPrice = Omit<ApiPrice, 'confidence'> & {
  /** Number of contributing sources, or null when they are unknown. */
  sourceCount: number | null;
  confidence: PriceConfidence;
  consistency: ConsistencyObjective;
};

function sourceCountOf(price: ApiPrice): number | null {
  return price.sources ? price.sources.length : null;
}

function priceConfidence(price: ApiPrice): PriceConfidence {
  const n = sourceCountOf(price);
  if (n === null) return 'unknown';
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
    sourceCount: sourceCountOf(price),
    confidence: priceConfidence(price),
    consistency: livePriceConsistency(price),
  };
}

const router = Router();

router.param('asset', assetParam((error) => v2Fail(formatValidationResponse(error).error)));

let pricesCache: HybridCache<unknown>;

export function initializeCacheV2(cache: HybridCache<unknown>): void {
  pricesCache = cache;
}

const BATCH_MAX_ASSETS = 50;

router.use('/prices', latencyFreshnessMiddleware());

const BatchQuerySchema = z.object({
  assets: z
    .array(
      z.string().min(1).refine(
        isValidAsset,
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
    sources: p.sources ?? null,
    sourceCount: sourceCountOf(p),
    status: 'active',
    lastUpdate: p.timestamp,
    confidence: priceConfidence(p),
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

  const assets = assetsParam.split(',').map((a) => a.trim()).filter((a) => a.length > 0);
  const body = BatchQuerySchema.safeParse({ assets });
  if (!body.success) {
    return res.status(400).json(v2Fail(formatValidationResponse(body.error).error));
  }

  const { assets: validatedAssets } = body.data;
  const upperAssets = validatedAssets.map((a) => a.toUpperCase());
  const cacheKey = `v2:batch:${upperAssets.sort().join(',')}`;

  const cached = await pricesCache.get(cacheKey);
  if (cached) {
    cacheHitTotal.inc();
    return res.json(v2Ok(cached, true));
  }
  cacheMissTotal.inc();

  const allPrices = await readAssetPrices();
  const priceMap = new Map(allPrices.map((p) => [p.asset, p]));

  const results: Array<{ asset: string; price?: EnrichedPrice; error?: string }> = [];
  for (const asset of upperAssets) {
    const price = priceMap.get(asset);
    if (price) {
      priceQueriesTotal.inc({ asset });
      lastPriceTimestamp.set({ asset }, price.timestamp);
      results.push({
        asset,
        price: enrichPrice(price),
      });
    } else {
      results.push({ asset, error: 'NOT_FOUND' });
    }
  }

  const response = {
    timestamp: Math.floor(Date.now() / 1000),
    requested: upperAssets.length,
    found: results.filter((r) => r.price).length,
    results,
  };

  await pricesCache.set(cacheKey, response, 'prices');
  res.json(v2Ok(response));
});

router.get('/prices/:asset', async (req: Request, res: Response) => {
  const asset = req.params.asset;
  const cacheKey = `v2:price:${asset}`;
  const cached = await pricesCache.get(cacheKey);
  if (cached) {
    cacheHitTotal.inc();
    return res.json(v2Ok(cached, true));
  }
  cacheMissTotal.inc();

  const prices = await readAssetPrices();
  const price = prices.find((p) => p.asset === asset);

  if (!price) {
    return res.status(404).json(
      v2Fail({ code: 'NOT_FOUND', message: `No price data found for asset: ${asset}` }),
    );
  }

  priceQueriesTotal.inc({ asset });
  lastPriceTimestamp.set({ asset }, price.timestamp);

  const enriched = enrichPrice(price);

  await pricesCache.set(cacheKey, enriched, 'price');
  res.json(v2Ok(enriched));
});

// GET /prices/:asset/provenance — price-provenance response (#718)
// Links a price to its catalog version, aggregation policy, source set, and
// observation-time semantics.
router.get('/prices/:asset/provenance', async (req: Request, res: Response) => {
  const asset = req.params.asset;

  const prices = await readAssetPrices();
  const price = prices.find((p) => p.asset === asset);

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
      ageVerified: price.ageVerified,
    },
    '/api/v2',
  );

  res.json(v2Ok(provenance));
});

router.post('/prices/batch', async (req: Request, res: Response) => {
  const body = BatchQuerySchema.safeParse(req.body);
  if (!body.success) {
    return res.status(400).json(v2Fail(formatValidationResponse(body.error).error));
  }

  const { assets } = body.data;
  const upperAssets = assets.map((a) => a.toUpperCase());
  const cacheKey = `v2:batch:${upperAssets.sort().join(',')}`;

  const cached = await pricesCache.get(cacheKey);
  if (cached) {
    cacheHitTotal.inc();
    return res.json(v2Ok(cached, true));
  }
  cacheMissTotal.inc();

  const allPrices = await readAssetPrices();
  const priceMap = new Map(allPrices.map((p) => [p.asset, p]));

  const results: Array<{ asset: string; price?: EnrichedPrice; error?: string }> = [];
  for (const asset of upperAssets) {
    const price = priceMap.get(asset);
    if (price) {
      priceQueriesTotal.inc({ asset });
      lastPriceTimestamp.set({ asset }, price.timestamp);
      results.push({
        asset,
        price: enrichPrice(price),
      });
    } else {
      results.push({ asset, error: 'NOT_FOUND' });
    }
  }

  const response = {
    timestamp: Math.floor(Date.now() / 1000),
    requested: upperAssets.length,
    found: results.filter((r) => r.price).length,
    results,
  };

  await pricesCache.set(cacheKey, response, 'prices');
  res.json(v2Ok(response));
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
