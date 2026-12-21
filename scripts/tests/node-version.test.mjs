import assert from 'node:assert/strict';
import test from 'node:test';
import { checkNodeVersion } from '../check-node-version.mjs';

test('accepts node-version-file and matching images', () => {
  const errors = checkNodeVersion({
    nvmrc: '26\n',
    workflows: { 'ci.yml': '      - uses: actions/setup-node@v6\n        with:\n          node-version-file: .nvmrc\n' },
    images: { 'api/Dockerfile': 'FROM node:26-alpine AS builder\n', 'k8s/job.yaml': '  image: node:26-slim\n' },
  });
  assert.deepEqual(errors, []);
});

test('rejects hard-coded workflow versions and drifting images', () => {
  const errors = checkNodeVersion({
    nvmrc: '26',
    workflows: { 'ci.yml': "env:\n  NODE_VERSION: '20'\n        with:\n          node-version: '20'\n" },
    images: { 'api/Dockerfile': 'FROM node:20-alpine\n' },
  });
  assert.equal(errors.length, 3);
  assert.match(errors[2], /node:20, \.nvmrc says 26/);
});
