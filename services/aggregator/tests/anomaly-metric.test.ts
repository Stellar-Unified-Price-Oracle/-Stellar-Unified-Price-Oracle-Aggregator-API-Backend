import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { AnomalyDetector } from '../src/price-aggregation/anomaly-detector';
import { anomaliesDetectedTotal } from '../src/observability/metrics';
import { incAnomaly, setAllowedAssets } from '../src/observability/cardinality';
import { HealthServer, HealthSnapshot } from '../src/observability/health-server';

const port = 47391;

function snapshot(): HealthSnapshot {
  return {
    sourceHealth: {},
    lastAggregated: [],
    uptime: 1,
    startupTimeMs: 1,
  } as unknown as HealthSnapshot;
}

async function counterValue(labels: { asset: string; method: string }): Promise<number> {
  const metric = await anomaliesDetectedTotal.get();
  return metric.values.find((v) => v.labels.asset === labels.asset && v.labels.method === labels.method)?.value ?? 0;
}

describe('anomalies_detected_total', () => {
  let server: HealthServer | null = null;

  beforeEach(() => {
    anomaliesDetectedTotal.reset();
    setAllowedAssets(['XLM', 'BTC']);
  });

  afterEach(() => {
    server?.stop();
    server = null;
  });

  it('increments on a detected anomaly and is exposed on /metrics', async () => {
    const detector = new AnomalyDetector();
    const baseline = [100, 101, 99, 102, 100, 101, 99, 102, 100, 101, 99, 102, 100, 101, 99, 102, 100, 101, 99, 102];
    baseline.forEach((price) => detector.detect('XLM', price));
    const anomaly = detector.detect('XLM', 200);
    expect(anomaly?.isAnomaly).toBe(true);

    incAnomaly('XLM', anomaly!.method);
    expect(await counterValue({ asset: 'XLM', method: anomaly!.method })).toBe(1);

    server = new HealthServer(port, snapshot);
    server.start();
    await new Promise((resolve) => setTimeout(resolve, 100));

    const body = await (await fetch(`http://localhost:${port}/metrics`)).text();
    expect(body).toContain('# TYPE anomalies_detected_total counter');
    expect(body).toContain(`anomalies_detected_total{asset="XLM",method="${anomaly!.method}"} 1`);
  });

  it('routes unapproved assets and unknown methods through the cardinality guard', async () => {
    incAnomaly('SCAMCOIN', 'zscore');
    incAnomaly('btc', 'made-up-method');

    expect(await counterValue({ asset: 'other', method: 'zscore' })).toBe(1);
    expect(await counterValue({ asset: 'BTC', method: 'other' })).toBe(1);
  });
});
