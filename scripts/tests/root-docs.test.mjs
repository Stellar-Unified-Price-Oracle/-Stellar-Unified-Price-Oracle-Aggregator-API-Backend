import assert from 'node:assert/strict';
import test from 'node:test';
import { findDisallowedRootDocs } from '../check-root-docs.mjs';

test('allows the allowlisted root docs and nested docs', () => {
  const files = ['README.md', 'AGENTS.md', 'SECURITY.md', 'DEPLOY.md', 'CONTRIBUTING.md', 'CHANGELOG.md', 'docs/anything.md', 'package.json'];
  assert.deepEqual(findDisallowedRootDocs(files), []);
});

test('rejects other root-level markdown and text summaries', () => {
  const files = ['README.md', 'FIX_SUMMARY.md', 'GET_STARTED.txt', 'docs/ok.md'];
  assert.deepEqual(findDisallowedRootDocs(files), ['FIX_SUMMARY.md', 'GET_STARTED.txt']);
});
