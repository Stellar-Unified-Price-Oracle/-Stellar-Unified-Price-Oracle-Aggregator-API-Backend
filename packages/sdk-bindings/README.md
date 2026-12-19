# @stellar-oracle/sdk-bindings

Owner: Developer ecosystem and integration.

## Typed feed metadata bindings

`schema/feed-metadata.schema.json` (v1) and `schema/feed-metadata.v2.schema.json` (v2) are the canonical feed metadata schemas. `src/generated/feedMetadata.ts` and `src/generated/feedMetadataV2.ts` are generated from them (types, field lists, and `isFeedMetadata` / `isFeedMetadataV2` runtime guards). Output is deterministic: no timestamps, and a schema hash is embedded. The package builds to `dist/` (`main: ./dist/index.js`, `types: ./dist/index.d.ts`) so compiled consumers can `require`/`import` it; `npm run build:packages` builds it with the other workspace packages and `npm run test:packages` runs its tests in CI.

```
node scripts/generate-feed-metadata-bindings.mjs          # regenerate
node scripts/generate-feed-metadata-bindings.mjs --check  # CI: fail on drift
npm run test:packages   # builds dist, then runs this package's tests
```

### Compatibility rules
- Additive changes (new optional field, new enum member) are minor; bump `x-schemaVersion` only for breaking changes (removing/renaming a field, narrowing a type, making a field required).
- The test suite pins the required field set, so removing one fails CI.
- Publishing: consumers import from `@stellar-oracle/sdk-bindings`; version the package with the schema version.

### Operations
- Monitoring: run the `--check` command in CI on any change touching the schema or the generated file.
- Rollout: change schema, regenerate, commit both together.
- Rollback: revert schema and generated files together; no runtime service depends on the bindings yet, so consumers upgrade by importing the built package.

## Checkpoint recovery
See `src/checkpoint.ts` (added separately, documented in `CHECKPOINT.md`).
