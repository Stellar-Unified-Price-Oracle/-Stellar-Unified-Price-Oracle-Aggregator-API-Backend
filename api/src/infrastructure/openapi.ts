import swaggerJsdoc from 'swagger-jsdoc';

const options: swaggerJsdoc.Options = {
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'Stellar Unified Price Oracle & Aggregator API',
      version: '1.0.0',
      description: `A Soroban-based price oracle aggregator that pulls from CryptoCompare, Redstone, Band, and Reflector, normalizes the data, and exposes it through a single clean API endpoint.

## Features
- Multi-source price aggregation with median calculation
- Real-time price updates via WebSocket
- Historical price data queries
- Prometheus metrics
- Per-asset confidence scoring
      `,
      contact: {
        name: 'Stellar Price Oracle',
        url: 'https://github.com/stellar-oracle',
      },
    },
    servers: [
      { url: 'http://localhost:3000', description: 'Development' },
      { url: 'https://api.stellar-oracle.io', description: 'Production' },
    ],
    tags: [
      { name: 'Prices', description: 'Current and historical price data' },
      { name: 'Sources', description: 'Oracle source information' },
      { name: 'Health', description: 'Service health checks' },
      { name: 'Metrics', description: 'Prometheus monitoring' },
      { name: 'Usage', description: 'API usage analytics, reports, and anomaly detection' },
      { name: 'Webhooks', description: 'Webhook registration and delivery for price updates' },
      { name: 'Consumer', description: 'Consumer data products: latency/freshness explorer, usage export, delivery objectives, provenance' },
      { name: 'Compliance', description: 'Audit, data lifecycle, and compliance reporting' },
    ],
    paths: {
      '/api/v1': {
        get: {
          operationId: 'getApiRoot',
          tags: ['Prices'],
          summary: 'API root — list available endpoints',
          responses: {
            200: { description: 'Endpoint listing' },
          },
        },
      },
      '/api/v1/prices': {
        get: {
          operationId: 'getPrices',
          tags: ['Prices'],
          summary: 'Get all current prices',
          parameters: [
            {
              in: 'query',
              name: 'asset',
              schema: { type: 'string' },
              description: 'Filter by asset symbol (e.g. XLM, BTC)',
            },
            {
              in: 'query',
              name: 'page',
              schema: { type: 'integer', minimum: 1, default: 1 },
              description: 'Page number for offset pagination',
            },
            {
              in: 'query',
              name: 'limit',
              schema: { type: 'integer', minimum: 1, default: 20 },
              description: 'Items per page',
            },
          ],
          responses: {
            200: {
              description: 'Array of current prices',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      success: { type: 'boolean' },
                      data: {
                        type: 'object',
                        properties: {
                          timestamp: { type: 'number' },
                          count: { type: 'integer' },
                          prices: {
                            type: 'array',
                            items: { $ref: '#/components/schemas/AssetPrice' },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            400: { description: 'Invalid query parameters' },
          },
        },
      },
      '/api/v1/prices/{asset}': {
        get: {
          operationId: 'getPriceByAsset',
          tags: ['Prices'],
          summary: 'Get current price for a specific asset',
          parameters: [
            {
              in: 'path',
              name: 'asset',
              required: true,
              schema: { type: 'string' },
              description: 'Asset symbol (XLM, BTC, ETH, USDC, USDT)',
            },
          ],
          responses: {
            200: {
              description: 'Price data for the requested asset',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      success: { type: 'boolean' },
                      data: { $ref: '#/components/schemas/AssetPrice' },
                    },
                  },
                },
              },
            },
            404: { description: 'Asset not found' },
          },
        },
      },
      '/api/v1/prices/{asset}/provenance': {
        get: {
          operationId: 'getPriceProvenance',
          tags: ['Prices'],
          summary: 'Get price provenance: catalog version, aggregation policy, source set, observation-time semantics',
          parameters: [
            {
              in: 'path',
              name: 'asset',
              required: true,
              schema: { type: 'string' },
              description: 'Asset symbol (XLM, BTC, ETH, USDC, USDT)',
            },
          ],
          responses: {
            200: {
              description: 'Provenance for the requested asset price',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      success: { type: 'boolean' },
                      data: { $ref: '#/components/schemas/PriceProvenance' },
                    },
                  },
                },
              },
            },
            400: { description: 'Invalid asset' },
            404: { description: 'Asset not found' },
          },
        },
      },
      '/api/v1/consumer/latency-freshness': {
        get: {
          operationId: 'getLatencyFreshness',
          tags: ['Consumer'],
          summary: 'Feed latency and freshness by asset and region, with methodology and sample windows',
          parameters: [
            { in: 'query', name: 'asset', schema: { type: 'string' }, description: 'Filter by asset symbol' },
            { in: 'query', name: 'region', schema: { type: 'string' }, description: 'Filter by consumer region' },
            { in: 'query', name: 'from', schema: { type: 'number' }, description: 'Window start, Unix seconds' },
            { in: 'query', name: 'to', schema: { type: 'number' }, description: 'Window end, Unix seconds' },
            { in: 'query', name: 'window', schema: { type: 'string', enum: ['1h', '24h', '7d', '30d'], default: '24h' }, description: 'Default sample window when from/to are omitted' },
          ],
          responses: {
            200: { description: 'Latency and freshness stats grouped by feed and region' },
            400: { description: 'Invalid query parameters' },
          },
        },
      },
      '/api/v1/consumer/usage/export': {
        get: {
          operationId: 'exportUsage',
          tags: ['Consumer'],
          summary: 'Privacy-safe machine-readable export of the caller\'s own request usage (no cross-tenant data)',
          parameters: [
            { in: 'query', name: 'from', schema: { type: 'number' }, description: 'Window start, Unix seconds' },
            { in: 'query', name: 'to', schema: { type: 'number' }, description: 'Window end, Unix seconds' },
            { in: 'query', name: 'format', schema: { type: 'string', enum: ['json', 'csv'], default: 'json' }, description: 'Export format' },
          ],
          responses: {
            200: { description: 'Tenant-scoped usage export in stable billing dimensions' },
            401: { description: 'API key required' },
          },
        },
      },
      '/api/v1/consumer/delivery-objectives': {
        get: {
          operationId: 'getDeliveryObjectives',
          tags: ['Consumer'],
          summary: 'Attainment of contracted consumer delivery objectives, with exclusions and incident windows',
          responses: {
            200: { description: 'Objective attainment with auditable calculation notes' },
            401: { description: 'API key required' },
          },
        },
      },
      '/api/v1/consumer/quality-report': {
        get: {
          operationId: 'getConsumerQualityReportV1',
          tags: ['Consumer'],
          summary: 'Consumer-selected feed quality, freshness, coverage, and reproducible time window',
          security: [{ ApiKeyAuth: [] }],
          parameters: [
            { in: 'query', name: 'assets', required: true, schema: { type: 'string' }, description: 'Comma-separated list of 1 to 50 feed identifiers' },
            { in: 'query', name: 'from', required: true, schema: { type: 'integer' }, description: 'Window start, Unix seconds' },
            { in: 'query', name: 'to', required: true, schema: { type: 'integer' }, description: 'Window end, Unix seconds; maximum 30 days after from' },
            { in: 'query', name: 'region', schema: { type: 'string' } },
          ],
          responses: { 200: { description: 'Versioned feed quality report including no-data feeds and reportId' }, 400: { description: 'Invalid feed set or window' }, 401: { description: 'API key required' } },
        },
      },
      '/api/v1/consumer/schemas': {
        get: {
          operationId: 'getApiSchemaRegistryV1',
          tags: ['Consumer'],
          summary: 'Versioned REST and WebSocket event schema registry with compatibility and deprecation metadata',
          responses: { 200: { description: 'Machine-readable schema registry' } },
        },
      },
      '/api/v1/admin/consumer-entitlements/{keyHash}': {
        put: {
          operationId: 'setConsumerEntitlements',
          tags: ['Administration'],
          summary: 'Grant, reduce, or schedule consumer feed entitlements with an audit record',
          security: [{ ApiKeyAuth: [] }],
          parameters: [{ in: 'path', name: 'keyHash', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['effectiveAt', 'feeds'], properties: { effectiveAt: { type: 'string', format: 'date-time' }, expiresAt: { type: 'string', format: 'date-time' }, feeds: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string' } }, operations: { type: 'array', items: { type: 'string' } }, environments: { type: 'array', items: { type: 'string' } } } } } } },
          responses: { 200: { description: 'Entitlement policy updated and audit event recorded' }, 400: { description: 'Invalid entitlement policy' }, 403: { description: 'Operator role with keys:write permission required' }, 404: { description: 'API key not found' } },
        },
      },
      '/api/v2/consumer/latency-freshness': {
        get: {
          operationId: 'getLatencyFreshnessV2',
          tags: ['Consumer'],
          summary: 'Feed latency and freshness by asset and region (v2 envelope)',
          parameters: [
            { in: 'query', name: 'asset', schema: { type: 'string' } },
            { in: 'query', name: 'region', schema: { type: 'string' } },
          ],
          responses: { 200: { description: 'Latency and freshness stats' } },
        },
      },
      '/api/v2/consumer/usage/export': {
        get: {
          operationId: 'exportUsageV2',
          tags: ['Consumer'],
          summary: 'Privacy-safe usage export of the caller\'s own requests (v2 envelope)',
          responses: { 200: { description: 'Tenant-scoped usage export' }, 401: { description: 'API key required' } },
        },
      },
      '/api/v2/consumer/delivery-objectives': {
        get: {
          operationId: 'getDeliveryObjectivesV2',
          tags: ['Consumer'],
          summary: 'Contracted delivery objective attainment (v2 envelope)',
          responses: { 200: { description: 'Objective attainment' }, 401: { description: 'API key required' } },
        },
      },
      '/api/v2/consumer/snapshots/{asset}': {
        get: {
          operationId: 'getSignedSnapshot',
          tags: ['Consumer'],
          summary: 'Cryptographically signed price snapshot binding feed identity, price, precision, observation time, policy version and key id (#708)',
          parameters: [
            { in: 'path', name: 'asset', required: true, schema: { type: 'string' }, description: 'Asset symbol' },
          ],
          responses: { 200: { description: 'SchemaVersion 2 signed snapshot; verify with snapshot-verifier' }, 401: { description: 'API key required' }, 404: { description: 'No price data' } },
        },
      },
      '/api/v2/consumer/feeds': {
        get: {
          operationId: 'listConsumerFeeds',
          tags: ['Consumer'],
          summary: 'Feed catalog for consumers with network, quote unit, source coverage and lifecycle state filters (#709)',
          parameters: [
            { in: 'query', name: 'network', schema: { type: 'string' }, description: 'mainnet or testnet' },
            { in: 'query', name: 'quoteUnit', schema: { type: 'string' }, description: 'Quote unit parsed from the feed id, e.g. USD' },
            { in: 'query', name: 'sourceCoverage', schema: { type: 'integer' }, description: 'Minimum eligible source count' },
            { in: 'query', name: 'lifecycleState', schema: { type: 'string' }, description: 'Feed lifecycle state' },
          ],
          responses: { 200: { description: 'Offset-paginated feed list with stable feedId ordering' } },
        },
      },
      '/api/v2/consumer/exports': {
        post: {
          operationId: 'createHistoricalExport',
          tags: ['Consumer'],
          summary: 'Request a bounded asynchronous historical export job (202 accepted, poll status) (#710)',
          responses: { 202: { description: 'Export job accepted' }, 400: { description: 'Invalid request body' }, 401: { description: 'API key required' } },
        },
      },
      '/api/v2/consumer/exports/{jobId}': {
        get: {
          operationId: 'getHistoricalExport',
          tags: ['Consumer'],
          summary: 'Export job status, progress, checksum and download URL (#710)',
          parameters: [
            { in: 'path', name: 'jobId', required: true, schema: { type: 'string' }, description: 'Export job id' },
          ],
          responses: { 200: { description: 'Job status with progress and integrity metadata' }, 404: { description: 'Unknown job' } },
        },
      },
      '/api/v2/consumer/exports/{jobId}/download': {
        get: {
          operationId: 'downloadHistoricalExport',
          tags: ['Consumer'],
          summary: 'Resumable export download with X-Export-Checksum and expiry (#710)',
          parameters: [
            { in: 'path', name: 'jobId', required: true, schema: { type: 'string' }, description: 'Export job id' },
          ],
          responses: { 200: { description: 'Export JSON payload' }, 400: { description: 'Export not ready' }, 410: { description: 'Export expired' } },
        },
      },
      '/api/v1/history/{asset}': {
        get: {
          operationId: 'getPriceHistory',
          tags: ['Prices'],
          summary: 'Get the aggregate price history for an asset',
          description:
            'Returns one median row per round, ascending by timestamp, every row at decimals 18 ' +
            "with source 'aggregate'. Pass source to get that provider's rows instead, normalized to decimals 18. " +
            'Cursors from older responses are rejected with 400 INVALID_CURSOR.',
          parameters: [
            {
              in: 'path',
              name: 'asset',
              required: true,
              schema: { type: 'string' },
              description: 'Asset symbol',
            },
            {
              in: 'query',
              name: 'cursor',
              schema: { type: 'string' },
              description: 'Opaque cursor from a previous response',
            },
            {
              in: 'query',
              name: 'source',
              schema: { type: 'string' },
              description: 'Return per-source history for this provider instead of the aggregate series',
            },
            {
              in: 'query',
              name: 'from',
              schema: { type: 'number' },
              description: 'Start timestamp (Unix seconds)',
            },
            {
              in: 'query',
              name: 'to',
              schema: { type: 'number' },
              description: 'End timestamp (Unix seconds)',
            },
            {
              in: 'query',
              name: 'limit',
              schema: { type: 'integer', default: 100 },
              description: 'Maximum number of records',
            },
          ],
          responses: {
            200: {
              description: 'Historical price data',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      success: { type: 'boolean' },
                      data: { $ref: '#/components/schemas/HistoryData' },
                      cached: { type: 'boolean' },
                    },
                  },
                },
              },
            },
            400: { description: 'Invalid parameters' },
          },
        },
      },
      '/api/v1/sources': {
        get: {
          operationId: 'getSources',
          tags: ['Sources'],
          summary: 'List all oracle sources',
          parameters: [
            {
              in: 'query',
              name: 'page',
              schema: { type: 'integer', minimum: 1, default: 1 },
            },
            {
              in: 'query',
              name: 'limit',
              schema: { type: 'integer', minimum: 1, default: 20 },
            },
          ],
          responses: {
            200: {
              description: 'Active oracle sources',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      success: { type: 'boolean' },
                      data: {
                        type: 'object',
                        properties: {
                          sources: {
                            type: 'array',
                            items: { $ref: '#/components/schemas/OracleSource' },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/api/v1/health/live': {
        get: {
          operationId: 'getHealthLive',
          tags: ['Health'],
          summary: 'Liveness probe',
          responses: {
            200: {
              description: 'Service is alive',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/LivenessCheck' },
                },
              },
            },
          },
        },
      },
      '/api/v1/health/ready': {
        get: {
          operationId: 'getHealthReady',
          tags: ['Health'],
          summary: 'Readiness probe',
          responses: {
            200: {
              description: 'Service is ready',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ReadinessCheck' },
                },
              },
            },
            503: {
              description: 'Service is not ready',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ReadinessCheck' },
                },
              },
            },
          },
        },
      },
      '/api/v1/health': {
        get: {
          operationId: 'getHealth',
          tags: ['Health'],
          summary: 'Health check endpoint',
          responses: {
            200: {
              description: 'Service health status',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      success: { type: 'boolean' },
                      data: { $ref: '#/components/schemas/HealthCheck' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/api/v1/docs': {
        get: {
          operationId: 'getDocs',
          tags: ['Docs'],
          summary: 'Swagger UI documentation',
          responses: {
            200: { description: 'Swagger UI HTML page' },
          },
        },
      },
      '/metrics': {
        get: {
          operationId: 'getMetrics',
          tags: ['Metrics'],
          summary: 'Prometheus metrics endpoint',
          responses: {
            200: { description: 'Prometheus text format metrics' },
          },
        },
      },
      '/api/v1/usage/reports': {
        get: {
          tags: ['Usage'],
          summary: 'Usage report for a period',
          parameters: [
            { in: 'query', name: 'period', schema: { type: 'string', enum: ['daily', 'weekly', 'monthly'] } },
          ],
          responses: { 200: { description: 'Usage report' } },
        },
      },
      '/api/v1/usage/dashboard': {
        get: {
          tags: ['Usage'],
          summary: 'Usage dashboard (daily/weekly/monthly overview)',
          responses: { 200: { description: 'Usage dashboard' } },
        },
      },
      '/api/v1/usage/anomalies': {
        get: {
          tags: ['Usage'],
          summary: 'Detected usage anomalies (request-volume spikes)',
          responses: { 200: { description: 'Anomaly list' } },
        },
      },
      '/api/v1/webhooks': {
        get: {
          tags: ['Webhooks'],
          summary: 'List registered webhooks',
          responses: { 200: { description: 'Webhook list' } },
        },
        post: {
          tags: ['Webhooks'],
          summary: 'Register a webhook',
          requestBody: {
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/WebhookRegistration' } },
            },
          },
          responses: { 201: { description: 'Webhook created' } },
        },
      },
      '/api/v1/webhooks/verification-key': {
        get: {
          tags: ['Webhooks'],
          summary: 'Signature scheme, signed-payload semantics and conformance test vector',
          responses: { 200: { description: 'Verification material (never key material)' } },
        },
      },
      '/api/v1/webhooks/{id}': {
        get: { tags: ['Webhooks'], summary: 'Get a webhook', responses: { 200: { description: 'Webhook' } } },
        delete: { tags: ['Webhooks'], summary: 'Delete a webhook', responses: { 204: { description: 'Deleted' } } },
      },
      '/api/v1/webhooks/{id}/deliveries': {
        get: {
          tags: ['Webhooks'],
          summary: 'Webhook delivery log',
          description:
            'Durable, per-webhook delivery history retained for WEBHOOK_DELIVERY_RETENTION_DAYS ' +
            '(default 30). Deliveries are at-least-once and ordered per webhook: attempts for a ' +
            'given webhook are sequential, so two triggers never deliver out of order, while ' +
            'different webhooks have no ordering guarantee. Consumers must deduplicate on ' +
            'webhookId + payload timestamp.',
          parameters: [
            { name: 'limit', in: 'query', schema: { type: 'integer' }, description: 'Newest N entries' },
            { name: 'since', in: 'query', schema: { type: 'integer' }, description: 'Epoch ms lower bound' },
          ],
          responses: { 200: { description: 'Delivery log entries' } },
        },
      },
      '/api/v1/webhooks/dead-letters': {
        get: {
          tags: ['Webhooks'],
          summary: 'List dead-lettered deliveries',
          description:
            'Payloads that exhausted their retry budget, with the trigger context and failure ' +
            'reason. Scoped to the calling API key.',
          responses: { 200: { description: 'Dead-letter entries' } },
        },
      },
      '/api/v1/webhooks/dead-letters/{id}': {
        get: {
          tags: ['Webhooks'],
          summary: 'Get a dead-lettered delivery',
          responses: { 200: { description: 'Dead-letter entry' }, 404: { description: 'Not found' } },
        },
      },
      '/api/v1/webhooks/dead-letters/{id}/replay': {
        post: {
          tags: ['Webhooks'],
          summary: 'Replay a dead-lettered delivery',
          description:
            'Requires an idempotency key (body idempotencyKey or Idempotency-Key header). A ' +
            'successful replay resolves the entry, so replaying again returns status ' +
            '"duplicate" and never delivers a second time.',
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['idempotencyKey'],
                  properties: { idempotencyKey: { type: 'string', example: 'req-01H...' } },
                },
              },
            },
          },
          responses: {
            200: { description: 'Replayed or duplicate' },
            400: { description: 'Missing idempotency key' },
            404: { description: 'Not found' },
            502: { description: 'Replay delivery failed' },
          },
        },
      },
      '/api/v1/audit': {
        get: {
          tags: ['Compliance'],
          summary: 'Query tamper-evident audit log entries',
          parameters: [
            { in: 'query', name: 'eventType', schema: { type: 'string' } },
            { in: 'query', name: 'actor', schema: { type: 'string' } },
            { in: 'query', name: 'from', schema: { type: 'string' }, description: 'Start timestamp in nanoseconds' },
            { in: 'query', name: 'to', schema: { type: 'string' }, description: 'End timestamp in nanoseconds' },
            { in: 'query', name: 'page', schema: { type: 'integer', default: 1 } },
          ],
          responses: { 200: { description: 'Audit log entries with hash chain metadata' } },
        },
      },
      '/api/v1/data/subject/{id}': {
        delete: {
          tags: ['Compliance'],
          summary: 'Delete data associated with a data subject and return a certificate',
          parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'Deletion certificate' } },
        },
      },
      '/api/v1/data/subject/{id}/export': {
        get: {
          tags: ['Compliance'],
          summary: 'Export data associated with a data subject',
          parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'Portable subject data export' } },
        },
      },
      '/api/v1/compliance/reports/{framework}': {
        get: {
          tags: ['Compliance'],
          summary: 'Generate SOC 2, GDPR, or MiCA compliance report',
          parameters: [{ in: 'path', name: 'framework', required: true, schema: { type: 'string', enum: ['soc2', 'gdpr', 'mica'] } }],
          responses: { 200: { description: 'Compliance report' }, 404: { description: 'Unsupported framework' } },
        },
      },
      '/api/v1/compliance/access-reviews': {
        get: {
          tags: ['Compliance'],
          summary: 'Generate quarterly access control review status',
          responses: { 200: { description: 'Access review report' } },
        },
      },
      '/api/v1/compliance/dashboard': {
        get: {
          tags: ['Compliance'],
          summary: 'Compliance dashboard metrics',
          responses: { 200: { description: 'Compliance dashboard state' } },
        },
      },
      '/api/v1/compliance/regulatory-changes': {
        get: {
          tags: ['Compliance'],
          summary: 'Regulatory change monitoring status',
          responses: { 200: { description: 'Regulatory changes and affected controls' } },
        },
      },
    },
    components: {
      schemas: {
        PriceProvenance: {
          type: 'object',
          required: [
            'asset', 'price', 'decimals', 'timestamp', 'observedAt', 'catalogVersion', 'aggregationPolicy',
            'sourceSet', 'observationTimeSemantics', 'provenanceId', 'verificationUrl',
          ],
          properties: {
            asset: { type: 'string', example: 'XLM' },
            price: { type: 'string' },
            decimals: { type: 'integer' },
            timestamp: { type: 'integer', description: 'Unix seconds' },
            observedAt: { type: 'integer', nullable: true, description: 'Provider observation time, or null when unverified' },
            catalogVersion: { type: 'string' },
            aggregationPolicy: {
              type: 'object',
              required: ['strategy', 'sourceCount', 'minSources'],
              properties: {
                strategy: { type: 'string', example: 'median' },
                sourceCount: { type: 'integer', nullable: true, description: 'Contributing sources, or null when unknown' },
                minSources: { type: 'integer' },
              },
            },
            sourceSet: { type: 'array', items: { type: 'string' } },
            observationTimeSemantics: {
              type: 'object',
              required: ['ageVerified'],
              properties: {
                observedAt: { type: 'integer', nullable: true },
                fetchedAt: { type: 'integer', nullable: true },
                ageVerified: { type: 'boolean' },
              },
            },
            provenanceId: { type: 'string' },
            verificationUrl: { type: 'string' },
          },
        },
        HalLink: {
          type: 'object',
          properties: {
            href: { type: 'string', example: '/api/v1/prices/XLM' },
            method: { type: 'string', example: 'GET' },
            title: { type: 'string' },
          },
        },
        HalLinks: {
          type: 'object',
          description: 'Map of relation name to hypermedia link (self, related, action links)',
          additionalProperties: { $ref: '#/components/schemas/HalLink' },
        },
        WebhookRegistration: {
          type: 'object',
          properties: {
            url: { type: 'string', example: 'https://example.com/webhook' },
            trigger: {
              type: 'object',
              properties: {
                type: { type: 'string', enum: ['threshold', 'interval'] },
                asset: { type: 'string', example: 'XLM' },
                value: { type: 'number', example: 1.5 },
              },
            },
          },
        },
        WebhookDeadLetter: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            webhookId: { type: 'string', format: 'uuid' },
            url: { type: 'string' },
            payload: { type: 'object', additionalProperties: true },
            trigger: { type: 'object', additionalProperties: true },
            attempts: { type: 'integer', example: 5 },
            failure: { type: 'string', example: 'HTTP 503' },
            createdAt: { type: 'integer', example: 1719000000000 },
            resolvedAt: { type: 'integer', nullable: true, example: 1719000600000 },
            replayId: { type: 'string', nullable: true },
          },
        },
        WebhookReplayResult: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['replayed', 'duplicate', 'in-flight', 'failed', 'missing'] },
            entry: { $ref: '#/components/schemas/WebhookDeadLetter' },
          },
        },
        AssetPrice: {
          type: 'object',
          properties: {
            asset: { type: 'string', example: 'XLM' },
            price: { type: 'string', example: '10000000000' },
            decimals: { type: 'integer', example: 7 },
            source: { type: 'string', example: 'chainlink' },
            timestamp: { type: 'number', example: 1719000000 },
            _links: { $ref: '#/components/schemas/HalLinks' },
          },
        },
        OracleSource: {
          type: 'object',
          properties: {
            name: { type: 'string', example: 'CryptoCompare' },
            active: { type: 'boolean', example: true },
            type: { type: 'string', example: 'off-chain' },
            website: { type: 'string', example: 'https://www.cryptocompare.com' },
          },
        },
        HealthCheck: {
          type: 'object',
          properties: {
            service: { type: 'string', example: 'stellar-price-oracle-api' },
            status: { type: 'string', enum: ['healthy', 'degraded', 'unhealthy'] },
            uptime: { type: 'number', example: 3600 },
            timestamp: { type: 'number', example: 1719000000 },
            assetsTracked: { type: 'integer', example: 5 },
          },
        },
        LivenessCheck: {
          type: 'object',
          properties: {
            status: { type: 'string', example: 'alive' },
            uptime: { type: 'number', example: 3600 },
          },
        },
        ReadinessCheck: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['ready', 'not_ready'] },
            assetsTracked: { type: 'integer', example: 5 },
            keyStore: {
              type: 'string',
              enum: ['empty', 'env-seeded', 'store-backed'],
              description: 'Durability of the configured API key store.',
              example: 'env-seeded',
            },
          },
        },
        PaginationMeta: {
          type: 'object',
          properties: {
            page: { type: 'integer' },
            limit: { type: 'integer' },
            total: { type: 'integer' },
            totalPages: { type: 'integer' },
            hasNext: { type: 'boolean' },
            hasPrev: { type: 'boolean' },
          },
        },
        CursorPaginationMeta: {
          type: 'object',
          properties: {
            limit: { type: 'integer' },
            nextCursor: { type: 'string', nullable: true },
            hasMore: { type: 'boolean' },
          },
        },
        HistoryEntry: {
          type: 'object',
          properties: {
            price: { type: 'string' },
            decimals: { type: 'integer' },
            source: { type: 'string' },
            timestamp: { type: 'number' },
          },
        },
        HistoryData: {
          type: 'object',
          properties: {
            asset: { type: 'string' },
            to: { type: 'number', nullable: true },
            prices: {
              type: 'array',
              items: { $ref: '#/components/schemas/HistoryEntry' },
            },
            pagination: { $ref: '#/components/schemas/CursorPaginationMeta' },
          },
        },
        ErrorResponse: {
          type: 'object',
          properties: {
            code: { type: 'string' },
            message: { type: 'string' },
          },
        },
      },
    },
  },
  apis: [],
};

export const swaggerSpec = swaggerJsdoc(options);
