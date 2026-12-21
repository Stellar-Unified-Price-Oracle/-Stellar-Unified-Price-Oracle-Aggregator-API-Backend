#!/usr/bin/env node
// cargo audit has no expiry for ignored advisories. This fails CI when an
// ignore in contracts/price-oracle/.cargo/audit.toml has no reason, no
// `review-by: YYYY-MM-DD`, or a review date in the past. An ignore takes the
// comment block directly above it (consecutive ignores share one block).

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILE = 'contracts/price-oracle/.cargo/audit.toml';
const today = new Date().toISOString().slice(0, 10);

const lines = fs.readFileSync(path.join(root, FILE), 'utf8').split('\n');
const start = lines.findIndex((l) => /^\s*ignore\s*=\s*\[/.test(l));
if (start === -1) {
  console.log(`${FILE}: no ignores`);
  process.exit(0);
}

const failures = [];
let block = [];
let lastWasComment = false;
let count = 0;
for (const line of lines.slice(start + 1)) {
  if (/^\s*\]/.test(line)) break;
  const comment = line.match(/^\s*#\s?(.*)$/);
  if (comment) {
    if (!lastWasComment) block = [];
    block.push(comment[1]);
    lastWasComment = true;
    continue;
  }
  lastWasComment = false;
  const id = line.match(/"(RUSTSEC-\d{4}-\d{4})"/)?.[1];
  if (!id) continue;
  count += 1;
  const text = block.join(' ');
  const reviewBy = text.match(/review-by:\s*(\d{4}-\d{2}-\d{2})/)?.[1];
  const reason = text.replace(/review-by:\s*\S+/, '').trim();
  if (!reason) failures.push(`${id}: no reason`);
  if (!reviewBy) failures.push(`${id}: no review-by date`);
  else if (reviewBy < today) failures.push(`${id}: review-by ${reviewBy} has passed; re-review it`);
}

if (failures.length) {
  for (const f of failures) console.error(`::error file=${FILE}::${f}`);
  process.exit(1);
}
console.log(`${FILE}: ${count} ignore(s), each with a reason and a current review-by date`);
