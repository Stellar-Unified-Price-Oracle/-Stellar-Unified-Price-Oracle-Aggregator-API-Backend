#!/usr/bin/env node
// Issue #1066 — run every workspace package's test suite. Packages are
// discovered from packages/*/tests so a new package with tests cannot be
// silently skipped: a tests directory without a `test` script fails here.

import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packagesDir = path.join(root, 'packages');

const suites = [];
for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const dir = path.join(packagesDir, entry.name);
  if (!fs.existsSync(path.join(dir, 'tests'))) continue;
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  if (!pkg.scripts?.test) {
    console.error(
      `FAIL packages/${entry.name} has a tests/ directory but no "test" script; ` +
      'add one so CI runs the suite (issue #1066)',
    );
    process.exit(1);
  }
  suites.push({ name: pkg.name, dir: `packages/${entry.name}` });
}

if (suites.length === 0) {
  console.error('FAIL no workspace package test suites found under packages/*/tests');
  process.exit(1);
}

for (const suite of suites) {
  console.log(`\n=== ${suite.name} (${suite.dir}) ===`);
  const result = spawnSync('npm', ['test', `--workspace=${suite.name}`], {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    console.error(`FAIL ${suite.name} tests exited with ${result.status}`);
    process.exit(result.status ?? 1);
  }
}
console.log(`\nAll ${suites.length} workspace package test suite(s) passed.`);
