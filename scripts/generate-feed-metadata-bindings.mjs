#!/usr/bin/env node
// Generates typed feed metadata bindings from the canonical JSON schemas
// (v1 and v2). Output is deterministic (no timestamps). Use --check in CI to
// fail on drift: editing a schema without regenerating fails the check.
// Usage: node scripts/generate-feed-metadata-bindings.mjs [--check]
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';

const TARGETS = [
  {
    schema: 'packages/sdk-bindings/schema/feed-metadata.schema.json',
    out: 'packages/sdk-bindings/src/generated/feedMetadata.ts',
    prefix: 'FEED_METADATA',
    guard: 'isFeedMetadata',
  },
  {
    schema: 'packages/sdk-bindings/schema/feed-metadata.v2.schema.json',
    out: 'packages/sdk-bindings/src/generated/feedMetadataV2.ts',
    prefix: 'FEED_METADATA_V2',
    guard: 'isFeedMetadataV2',
  },
];

const pascal = (s) => s[0].toUpperCase() + s.slice(1);
const js = (v) => JSON.stringify(v);

function generate({ schema: schemaPath, prefix, guard }) {
  const schema = JSON.parse(readFileSync(schemaPath, 'utf8'));
  const hash = createHash('sha256').update(JSON.stringify(schema)).digest('hex').slice(0, 16);
  const title = schema.title;

  // Interfaces: root, nested objects / array items, then $defs.
  const interfaces = [];
  const seen = new Set();
  const collect = (name, obj) => {
    if (seen.has(name)) return;
    seen.add(name);
    interfaces.push([name, obj]);
    for (const [prop, p] of Object.entries(obj.properties ?? {})) {
      if (p.type === 'object') collect(name + pascal(prop), p);
      else if (p.type === 'array' && p.items?.type === 'object') {
        collect(name + pascal(prop) + 'Item', p.items);
      }
    }
  };
  collect(title, schema);
  for (const [defName, defObj] of Object.entries(schema.$defs ?? {})) {
    collect(title + pascal(defName), defObj);
  }

  const tsType = (p, parent, prop) => {
    if ('const' in p) return js(p.const);
    if (p.enum) {
      if (parent === title) return pascal(prop);
      return p.enum.map((v) => js(v)).join(' | ');
    }
    if (p.$ref) return title + pascal(p.$ref.split('/').pop());
    if (Array.isArray(p.type)) {
      return p.type.map((t) => tsType({ ...p, type: t }, parent, prop)).join(' | ');
    }
    switch (p.type) {
      case 'string': return 'string';
      case 'integer':
      case 'number': return 'number';
      case 'boolean': return 'boolean';
      case 'null': return 'null';
      case 'object': return parent + pascal(prop);
      case 'array': {
        const items = p.items;
        let inner;
        if (items.type === 'object') inner = parent + pascal(prop) + 'Item';
        else if (items.enum) inner = items.enum.map((v) => js(v)).join(' | ');
        else inner = tsType(items, parent, prop);
        return `Array<${inner}>`;
      }
      default:
        throw new Error(`unsupported schema type for ${prop}: ${JSON.stringify(p)}`);
    }
  };

  const check = (p, varName, parent, prop) => {
    if ('const' in p) return `${varName} === ${js(p.const)}`;
    if (p.enum) return `${js(p.enum)}.includes(${varName} as string)`;
    if (p.$ref) return `validate${title + pascal(p.$ref.split('/').pop())}(${varName})`;
    if (Array.isArray(p.type)) {
      return `(${p.type.map((t) => check({ ...p, type: t }, varName, parent, prop)).join(' || ')})`;
    }
    switch (p.type) {
      case 'string': {
        const c = [`typeof ${varName} === 'string'`];
        if (p.pattern) c.push(`new RegExp(${js(p.pattern)}).test(${varName} as string)`);
        if (p.minLength !== undefined) c.push(`(${varName} as string).length >= ${p.minLength}`);
        if (p.maxLength !== undefined) c.push(`(${varName} as string).length <= ${p.maxLength}`);
        if (p.format === 'date-time') c.push(`!Number.isNaN(Date.parse(${varName} as string))`);
        return c.join(' && ');
      }
      case 'integer': {
        const c = [`Number.isInteger(${varName})`];
        if (p.minimum !== undefined) c.push(`(${varName} as number) >= ${p.minimum}`);
        if (p.maximum !== undefined) c.push(`(${varName} as number) <= ${p.maximum}`);
        return c.join(' && ');
      }
      case 'number': {
        const c = [`typeof ${varName} === 'number'`];
        if (p.minimum !== undefined) c.push(`(${varName} as number) >= ${p.minimum}`);
        if (p.maximum !== undefined) c.push(`(${varName} as number) <= ${p.maximum}`);
        return c.join(' && ');
      }
      case 'boolean': return `typeof ${varName} === 'boolean'`;
      case 'null': return `${varName} === null`;
      case 'object': return `validate${parent + pascal(prop)}(${varName})`;
      case 'array': {
        const c = [`Array.isArray(${varName})`];
        if (p.minItems) c.push(`(${varName} as unknown[]).length >= ${p.minItems}`);
        if (p.maxItems !== undefined) c.push(`(${varName} as unknown[]).length <= ${p.maxItems}`);
        if (p.uniqueItems) {
          c.push(`new Set(${varName} as unknown[]).size === (${varName} as unknown[]).length`);
        }
        const inner = p.items.type === 'object'
          ? `validate${parent + pascal(prop)}Item(i)`
          : check(p.items, 'i', parent, prop);
        c.push(`(${varName} as unknown[]).every((i) => ${inner})`);
        return c.join(' && ');
      }
      default:
        throw new Error(`unsupported schema type for ${prop}: ${JSON.stringify(p)}`);
    }
  };

  const L = [];
  L.push('// AUTO-GENERATED by scripts/generate-feed-metadata-bindings.mjs. DO NOT EDIT.');
  L.push(`// Source: ${schemaPath} (schema version ${schema['x-schemaVersion']}, sha256:${hash})`);
  L.push('');
  L.push(`export const ${prefix}_SCHEMA_VERSION = ${schema['x-schemaVersion']} as const;`);
  L.push(`export const ${prefix}_SCHEMA_HASH = '${hash}' as const;`);
  L.push('');
  for (const [prop, p] of Object.entries(schema.properties)) {
    if (p.enum) L.push(`export type ${pascal(prop)} = ${p.enum.map((v) => js(v)).join(' | ')};`);
  }
  L.push('');
  for (const [name, obj] of interfaces) {
    const required = new Set(obj.required ?? []);
    L.push(`export interface ${name} {`);
    for (const [prop, p] of Object.entries(obj.properties ?? {})) {
      if (p.description) L.push(`  /** ${p.description} */`);
      L.push(`  ${prop}${required.has(prop) ? '' : '?'}: ${tsType(p, name, prop)};`);
    }
    L.push('}');
    L.push('');
  }
  const names = Object.keys(schema.properties);
  const required = schema.required ?? [];
  L.push(`export const ${prefix}_FIELDS = ${js(names)} as const;`);
  L.push(`export const ${prefix}_REQUIRED = ${js(required)} as const;`);
  L.push('');

  const validator = (name, obj, exportedName) => {
    const lines = [];
    lines.push(`export function ${exportedName}(v: unknown): v is ${name} {`);
    lines.push("  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;");
    lines.push('  const o = v as Record<string, unknown>;');
    // The v2 reader policy ignores unknown optional fields within the major
    // version; schemas without x-compatibility reject unknown fields.
    if (obj.additionalProperties === false && !(name === title && schema['x-compatibility'])) {
      if (name === title) {
        lines.push(`  for (const k of Object.keys(o)) if (!(${prefix}_FIELDS as readonly string[]).includes(k)) return false;`);
      } else {
        lines.push(`  for (const k of Object.keys(o)) if (!${js(Object.keys(obj.properties ?? {}))}.includes(k)) return false;`);
      }
    }
    if (name === title) {
      lines.push(`  for (const k of ${prefix}_REQUIRED) if (o[k] === undefined) return false;`);
    } else if ((obj.required ?? []).length > 0) {
      lines.push(`  for (const k of ${js(obj.required)}) if (o[k] === undefined) return false;`);
    }
    for (const [prop, p] of Object.entries(obj.properties ?? {})) {
      lines.push(`  { const x = o.${prop}; if (x !== undefined && !(${check(p, 'x', name, prop)})) return false; }`);
    }
    lines.push('  return true;');
    lines.push('}');
    return lines;
  };

  for (const [name, obj] of interfaces) {
    if (name === title) continue;
    L.push(...validator(name, obj, `validate${name}`));
    L.push('');
  }
  L.push('/** Runtime guard matching the schema constraints. */');
  L.push(...validator(title, schema, guard));
  return L.join('\n') + '\n';
}

let drift = false;
for (const target of TARGETS) {
  const out = generate(target);
  if (process.argv.includes('--check')) {
    if (!existsSync(target.out) || readFileSync(target.out, 'utf8') !== out) {
      console.error(`${target.out} is out of date; run: node scripts/generate-feed-metadata-bindings.mjs`);
      drift = true;
    }
  } else {
    writeFileSync(target.out, out);
    console.log(`wrote ${target.out}`);
  }
}
if (drift) process.exit(1);
if (process.argv.includes('--check')) console.log('feed metadata bindings up to date');
