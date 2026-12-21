**Owner:** Platform Operations
**Review date:** 2026-10-21

# History backfill & gap detection

Issue #421. Keeps `price_history` continuous and complete so VWAP/EMA consumers
and audits can trust it.

## Gap detection

`api/scripts/detect-history-gaps.ts` (`npm run history:gaps`, run from `api/`)
scans `price_history`, groups snapshots per asset, and flags every interval that
is longer than `1.5 x HISTORY_EXPECTED_INTERVAL_SEC`.

| Env var | Default | Meaning |
| --- | --- | --- |
| `HISTORY_EXPECTED_INTERVAL_SEC` | `60` | expected cadence between snapshots |
| `HISTORY_GAP_ALERT_SEC` | `900` | gap size that escalates to an alert / non-zero exit |
| `HISTORY_LOOKBACK_DAYS` | `7` | window scanned when `--since` is omitted |

```sh
cd api
npm run history:gaps                       # human-readable, last 7 days
npm run history:gaps -- --asset BTC --json  # machine-readable, one asset
npm run history:gaps -- --since 2026-01-01
```

Exit `0` = clean, `1` = a gap exceeded `HISTORY_GAP_ALERT_SEC`, `2` = usage or
connection error.

## Alerting

`.github/workflows/history-gap-detection.yml` runs the detector hourly against
`secrets.HISTORY_DATABASE_URL`. A gap over threshold (detector exit `1`) fails
the job and opens a `data` / `alert` issue with the offending window and the
backfill command. While such an issue is open, later runs that still see a gap
comment on it instead of opening a new one. The first clean run (detector exit
`0`) closes every open gap alert automatically. Any other failure — `npm ci`, a missing secret, a database
connection error (exit `2`) — fails the job without opening a gap issue, so
check the run log rather than backfilling. Wire
the same script into Prometheus (via a `textfile` collector emitting
`price_history_max_gap_seconds`) if you prefer alerting through Alertmanager.

## Backfill

`api/scripts/backfill-history.ts` (`npm run history:backfill`) replays source
`history-<asset>.json` snapshot files into `price_history`. Inserts are
idempotent through the unique `(asset, source, timestamp)` index.

```sh
cd api
npm run history:backfill -- --asset BTC --from 1719378000 --to 1719378600
npm run history:backfill -- --asset BTC --dry-run
npm run history:backfill -- --all            # replay every source file
```

## Standard recovery loop

1. `npm run history:gaps` reports a gap for asset `X` between `t0` and `t1`.
2. `npm run history:backfill -- --asset X --from t0 --to t1`.
3. `npm run history:gaps -- --asset X` to confirm the gap is closed.
4. If source files do not cover the window, request a re-fetch from the upstream
   provider or accept the gap with a documented note in the audit log.

## Helper tools

Wrappers around the two scripts above. All of them read `DATABASE_URL`.

| Command | Script | What it does |
| --- | --- | --- |
| `npm run diagnose:gaps [-- --verbose]` | `scripts/diagnose-history-gaps.mjs` | Checks DB connectivity, available `history-*.json` files, current gaps and open gap issues, and prints suggested backfill commands |
| `npm run fix:gaps -- --detect` | `scripts/fix-history-gaps.mjs` | Lists current gaps with a backfill command for each |
| `npm run fix:gaps -- --fix BTC --from t0 --to t1 [--dry-run]` | `scripts/fix-history-gaps.mjs` | Backfills one asset and window |
| `npm run extract:gap-report -- <run-id-or-url>` | `scripts/extract-gap-report.mjs` | Pulls the gap report out of a `history-gap-detection` run log as a markdown table (needs `gh`) |
| `./scripts/fix-history-gaps.sh [--asset BTC] [--since YYYY-MM-DD] [--backfill]` | `scripts/fix-history-gaps.sh` | Shell variant: detect, then optionally backfill everything found |

`node scripts/test-gap-tools.mjs --skip-db` smoke-tests these wrappers without a
database.

Records of individual gap incidents live in [gap-records/](gap-records/), and
the alert response is in [history-gap-alert.md](history-gap-alert.md).
