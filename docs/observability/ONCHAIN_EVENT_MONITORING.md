# On-Chain Event Monitoring & Alerting (#417)

**Goal:** alert on contract events that indicate problems.

The Soroban oracle contract is the source of truth. Its events — price
submissions, governance changes, upgrades — are the ground truth for whether the
system is actually doing its job on-chain, regardless of what the off-chain
aggregator's own metrics say. A silent divergence between "the aggregator thinks
it published" and "the contract emitted an event" is exactly the failure class
this monitoring exists to catch.

## Event stream into the observability stack

The **on-chain event exporter**
(`services/aggregator/src/onchain-events/exporter.ts`) runs inside the
aggregator. Every `ONCHAIN_EXPORTER_POLL_MS` (default 15s) it calls Soroban RPC
`getEvents` for `CONTRACT_ID`, starting at the latest ledger on boot (or
`ONCHAIN_EXPORTER_START_LEDGER`) and then following the paging cursor. Each
event is decoded by `onchain-events/decoder.ts` (the leading topic is the
snake_case event name from `contracts/price-oracle/src/events.rs`). Events from
failed contract calls are skipped. The series are served on the aggregator's
`/metrics` (port 4002), which the aggregator ServiceMonitor already scrapes.

The exporter is off when `CONTRACT_ID` is empty or
`ONCHAIN_EXPORTER_ENABLED=false`; `OnChainExporterAbsent` fires in that case.

| Contract event | Metric | Labels |
|----------------|--------|--------|
| `price_submitted`, `batch_entry_applied` | `onchain_price_submissions_total` (counter) | `asset`\* |
| `price_submitted`, `batch_entry_applied` | `onchain_last_submission_ledger` (gauge) | `asset`\* |
| governance, admin and configuration events (`governance_*`, `gov_*`, `proposal_*`, `multi_sig_*`, `admin_transfer_*`, `signer_*`, `threshold_set`, `paused`/`unpaused`, `feed_paused`/`feed_unpaused`, `write_path_*`, `source_added`/`source_removed`, `upgrade_proposed`/`upgrade_approved`, `canary_set`/`canary_promoted`, fee, whitelist and catalog changes; full list in `decoder.ts`) | `onchain_governance_events_total` (counter) | `kind` (event name) |
| `upgrade_executed` (WASM hash change), `implementation_updated` (proxy target change) | `onchain_upgrade_events_total` (counter) | `kind`, `from_hash`, `to_hash` (first 12 hex chars / address chars; `from_hash` is `unknown` until the exporter has seen an upgrade since it started) |
| any event | `onchain_events_processed_total` (counter) | `event_type` (known names, else `other`) |
| undecodable event | `onchain_event_decode_failures_total` (counter) | — |
| exporter itself | `onchain_exporter_ledger_lag` (gauge) | — |
| exporter itself | `onchain_exporter_last_success_timestamp` (gauge, unix seconds) | — |
| exporter itself | `onchain_exporter_poll_errors_total` (counter) | — |

\* `asset` goes through `sanitizeAssetLabel`, the curated allow-list from
`docs/observability/METRICS_CARDINALITY.md` (#414); unknown pairs collapse to
`asset="other"`.

`ttl_extended`, staking, slashing and evidence events are counted only in
`onchain_events_processed_total`. Governance and upgrade events are also logged
with ledger and tx hash. Raw event bodies never become metric labels.

After 5 consecutive failed polls the exporter logs an error and restarts from
the latest ledger, so a long RPC outage can skip events; the
`OnChainExporterStalled` alert covers that window.

## Alerts

See `k8s/base/onchain-events-prometheus-rules.yaml`:

- **`OnChainExporterAbsent`** — `absent(onchain_exporter_last_success_timestamp)`
  for 10m. `critical`: the aggregator is down, `CONTRACT_ID` is unset, the
  exporter is disabled, or it has never completed a poll. Without this, every
  rule below would evaluate against empty series and stay silent.
- **`OnChainExporterStalled`** — `time() - onchain_exporter_last_success_timestamp
  > 300` or `onchain_exporter_ledger_lag > 120`. The monitor itself is blind;
  treat all other on-chain alerts as unreliable until cleared.
- **`OnChainSubmissionGap`** — no submission event for an asset in 15m when it
  was active in the last 6h. `critical`: the contract is not receiving prices.
- **`OnChainSubmissionGapAllAssets`** — zero submissions across **all** assets
  for 15m → page immediately; the publishing path is fully down.
- **`OnChainGovernanceChange`** — any `onchain_governance_events_total` increase.
  `warning`, always routed to the security channel. Expected changes are
  acknowledged; unexpected ones are an incident (possible key compromise —
  cross-reference `docs/KEY_MANAGEMENT.md`).
- **`OnChainContractUpgraded`** — any `onchain_upgrade_events_total` increase →
  `critical`. Correlate `to_hash` with the release that was supposed to ship
  (`docs/CONTRACT_UPGRADE_GOVERNANCE.md`).
- **`OnChainVsAggregatorDivergence`** — the aggregator's
  `contract_submissions_total{status=~".*success"}` is increasing but
  `onchain_price_submissions_total` is flat over 15m. Indicates dropped txs, RPC
  issues, or the exporter watching a different contract. The aggregator's
  submission counter has no `asset` label, so this rule is service-wide.

`scripts/check-prometheus-rule-metrics.mjs` runs in CI and fails if any rule in
`k8s/**/prometheus*.yaml` references a metric that no code in the repo exports
and no known third-party exporter produces.

## Correlating events with aggregator and DB state

Correlation is done on three shared keys so an operator can pivot across signals:

1. **`asset`** — common label across `onchain_*`, aggregator
   (`oracle_source_*`, `price_*`), and DB freshness metrics. Dashboard rows are
   grouped by asset so an on-chain gap lines up with the aggregator and DB
   panels for the same pair.
2. **Ledger / tx hash** — governance and upgrade events are logged with their
   `ledger` and tx hash; the aggregator's publish attempt logs carry the same tx hash
   and target ledger, so a join on tx hash reconstructs the full
   attempt → submission → confirmation path.
3. **DB check** — not built yet. A planned `onchain_state` table (last on-chain
   price + ledger per asset) and an `OnChainVsDbMismatch` reconciliation alert
   do not exist; the exporter only produces metrics and logs today.

A single Grafana dashboard row per headline asset shows, side by side:
on-chain submission rate & staleness, aggregator publish success, source health,
and DB freshness — so the operator sees immediately which layer broke.
