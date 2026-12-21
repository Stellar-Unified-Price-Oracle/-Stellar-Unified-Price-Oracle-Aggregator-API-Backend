#!/usr/bin/env node
/**
 * Every metric a Prometheus rule in k8s/**\/prometheus*.yaml references must be
 * exported by code in this repo, produced by a recording rule, or come from a
 * known third-party exporter. A rule over a series nobody exports evaluates
 * against nothing and never fires.
 *
 * Dependency-free on purpose: CI runs it before `npm ci`.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CODE_DIRS = ['services', 'api/src', 'api/scripts', 'packages', 'scripts'];
const CODE_EXT = /\.(ts|mts|js|mjs|cjs|py|sh)$/;

export const THIRD_PARTY = [
  { prefix: 'kube_', source: 'kube-state-metrics' },
  { prefix: 'node_', source: 'node-exporter' },
  { prefix: 'container_', source: 'cAdvisor (kubelet)' },
  { prefix: 'kubelet_', source: 'kubelet' },
  { prefix: 'apiserver_', source: 'kube-apiserver' },
  { prefix: 'istio_', source: 'Istio sidecars' },
  { prefix: 'envoy_', source: 'Envoy' },
  { prefix: 'pilot_', source: 'istiod' },
  { prefix: 'pg_', source: 'postgres_exporter' },
  { prefix: 'patroni_', source: 'Patroni' },
  { prefix: 'redis_', source: 'redis_exporter' },
  { prefix: 'prometheus_', source: 'Prometheus self-metrics' },
  { prefix: 'alertmanager_', source: 'Alertmanager' },
  { prefix: 'process_', source: 'prom-client default metrics' },
  { prefix: 'nodejs_', source: 'prom-client default metrics' },
  { exact: 'up', source: 'Prometheus scrape' },
  { exact: 'ALERTS', source: 'Prometheus' },
  { exact: 'ALERTS_FOR_STATE', source: 'Prometheus' },
  { prefix: 'scrape_', source: 'Prometheus scrape' },
];

const KEYWORDS = new Set([
  'and', 'or', 'unless', 'by', 'without', 'on', 'ignoring', 'group_left', 'group_right',
  'bool', 'offset', 'inf', 'nan', 'atan2', 'start', 'end',
]);

export function extractExpressions(text) {
  const lines = text.split('\n');
  const exprs = [];
  const records = [];
  for (let i = 0; i < lines.length; i++) {
    const record = lines[i].match(/^\s*-?\s*record:\s*["']?([A-Za-z_:][\w:]*)/);
    if (record) records.push(record[1]);
    const match = lines[i].match(/^(\s*)-?\s*expr:\s*(.*)$/);
    if (!match) continue;
    const inline = match[2].trim();
    if (inline && !/^[|>][-+]?$/.test(inline)) {
      exprs.push({ line: i + 1, expr: inline.replace(/^(['"])(.*)\1$/, '$2') });
      continue;
    }
    const indent = lines[i].search(/\S/);
    const body = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      if (lines[j].trim() === '') { body.push(''); continue; }
      if (lines[j].search(/\S/) <= indent) break;
      body.push(lines[j].trim());
    }
    exprs.push({ line: i + 1, expr: body.join(' ').trim() });
    i = j - 1;
  }
  return { exprs, records };
}

export function metricsInExpression(expr) {
  const stripped = expr
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`/g, '""')
    .replace(/\{[^}]*\}/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\b(by|without|on|ignoring|group_left|group_right)\s*\([^)]*\)/g, ' ');
  const names = new Set();
  const re = /(?<![\w:.$])([A-Za-z_:][\w:]*)(?![\w:])/g;
  let m;
  while ((m = re.exec(stripped))) {
    const name = m[1];
    const rest = stripped.slice(re.lastIndex);
    if (/^\s*\(/.test(rest)) continue;
    if (KEYWORDS.has(name.toLowerCase())) continue;
    names.add(name);
  }
  return [...names];
}

export function exportedMetricNames(sources) {
  const names = new Set();
  const patterns = [
    /\bname\s*:\s*['"`]([A-Za-z_:][\w:]*)['"`]/g,
    /#\s*(?:TYPE|HELP)\s+([A-Za-z_:][\w:]*)/g,
    /\bmetric(?:Name)?\s*[:=]\s*['"`]([A-Za-z_:][\w:]*)['"`]/g,
  ];
  for (const text of sources) {
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      let m;
      while ((m = pattern.exec(text))) names.add(m[1]);
    }
  }
  return names;
}

export function resolveMetric(name, exported, recorded) {
  if (exported.has(name) || recorded.has(name)) return true;
  const base = name.replace(/_(bucket|sum|count)$/, '');
  if (base !== name && (exported.has(base) || recorded.has(base))) return true;
  return THIRD_PARTY.some((t) => (t.exact ? t.exact === name : name.startsWith(t.prefix)));
}

export function checkRuleMetrics({ ruleFiles, codeSources }) {
  const exported = exportedMetricNames(codeSources);
  const recorded = new Set();
  const parsed = Object.entries(ruleFiles).map(([file, text]) => {
    const result = extractExpressions(text);
    result.records.forEach((r) => recorded.add(r));
    return { file, ...result };
  });
  const errors = [];
  let checked = 0;
  for (const { file, exprs } of parsed) {
    for (const { line, expr } of exprs) {
      for (const name of metricsInExpression(expr)) {
        checked++;
        if (!resolveMetric(name, exported, recorded)) {
          errors.push(`METRIC_NOT_EXPORTED ${file}:${line} ${name}`);
        }
      }
    }
  }
  return { errors, checked };
}

function walk(dir, predicate, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', 'coverage', 'target', 'tests', '__tests__'].includes(entry.name)) continue;
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, predicate, out);
    else if (predicate(entry.name)) out.push(full);
  }
  return out;
}

function main() {
  const ruleFiles = Object.fromEntries(
    walk(path.join(ROOT, 'k8s'), (name) => /prometheus.*\.ya?ml$/i.test(name)).map((f) => [
      path.relative(ROOT, f),
      readFileSync(f, 'utf8'),
    ]),
  );
  const codeSources = CODE_DIRS.flatMap((dir) =>
    walk(path.join(ROOT, dir), (name) => CODE_EXT.test(name) && !/\.(test|spec)\./.test(name)),
  ).map((f) => readFileSync(f, 'utf8'));

  const { errors, checked } = checkRuleMetrics({ ruleFiles, codeSources });
  if (errors.length > 0) {
    for (const error of errors) console.error(error);
    console.error(
      `\n${errors.length} rule metric(s) have no exporter. Export the metric, fix the rule, ` +
        'or add the third-party exporter to THIRD_PARTY in scripts/check-prometheus-rule-metrics.mjs.',
    );
    return 1;
  }
  console.log(`prometheus rule metrics valid: ${checked} references across ${Object.keys(ruleFiles).length} files`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main();
}
