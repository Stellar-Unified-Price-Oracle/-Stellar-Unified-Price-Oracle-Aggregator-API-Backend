#!/usr/bin/env node
// Issue #1063 — fail CI when a Grafana dashboard (monitoring/*.json) or the
// main Prometheus alert rules (k8s/base/prometheus-rule.yaml) reference a
// metric that no service exports. Dashboards that show "No data" during an
// incident are worse than no dashboard.
//
// Defined metrics are derived from the prom-client registrations in
// api/src and services/aggregator/src (name: '...' inside a
// client.Counter/Gauge/Histogram/Summary). Histograms and summaries also
// export _bucket/_sum/_count series. `up` and the prom-client default
// process_/nodejs_ series are provided by Prometheus / collectDefaultMetrics,
// not by service code. Rules for external exporters (redis, postgres,
// blackbox, istio) live in their own files and are out of scope here.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) walk(rel, out);
    else out.push(rel);
  }
  return out;
}

// ── 1. Metrics the services actually export ────────────────────────────────

const defined = new Set(['up']);
for (const dir of ['api/src', 'services/aggregator/src']) {
  for (const file of walk(dir)) {
    if (!file.endsWith('.ts') || file.includes('.test.')) continue;
    const text = read(file);
    for (const m of text.matchAll(
      /client\.(Histogram|Counter|Gauge|Summary)\(\{\s*name:\s*'([a-z][a-z0-9_]*)'/g,
    )) {
      defined.add(m[2]);
      if (m[1] === 'Histogram' || m[1] === 'Summary') {
        for (const suffix of ['_bucket', '_sum', '_count']) defined.add(m[2] + suffix);
      }
    }
    // Registrations whose name is not on the constructor line.
    for (const m of text.matchAll(/name:\s*'([a-z][a-z0-9_]*(?:_total|_seconds|_ms|_percent|_ratio|_active|_count|_bytes|_kb))'/g)) {
      defined.add(m[1]);
    }
  }
}
const isDefined = (name) =>
  defined.has(name) || name.startsWith('process_') || name.startsWith('nodejs_');

// ── 2. Metric names referenced by a PromQL expression ──────────────────────

const PROMQL_WORDS = new Set([
  'rate', 'irate', 'increase', 'delta', 'idelta', 'deriv', 'predict_linear',
  'histogram_quantile', 'sum', 'avg', 'max', 'min', 'count', 'stddev',
  'stdvar', 'quantile', 'topk', 'bottomk', 'count_values', 'group',
  'sum_over_time', 'avg_over_time', 'max_over_time', 'min_over_time',
  'count_over_time', 'last_over_time', 'present_over_time', 'absent',
  'absent_over_time', 'clamp', 'clamp_min', 'clamp_max', 'round', 'ceil',
  'floor', 'exp', 'ln', 'log2', 'log10', 'sqrt', 'abs', 'sgn', 'scalar',
  'vector', 'time', 'timestamp', 'label_replace', 'label_join', 'sort',
  'sort_desc', 'changes', 'resets', 'holt_winters', 'double_exponential_smoothing',
  'by', 'without', 'on', 'ignoring', 'group_left', 'group_right', 'offset',
  'bool', 'and', 'or', 'unless', 'inf', 'nan',
]);

function metricsInExpr(expr) {
  const cleaned = expr
    .replace(/"[^"]*"/g, '""') // label values
    .replace(/\{[^}]*\}/g, '') // label matchers
    .replace(/\[[^\]]*\]/g, '') // range / subquery selectors
    .replace(/\b(?:by|without|on|ignoring)\s*\([^)]*\)/g, ''); // label lists
  const names = [];
  for (const m of cleaned.matchAll(/[a-zA-Z_:][a-zA-Z0-9_:]*/g)) {
    if (!PROMQL_WORDS.has(m[0])) names.push(m[0]);
  }
  return names;
}

// ── 3. Collect dashboard + alert-rule expressions ──────────────────────────

const failures = [];
let checked = 0;

function checkExpr(source, expr) {
  checked++;
  for (const name of metricsInExpr(expr)) {
    if (!isDefined(name)) {
      failures.push(`${source}: references undefined metric '${name}' in: ${expr.trim()}`);
    }
  }
}

for (const file of walk('monitoring').filter((f) => f.endsWith('.json'))) {
  const dashboard = JSON.parse(read(file));
  const visit = (panels) => {
    for (const panel of panels ?? []) {
      for (const target of panel.targets ?? []) {
        if (target.expr) checkExpr(`${file} panel "${panel.title}"`, target.expr);
      }
      visit(panel.panels);
    }
  };
  visit(dashboard.panels);
}

const ruleFile = 'k8s/base/prometheus-rule.yaml';
{
  const lines = read(ruleFile).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)expr:\s*(.*)$/);
    if (!m) continue;
    const indent = m[1].length;
    let expr = m[2] === '|' || m[2] === '>' ? '' : m[2];
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (line.trim() === '') continue;
      const lineIndent = line.match(/^(\s*)/)[1].length;
      if (lineIndent <= indent) break;
      expr += ' ' + line.trim();
    }
    if (expr.trim()) checkExpr(ruleFile, expr);
  }
}

if (failures.length > 0) {
  for (const f of failures) console.error(`FAIL ${f}`);
  console.error(`\n${failures.length} undefined-metric reference(s) (issue #1063)`);
  process.exit(1);
}
console.log(`ok   ${checked} dashboard/alert expressions reference only exported metrics`);
