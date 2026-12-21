import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isFeedMetadata, isFeedMetadataV2 } from '../dist/index.js';

const root = new URL('../../../', import.meta.url).pathname;

test('generated bindings are reproducible (no drift from schema)', () => {
  execFileSync('node', ['scripts/generate-feed-metadata-bindings.mjs', '--check'], { cwd: root });
});

test('schema keeps backward-compatible required fields', () => {
  const s = JSON.parse(readFileSync(`${root}packages/sdk-bindings/schema/feed-metadata.schema.json`, 'utf8'));
  for (const k of ['asset', 'decimals', 'sources', 'heartbeatSeconds', 'status']) {
    assert.ok(s.required.includes(k), `required field removed: ${k}`);
  }
});

test('v1 guard accepts a valid document and rejects invalid ones', () => {
  const valid = {
    asset: 'XLM/USD', decimals: 7, sources: ['chainlink'],
    heartbeatSeconds: 60, status: 'active',
  };
  assert.equal(isFeedMetadata(valid), true);
  assert.equal(isFeedMetadata({ ...valid, decimals: 19 }), false);
  assert.equal(isFeedMetadata({ ...valid, sources: [] }), false);
  assert.equal(isFeedMetadata({ ...valid, unknown: true }), false);
});

const validV2 = {
  schemaVersion: 2,
  feedId: 'xlm-usd',
  network: 'stellar:pubnet',
  base: { asset: 'XLM', issuer: null, decimals: 7 },
  quote: { asset: 'USD', issuer: null, decimals: 7 },
  precision: 7,
  eligibleSources: [{ source: 'chainlink', weightBps: 10000, required: true }],
  freshness: { heartbeatSeconds: 60, maxStalenessSeconds: 300 },
  ownership: { team: 'oracle', owner: 'oracle@example.com', oncall: 'oracle-oncall' },
  lifecycle: { state: 'active', since: '2026-01-01T00:00:00Z' },
};

test('v2 guard accepts a valid document', () => {
  assert.equal(isFeedMetadataV2(validV2), true);
});

test('v2 guard rejects a different major version and invalid nested fields', () => {
  assert.equal(isFeedMetadataV2({ ...validV2, schemaVersion: 3 }), false);
  assert.equal(isFeedMetadataV2({ ...validV2, feedId: 'XLM USD' }), false);
  assert.equal(
    isFeedMetadataV2({ ...validV2, base: { asset: 'XLM', decimals: 99 } }),
    false,
  );
  assert.equal(
    isFeedMetadataV2({ ...validV2, eligibleSources: [{ source: 'unknown', weightBps: 1, required: true }] }),
    false,
  );
});

test('v2 guard ignores unknown optional fields within the major version', () => {
  assert.equal(isFeedMetadataV2({ ...validV2, futureField: 'x' }), true);
});
