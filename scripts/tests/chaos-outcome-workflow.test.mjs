import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const workflow = readFileSync(join(repoRoot, '.github/workflows/chaos-engineering.yml'), 'utf8');

test('report job exposes cluster reachability and experiment evidence', () => {
  assert.match(workflow, /cluster_reachable: \$\{\{ steps\.evidence\.outputs\.cluster_reachable \}\}/);
  assert.match(workflow, /experiments: \$\{\{ steps\.evidence\.outputs\.experiments \}\}/);
  assert.match(workflow, /ci-report\.json/);
});

test('a run with no live evidence is recorded as no-evidence, not success', () => {
  assert.match(workflow, /CLUSTER_REACHABLE: \$\{\{ needs\.generate-report\.outputs\.cluster_reachable \}\}/);
  assert.match(workflow, /status = 'no-evidence'/);
  assert.match(workflow, /sloFailures > 0\) status = 'failure'/);
});
