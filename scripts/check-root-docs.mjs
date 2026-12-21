#!/usr/bin/env node
/**
 * Keeps the repository root free of ad-hoc summary documents. Only the
 * allowlisted docs may live at the root; everything else belongs in docs/
 * (runbooks in docs/runbooks/).
 */
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const ALLOWED_ROOT_DOCS = new Set([
  'README.md',
  'AGENTS.md',
  'SECURITY.md',
  'DEPLOY.md',
  'CONTRIBUTING.md',
  'CHANGELOG.md',
]);

const DOC_PATTERN = /\.(md|markdown|txt)$/i;

export function findDisallowedRootDocs(files) {
  return files
    .filter((file) => !file.includes('/') && DOC_PATTERN.test(file))
    .filter((file) => !ALLOWED_ROOT_DOCS.has(file))
    .sort();
}

function rootFiles() {
  try {
    return execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
      .split('\n')
      .filter(Boolean);
  } catch {
    return readdirSync(ROOT, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
  }
}

function main() {
  const offenders = findDisallowedRootDocs(rootFiles());
  if (offenders.length > 0) {
    for (const file of offenders) {
      console.error(`ROOT_DOC_NOT_ALLOWED ${file}: move it under docs/ (runbooks go in docs/runbooks/)`);
    }
    console.error(`\nAllowed at the root: ${[...ALLOWED_ROOT_DOCS].join(', ')}`);
    return 1;
  }
  console.log('root docs valid: only allowlisted documents at the repository root');
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main();
}
