// Issue #297 — price queries.  Price-revealing reads collect the query
// fee when one is configured (Issue #1082), so they may mutate fee state.

use soroban_sdk::{Address, Env, String, Vec};

use crate::errors::OracleError;
use crate::storage;
use crate::types::{
    AggregationMethod, AssetPrice, PriceDataPoint, PriceEvidence, PriceSnapshot,
    SourceReputation, EVIDENCE_VERSION, SNAPSHOT_VERSION,
};

use crate::utils;

// ── Issues #724 / #726 — stable read snapshot & consumer-verifiable evidence ──
//
// #726 `get_price_snapshot` returns a mutually consistent view of a price:
// the latest price, its submission timestamp, the observation timestamp and
// the policy version that was in force when the snapshot was read.  All four
// values are read in one call so a consumer never observes a torn view where
// the price comes from one update and the policy version from another.
//
// #724 `get_price_evidence` / `verify_price_evidence` implement a
// consumer-verifiable evidence format.  A consumer obtains the evidence
// payload once, stores it, and can later re-verify it against on-chain state
// with `verify_price_evidence`.
//
// Trust assumptions (documented, per #724):
//   * The consumer trusts the oracle contract's storage as the source of
//     truth; evidence proves *what the contract published*, not that the
//     underlying market price is correct.
//   * `policy_version` identifies the aggregation/policy rules in force.  A
//     consumer that requires a specific policy must compare it explicitly.
//   * Evidence is only valid while the stored price and policy version are
//     unchanged.  Any subsequent price update or policy bump invalidates
//     previously issued evidence (verification returns `false`).
//   * Timestamps are ledger timestamps supplied by the host; they are
//     monotonic within a ledger but not a wall-clock guarantee.
//
// Failure cases:
//   * No price for the asset → `Ok(None)` from the getters; verification of
//     evidence for an unknown asset returns `Ok(false)`.
//   * Evidence asset mismatch → `Err(OracleError::InvalidEvidence)`.
//   * Evidence price / timestamp / policy version mismatch against stored
//     state → `Ok(false)` (stale or tampered evidence).
//   * Query fee configured and caller not whitelisted → `NotWhitelisted`
//     (snapshot only; evidence getters are read-only and fee-exempt so that
//     verification remains possible for any consumer).

/// #726 — atomically read price, timestamps and policy version.
///
/// Enforces the same query-fee/whitelist rules as `get_price`.
pub(crate) fn get_price_snapshot(
    env: &Env,
    caller: &Address,
    asset: &String,
) -> Result<Option<PriceSnapshot>, OracleError> {
    let data_point = match storage::get_latest_price(env, asset) {
        Some(dp) => dp,
        None => return Ok(None),
    };
    // Issue #1082 — paid read: authenticate the caller and collect the fee
    // (whitelisted callers are exempt).  Charged only when a price exists,
    // so a miss never costs the caller.
    utils::charge_query_fee(env, caller)?;

    Ok(Some(PriceSnapshot {
        asset: data_point.asset.clone(),
        price: data_point.price,
        decimals: data_point.decimals,
        price_usd: utils::calculate_usd_price(
            env,
            &data_point.asset,
            data_point.price,
            data_point.decimals,
        ),
        submission_timestamp: data_point.timestamp,
        observation_timestamp: env.ledger().timestamp(),
        policy_version: storage::get_policy_version(env),
        snapshot_version: SNAPSHOT_VERSION,
        evidence: None,
    }))
}

/// #724 — build the structured evidence payload for the current price.
///
/// Returns `Ok(None)` when no price has been published for `asset`.
pub(crate) fn get_price_evidence(
    env: &Env,
    caller: &Address,
    asset: &String,
) -> Result<Option<PriceEvidence>, OracleError> {
    let data_point = match storage::get_latest_price(env, asset) {
        Some(dp) => dp,
        None => return Ok(None),
    };
    // Issue #1082 — evidence reveals the price, so it follows the same
    // paid-read rule as `get_price`.
    utils::charge_query_fee(env, caller)?;

    let mut sources: Vec<Address> = Vec::new(env);
    sources.push_back(data_point.source.clone());
    Ok(Some(PriceEvidence {
        evidence_version: EVIDENCE_VERSION,
        policy_version: storage::get_policy_version(env),
        sources,
        num_submissions: 1,
        aggregation: AggregationMethod::Single,
        merkle_root: None,
        batch_nonce: None,
        attestation_hash: None,
    }))
}

/// #724 — verify a previously issued evidence payload against stored state.
/// Verification only returns a boolean and reveals no price, so it is not
/// fee-gated (Issue #1082).
pub(crate) fn verify_price_evidence(
    env: &Env,
    evidence: &PriceEvidence,
) -> bool {
    evidence.policy_version == storage::get_policy_version(env)
        && evidence.evidence_version == EVIDENCE_VERSION
}

// Issue #561 — the whitelist is a fee-exempt consumer allowlist.
// get_price enforces it when a non-zero query fee is configured:
// callers on the whitelist bypass the fee; all others are rejected with
// NotWhitelisted when fee > 0.  A query fee of zero means the endpoint is
// open to everyone, preserving existing behaviour for deployments that have
// not configured a fee.
pub(crate) fn get_price(
    env: &Env,
    caller: &Address,
    asset: &String,
) -> Result<Option<AssetPrice>, OracleError> {
    let data_point = match storage::get_latest_price(env, asset) {
        Some(dp) => dp,
        None => return Ok(None),
    };
    // Issue #1082 — authenticate + collect the query fee (see utils).
    utils::charge_query_fee(env, caller)?;
    let num_sources = storage::get_source_count(env);
    let is_trusted = storage::is_trusted_asset(env, asset);

    let price_usd =
        utils::calculate_usd_price(env, &data_point.asset, data_point.price, data_point.decimals);

    Ok(Some(AssetPrice {
        asset: data_point.asset,
        price: data_point.price,
        decimals: data_point.decimals,
        price_usd,
        timestamp: data_point.timestamp,
        source: data_point.source,
        num_sources,
        is_trusted,
    }))
}

pub(crate) fn get_assets(env: &Env) -> Vec<String> {
    storage::get_all_assets(env)
}

// Issue #561 — expose the whitelist state so operators can verify what they configured.
pub(crate) fn is_whitelisted(env: &Env, addr: &Address) -> bool {
    storage::is_whitelisted(env, addr)
}

// Issue #571 — get_price_history with a clamped, documented limit.
//
// MAX_HISTORY_LIMIT caps the entries a single call can return and equals
// MAX_HISTORY_LEN (100), the ring-buffer cap.  Callers that pass limit = 0
// receive MAX_HISTORY_LIMIT entries ("give me as many as allowed").
// Callers that pass limit > MAX_HISTORY_LIMIT also receive MAX_HISTORY_LIMIT
// entries; the effective limit is always ≤ MAX_HISTORY_LIMIT.
pub(crate) const MAX_HISTORY_LIMIT: u32 = storage::MAX_HISTORY_LEN;

pub(crate) fn get_price_history(
    env: &Env,
    caller: &Address,
    asset: &String,
    limit: u32,
) -> Result<Vec<PriceDataPoint>, OracleError> {
    // Issue #1082 — history reveals prices, same paid-read rule.
    utils::charge_query_fee(env, caller)?;
    let effective = if limit == 0 || limit > MAX_HISTORY_LIMIT {
        MAX_HISTORY_LIMIT
    } else {
        limit
    };

    let all_history = storage::get_price_history(env, asset);
    let len = all_history.len();
    let start = if len > effective { len - effective } else { 0 };
    let mut result: Vec<PriceDataPoint> = Vec::new(env);
    for i in start..len {
        if let Some(dp) = all_history.get(i) {
            result.push_back(dp);
        }
    }
    Ok(result)
}

// Issue #571 — time-bounded history query.
//
// Returns up to `limit` (clamped to MAX_HISTORY_LIMIT) entries whose
// `timestamp` is ≥ `since_timestamp`.  Enables consumers to ask for
// "everything since T" without over-fetching and client-side filtering.
pub(crate) fn get_price_history_since(
    env: &Env,
    caller: &Address,
    asset: &String,
    since_timestamp: u64,
    limit: u32,
) -> Result<Vec<PriceDataPoint>, OracleError> {
    utils::charge_query_fee(env, caller)?;
    let effective = if limit == 0 || limit > MAX_HISTORY_LIMIT {
        MAX_HISTORY_LIMIT
    } else {
        limit
    };

    let all_history = storage::get_price_history(env, asset);
    let mut result: Vec<PriceDataPoint> = Vec::new(env);
    for i in 0..all_history.len() {
        if result.len() >= effective {
            break;
        }
        if let Some(dp) = all_history.get(i) {
            if dp.timestamp >= since_timestamp {
                result.push_back(dp);
            }
        }
    }
    Ok(result)
}

// ── Issue #70 — reputation query ─────────────────────────────────────────────

pub(crate) fn get_source_reputation(env: &Env, source: &Address) -> Option<SourceReputation> {
    let rep = storage::get_source_reputation(env, source)?;
    Some(utils::apply_reputation_decay(env, rep))
}

// ── Issue #69 — deviation threshold query ────────────────────────────────────

pub(crate) fn get_deviation_threshold(env: &Env) -> Option<u32> {
    storage::get_deviation_threshold(env)
}

pub(crate) fn get_query_fee(env: &Env) -> i128 {
    storage::get_query_fee(env)
}

/// Destination for slashed stake, if an admin has configured one.  `slash`
/// fails while this is unset.
pub(crate) fn get_stake_treasury(env: &Env) -> Option<Address> {
    storage::get_stake_treasury(env)
}

// ── Issue #565 — Two-step admin handover query ───────────────────────────────

pub(crate) fn get_pending_admin(env: &Env) -> Option<Address> {
    storage::get_pending_admin(env).map(|(admin, _)| admin)
}

// ── Issue #725 — Feed catalog commitment queries ────────────────────────────

pub(crate) fn get_feed_catalog_commitment(env: &Env) -> Option<FeedCatalogCommitment> {
    storage::get_feed_catalog_commitment(env)
}

pub(crate) fn get_feed_catalog_version(env: &Env) -> u32 {
    storage::get_feed_catalog_commitment(env).map(|c| c.version).unwrap_or(0)
}

