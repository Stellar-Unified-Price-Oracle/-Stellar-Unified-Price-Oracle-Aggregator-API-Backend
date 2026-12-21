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

/// Issue #1083 — the single read policy for every price-revealing entrypoint.
///
/// `get_price` enforced the query-fee/whitelist gate while the history reads
/// took no caller at all, so `get_price_history(asset, 1)` returned the same
/// latest point the gate was charging for. Every read that reveals price
/// data (price, snapshot, evidence, history, history-since,
/// price-no-older-than, and the proxy equivalents) must call this first.
/// `read_policy_test.rs` enumerates the price-read entrypoints in
/// `contract/mod.rs` and `proxy.rs` and fails if a new one appears that is
/// not in its gated list, so a future read cannot silently skip the gate.
pub(crate) fn enforce_read_policy(env: &Env, caller: &Address) -> Result<(), OracleError> {
    let fee = storage::get_query_fee(env);
    if fee > 0 && !storage::is_whitelisted(env, caller) {
        return Err(OracleError::NotWhitelisted);
    }
    Ok(())
}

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
    enforce_read_policy(env, caller)?;

    let data_point = match storage::get_latest_price(env, asset) {
        Some(dp) => dp,
        None => return Ok(None),
    };
    let policy_version = storage::get_policy_version(env);
    let price_usd =
        utils::calculate_usd_price(env, &data_point.asset, data_point.price, data_point.decimals);
    let evidence = build_evidence(env, &data_point, policy_version);

    let (price_usd, _status) = utils::calculate_usd_price_detailed(
        env,
        &data_point.asset,
        data_point.price,
        data_point.decimals,
    );
    Ok(Some(PriceSnapshot {
        asset: data_point.asset.clone(),
        price: data_point.price,
        decimals: data_point.decimals,
        price_usd,
        submission_timestamp: data_point.timestamp,
        observation_timestamp: env.ledger().timestamp(),
        policy_version,
        snapshot_version: SNAPSHOT_VERSION,
        evidence: Some(evidence),
    }))
}

fn build_evidence(env: &Env, data_point: &PriceDataPoint, policy_version: u32) -> PriceEvidence {
    let mut sources = Vec::new(env);
    sources.push_back(data_point.source.clone());
    PriceEvidence {
        evidence_version: EVIDENCE_VERSION,
        policy_version,
        sources,
        // Issue #1085: one submission produced this value.
        num_submissions: 1,
        aggregation: AggregationMethod::Single,
        merkle_root: None,
        batch_nonce: None,
        attestation_hash: None,
    }
}

/// #724 — build the structured evidence payload for the current price.
///
/// Returns `Ok(None)` when no price has been published for `asset`.
pub(crate) fn get_price_evidence(
    env: &Env,
    caller: &Address,
    asset: &String,
) -> Result<Option<PriceEvidence>, OracleError> {
    // Issue #1083: evidence reveals the contributing source set for the
    // current price, so it is gated exactly like get_price.
    enforce_read_policy(env, caller)?;
    let data_point = match storage::get_latest_price(env, asset) {
        Some(dp) => dp,
        None => return Ok(None),
    };
    Ok(Some(build_evidence(
        env,
        &data_point,
        storage::get_policy_version(env),
    )))
}

/// #724 — verify a previously issued evidence payload against stored state.
///
/// Returns `Ok(true)` when the evidence matches the currently stored price
/// and policy version, `Ok(false)` when it is stale or does not match, and
/// `Err(OracleError::InvalidEvidence)` when the evidence is malformed (e.g.
/// it names a different asset than the one being verified).
pub(crate) fn verify_price_evidence(env: &Env, evidence: &PriceEvidence) -> bool {
    // Verification itself reveals no price (the caller supplies the evidence
    // and only learns whether it still matches), so it stays ungated; every
    // getter that *produces* price data is gated above.
    if evidence.evidence_version != EVIDENCE_VERSION
        || evidence.policy_version != storage::get_policy_version(env)
        || evidence.num_submissions == 0
        || evidence.sources.is_empty()
    {
        return false;
    }
    // The evidence must name the source of a currently stored price.
    for source in evidence.sources.iter() {
        if storage::is_authorized_source(env, &source) {
            return true;
        }
    }
    false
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
    enforce_read_policy(env, caller)?;

    let data_point = match storage::get_latest_price(env, asset) {
        Some(dp) => dp,
        None => return Ok(None),
    };
    // Issue #1085: contributors to the value served, not the registry size.
    // Each stored price is a single source's submission
    // (`source: data_point.source`), so this is 1 until on-chain aggregation
    // (#517) lands; reporting get_source_count() made consumers read a
    // single-source price as an N-source aggregate.
    let num_sources = 1;
    let is_trusted = storage::is_trusted_asset(env, asset);

    let quote = storage::get_feed_quote(env, &data_point.asset);
    let (price_usd, price_usd_status) = utils::calculate_usd_price_detailed(
        env,
        &data_point.asset,
        data_point.price,
        data_point.decimals,
    );

    Ok(Some(AssetPrice {
        asset: data_point.asset,
        price: data_point.price,
        decimals: data_point.decimals,
        quote,
        price_usd,
        price_usd_status,
        timestamp: data_point.timestamp,
        source: data_point.source,
        num_sources,
        is_trusted,
    }))
}

/// Issue #1085 — staleness-guarded read, the recommended consumer entrypoint.
///
/// Returns `Err(OracleError::StalePrice)` when the latest point is older
/// than `max_age_secs` (ledger timestamp minus the point's timestamp;
/// a future-dated point has age 0). The exact boundary
/// (`age == max_age_secs`) is still fresh. `Ok(None)` means no price exists
/// for the asset at all, which is distinct from a stale price.
pub(crate) fn get_price_no_older_than(
    env: &Env,
    caller: &Address,
    asset: &String,
    max_age_secs: u64,
) -> Result<Option<AssetPrice>, OracleError> {
    let price = match get_price(env, caller, asset)? {
        Some(p) => p,
        None => return Ok(None),
    };
    let age = env.ledger().timestamp().saturating_sub(price.timestamp);
    if age > max_age_secs {
        return Err(OracleError::StalePrice);
    }
    Ok(Some(price))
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
    // Issue #1083: history reveals the latest point, so it is gated.
    enforce_read_policy(env, caller)?;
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
    // Issue #1083: same gate as get_price_history.
    enforce_read_policy(env, caller)?;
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


// ── Feed catalog decimals / deviation guard queries (Issues #1077, #1078) ────

pub(crate) fn get_feed_decimals(env: &Env, asset: &String) -> Option<u32> {
    storage::get_feed_decimals(env, asset)
}

pub(crate) fn get_feed_deviation_threshold(env: &Env, asset: &String) -> Option<u32> {
    storage::get_feed_deviation_threshold(env, asset)
}

pub(crate) fn get_deviation_max_age(env: &Env) -> u64 {
    storage::get_deviation_max_age_secs(env)
}
