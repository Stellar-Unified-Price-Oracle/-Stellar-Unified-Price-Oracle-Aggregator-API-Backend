# npm audit triage — 2026-12-17

`npm audit --audit-level=high` passes. Every advisory still reported is
moderate and has a dated decision in
[`npm-audit-triage.json`](npm-audit-triage.json), enforced by
`scripts/check-npm-audit-triage.mjs` in the `SCA — npm audit` job. That check
fails on any high or critical advisory, on any advisory with no entry, and on
an entry past its `reviewBy` date.

## Method

Findings were split by whether the vulnerable code runs in a deployed
service (runtime) or only in local and CI tooling (dev). Remediation was
staged so that test regressions could be told apart from breakage that
already existed:

1. Runtime fixes that don't break anything (`npm audit fix --omit=dev`).
2. Reviewed major bumps: `zod` and `toml`.
3. Dev tooling: `npm audit fix`, then `vitest` and `testcontainers`.

`main` was already red at the baseline (147 aggregator and 208 API
TypeScript errors, plus 71 aggregator and 245 API failing tests, caused by
modules that are referenced but missing). A green build was not possible
first, so after each stage the exact set of type errors and failing test IDs
was compared with the baseline. Every stage matched it exactly: no new
failures and no changed results.

## Runtime-reachable advisories (fixed)

| Package | From → to | Advisories | Why it matters |
|---|---|---|---|
| follow-redirects | 1.16.0 → 1.16.3 | GHSA-q3jh-wrc6-jgq8, GHSA-8r9p-f939-6h3c, GHSA-mrwp-f3q8-3g9p | axios in the aggregator sends provider API keys; they could leak on a cross-origin redirect. Pinned with `overrides: ^1.16.2`. |
| ws | 8.21.3 → 8.23.3 | GHSA-37g9-w4hg-h9qr | Both WebSocket servers (3001, 4001). Direct range raised to `^8.23.0`. |
| zod | 3.25.76 → 4.6.7 (major) | GHSA-mrhx-c7xc-m3w5 | Validates every request body/query and the aggregator config. See below. |
| toml | 4.3.0 → 5.0.1 (major, via `overrides`) | GHSA-4qx8-w7c3-pj3p, GHSA-9j65-hcg3-gc64, GHSA-9qmh-m7c6-f92p, GHSA-h895-cgqg-jf52 | Only used by `@stellar/stellar-sdk`'s `StellarToml` resolver, which no service calls. Fixed anyway, so the SDK doesn't have to jump 12 → 17. |
| undici | 6.28.1 → 6.29.2 | 5 advisories incl. GHSA-2m5v-pch6-74hx (TLS validation bypass) | API outbound HTTP. Range and override raised to `^6.29.1`. |
| proxy-addr, body-parser | 2.0.7 → 2.0.8, → 1.20.9 | GHSA-jqcg-44mw-7w3h (critical), GHSA-27r3-jxmh-p828 | Express request handling (`trust proxy`, body parsing). |
| @grpc/grpc-js | → 1.14.7 | GHSA-m9gg-hp2v-232j, GHSA-f596-whhp-79r4 | OTLP exporter transport. |
| systeminformation, qs, fast-uri, uuid, semver | patch updates | various | Transitive. |

### zod 3 → 4

- `errorMap` became `{ error }`. `invalid_type_error` became an `error`
  function that still falls back to the default message when the value is
  missing, as v3 did.
- Single-argument `z.record(v)` became `z.record(z.string(), v)`.
- `ZodTypeDef` was removed from the generic signatures.
- `formatZodErrors` (in `price-serving/validation.ts`) builds the API's 400
  response text. It now maps the v4 issue codes (`invalid_value`,
  `invalid_format`, `origin`) and works out `received` itself, so responses
  keep the format they had. The only visible difference is zod's built-in
  wording inside `invalid_format` messages (for example, `Invalid url` is now
  `Invalid URL`).
- No schema puts `.default()` after a transform. In v4 that ordering would
  skip the transform.

## Dev-only advisories (fixed)

| Package | From → to | Advisories |
|---|---|---|
| vite | 8.3.0 → 8.4.4 | critical (launch-editor) |
| vitest, @vitest/mocker, @vitest/coverage-v8 | 4.1.11 → 4.1.12 | GHSA-qxg6-89mg-rqv8, GHSA-xp26-3454-mjgp |
| cross-spawn, markdown-it, source-map-js | patch updates | critical / high |
| testcontainers, @testcontainers/{postgresql,redis} | 10.21 → 12.2.3 (major) | via archiver/glob and dockerode/uuid. v11+ requires an explicit image, so the e2e harness pins the images v10 defaulted to (`postgres:13.3-alpine`, `redis:7.2`). Smoke-tested by starting both containers. |

## Remaining moderate findings (accepted until review)

See the JSON file for the full reasoning. In short:

- **OpenTelemetry instrumentations** (GHSA-3v2p-hm54-8qcq,
  GHSA-qqmp-wf37-98f9). Runtime, but only when `TRACING_ENABLED=true`, which
  is `false` in every k8s overlay. The fix requires the OTel 0.85 / core 3
  migration, tracked as its own change.
- **glob / minimatch via swagger-jsdoc** (GHSA-3g3m-2fjr-6pw4,
  GHSA-qxr8-q827-836c, GHSA-c6wh-w8c3-cv3g, GHSA-g3hv-75wg-m249,
  GHSA-c859-jr93-m5j4). Not reachable, because swagger-jsdoc runs with
  `apis: []`. Every swagger-jsdoc release is flagged, and npm's suggested
  "fix" is a downgrade to 6.2.8 that brings in older glob and `inflight`, so
  it was not applied.
- **minimatch via typedoc**. A dev tool that runs on repo-controlled
  config. The only fix npm offers is a downgrade to typedoc 0.23.

Review by **2027-03-17**.
