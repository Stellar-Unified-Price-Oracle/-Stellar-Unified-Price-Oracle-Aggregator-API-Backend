#!/usr/bin/env node
// Issues #1064/#1065 — derive each service's runtime workspace packages from
// the workspace graph and fail CI if its Dockerfile does not copy every one
// of them (package.json + dist) into the runtime stage, installs more than
// its own dependency closure, or runs as root. A new workspace dependency
// therefore cannot be silently forgotten in the image again.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const readJson = (rel) => JSON.parse(read(rel));

// Map workspace package name -> directory, from the root workspaces globs.
const workspaceDirs = new Map();
for (const entry of fs.readdirSync(path.join(root, 'packages'), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const rel = `packages/${entry.name}`;
  if (fs.existsSync(path.join(root, rel, 'package.json'))) {
    workspaceDirs.set(readJson(`${rel}/package.json`).name, rel);
  }
}
for (const rel of ['api', 'services/aggregator']) {
  workspaceDirs.set(readJson(`${rel}/package.json`).name, rel);
}

const services = [
  { dir: 'api', dockerfile: 'api/Dockerfile' },
  { dir: 'services/aggregator', dockerfile: 'services/aggregator/Dockerfile' },
];

const failures = [];
for (const service of services) {
  const pkg = readJson(`${service.dir}/package.json`);
  const runtimeWorkspaces = Object.keys(pkg.dependencies ?? {}).filter((name) =>
    workspaceDirs.has(name),
  );
  const dockerfile = read(service.dockerfile);
  const runtimeStage = dockerfile.slice(dockerfile.lastIndexOf('FROM '));

  for (const name of runtimeWorkspaces) {
    const dir = workspaceDirs.get(name);
    if (!runtimeStage.includes(`COPY ${dir}/package.json ${dir}/`)) {
      failures.push(`${service.dockerfile}: runtime stage does not copy ${dir}/package.json (${name})`);
    }
    if (!runtimeStage.includes(`COPY --from=builder /app/${dir}/dist ${dir}/dist`)) {
      failures.push(`${service.dockerfile}: runtime stage does not copy ${dir}/dist (${name})`);
    }
  }

  // Every workspace manifest must be present for lockfile resolution.
  for (const [name, dir] of workspaceDirs) {
    if (!runtimeStage.includes(`COPY ${dir}/package.json ${dir}/`)) {
      failures.push(`${service.dockerfile}: missing workspace manifest ${dir}/package.json (${name})`);
    }
  }

  if (!runtimeStage.includes(`--workspace=${pkg.name}`) ||
      !runtimeStage.includes('--include-workspace-root=false')) {
    failures.push(
      `${service.dockerfile}: runtime install must be scoped with ` +
      `--workspace=${pkg.name} --include-workspace-root=false`,
    );
  }
  if (!/^USER\s+(?!root\b|0\b)\S+/m.test(runtimeStage)) {
    failures.push(`${service.dockerfile}: runtime stage has no non-root USER`);
  }
  console.log(
    `ok   ${service.dockerfile}: runtime workspaces = ${runtimeWorkspaces.join(', ')}`,
  );
}

if (failures.length > 0) {
  for (const f of failures) console.error(`FAIL ${f}`);
  console.error(`\n${failures.length} docker workspace failure(s) (issues #1064/#1065)`);
  process.exit(1);
}
console.log('All docker workspace checks passed.');
