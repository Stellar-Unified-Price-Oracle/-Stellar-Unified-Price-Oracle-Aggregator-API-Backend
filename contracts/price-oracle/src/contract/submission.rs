// Issue #297 - price submission and Merkle batch flow.

use soroban_sdk::{token, Address, Bytes, Env, String};

use crate::errors::OracleError;
use crate::events::{
    BatchEntryApplied, BatchSubmitted, FeedRebased, PriceDeviationRejected, PriceSubmitted,
    SourceSlashed, SourceStaked,
};
use crate::merkle;
use crate::storage;
use crate::types::{BatchMeta, BatchPriceEntry, MerkleProof, PriceDataPoint};
use crate::utils;

// Issue #569 — maximum supported price decimals scale
pub const MAX_DECIMALS: u32 = 18;

pub(crate) fn submit_price(
    env: &Env,
    source: &Address,
    asset: &String,
    price: i128,
    decimals: u32,
    timestamp: u64,
) -> Result<PriceDataPoint, OracleError> {
    source.require_auth();

    // Issue #731 - global pause still blocks every write path.
    if storage::is_paused(env) {
        return Err(OracleError::ContractPaused);
    }
    // Issue #731 - selective pause: only the single-submission path and the
    // targeted feed are blocked; batch submission and other feeds stay writable.
    if storage::is_typed_write_path_paused(env, storage::WritePath::SubmitPrice)
        || storage::is_feed_paused(env, asset)
    {
        return Err(OracleError::ContractPaused);
    }

    if !storage::is_authorized_source(env, source) {
        return Err(OracleError::UnauthorizedSource);
    }
    // Issue #1076 — zero is not a price: storing it publishes a $0 feed and
    // (previously) disabled the deviation guard for the next submission.
    if price <= 0 {
        return Err(OracleError::InvalidPrice);
    }
    // Issue #569/#1078 — decimals come from the feed catalog once the feed
    // is registered; before registration they must at least match the
    // stored latest price. Only the governed proposal changes them.
    validate_feed_decimals(env, asset, decimals)?;

    // Issue #568 - validate asset string length at the submission boundary.
    merkle::validate_string_len(asset)?;
    // Issue #1084: reject new assets outside the registered feed catalog
    // before any storage write grows AllAssets.
    storage::ensure_asset_writable(env, asset)?;

    // Issue #1067 - reject backdated and far-future timestamps so a retry
    // queue re-sending an old observation cannot overwrite a fresher price.
    utils::validate_submission_timestamp(env, asset, timestamp)?;

    check_deviation_guard(env, source, asset, price)?;

    let data_point = PriceDataPoint {
        asset: asset.clone(),
        price,
        decimals,
        timestamp,
        source: source.clone(),
    };

    utils::update_reputation(env, source, price, asset, timestamp);

    storage::set_latest_price(env, asset, &data_point);
    utils::append_history(env, asset, data_point.clone());

    PriceSubmitted {
        asset: asset.clone(),
        source: source.clone(),
        price,
        timestamp,
    }
    .publish(env);

    Ok(data_point)
}

// -- Merkle batch submission -----------------------------------------------------------------------

/// Commit a Merkle root covering a batch of price entries.
///
/// Issue #567 - batch_size is committed alongside the root so apply_batch_entry
/// can enforce leaf_index < batch_size and reject the phantom duplicate-last slot.
pub(crate) fn submit_batch(
    env: &Env,
    source: &Address,
    nonce: u64,
    root: &Bytes,
    batch_size: u32,
) -> Result<u64, OracleError> {
    source.require_auth();

    // Issue #731 - global pause still blocks every write path.
    if storage::is_paused(env) {
        return Err(OracleError::ContractPaused);
    }
    // Issue #731 - selective pause: only the batch-commit path is blocked.
    // Per-feed pauses are enforced at apply time, so committing a root that
    // covers a paused feed is still allowed (entries for that feed are rejected
    // in apply_batch_entry).
    if storage::is_typed_write_path_paused(env, storage::WritePath::SubmitBatch) {
        return Err(OracleError::ContractPaused);
    }

    if !storage::is_authorized_source(env, source) {
        return Err(OracleError::UnauthorizedSource);
    }
    if root.len() != 32 {
        return Err(OracleError::InvalidMerkleProof);
    }
    if batch_size == 0 {
        return Err(OracleError::InvalidMerkleProof);
    }
    if nonce != storage::get_batch_nonce(env) {
        return Err(OracleError::BatchNonceMismatch);
    }

    storage::set_batch_root(env, nonce, root);
    storage::set_batch_size(env, nonce, batch_size);
    // Issue #1075 — bind the root to its committer. Leaves may only publish
    // prices for this source, and apply re-checks its authorization.
    storage::set_batch_meta(
        env,
        nonce,
        &BatchMeta {
            committer: source.clone(),
            size: batch_size,
        },
    );
    let new_nonce = storage::increment_batch_nonce(env);

    BatchSubmitted {
        source: source.clone(),
        nonce,
        root: root.clone(),
    }
    .publish(env);

    Ok(new_nonce)
}

/// Apply a single price entry from an already-committed batch.
///
/// Issue #570 - deviation threshold and reputation tracking applied here
/// so the batch path has the same guardrails as submit_price.
/// Issue #567 - batch_size retrieved and enforced via verify_proof.
/// Issue #568 - entry asset string validated before hashing.
pub(crate) fn apply_batch_entry(
    env: &Env,
    batch_nonce: u64,
    entry: &BatchPriceEntry,
    proof: &MerkleProof,
) -> Result<PriceDataPoint, OracleError> {
    // Issue #731 - global pause still blocks every write path.
    if storage::is_paused(env) {
        return Err(OracleError::ContractPaused);
    }
    // Issue #731 - selective pause: only the batch-apply path and the targeted
    // feed are blocked; other feeds and the single-submission path stay writable.
    if storage::is_typed_write_path_paused(env, storage::WritePath::ApplyBatchEntry)
        || storage::is_feed_paused(env, &entry.asset)
    {
        return Err(OracleError::ContractPaused);
    }

    // Issue #568 - validate before hashing to prevent panic in permissionless path.
    merkle::validate_string_len(&entry.asset)?;
    // Issue #1084: batch leaves get the same catalog gate as submit_price,
    // and the leaf's source must actually be an authorized source.
    if !storage::is_authorized_source(env, &entry.source) {
        return Err(OracleError::UnauthorizedSource);
    }
    storage::ensure_asset_writable(env, &entry.asset)?;

    let root = storage::get_batch_root(env, batch_nonce).ok_or(OracleError::BatchRootNotFound)?;
    let batch_size = storage::get_batch_size(env, batch_nonce).ok_or(OracleError::BatchRootNotFound)?;
    // Issue #1075 — a root without committer metadata (committed before this
    // binding existed) cannot be applied: provenance would be unverifiable.
    let meta = storage::get_batch_meta(env, batch_nonce).ok_or(OracleError::BatchRootNotFound)?;
    let committer = &meta.committer;

    // Issue #1075 — leaves publish only for the source that committed the
    // root, and that source must still be authorized at apply time, so a
    // source removed after committing cannot keep applying its leaves and
    // no source can move another source's reputation.
    if &entry.source != committer {
        return Err(OracleError::BatchSourceMismatch);
    }
    if !storage::is_authorized_source(env, committer) {
        return Err(OracleError::UnauthorizedSource);
    }

    // Issue #1076 — reject zero on the batch path too.
    if entry.price <= 0 {
        return Err(OracleError::InvalidPrice);
    }

    if !merkle::verify_proof(
        env,
        entry,
        proof.leaf_index,
        batch_size,
        &proof.siblings,
        &root,
    )? {
        return Err(OracleError::InvalidMerkleProof);
    }

    // Issue #1067 - the identical timestamp gate as submit_price, checked
    // before the leaf is marked applied so a stale entry from an older
    // retained root is rejected with no storage change at all.
    utils::validate_submission_timestamp(env, &entry.asset, entry.timestamp)?;

    storage::mark_batch_leaf_applied(env, batch_nonce, proof.leaf_index)?;

    let data_point = PriceDataPoint {
        asset: entry.asset.clone(),
        price: entry.price,
        decimals: entry.decimals,
        timestamp: entry.timestamp,
        source: committer.clone(),
    };

    // Issue #570 - reputation tracked for batch path, for the committer.
    utils::update_reputation(env, committer, entry.price, &entry.asset, entry.timestamp);

    storage::set_latest_price(env, &entry.asset, &data_point);
    utils::append_history(env, &entry.asset, data_point.clone());

    BatchEntryApplied {
        asset: entry.asset.clone(),
        batch_nonce,
        price: entry.price,
    }
    .publish(env);

    Ok(data_point)
}

pub(crate) fn get_batch_nonce(env: &Env) -> u64 {
    storage::get_batch_nonce(env)
}

pub(crate) fn verify_batch_proof(
    env: &Env,
    batch_nonce: u64,
    entry: &BatchPriceEntry,
    proof: &MerkleProof,
) -> bool {
    let Some(root) = storage::get_batch_root(env, batch_nonce) else {
        return false;
    };
    let Some(batch_size) = storage::get_batch_size(env, batch_nonce) else {
        return false;
    };
    let Some(meta) = storage::get_batch_meta(env, batch_nonce) else {
        return false;
    };
    if entry.source != meta.committer {
        return false;
    }
    merkle::verify_proof_for_committer(
        env,
        entry,
        &meta.committer,
        proof.leaf_index,
        batch_size,
        &proof.siblings,
        &root,
    )
    .unwrap_or(false)
}

// -- Staking / slashing -----------------------------------------------------------------------

pub(crate) fn stake(
    env: &Env,
    source: &Address,
    amount: i128,
    token: &Address,
) -> Result<(), OracleError> {
    source.require_auth();

    if amount <= 0 {
        return Err(OracleError::InvalidStakeAmount);
    }

    if let Some(recorded) = storage::get_stake_token(env, source) {
        if recorded != *token {
            return Err(OracleError::StakeTokenMismatch);
        }
    }

    let token_client = token::Client::new(env, token);
    token_client.transfer(source, &env.current_contract_address(), &amount);

    storage::set_stake_token(env, source, token);
    let current = storage::get_stake(env, source);
    storage::set_stake(env, source, &(current + amount));

    SourceStaked {
        source: source.clone(),
        amount,
    }
    .publish(env);

    Ok(())
}

pub(crate) fn slash(
    env: &Env,
    source: &Address,
    amount: i128,
    reason: &String,
) -> Result<(), OracleError> {
    let admin = storage::get_admin(env);
    admin.require_auth();

    if amount <= 0 {
        return Err(OracleError::InvalidSlashAmount);
    }

    let current = storage::get_stake(env, source);
    if current <= 0 {
        return Err(OracleError::NoStakeToSlash);
    }

    let token = storage::get_stake_token(env, source).ok_or(OracleError::StakeTokenNotRecorded)?;
    let treasury = storage::get_stake_treasury(env).ok_or(OracleError::TreasuryNotConfigured)?;

    let slashed = if amount > current { current } else { amount };

    let token_client = token::Client::new(env, &token);
    token_client.transfer(&env.current_contract_address(), &treasury, &slashed);

    storage::set_stake(env, source, &(current - slashed));
    let count = storage::get_slash_count(env, source);
    storage::set_slash_count(env, source, &(count + 1));

    SourceSlashed {
        source: source.clone(),
        reason: reason.clone(),
        slashed,
    }
    .publish(env);

    Ok(())
}

pub(crate) fn get_stake_balance(env: &Env, source: &Address) -> i128 {
    storage::get_stake(env, source)
}

// ── Shared write-path validation (Issues #1076, #1077, #1078) ────────────────

/// Decimals a submission for `asset` must carry: the feed-catalog value when
/// the feed is registered (Issue #1078), otherwise the stored latest price's
/// scale (Issue #569). Ungoverned changes are always rejected.
pub(crate) fn validate_feed_decimals(
    env: &Env,
    asset: &String,
    decimals: u32,
) -> Result<(), OracleError> {
    if decimals > MAX_DECIMALS {
        return Err(OracleError::InvalidDecimals);
    }
    if let Some(catalog_decimals) = storage::get_feed_decimals(env, asset) {
        if catalog_decimals != decimals {
            return Err(OracleError::InvalidDecimals);
        }
    } else if let Some(prev) = storage::get_latest_price(env, asset) {
        if prev.decimals != decimals {
            return Err(OracleError::InvalidDecimals);
        }
    }
    Ok(())
}

/// Deviation guard shared by both write paths (Issue #1077).
///
/// - Threshold is per-feed when configured, else global; no threshold means
///   no guard.
/// - A reference price older than the configured max age does not freeze
///   the feed: the submission is accepted and becomes the new reference.
/// - An armed governed rebase accepts the next submission exactly once and
///   emits `FeedRebased`, without touching any other feed.
/// - Rejections emit `PriceDeviationRejected` with the asset and deviation
///   before returning the error (see the event's note on failed-invocation
///   event visibility).
pub(crate) fn check_deviation_guard(
    env: &Env,
    source: &Address,
    asset: &String,
    price: i128,
) -> Result<(), OracleError> {
    let Some(threshold_bps) = storage::effective_deviation_threshold(env, asset) else {
        return Ok(());
    };
    let Some(prev) = storage::get_latest_price(env, asset) else {
        return Ok(());
    };
    if !utils::deviation_exceeds(price, prev.price, threshold_bps) {
        return Ok(());
    }
    // Stale reference: the feed was down while the market moved. Age is
    // measured against the ledger clock, not the caller's timestamp.
    let now = env.ledger().timestamp();
    let reference_age = now.saturating_sub(prev.timestamp);
    if reference_age > storage::get_deviation_max_age_secs(env) {
        return Ok(());
    }
    // Governed one-shot rebase for this feed only.
    if storage::take_feed_rebase(env, asset) {
        FeedRebased {
            asset: asset.clone(),
            source: source.clone(),
            price,
            prev_price: prev.price,
        }
        .publish(env);
        return Ok(());
    }
    let deviation = utils::deviation_bps(price, prev.price);
    PriceDeviationRejected {
        asset: asset.clone(),
        source: source.clone(),
        price,
        prev_price: prev.price,
        deviation_bps: deviation.min(u64::MAX as u128) as u64,
        threshold_bps,
    }
    .publish(env);
    Err(OracleError::PriceDeviationTooLarge)
}

/// Exact rescale of a stored price between decimal scales (Issue #1078).
/// Scaling up is checked for overflow; scaling down must divide exactly —
/// a governed change must never silently truncate the published price.
pub(crate) fn rescale_price(
    price: i128,
    old_decimals: u32,
    new_decimals: u32,
) -> Result<i128, OracleError> {
    if new_decimals == old_decimals {
        return Ok(price);
    }
    if new_decimals > old_decimals {
        let factor = 10i128
            .checked_pow(new_decimals - old_decimals)
            .ok_or(OracleError::DecimalsRescaleOverflow)?;
        price
            .checked_mul(factor)
            .ok_or(OracleError::DecimalsRescaleOverflow)
    } else {
        let factor = 10i128
            .checked_pow(old_decimals - new_decimals)
            .ok_or(OracleError::DecimalsRescaleOverflow)?;
        if price % factor != 0 {
            return Err(OracleError::DecimalsRescaleInexact);
        }
        Ok(price / factor)
    }
}
