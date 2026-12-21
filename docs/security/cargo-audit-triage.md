# cargo audit triage — contracts/price-oracle (2026-12-17)

`cargo audit` passes on `contracts/price-oracle/Cargo.lock` in strict mode:
`.cargo/audit.toml` sets `deny = ["unmaintained", "unsound", "yanked"]`, so
any new warning fails CI, not only vulnerabilities. Every ignore has a reason
and a `review-by` date. `scripts/check-cargo-audit-ignores.mjs` (run in the
`SCA — cargo audit` job) fails when an ignore is missing either one, or its
date has passed. There are no yanked crates in `Cargo.lock`.

## What is actually in the contract WASM

Reachability was established by building the SDK's dependency graph for
`wasm32v1-none` (`cargo build --release --target wasm32v1-none -p soroban-sdk`)
and listing what was compiled for that target. That uses the same feature
resolution as the contract, without dev-dependencies. Only **14 crates** end
up in the WASM:

`soroban-sdk`, `soroban-env-guest`, `soroban-env-common`, `stellar-xdr`,
`stellar-strkey`, `heapless`, `ethnum`, `num-traits`, `byteorder`,
`data-encoding`, `escape-bytes`, `hash32`, `stable_deref_trait`,
`static_assertions`.

Everything else either runs only at compile time on the build machine
(proc-macros and build scripts, such as `serde_json`, `syn` and `schemars`),
or exists only in host and test builds (`soroban-env-host` via `testutils`,
plus the crypto crates under it). In a deployed contract, cryptography runs in
the validator's host through host functions, not in contract code.

## Findings

| Crate | Version | Advisory | In WASM? | Decision |
|---|---|---|---|---|
| serde_json | 1.0.150 | RUSTSEC-2026-0649 / -0650 / -0659 | No (compile-time proc-macros) | **Fixed**: `cargo update -p serde_json` → 1.0.157 |
| pin-project-lite | 0.2.17 | yanked | No | **Fixed**: → 0.2.19 |
| spin | 0.9.8 | yanked | No | **Fixed**: → 0.9.9 |
| serde, serde_core, serde_derive | 1.0.228 | (listed as yanked 1.0.229 in the issue) | No | Not yanked in the current lock; nothing to do |
| crypto-bigint | 0.5.5 | RUSTSEC-2026-0387 timing variability | No (host/test: `soroban-env-host` → `k256`/`p256`) | Ignore until 2027-03-17 |
| curve25519-dalek | 4.1.3 | RUSTSEC-2026-0620 AVX-512 scalar mult | No (host/test: `soroban-env-host` → `ed25519-dalek`) | Ignore until 2027-03-17 |
| heapless | 0.8.0 | RUSTSEC-2026-0574 … -0582 (9 unsound) | **Yes** (via `stellar-strkey`) | Ignore until 2027-03-17, see below |
| chrono | 0.4.45 | RUSTSEC-2026-0543 unmaintained | No (optional `serde_with` dependency whose feature is off: in the lock, never compiled) | Ignore until 2027-03-17 |
| paste | 1.0.15 | RUSTSEC-2024-0436 unmaintained | No (proc-macro under `ark-ff`, test builds only) | Ignore until 2027-03-17 |

**heapless.** This is the only flagged crate that is compiled into the
contract. `stellar-strkey` uses just `heapless::String` and
`heapless::Vec<u8, N>`. The advisories cover `Spsc`, `SortedLinkedList`,
`Deque`, `IndexMap`, `HistoryBuf`, the `pool` allocators, and
`Vec::IntoIter::drop` when an element's `Drop` panics. `u8` has no `Drop`. None
of the affected paths is reachable from the contract.

The patch-level updates did not change the contract's compile result. `main`
does not compile at the baseline (406 `cargo test --no-run` errors from
references to missing `OracleError` variants and storage functions), and the
error set is identical before and after the lockfile change.

## soroban-sdk upgrade plan

`soroban-sdk` is pinned at `=27.0.6`. Per
[`SDK_UPGRADE_POLICY.md`](../../contracts/price-oracle/SDK_UPGRADE_POLICY.md),
an SDK bump is its own PR, with a before/after gas table and a two-week
testnet soak. So it is planned here, not done.

Resolving `soroban-sdk = "=30.0.0"` (the open Dependabot PR
`dependabot/cargo/contracts/price-oracle/soroban-sdk-30.0.0`) with
`testutils` and auditing that lockfile gives:

| Advisory | SDK 27.0.6 | SDK 30.0.0 |
|---|---|---|
| heapless (9 unsound) | 0.8.0 | **0.9.4, fixed** (`stellar-strkey` 1.0.0) |
| crypto-bigint RUSTSEC-2026-0387 | 0.5.5 | 0.5.5, **still present** |
| curve25519-dalek RUSTSEC-2026-0620 | 4.1.3 | 4.1.3 and 5.1.0, **still present** |
| chrono / paste (unmaintained) | present | present |

So the SDK 30 bump clears the only in-WASM finding, but does not turn
`cargo audit` green by itself. The host-only ignores stay until upstream
`soroban-env-host` moves to `k256`/`ed25519-dalek` releases that depend on
fixed crates.

Steps:

1. Fix the existing compile breakage on `main` first. Without a building
   contract, no gas table or test run can be produced.
2. Rebase the Dependabot branch. Run `cargo test` and
   `cargo test bench_ --lib -- --nocapture` on SDK 27.0.6 and SDK 30.0.0.
   Record the instruction counts for `submit_price` and `apply_batch_entry`,
   and flag any regression over 5%.
3. Review `StorageLayoutVersion` and run `cargo test upgrade_migration` if
   any `DataKey` XDR changes (SDK 28–30 changelogs).
4. Soak on testnet for two weeks at the 30 s production cadence.
5. Merge, and remove the nine `heapless` ignores from `.cargo/audit.toml`
   in the same PR. cargo audit does not flag ignores that no longer match
   anything, so this step is manual.
6. Rollback per the policy: revert `Cargo.toml` and `Cargo.lock` to `=27.0.6`.

Review all ignores by **2027-03-17**, or sooner if the SDK bump lands.
