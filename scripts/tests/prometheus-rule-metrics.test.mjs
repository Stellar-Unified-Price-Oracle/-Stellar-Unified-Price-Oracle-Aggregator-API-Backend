import assert from 'node:assert/strict';
import test from 'node:test';
import { checkRuleMetrics, extractExpressions, metricsInExpression } from '../check-prometheus-rule-metrics.mjs';

const rules = `spec:
  groups:
    - name: g
      rules:
        - record: job:requests:rate5m
          expr: sum(rate(http_requests_total[5m]))
        - alert: Stale
          expr: |
            (time() - max(onchain_exporter_last_success_timestamp) > 300)
            or absent(onchain_exporter_last_success_timestamp)
          for: 5m
        - alert: Slow
          expr: histogram_quantile(0.99, sum by (le) (rate(http_request_duration_seconds_bucket{job="api"}[5m]))) > 1
        - alert: Pods
          expr: kube_pod_labels{label_app="x"} and up == 0 and job:requests:rate5m > 10
`;

test('extracts inline and block expressions and recording rules', () => {
  const { exprs, records } = extractExpressions(rules);
  assert.equal(exprs.length, 4);
  assert.deepEqual(records, ['job:requests:rate5m']);
  assert.match(exprs[1].expr, /absent\(onchain_exporter_last_success_timestamp\)/);
});

test('finds metric names but not functions, keywords or labels', () => {
  assert.deepEqual(
    metricsInExpression('sum by (asset) (rate(onchain_price_submissions_total{asset="BTC"}[15m])) == 0 and on(asset) foo_total'),
    ['onchain_price_submissions_total', 'foo_total'],
  );
});

test('accepts exported, recorded, histogram-suffixed and third-party metrics', () => {
  const codeSources = [
    "new client.Counter({ name: 'http_requests_total' })",
    "new client.Histogram({ name: 'http_request_duration_seconds' })",
    "new client.Gauge({ name: 'onchain_exporter_last_success_timestamp' })",
  ];
  const { errors } = checkRuleMetrics({ ruleFiles: { 'k8s/prometheus-rule.yaml': rules }, codeSources });
  assert.deepEqual(errors, []);
});

test('rejects a metric nothing exports', () => {
  const { errors } = checkRuleMetrics({
    ruleFiles: { 'k8s/prometheus-rule.yaml': '        - alert: X\n          expr: rate(onchain_upgrade_events_total[10m]) > 0\n' },
    codeSources: [],
  });
  assert.deepEqual(errors, ['METRIC_NOT_EXPORTED k8s/prometheus-rule.yaml:2 onchain_upgrade_events_total']);
});
