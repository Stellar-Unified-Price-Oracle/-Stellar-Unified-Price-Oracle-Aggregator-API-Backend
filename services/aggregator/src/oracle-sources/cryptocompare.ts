import { providerApiKey } from './sandbox-credentials';
import { randomUUID } from 'crypto';
import { httpClient } from '../infrastructure/http-client';
import { config } from '../infrastructure/config';
import { NormalizedPrice, OracleSourceName } from '../infrastructure/types';
import { BaseSource } from './base';
import { DEFAULT_CAPABILITIES, type ProviderCapabilities } from './capabilities';
import { providerEvidenceArchive } from '../persistence/provider-evidence-archive';
import { parseProviderResponse, reportInvalidPayload, type ProviderSchemaName } from './response-validation';

/**
 * CryptoCompare min-api adapter (issue #1095). This is a centralized
 * exchange-data aggregator REST API, not a Chainlink on-chain price feed,
 * so the source is named for its actual upstream everywhere it is emitted.
 */
export class CryptoCompareSource extends BaseSource {
  name: OracleSourceName = 'cryptocompare';
  capabilities: ProviderCapabilities = DEFAULT_CAPABILITIES.find((c) => c.source === 'cryptocompare')!;

  private readonly baseUrl: string;
  protected readonly schema: ProviderSchemaName = 'cryptocompare';

  constructor(options?: { endpoint?: string }) {
    super();
    const cfg = config.sources as typeof config.sources & { cryptocompare?: { baseUrl: string; apiKey: string } };
    this.baseUrl = options?.endpoint ?? cfg.cryptocompare?.baseUrl ?? config.sources.chainlink.baseUrl;
  }

  async fetchPrice(asset: string): Promise<NormalizedPrice | null> {
    const symbol = asset.toUpperCase();
    const cfg = config.sources as typeof config.sources & { cryptocompare?: { baseUrl: string; apiKey: string } };
    const apiKey = providerApiKey(this.baseUrl, cfg.cryptocompare?.apiKey ?? config.sources.chainlink.apiKey);
    // Issue #1096: credential in Authorization header, never the query string
    // (URLs leak into proxy/access logs, axios errors, and tracing spans).
    const response = await httpClient.get<unknown>(`${this.baseUrl}/price`, {
      params: { fsym: symbol, tsym: 'USD' },
      headers: apiKey ? { Authorization: `Apikey ${apiKey}` } : undefined,
    });
    providerEvidenceArchive.record({
      correlationId: randomUUID(),
      source: this.name,
      asset,
      providerObservedAt: null,
      requestUrl: `${this.baseUrl}/price`,
      requestMethod: 'GET',
      responseStatus: response.status,
      responseBody: response.data,
    });
    const result = parseProviderResponse(this.schema, response.data, asset);
    if (result.kind === 'no-price') return null;
    if (result.kind === 'invalid-payload') {
      reportInvalidPayload(this.name, asset, result, response.data);
      this.recordInvalidPayload(asset, result.issues);
      return null;
    }
    return this.normalizeValidated(asset, result);
  }
}
