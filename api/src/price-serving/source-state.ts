import { config } from '../infrastructure/config';
import { readAssetPrices } from './price-store';

export interface SourceState {
  name: string;
  code: string;
  aliases: string[];
  type: 'off-chain' | 'on-chain';
  website: string;
  active: boolean;
  healthy: boolean | null;
  lastSuccess: number | null;
  circuitState: string | null;
  budgetState: string | null;
  assets: string[];
}

const CATALOG: Array<Pick<SourceState, 'name' | 'code' | 'aliases' | 'type' | 'website'>> = [
  { name: 'CryptoCompare', code: 'cryptocompare', aliases: ['chainlink'], type: 'off-chain', website: 'https://www.cryptocompare.com' },
  { name: 'Redstone', code: 'redstone', aliases: [], type: 'off-chain', website: 'https://redstone.finance' },
  { name: 'Band Protocol', code: 'band', aliases: [], type: 'off-chain', website: 'https://bandprotocol.com' },
  { name: 'Reflector', code: 'reflector', aliases: [], type: 'on-chain', website: 'https://reflector.network' },
];

interface AggregatorHealth {
  sources?: Array<{ name: string; healthy: boolean; lastSuccess?: number | null }>;
  circuitBreakers?: Array<{ source: string; state: string }>;
  budgetStatuses?: Record<string, { state: string }>;
}

type HealthFetcher = () => Promise<AggregatorHealth | null>;

let fetcher: HealthFetcher = async () => {
  try {
    const res = await fetch(`${config.aggregatorUrl}/health`, { signal: AbortSignal.timeout(2000) });
    return res.ok ? ((await res.json()) as AggregatorHealth) : null;
  } catch {
    return null;
  }
};

export function setSourceHealthFetcher(next: HealthFetcher): void {
  fetcher = next;
}

function lookup<T>(map: Map<string, T>, codes: string[]): T | undefined {
  for (const c of codes) {
    const v = map.get(c);
    if (v !== undefined) return v;
  }
  return undefined;
}

export async function getSourceStates(): Promise<SourceState[]> {
  const [health, prices] = await Promise.all([fetcher(), readAssetPrices().catch(() => [])]);
  const healthBy = new Map((health?.sources ?? []).map((s) => [s.name.toLowerCase(), s]));
  const circuitBy = new Map((health?.circuitBreakers ?? []).map((c) => [c.source.toLowerCase(), c.state]));
  const budgetBy = new Map(Object.entries(health?.budgetStatuses ?? {}).map(([k, v]) => [k.toLowerCase(), v.state]));

  return CATALOG.map((src) => {
    const codes = [src.code, ...src.aliases];
    const h = lookup(healthBy, codes);
    const circuitState = lookup(circuitBy, codes) ?? null;
    const budgetState = lookup(budgetBy, codes) ?? null;
    const assets = prices
      .filter((p) => (Array.isArray(p.sources) ? p.sources : [p.sources]).some((s: unknown) => typeof s === 'string' && codes.includes(s.toLowerCase())))
      .map((p) => p.asset)
      .sort();
    const healthy = h ? h.healthy : null;
    const active =
      healthy === true &&
      String(circuitState ?? 'closed').toUpperCase() !== 'OPEN' &&
      budgetState !== 'exhausted';
    return { ...src, active, healthy, lastSuccess: h?.lastSuccess ?? null, circuitState, budgetState, assets };
  }).sort((a, b) => a.code.localeCompare(b.code));
}
