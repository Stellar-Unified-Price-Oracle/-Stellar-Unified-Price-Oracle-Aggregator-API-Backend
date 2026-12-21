#!/usr/bin/env node
// Fails unless every advisory `npm audit` reports is either fixed or has a
// current triage decision in docs/security/npm-audit-triage.json.
// High and critical advisories always fail; they cannot be triaged away.
//
//   node scripts/check-npm-audit-triage.mjs                run npm audit in the repo root
//   node scripts/check-npm-audit-triage.mjs audit.json     check a saved `npm audit --json`

import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TRIAGE = 'docs/security/npm-audit-triage.json';

function loadAudit() {
  if (process.argv[2]) return JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  try {
    return JSON.parse(execFileSync('npm', ['audit', '--json'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 }));
  } catch (err) {
    if (err.stdout) return JSON.parse(err.stdout);
    throw err;
  }
}

const audit = loadAudit();
const triage = JSON.parse(fs.readFileSync(path.join(root, TRIAGE), 'utf8'));
const today = new Date().toISOString().slice(0, 10);
const decisions = new Map(triage.advisories.map((a) => [a.id, a]));

const found = new Map();
for (const vuln of Object.values(audit.vulnerabilities ?? {})) {
  for (const via of vuln.via) {
    if (typeof via !== 'object') continue;
    const id = via.url.split('/').pop();
    if (!found.has(id)) found.set(id, { ...via, id });
  }
}

const failures = [];
for (const adv of found.values()) {
  const label = `${adv.id} ${adv.name} (${adv.severity}): ${adv.title}`;
  if (adv.severity === 'high' || adv.severity === 'critical') {
    failures.push(`${label} — ${adv.severity} findings must be fixed, not triaged`);
    continue;
  }
  const d = decisions.get(adv.id);
  if (!d) failures.push(`${label} — no triage decision in ${TRIAGE}`);
  else if (!d.reviewBy || d.reviewBy < today) failures.push(`${label} — triage expired on ${d.reviewBy}; re-review it`);
}

for (const id of decisions.keys()) {
  if (!found.has(id)) console.log(`::notice::${id} is no longer reported by npm audit; remove it from ${TRIAGE}`);
}

if (failures.length) {
  for (const f of failures) console.error(`::error::${f}`);
  process.exit(1);
}
console.log(`npm audit triage OK: ${found.size} advisory(ies), all with a current triage decision`);
