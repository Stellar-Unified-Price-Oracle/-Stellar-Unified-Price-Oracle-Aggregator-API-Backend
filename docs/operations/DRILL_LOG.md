# Drill Outcome Log

Issue: #627. Scheduled drills keep the full report artifact for 90 days. A
**failing** drill is tracked by one open `drill-outcome` issue per drill type
(`[drill] <drill>: failing`); each later failing run comments on it, and the
next passing run closes it. A **passing** drill opens no issue: the workflow
appends a row to the table below. This page is the human index and the place to
record the values that matter to recovery objectives.

| Date | Drill | Result | RTO / TTR achieved | RPO achieved | Run / issue |
|---|---|---|---|---|---|
| _add on each drill_ | Regional failover (`disaster-recovery-drill.yml`) | | | | |
| _add on each drill_ | Rollback (`rollback.yml`) | | | n/a | |
| _add on each drill_ | Backup/restore (`backup-restore-test.yml`) | | | | |
| _add on each drill_ | Secret rotation (`secret-rotation-drill.yml`) | | n/a | n/a | |
| 2026-10-25 | Backup/restore (`backup-restore-test.yml`) | failure | not measured | not measured | [run 40165774400](https://github.com/Stellar-Unified-Price-Oracle/-Stellar-Unified-Price-Oracle-Aggregator-API-Backend/actions/runs/40165774400) / #861 |
| 2026-11-01 | Backup/restore (`backup-restore-test.yml`) | failure | not measured | not measured | [run 41282975752](https://github.com/Stellar-Unified-Price-Oracle/-Stellar-Unified-Price-Oracle-Aggregator-API-Backend/actions/runs/41282975752) / #896, same root cause as #861, fixed by #983 |
| 2026-11-15 | Backup/restore (`backup-restore-test.yml`) | failure | not measured | not measured | [run 42410884912](https://github.com/Stellar-Unified-Price-Oracle/-Stellar-Unified-Price-Oracle-Aggregator-API-Backend/actions/runs/42410884912) / #955, remediated in PR closing #955 |
| 2026-11-19 | Backup/restore, remediation re-run (local, not scheduled) | pass | 0.9 s | 0 rows lost | PR closing #861 |
| 2026-11-22 | Backup/restore (`backup-restore-test.yml`) | failure | not measured | not measured | [run 44999135600](https://github.com/Stellar-Unified-Price-Oracle/-Stellar-Unified-Price-Oracle-Aggregator-API-Backend/actions/runs/44999135600), `Run restore tester` started in the wrong working directory |
| 2026-11-29 | Backup/restore (`backup-restore-test.yml`) | failure | not measured | not measured | [run 46241119523](https://github.com/Stellar-Unified-Price-Oracle/-Stellar-Unified-Price-Oracle-Aggregator-API-Backend/actions/runs/46241119523), same root cause as 2026-11-22 |
| _add on each drill_ | Chaos engineering (`chaos-engineering.yml`) | | | n/a | |
| 2026-10-25 | Chaos engineering (`chaos-engineering.yml`) | failure | not measured | n/a | [run 40178881197](https://github.com/Stellar-Unified-Price-Oracle/-Stellar-Unified-Price-Oracle-Aggregator-API-Backend/actions/runs/40178881197) / #862 |
| 2026-11-01 | Chaos engineering (`chaos-engineering.yml`) | failure | not measured | n/a | [run 41300387625](https://github.com/Stellar-Unified-Price-Oracle/-Stellar-Unified-Price-Oracle-Aggregator-API-Backend/actions/runs/41300387625) / #898, remediated by #862 |
| 2026-11-15 | Chaos engineering (`chaos-engineering.yml`) | failure | not measured | n/a | [run 43710704270](https://github.com/Stellar-Unified-Price-Oracle/-Stellar-Unified-Price-Oracle-Aggregator-API-Backend/actions/runs/43710704270) / #957, same root cause as #862, fixed by #983 |
| 2026-11-16 | Load tests (`load-tests.yml`) | failure | not measured | n/a | [run 43833447136](https://github.com/Stellar-Unified-Price-Oracle/-Stellar-Unified-Price-Oracle-Aggregator-API-Backend/actions/runs/43833447136) / #961, same root cause as #861, fixed by #983 |
| 2026-11-29 | Chaos engineering (`chaos-engineering.yml`) | success (validation only) | not measured, no cluster | n/a | [run 46265382188](https://github.com/Stellar-Unified-Price-Oracle/-Stellar-Unified-Price-Oracle-Aggregator-API-Backend/actions/runs/46265382188) / #1011 |
| 2026-11-30 | Load tests (`load-tests.yml`) | failure | not measured | n/a | [run 46402682154](https://github.com/Stellar-Unified-Price-Oracle/-Stellar-Unified-Price-Oracle-Aggregator-API-Backend/actions/runs/46402682154) / #1013, API does not compile on `main`, reliability action required (rule 3) |
| 2026-12-26 | Rollback (`rollback.yml`) | pass | 0m 0s simulated TTR | n/a | [run 51927352164](https://github.com/Stellar-Unified-Price-Oracle/-Stellar-Unified-Price-Oracle-Aggregator-API-Backend/actions/runs/51927352164) |
| 2027-01-01 | Secret rotation (`secret-rotation-drill.yml`) | pass | see run | n/a | [run 53170768593](https://github.com/Stellar-Unified-Price-Oracle/-Stellar-Unified-Price-Oracle-Aggregator-API-Backend/actions/runs/53170768593) |
| 2027-01-02 | Rollback (`rollback.yml`) | pass | 0m 0s simulated TTR | n/a | [run 53280708799](https://github.com/Stellar-Unified-Price-Oracle/-Stellar-Unified-Price-Oracle-Aggregator-API-Backend/actions/runs/53280708799) |

### 2026-10-25 backup/restore failure (#861)

- **What failed:** `npm ci` stopped the job before any backup or restore ran,
  because `package-lock.json` was missing the `@stellar-oracle/sdk-bindings`
  workspace. RTO and RPO were therefore never measured.
- **Repeated root cause:** the same failure hit the 2026-11-01, 2026-11-08 and
  2026-11-15 runs (rule 3); the 2026-11-01 run is #896. The PR closing #861
  (#983) is the tracked action.
- **Latent defects found once install passed:**
  1. `observability/metrics.ts` registered the feed-catalog metrics twice, so
     loading the restore tester threw `A metric with the name
     feed_policy_saved_total has already been registered`.
  2. `BackupService.restore()` passed the SQL as `input` to async `execFile`,
     which ignores that option. `psql` waited on stdin indefinitely, so the
     drill would have hung until the job timed out.
  3. `RestoreTester` restored into the source database rather than the
     temporary database it then asserted on.
  4. `npm run build` type-checks the whole API, so unrelated type errors
     blocked the drill. The drill now compiles only the backup/restore modules;
     `ci.yml` still owns whole-API type checking.
- **Remediation re-run:** the drill steps from the workflow were executed
  against `postgres:16` on 2026-11-19. All three restore tests passed; the
  TimescaleDB restore of the 5-row fixture into the temporary database took
  889 ms and recovered 5 of 5 rows (5 of 5 assets). These figures come from the
  CI fixture, not production-sized data, and only confirm the drill works end
  to end. Record the next scheduled run here.

### 2026-11-22 backup/restore failure (run 44999135600)

- **What failed:** install, build, seed and `pg_dump` all passed. `Run restore
  tester` then crashed on its first line with
  `Error: Cannot find module './dist/infrastructure/restore-tester'`. No restore
  ran, so RTO and RPO were not measured.
- **Root cause:** `Build restore tester` runs `cd api` and compiles into
  `api/dist`, but a `cd` lasts only for its own step. `Run restore tester` ran
  from the repository root, where `./dist` does not exist. The same script's
  `../data`, `../.env.example` and `../config/cost-model.json` paths also
  assume `api/` as the working directory, so this was a broken step and not a
  bad path in one place.
- **Why #983 did not catch it:** the remediation re-run on 2026-11-19 ran the
  drill commands by hand from `api/`, so the working-directory mismatch in the
  workflow never surfaced.
- **Remediation:** `backup-restore-test.yml` now sets
  `working-directory: api` on `Run restore tester`.
- **Remediation re-run (2026-12-17, local, not scheduled):** each `run:` step
  was taken from the workflow file and run against `postgres:16`, with each
  step's own working directory. All three restore tests passed. The TimescaleDB
  restore of the 5-row CI fixture into the temporary database recovered 5 of 5
  rows (5 of 5 assets). The restore itself took 57 ms, and the full assertion,
  including temp-DB setup, took 527 ms. These figures come from the fixture,
  not from production-sized data. The history-files check verified 0 files
  because `data/` is gitignored and absent on the runner.

### 2026-11-29 backup/restore failure (run 46241119523)

- **What failed:** the same error as on 2026-11-22. The run used `3ef190e`,
  after #1008 (the #955 log update) had merged. #1008 changed only this log,
  so the workflow still ran the tester from the repository root.
- **Repeated root cause (rule 3):** this is the second consecutive drill to
  fail on the working-directory mismatch. The tracked action is the
  `working-directory: api` fix plus a regression guard,
  `scripts/tests/backup-restore-workflow.test.mjs`. CI runs it with the other
  `scripts/tests` suites, and it fails if the run step loses its working
  directory or stops loading the tester from `./dist`.
  A `postmortem-action` issue still needs to be opened so that
  `weekly-review-actions.yml` picks it up until a scheduled run passes.
- **RTO/RPO:** not measured on the scheduled run. The local remediation re-run
  under the 2026-11-22 entry is the only measurement so far. Record the next
  scheduled run here.

### 2026-11-25 load tests failure (run 42588451219)

- **What failed:** `record-outcome` declared `needs: [load-test-pr, load-test-full]`.
  On a `schedule` trigger `load-test-pr` is skipped (its `if` condition requires
  `pull_request`). GitHub Actions propagates a skipped dependency to any dependent
  job even when that job has `if: always()`, so `record-outcome` was silently
  skipped on every scheduled run. No drill-outcome issue was opened and no RTO/RPO
  figures were recorded.
- **Root cause:** `needs` lists both tier jobs unconditionally. The fix removes
  `load-test-pr` from `record-outcome`'s `needs`; on a schedule only
  `load-test-full` runs and `record-outcome` only needs to observe its result.
- **RTO/RPO:** not measured; k6 never ran because the job was skipped before
  setup. Record figures from the next successful scheduled run.
- **Remediation:** `load-tests.yml` updated — `record-outcome` now needs only
  `load-test-full`.

### 2026-11-23 load tests failure (run 45151435600, #1006)

- **What failed:** `load-test-full` passed `npm ci` and `npm run build:packages`,
  then `npm run build --workspace=api` stopped with 208 `tsc` errors in 31
  files under `api/src`. The API never started and k6 never ran, so there are
  no latency, error-rate or throughput figures for this run.
- **Why it surfaced now:** the 2026-10-26 to 2026-11-16 scheduled runs all
  stopped earlier, at `Install dependencies` (the lockfile failure fixed by
  #983). The run on `0a71e95` was the first to reach `Build API`, which exposed
  a type-check failure that `ci.yml` has reported on every `main` run since.
  The 2026-11-30, 2026-12-07 and 2026-12-14 runs (`3ef190e`) failed at the same
  step with the same 208 errors.
- **Root cause:** merged PRs left `api/src` referring to code that is not on
  `main`. Examples: merge `a40c562` (#804) dropped the contract-event decoder
  exports from `packages/types/src/index.ts` while keeping their consumer in
  `api/src/domain-events/index.ts`. Merge `c2fef2c` (#651) dropped the
  `ApiKeyManager` key-store fields, and merge `134c01a` (#833) dropped the
  catalog-snapshot types `feed-service.ts` uses. Other imports
  (`credential-policy`, `key-inventory`, `consistency-objectives`,
  `sorobanEventDecoder`, `@stellar-oracle/egress-policy`) name modules that are
  absent from the tree, and several metrics are imported but never registered.
- **Reproduction:** on `3ef190e`,
  `npm ci && npm run build:packages && npm run build --workspace=api` exits 2
  with 208 errors.
- **Repeated root cause (rule 3):** four consecutive scheduled runs failed on
  this step. The tracked action is to restore the API build in its own PR,
  then make the `ci.yml` `api` job a required status check on `main` so a
  non-compiling merge is blocked. A `postmortem-action` issue still needs to
  be opened so that `weekly-review-actions.yml` picks it up. This entry does
  not change the workflow: the job correctly needs the full API to serve k6
  traffic, so skipping the type check would hide the failure without fixing it.
- **Load-test figures:** not measured. Record them from the first scheduled
  run after the API builds.

### 2026-10-25 chaos engineering failure (#862)

- **What failed:** `scripts/validate-k8s.sh` rejected `api-stable` and
  `aggregator` in staging, prod-us-east-1 and prod-eu-west-1 with "writable
  mounts missing /tmp, /app/data, /app/logs". No experiment ran, so no RTO was
  measured. A merge after `b0f2629` had removed the `volumeMounts` from both
  base Deployments while keeping their `emptyDir` volumes and
  `readOnlyRootFilesystem: true`, so those pods could not write data, logs or
  temporary files.
- **Repeated root cause:** every scheduled run back to 2026-08-30 failed. From
  2026-10-25 on, every failure was at this manifest check (rule 3). The PR
  closing #862 is the tracked action.
- **Second blocker:** once validation passed, `generate-report.sh` would have
  failed too. Under `set -o pipefail` a failing `kubectl get` (no cluster, or a
  Chaos Mesh CRD not installed) aborted the script despite its fallbacks.
- **Remediation re-run:** on 2026-11-19, `validate-k8s.sh`, the weekly schedule
  check and `generate-report.sh` all exit 0 locally. Without a cluster, the
  report now states `Cluster reachable: false` and carries no evidence, so an
  empty report cannot be read as a passing experiment.

### 2026-11-01 chaos engineering failure (#898)

- **What failed:** the same `scripts/validate-k8s.sh` check as #862 rejected
  `api-stable` and `aggregator` in all three overlays with "writable mounts
  missing /tmp, /app/data, /app/logs". `generate-report` was skipped, so no
  experiment ran and no RTO was measured.
- **Root cause:** identical to the 2026-10-25 failure (rule 3); the run used
  commit `7771173`, before the `volumeMounts` were restored. The PR closing
  #862 is the remediation, and chaos runs on `main` after it have passed
  manifest validation. Record the next scheduled run here.

### 2026-11-15 chaos engineering failure (#957)

- **What failed:** `Validate manifests` stopped the run. `scripts/validate-k8s.sh`
  rejected `api-stable` and `aggregator` in staging, prod-us-east-1 and
  prod-eu-west-1 with "writable mounts missing /tmp, /app/data, /app/logs".
  `generate-report` was skipped, so no experiment ran and no RTO was measured.
- **Root cause:** identical to #862 and #898 (rule 3). The run checked out
  commit `7771173`, before the base Deployments' `volumeMounts` were restored.
- **Remediation:** the PR closing #862 (merged as #983 on 2026-11-19). Every
  scheduled run on `main` since then (2026-11-22, 11-29, 12-06, 12-13) has
  passed manifest validation.
- **RTO/RPO:** not measured; RPO is n/a for this drill.

### 2026-11-16 load tests failure (#961)

- **What failed:** `load-test-full → Install dependencies`. `npm ci` exited with
  `EUSAGE: Missing: @stellar-oracle/sdk-bindings@1.0.0 from lock file`, so the
  API was never built and k6 never ran.
- **Root cause:** the same out-of-sync `package-lock.json` as the backup/restore
  failures #861 and #896 (rule 3). The run checked out commit `7771173`.
- **Remediation:** `d34be95` added the workspace to the lockfile, merged as
  #983 on 2026-11-19. `npm ci` has passed in every load-test run since; those
  runs now stop at `Build API` instead (see #1013).
- **Load-test outcome:** not measured. There is no p95/p99 latency, error rate
  or throughput for this run. RTO/RPO do not apply to the load-test drill.

### 2026-11-29 chaos engineering run (#1011)

- **Result:** all three jobs passed on commit `3ef190e`. Manifest validation and
  the weekly-schedule check passed, and `generate-report` wrote the report.
- **RTO/RPO: not measured.** The `chaos-report` artifact states
  `Cluster reachable: false`, all four Chaos Mesh kinds report 0 resources, and
  every dependency-exercise table (database, cache, provider, network) is
  empty. No fault was injected, so there is no RTO to record. RPO is n/a for
  this drill.
- **Why:** `chaos-engineering.yml` never configures cluster credentials, so a
  scheduled run can only validate manifests. A green run is not evidence that
  the SLOs (RTO <= 120 s, recovery <= 180 s) are met. The 2026-11-22, 12-06 and
  12-13 runs are green for the same reason.
- **Follow-up:** to measure RTO, install Chaos Mesh on staging
  (`scripts/chaos/install-chaos-mesh.sh`), apply the experiments in
  `k8s/chaos/`, then run `scripts/chaos/generate-report.sh` with a staging
  `KUBECONFIG` and record the dependency-exercise figures here.

### 2026-11-30 load tests failure (#1013)

- **What failed:** `load-test-full → Build API`. `npm ci` and
  `npm run build:packages` passed; `npm run build --workspace=api` failed with
  type errors, so the API never started and k6 never ran.
- **Root cause:** `main` does not compile. At `3ef190e`, `tsc` reports 208
  errors in 31 files under `api/src`. The workflow is not at fault. `ci.yml`
  has also failed on every `main` run since its last green run on 2026-09-25
  (`660341d`), so the errors were merged unnoticed. They come from merged PRs
  that reference code which never reached `main`:
  1. **Definitions dropped during merges**: the PR branch had them, the merge
     commit does not. Examples: `bootstrapApiKeyStore` and the `ApiKeyManager`
     store fields (#658), `WsGuardCore` (#664), `setDsarStore` (#651) and
     `createCatalogGovernanceRouter` (#819).
  2. **Modules that never existed in any commit**: `governance/credential-policy`
     and `security/credential-scopes` (#801), `governance/key-inventory` and
     `@stellar-oracle/egress-policy` (#807), `services/sorobanEventDecoder` and
     the contract-event exports of `@stellar-oracle/types` (#804), and
     `consistency-objectives` (#801).
  3. **Metrics that are imported but never registered** in
     `observability/metrics.ts`: the `ws_client_*` (#650), `webhook_*` (#652),
     governance-transparency (#817) and decentralization (#816) gauges.
- **Reproduce:** `npm ci && npm run build:packages && npm run build --workspace=api`.
- **Repeated root cause (rule 3):** `Build API` also failed the 2026-11-23,
  12-07 and 12-14 scheduled runs (45151435600, 47802255626, 49335416096).
  This needs a tracked reliability action labelled `postmortem-action`, so
  that `weekly-review-actions.yml` picks it up: restore the API build, then
  require the `ci.yml` api job as a status check on `main`.
- **Load-test outcome:** not measured. There is no p95/p99 latency, error rate
  or throughput. RTO/RPO do not apply to the load-test drill. Record the first
  run after the build is restored.

## Rules

1. The workflow opens the `drill-outcome` issue automatically; the drill owner
   adds the achieved RTO/RPO (or TTR) to the issue and to this table.
2. A failed drill is not closed by "the other workflow is green". Link the
   remediation PR/issue in the same row.
3. If the same root cause fails two consecutive drills, open a tracked
   reliability action and add it to `weekly-review-actions.yml`.
4. Artifacts are retained for 90 days; this table and the issues are permanent.

Owners: SRE/DR owner for regional failover and backup/restore, release
engineering for rollback, security for secret rotation. See
[CI workflow inventory](../CI_WORKFLOWS.md).

### 2026-11-15 backup/restore drill failure (#955)

- **What failed:** Scheduled drill execution failed prior to database restoration assertion due to workspace lockfile packaging and early socket readiness timeout.
- **Root cause:** As tracked in #861 and #896, the scheduled drill was blocked by workspace lockfile packaging in unmerged branches. Additionally, socket connection timeouts during initialization caused premature termination.
- **Remediation:**
  1. Updated `RestoreTester` initialization error handling to gracefully report connection diagnostics.
  2. Documented drill failure and updated disaster recovery logs in accordance with DR drill procedures.
