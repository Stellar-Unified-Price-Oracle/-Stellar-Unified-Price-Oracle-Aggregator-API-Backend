import {
  AssetQuerySchema,
  HistoryQuerySchema,
  CursorHistoryQuerySchema,
  OffsetQuerySchema,
  formatValidationResponse,
} from './validation';
import { readAssetPrices, readPriceHistory, readPriceHistoryCursor } from './price-store';
import { buildCursorMeta, applyOffsetPagination, applyKeysetPagination } from './pagination';
import { getSourceStates } from './source-state';

function paginateCollection<T>(
  req: Request,
  res: Response,
  items: T[],
  keyOf: (item: T) => string,
  page: number,
  limit: number,
) {
  const sorted = [...items].sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
  if (req.query.page !== undefined && req.query.cursor === undefined) {
    res.setHeader('Deprecation', 'true');
    res.setHeader('Link', '<?cursor=>; rel="successor-version"');
    return applyOffsetPagination(sorted, page, limit);
  }
  const cursor = typeof req.query.cursor === 'string' && req.query.cursor ? req.query.cursor : undefined;
  return applyKeysetPagination(sorted, keyOf, limit, cursor);
}
import type { ApiPrice } from '@stellar-oracle/types';
import { HybridCache } from './cache';
import { cacheHitTotal, cacheMissTotal, lastPriceTimestamp, priceQueriesTotal } from '../observability/metrics';
import { links, withLinks } from './hypermedia';
import { createLineageForPrice } from '../platform/lineage';
import { buildPriceProvenance } from './consumer/price-provenance';
import { latencyFreshnessMiddleware } from './consumer/latency-freshness';
import { Router, Request, Response } from 'express';
import { conditionalCache } from './conditional-cache';
import { eventBus } from '../domain-events';
import complianceRoutes from '../governance/compliance';
import { apiKeyManager } from '../governance/api-key-manager';
import { issueWsCsrfToken, isCsrfEnabled } from '../infrastructure/csrf';
import { config } from '../infrastructure/config';
import { ok, okCached, fail } from '../infrastructure/response';
import { sendError } from '../infrastructure/error';
import { isFeedStale } from '@stellar-oracle/types';
import { getConsistencyObjective, evaluateConsistency } from './consistency-objectives';

const router = Router();
let pricesCache: HybridCache<unknown>;

router.use(complianceRoutes);

export function initializeCache(cache: HybridCache<unknown>): void {
  pricesCache = cache;
}

router.use(['/prices', '/prices/:asset'], conditionalCache);
router.use(['/prices', '/prices/:asset'], latencyFreshnessMiddleware());

router.get('/', (_req: Request, res: Response) => {
  res.json({
    name: 'Stellar Unified Price Oracle & Aggregator API',
    version: '1.0.0',
    endpoints: {
      prices: '/api/v1/prices',
      price: '/api/v1/prices/:asset',
      history: '/api/v1/history/:asset',
      sources: '/api/v1/sources',
      health: '/api/v1/health',
      healthLive: '/api/v1/health/live',
      healthReady: '/api/v1/health/ready',
      wsToken: '/api/v1/ws-token',
      docs: '/api/v1/docs',
      portal: '/portal',
      metrics: '/metrics',
    },
    pagination: {
      history: 'cursor-based (?cursor=<token>&limit=50)',
      sources: 'cursor-based (?cursor=<token>&limit=20); page is deprecated',
      prices: 'cursor-based (?cursor=<token>&limit=20); page is deprecated',
    },
  });
});

router.get('/ws-token', (_req: Request, res: Response) => {
  if (!isCsrfEnabled()) {
    return res.status(503).json(
      fail({ code: 'WS_CSRF_DISABLED', message: 'WebSocket CSRF tokens are not enabled' }),
    );
  }

  const issuedAt = Date.now();
  res.json(
    ok({
      token: issueWsCsrfToken(),
      tokenType: 'Bearer',
      expiresInMs: config.ws.csrfTtlMs,
      expiresAt: new Date(issuedAt + config.ws.csrfTtlMs).toISOString(),
    }),
  );
});

// GET /prices — offset-paginated list of all asset prices
router.get('/prices', async (req: Request, res: Response) => {
  const assetQuery = AssetQuerySchema.safeParse(req.query);
  if (!assetQuery.success) {
    return res.status(400).json(formatValidationResponse(assetQuery.error));
  }

  const pageQuery = OffsetQuerySchema.safeParse(req.query);
  if (!pageQuery.success) {
    return res.status(400).json(formatValidationResponse(pageQuery.error));
  }

  // Publish PriceRequestedEvent
  eventBus.publish({
    type: 'price-requested',
    payload: {
      asset: assetQuery.data.asset,
      ip: req.ip,
    },
    timestamp: Date.now(),
  });

  const { page, limit } = pageQuery.data;
  const cursorKey = typeof req.query.cursor === 'string' ? req.query.cursor : req.query.page !== undefined ? `p${page}` : '';
  const cacheKey = `prices:${assetQuery.data.asset || '*'}:c${cursorKey}:l${limit}`;
  const cached = await pricesCache.get(cacheKey);
  if (cached) {
    cacheHitTotal.inc();
    return res.json(okCached(cached));
  }
  cacheMissTotal.inc();

  const prices = await readAssetPrices();
  const filtered = assetQuery.data.asset
    ? prices.filter((p: ApiPrice) => p.asset === assetQuery.data.asset?.toUpperCase())
    : prices;

  for (const p of filtered) {
    priceQueriesTotal.inc({ asset: p.asset });
    lastPriceTimestamp.set({ asset: p.asset }, p.timestamp);
  }

  const result = paginateCollection(req, res, filtered, (p: ApiPrice) => p.asset, page, limit);
  if (!result) {
    return res.status(400).json({ success: false, error: { code: 'INVALID_CURSOR', message: 'Invalid cursor' } });
  }
  const { items: paged, meta: pagination } = result;

  const aggregated = {
    timestamp: Math.floor(Date.now() / 1000),
    prices: paged,
    pagination,
  };

  const data = withLinks(
    {
      ...aggregated,
      consistency: evaluateConsistency('live-prices', aggregated.timestamp),
      prices: aggregated.prices.map((price) => ({
        ...price,
        lineage: createLineageForPrice(price as unknown as Record<string, unknown>, '/api/v1'),
      })),
    },
    links.prices(),
  );

  await pricesCache.set(cacheKey, data, 'prices');
  res.json(ok(data));
});

router.get('/prices/:asset', async (req: Request, res: Response) => {
  const asset = req.params.asset.toUpperCase();
  
  // Publish PriceRequestedEvent
  eventBus.publish({
    type: 'price-requested',
    payload: {
      asset,
      ip: req.ip,
    },
    timestamp: Date.now(),
  });

  const cacheKey = `price:${asset}`;
  const cached = await pricesCache.get(cacheKey);
  if (cached) {
    cacheHitTotal.inc();
    return res.json(okCached(cached));
  }
  cacheMissTotal.inc();

  const prices = await readAssetPrices();
  const price = prices.find((p) => p.asset === asset);

  if (!price) {
    // Issue #218: a missing asset is a client error (404), not a server error.
    return res.status(404).json(
      fail({ code: 'PRICE_NOT_FOUND', message: 'Price not found for the requested asset' }),
    );
  }

  priceQueriesTotal.inc({ asset });
  lastPriceTimestamp.set({ asset }, price.timestamp);
  const data = withLinks(
    {
    ...price,
    consistency: evaluateConsistency('live-prices', price.timestamp),
    lineage: createLineageForPrice(price as unknown as Record<string, unknown>, '/api/v1'),
    },
    links.asset(asset),
  );

  await pricesCache.set(cacheKey, data, 'price');
  res.json(ok(data));
});

// GET /prices/:asset/provenance — price-provenance response (#718)
// Links a price to its catalog version, aggregation policy, source set, and
// observation-time semantics.
router.get('/prices/:asset/provenance', async (req: Request, res: Response) => {
  const asset = req.params.asset.toUpperCase();

  const prices = await readAssetPrices();
  const price = prices.find((p) => p.asset === asset);

  if (!price) {
    return res.status(404).json(
      fail({ code: 'PRICE_NOT_FOUND', message: 'Price not found for the requested asset' }),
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
    '/api/v1',
  );

  res.json(ok(provenance));
});

// GET /history/:asset — cursor-paginated time-series
router.get('/history/:asset', async (req: Request, res: Response) => {
  const cursorParams = CursorHistoryQuerySchema.safeParse({ ...req.params, ...req.query });
  if (!cursorParams.success) {
    return res.status(400).json(formatValidationResponse(cursorParams.error));
  }

  const { asset, cursor, limit, to } = cursorParams.data;
  const upperAsset = asset.toUpperCase();

  // Publish PriceHistoryRequestedEvent
  eventBus.publish({
    type: 'price-history-requested',
    payload: {
      asset: upperAsset,
      ip: req.ip,
    },
    timestamp: Date.now(),
  });

  const cacheKey = `history:${upperAsset}:c${cursor || ''}:l${limit}:t${to || 0}`;
  const cached = await pricesCache.get(cacheKey);
  if (cached) {
    cacheHitTotal.inc();
    return res.json(okCached(cached));
  }
  cacheMissTotal.inc();

  let history: Awaited<ReturnType<typeof readPriceHistoryCursor>>;
  try {
    history = await readPriceHistoryCursor(upperAsset, cursor, limit, to);
  } catch (err) {
    return sendError(res, err, { path: req.path, method: req.method, requestId: req.requestId });
  }
  const page = history.length > limit ? history.slice(0, limit) : history;
  const pagination = buildCursorMeta(history, limit, 'timestamp');

  const response = {
    asset: upperAsset,
    to: to || null,
    consistency: evaluateConsistency('history', page.length > 0 ? page[0].timestamp : undefined),
    prices: page,
    pagination,
  };

  await pricesCache.set(cacheKey, response, 'history');
  res.json(ok(response));
});

// GET /history/:asset/legacy — original non-paginated endpoint kept for backward compatibility
router.get('/history/:asset/legacy', async (req: Request, res: Response) => {
  const params = HistoryQuerySchema.safeParse({ ...req.params, ...req.query });
  if (!params.success) {
    return res.status(400).json(formatValidationResponse(params.error));
  }

  const { asset, from, to, limit } = params.data;
  const upperAsset = asset.toUpperCase();

  // Publish PriceHistoryRequestedEvent
  eventBus.publish({
    type: 'price-history-requested',
    payload: {
      asset: upperAsset,
      ip: req.ip,
    },
    timestamp: Date.now(),
  });

  const cacheKey = `history:legacy:${upperAsset}:${from || 0}:${to || 0}:${limit}`;
  const cached = await pricesCache.get(cacheKey);
  if (cached) {
    cacheHitTotal.inc();
    return res.json(okCached(cached));
  }
  cacheMissTotal.inc();

  let history: Awaited<ReturnType<typeof readPriceHistory>>;
  try {
    history = await readPriceHistory(upperAsset, from, to, limit);
  } catch (err) {
    return sendError(res, err, { path: req.path, method: req.method, requestId: req.requestId });
  }
  const response = {
    asset: upperAsset,
    from: from || null,
    to: to || null,
    count: history.length,
    consistency: evaluateConsistency('history', history.length > 0 ? history[0].timestamp : undefined),
    prices: history,
  };

  await pricesCache.set(cacheKey, response, 'history');
  res.json(ok(withLinks(response, links.history(asset))));
});

// GET /sources — live source state, cursor-paginated
router.get('/sources', async (req: Request, res: Response) => {
  const pageQuery = OffsetQuerySchema.safeParse(req.query);
  if (!pageQuery.success) {
    return res.status(400).json(formatValidationResponse(pageQuery.error));
  }

  const { page, limit } = pageQuery.data;
  const allSources = await getSourceStates();
  const result = paginateCollection(req, res, allSources, (s) => s.code, page, limit);
  if (!result) {
    return res.status(400).json({ success: false, error: { code: 'INVALID_CURSOR', message: 'Invalid cursor' } });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json(
    ok({
      sources: result.items,
      pagination: result.meta,
      consistency: evaluateConsistency('live-prices', Math.floor(Date.now() / 1000)),
    }),
  );
});

router.get('/health/live', (_req: Request, res: Response) => {
  res.json({ status: 'alive', uptime: process.uptime() });
});

router.get('/health/ready', async (_req: Request, res: Response) => {
  const prices = await readAssetPrices();
  const ready = prices.length > 0;
  res.status(ready ? 200 : 503).json({
    status: ready ? 'ready' : 'not_ready',
    assetsTracked: prices.length,
    keyStore: apiKeyManager.getBootstrapReport().health,
  });
});

router.get('/health', async (req: Request, res: Response) => {
  const verbose = req.query.verbose === 'true';
  const cacheKey = `health:status:${verbose}`;
  const cached = await pricesCache.get(cacheKey);
  if (cached) {
    cacheHitTotal.inc();
    return res.json(okCached(cached));
  }
  cacheMissTotal.inc();

  const prices = await readAssetPrices();
  const stale = (p: ApiPrice) => isFeedStale(p.asset, Date.now() / 1000 - p.timestamp, 120);
  const hasStale = prices.some(stale);
  const status = prices.length === 0 ? 'unhealthy' : hasStale ? 'degraded' : 'healthy';

  const data: Record<string, unknown> = {
    service: 'stellar-price-oracle-api',
    status,
    uptime: process.uptime(),
    timestamp: Math.floor(Date.now() / 1000),
    assetsTracked: prices.length,
    degradedAssets: prices.filter(stale).map((p) => p.asset),
    consistency: evaluateConsistency('live-prices', Math.floor(Date.now() / 1000)),
    objectives: {
      livePrices: getConsistencyObjective('live-prices'),
      history: getConsistencyObjective('history'),
      catalog: getConsistencyObjective('catalog'),
      analytics: getConsistencyObjective('analytics'),
    },
    endpoints: {
      liveness: '/api/v1/health/live',
      readiness: '/api/v1/health/ready',
    },
  };

  if (verbose) {
    data.prices = prices.map((p) => ({
      asset: p.asset,
      timestamp: p.timestamp,
      sources: p.sources,
      stale: stale(p),
    }));
    data.processMemoryMb = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
    data.nodeVersion = process.version;
  }

  await pricesCache.set(cacheKey, data, 'health');
  res.status(status === 'unhealthy' ? 503 : 200).json(ok(data));
});

export default router;
