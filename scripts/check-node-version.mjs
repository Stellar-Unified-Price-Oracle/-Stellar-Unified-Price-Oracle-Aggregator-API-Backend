#!/usr/bin/env node
/**
 * .nvmrc is the single source of the Node.js major. Workflows must read it via
 * setup-node's node-version-file, and every node base image in the Dockerfiles
 * and k8s manifests must use the same major.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function checkNodeVersion({ nvmrc, workflows, images }) {
  const errors = [];
  const major = nvmrc.trim().replace(/^v/, '').split('.')[0];
  if (!/^\d+$/.test(major)) {
    errors.push(`NVMRC_INVALID .nvmrc must hold a Node major, got "${nvmrc.trim()}"`);
    return errors;
  }
  for (const [file, text] of Object.entries(workflows)) {
    text.split('\n').forEach((line, i) => {
      if (/^\s*node-version\s*:/.test(line)) {
        errors.push(`WORKFLOW_NODE_VERSION ${file}:${i + 1} use "node-version-file: .nvmrc" instead of node-version`);
      }
      if (/^\s*NODE_VERSION\s*:/.test(line)) {
        errors.push(`WORKFLOW_NODE_VERSION ${file}:${i + 1} remove NODE_VERSION; setup-node reads .nvmrc`);
      }
    });
  }
  for (const [file, text] of Object.entries(images)) {
    text.split('\n').forEach((line, i) => {
      const match = line.match(/\bnode:(\d+)(?:[.\-@]|\s|$)/);
      if (match && match[1] !== major) {
        errors.push(`IMAGE_NODE_VERSION ${file}:${i + 1} uses node:${match[1]}, .nvmrc says ${major}`);
      }
    });
  }
  return errors;
}

function walk(dir, predicate, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, predicate, out);
    else if (predicate(entry.name)) out.push(full);
  }
  return out;
}

function main() {
  const nvmrc = readFileSync(path.join(ROOT, '.nvmrc'), 'utf8');
  const wfDir = path.join(ROOT, '.github/workflows');
  const workflows = Object.fromEntries(
    readdirSync(wfDir)
      .filter((f) => /\.ya?ml$/.test(f))
      .map((f) => [`.github/workflows/${f}`, readFileSync(path.join(wfDir, f), 'utf8')]),
  );
  const imageFiles = [
    ...walk(ROOT, (name) => /^Dockerfile/.test(name)),
    ...walk(path.join(ROOT, 'k8s'), (name) => /\.ya?ml$/.test(name)),
  ];
  const images = Object.fromEntries(
    imageFiles.map((f) => [path.relative(ROOT, f), readFileSync(f, 'utf8')]),
  );
  const errors = checkNodeVersion({ nvmrc, workflows, images });
  if (errors.length > 0) {
    for (const error of errors) console.error(error);
    return 1;
  }
  console.log(`node version consistent: Node ${nvmrc.trim()} from .nvmrc`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main();
}
