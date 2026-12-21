import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const workflow = readFileSync(join(repoRoot, '.github/workflows/backup-restore-test.yml'), 'utf8');

function step(name) {
  const start = workflow.indexOf(`- name: ${name}`);
  assert.notEqual(start, -1, `step "${name}" not found`);
  const next = workflow.indexOf('\n      - ', start + 1);
  return workflow.slice(start, next === -1 ? undefined : next);
}

test('restore tester is compiled into api/dist', () => {
  const build = step('Build restore tester');
  assert.match(build, /cd api/);
  assert.match(build, /--outDir dist/);
});

test('restore tester runs from api/ so ./dist resolves to the compiled output', () => {
  const run = step('Run restore tester');
  assert.match(run, /working-directory: api\n/);
  assert.match(run, /require\('\.\/dist\/infrastructure\/restore-tester'\)/);
  assert.match(run, /path\.resolve\('\.\.\/\.env\.example'\)/);
});
