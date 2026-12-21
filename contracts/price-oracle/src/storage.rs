use soroban_sdk::{Address, Bytes, BytesN, Env, String, Vec};

use crate::errors::OracleError;
use crate::types::{
    BatchMeta, DataKey, FeedCatalogCommitment, GovernanceConfig, GovernanceProposal,
    MultiSigConfig, MultiSigProposal, PriceDataPoint, SourceReputation,
};

// Maximum number of historical data points kept per asset.
// Older entries beyond this cap are dropped on each write, keeping instance
// storage size bounded and preventing unbounded ledger-entry growth.
pub const MAX_HISTORY_LEN: u32 = 100;

// ── Admin ─────────────────────────────────────────────────────────────────────

pub fn set_admin(env: &Env, admin: &Address) {
    env.storage().instance().set(&DataKey::Admin, admin);
}

/// True once `set_admin` has been called (i.e. the contract is initialized).
pub fn has_admin(env: &Env) -> bool {
    env.storage().instance().has(&DataKey::Admin)
}

pub fn get_admin(env: &Env) -> Address {
    env.storage()
        .instance()
        .get(&DataKey::Admin)
        .expect("admin not initialized")
}

pub fn verify_admin(env: &Env, admin: &Address) -> Result<(), OracleError> {
    let stored: Address = env
        .storage()
        .instance()
        .get(&DataKey::Admin)
        .ok_or(OracleError::AdminOnly)?;
    if stored != *admin {
        return Err(OracleError::AdminOnly);
    }
    Ok(())
}

// Issue #565 — Two-step admin handover
pub const ADMIN_TRANSFER_WINDOW_SECONDS: u64 = 259_200; // 3 days (72 hours)

pub fn set_pending_admin(env: &Env, pending: &Address, deadline: u64) {
    env.storage()
        .instance()
        .set(&DataKey::PendingAdmin, &(pending.clone(), deadline));
}

pub fn get_pending_admin(env: &Env) -> Option<(Address, u64)> {
    env.storage().instance().get(&DataKey::PendingAdmin)
}

pub fn clear_pending_admin(env: &Env) {
    env.storage().instance().remove(&DataKey::PendingAdmin);
}

// ── Issue #379 — multi-region aware emergency pause ────────────────────────────

pub fn set_paused(env: &Env, paused: bool) {
    env.storage().instance().set(&DataKey::Paused, &paused);
}

pub fn is_paused(env: &Env) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::Paused)
        .unwrap_or(false)
}

// ── Issue #731 — selective (per-feed / per-write-path) pause flags ────────────
//
// The global `Paused` flag above is all-or-nothing: resuming it re-enables
// every write path at once.  These finer-grained flags let an operator pause
// (and later recover) a single feed or a single write path while leaving
// unrelated paths untouched.  A path is considered paused when *either* the
// global flag or its own flag is set, so recovery of a selective pause can
// never implicitly lift a global pause (and vice versa).

/// Pause or resume a single feed (identified by asset symbol).
pub fn set_feed_paused(env: &Env, feed: &String, paused: bool) {
    env.storage()
        .instance()
        .set(&DataKey::FeedPaused(feed.clone()), &paused);
}

/// True when the feed has been explicitly paused.
pub fn is_feed_paused(env: &Env, feed: &String) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::FeedPaused(feed.clone()))
        .unwrap_or(false)
}

/// True when writes for this feed must be rejected, taking the global pause
/// into account.
pub fn is_feed_write_blocked(env: &Env, feed: &String) -> bool {
    is_paused(env) || is_feed_paused(env, feed)
}

/// Pause or resume a single write path (e.g. "submit_price", "apply_batch").
pub fn set_write_path_paused(env: &Env, path: &String, paused: bool) {
    env.storage()
        .instance()
        .set(&DataKey::WritePathPaused(path.clone()), &paused);
}

/// True when the write path has been explicitly paused.
pub fn is_write_path_paused(env: &Env, path: &String) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::WritePathPaused(path.clone()))
        .unwrap_or(false)
}

/// True when writes through this path must be rejected, taking the global
/// pause into account.
pub fn is_write_path_blocked(env: &Env, path: &String) -> bool {
    is_paused(env) || is_write_path_paused(env, path)
}

/// Named write paths for selective pausing (Issue #731). The string form is
/// what `set_write_path_paused` stores, so admin tooling and the typed
/// checks in the submission path agree on the same keys.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WritePath {
    SubmitPrice,
    SubmitBatch,
    ApplyBatchEntry,
}

impl WritePath {
    pub fn as_str(&self) -> &'static str {
        match self {
            WritePath::SubmitPrice => "submit_price",
            WritePath::SubmitBatch => "submit_batch",
            WritePath::ApplyBatchEntry => "apply_batch_entry",
        }
    }
}

/// Typed selective-pause check used by the submission paths.
pub fn is_typed_write_path_paused(env: &Env, path: WritePath) -> bool {
    is_write_path_paused(env, &String::from_str(env, path.as_str()))
}

// ── Proxy / upgrade keys ──────────────────────────────────────────────────────

pub fn set_implementation(env: &Env, implementation: &Address) {
    env.storage()
        .instance()
        .set(&DataKey::Implementation, implementation);
}

pub fn get_implementation(env: &Env) -> Option<Address> {
    env.storage().instance().get(&DataKey::Implementation)
}

pub fn set_previous_implementation(env: &Env, implementation: &Address) {
    env.storage()
        .instance()
        .set(&DataKey::PreviousImplementation, implementation);
}

pub fn get_previous_implementation(env: &Env) -> Option<Address> {
    env.storage()
        .instance()
        .get(&DataKey::PreviousImplementation)
}

pub fn set_contract_version(env: &Env, version: u32) {
    env.storage()
        .instance()
        .set(&DataKey::ContractVersion, &version);
}

pub fn get_contract_version(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::ContractVersion)
        .unwrap_or(0)
}

// Issue #68 — storage layout version for migration safety
pub fn set_storage_layout_version(env: &Env, version: u32) {
    env.storage()
        .instance()
        .set(&DataKey::StorageLayoutVersion, &version);
}

pub fn get_storage_layout_version(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::StorageLayoutVersion)
        .unwrap_or(1)
}

pub fn is_authorized_source(env: &Env, source: &Address) -> bool {
    env.storage()
        .instance()
        .has(&DataKey::Source(source.clone()))
}

pub fn add_source(env: &Env, source: &Address, name: &String) {
    let key = DataKey::Source(source.clone());
    let already_present = env.storage().instance().has(&key);

    // Write the authorization flag.
    env.storage().instance().set(&key, &true);

    // Only write the name and bump the counter on the first registration.
    // Re-registering an existing source is a no-op for count and name,
    // saving two storage writes on the common "re-add" path.
    if !already_present {
        env.storage()
            .instance()
            .set(&DataKey::SourceName(source.clone()), name);
        let count = get_source_count(env);
        env.storage()
            .instance()
            .set(&DataKey::SourceCount, &(count + 1));
    }
}

pub fn remove_source(env: &Env, source: &Address) {
    let key = DataKey::Source(source.clone());
    if !env.storage().instance().has(&key) {
        return;
    }
    env.storage().instance().remove(&key);
    env.storage()
        .instance()
        .remove(&DataKey::SourceName(source.clone()));
    let count = get_source_count(env);
    if count > 0 {
        env.storage()
            .instance()
            .set(&DataKey::SourceCount, &(count - 1));
    }
}

pub fn get_source_count(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::SourceCount)
        .unwrap_or(0)
}

// ── Price data ────────────────────────────────────────────────────────────────

pub fn set_latest_price(env: &Env, asset: &String, data_point: &PriceDataPoint) {
    let is_new = !env
        .storage()
        .instance()
        .has(&DataKey::LatestPrice(asset.clone()));

    env.storage()
        .instance()
        .set(&DataKey::LatestPrice(asset.clone()), data_point);

    if is_new {
        // Issue #1084: AllAssets lives in persistent storage, not instance
        // storage. Instance storage is loaded on every invocation, so an
        // ever-growing Vec there can brick even admin/recovery calls once it
        // exceeds the ledger-entry size limit. Fall back to the legacy
        // instance copy once, for deployments written before this change.
        let mut assets = get_all_assets(env);
        assets.push_back(asset.clone());
        env.storage()
            .persistent()
            .set(&DataKey::AllAssets, &assets);
    }
}

pub fn get_latest_price(env: &Env, asset: &String) -> Option<PriceDataPoint> {
    env.storage()
        .instance()
        .get(&DataKey::LatestPrice(asset.clone()))
}

// Price history is stored in *persistent* storage.
// Instance storage is billed per ledger entry size on every transaction,
// making large growing vecs very expensive.  Persistent storage charges for
// access only when the entry is actually read or written.
pub fn set_price_history(env: &Env, asset: &String, history: &Vec<PriceDataPoint>) {
    env.storage()
        .persistent()
        .set(&DataKey::PriceHistory(asset.clone()), history);
}

pub fn get_price_history(env: &Env, asset: &String) -> Vec<PriceDataPoint> {
    env.storage()
        .persistent()
        .get(&DataKey::PriceHistory(asset.clone()))
        .unwrap_or_else(|| Vec::new(env))
}

// Issue #376 & Issue #572 — TTL / rent extension with caller auth, bounds validation, and auditable events.
pub fn extend_price_history_ttl(
    env: &Env,
    caller: &Address,
    asset: &String,
    threshold: u32,
    extend_to: u32,
) -> Result<(), OracleError> {
    caller.require_auth();
    if extend_to < threshold
        || threshold < MIN_TTL_THRESHOLD_LEDGERS
        || extend_to > MAX_TTL_EXTEND_TO_LEDGERS
    {
        return Err(OracleError::InvalidTtlBounds);
    }
    let key = DataKey::PriceHistory(asset.clone());
    if !env.storage().persistent().has(&key) {
        return Err(OracleError::AssetNotFound);
    }
    let prev_ttl = env.storage().persistent().get_ttl(&key);
    if prev_ttl == 0 {
        return Err(OracleError::TtlSubFloor);
    }
    env.storage().persistent().extend_ttl(&key, threshold, extend_to);
    let new_ttl = env.storage().persistent().get_ttl(&key);
    if new_ttl <= prev_ttl && prev_ttl < threshold {
        return Err(OracleError::TtlSubFloor);
    }
    crate::events::TtlExtended {
        asset: asset.clone(),
        caller: caller.clone(),
        previous_ttl: prev_ttl,
        new_ttl,
    }
    .publish(env);
    Ok(())
}

pub fn extend_instance_ttl(
    env: &Env,
    caller: &Address,
    threshold: u32,
    extend_to: u32,
) -> Result<(), OracleError> {
    caller.require_auth();
    if extend_to < threshold
        || threshold < MIN_TTL_THRESHOLD_LEDGERS
        || extend_to > MAX_TTL_EXTEND_TO_LEDGERS
    {
        return Err(OracleError::InvalidTtlBounds);
    }
    let prev_ttl = env.storage().instance().get_ttl();
    if prev_ttl == 0 {
        return Err(OracleError::TtlSubFloor);
    }
    env.storage().instance().extend_ttl(threshold, extend_to);
    let new_ttl = env.storage().instance().get_ttl();
    if new_ttl <= prev_ttl && prev_ttl < threshold {
        return Err(OracleError::TtlSubFloor);
    }
    crate::events::TtlExtended {
        asset: String::from_str(env, "instance"),
        caller: caller.clone(),
        previous_ttl: prev_ttl,
        new_ttl,
    }
    .publish(env);
    Ok(())
}

pub fn get_all_assets(env: &Env) -> Vec<String> {
    // Issue #1084: persistent first; legacy instance copy as migration fallback.
    if let Some(assets) = env.storage().persistent().get(&DataKey::AllAssets) {
        return assets;
    }
    env.storage()
        .instance()
        .get(&DataKey::AllAssets)
        .unwrap_or_else(|| Vec::new(env))
}

// ── Issue #1084 — registered-feed catalog ────────────────────────────────────
//
// The on-chain feed catalog was previously only a hash commitment
// (FeedCatalogCommitment): nothing on the write path consulted it, so any
// authorized source could mint unlimited new assets. Registration is now a
// per-feed flag; enforcement is an explicit admin toggle so an existing
// deployment can register its live feeds first and only then turn the gate
// on, instead of every feed breaking at upgrade time. A hard cap on the
// asset list applies regardless, so the list cannot grow without bound even
// before enforcement is enabled.

/// Hard ceiling on distinct assets, enforced even with the registry gate off.
pub const MAX_ASSETS: u32 = 512;

pub fn set_feed_registered(env: &Env, asset: &String, active: bool) {
    env.storage()
        .persistent()
        .set(&DataKey::RegisteredFeed(asset.clone()), &active);
}

pub fn is_feed_registered(env: &Env, asset: &String) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::RegisteredFeed(asset.clone()))
        .unwrap_or(false)
}

pub fn set_feed_registry_enforced(env: &Env, enforced: bool) {
    env.storage()
        .instance()
        .set(&DataKey::FeedRegistryEnforced, &enforced);
}

pub fn is_feed_registry_enforced(env: &Env) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::FeedRegistryEnforced)
        .unwrap_or(false)
}

/// Gate every price write through the feed catalog (#1084).
///
/// Assets that already have a price are grandfathered: they are already in
/// `AllAssets`, so allowing their updates cannot grow storage, and turning
/// enforcement on must not freeze live feeds that predate registration.
/// A *new* asset is rejected with `UnregisteredAsset` when enforcement is on
/// and it is not registered/active, and always rejected once `MAX_ASSETS`
/// distinct assets exist. Rejection happens before any storage write, so
/// repeated unregistered writes cannot grow instance (or persistent) state.
pub fn ensure_asset_writable(env: &Env, asset: &String) -> Result<(), OracleError> {
    if get_latest_price(env, asset).is_some() {
        return Ok(());
    }
    if is_feed_registry_enforced(env) && !is_feed_registered(env, asset) {
        return Err(OracleError::UnregisteredAsset);
    }
    if get_all_assets(env).len() >= MAX_ASSETS {
        return Err(OracleError::UnregisteredAsset);
    }
    Ok(())
}

/// Policy version reported in snapshots/evidence: the committed feed-catalog
/// version, or 1 before any catalog has been committed.
pub fn get_policy_version(env: &Env) -> u32 {
    get_feed_catalog_commitment(env).map(|c| c.version).unwrap_or(1)
}

// ── Trusted assets ────────────────────────────────────────────────────────────

pub fn set_trusted_asset(env: &Env, asset: &String, trusted: bool) {
    env.storage()
        .instance()
        .set(&DataKey::TrustedAsset(asset.clone()), &trusted);
}

pub fn is_trusted_asset(env: &Env, asset: &String) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::TrustedAsset(asset.clone()))
        .unwrap_or(false)
}

// Issue #69 — deviation threshold
pub fn set_deviation_threshold(env: &Env, threshold_bps: u32) {
    env.storage()
        .instance()
        .set(&DataKey::DeviationThreshold, &threshold_bps);
}

pub fn get_deviation_threshold(env: &Env) -> Option<u32> {
    env.storage().instance().get(&DataKey::DeviationThreshold)
}

// Issue #1081 — batch nonces, roots, sizes, applied-leaf trackers and prune
// watermarks are all keyed by committer.  Two sources can therefore commit
// at the same nonce value concurrently; replay protection is per source
// (a source can never reuse its own nonce), and retention pruning for one
// committer never evicts another committer's roots.
pub fn get_batch_nonce(env: &Env, source: &Address) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::BatchNonce(source.clone()))
        .unwrap_or(0)
}

pub fn increment_batch_nonce(env: &Env, source: &Address) -> u64 {
    let next = get_batch_nonce(env, source) + 1;
    env.storage()
        .instance()
        .set(&DataKey::BatchNonce(source.clone()), &next);
    next
}

// Issue #385 — Merkle batch replay / DoS hardening.
//
// Only the most recent RETAINED_BATCH_ROOTS roots per committer are
// retained.  Older roots (and their applied-leaf trackers) are pruned on
// every new batch commit by that committer so batch bookkeeping cannot
// grow without bound over the contract's lifetime.  A per-committer
// watermark avoids rescanning already-pruned nonces on each commit.
pub const RETAINED_BATCH_ROOTS: u64 = 16;

pub fn set_batch_root(env: &Env, source: &Address, nonce: u64, root: &Bytes) {
    env.storage()
        .instance()
        .set(&DataKey::BatchRoot(source.clone(), nonce), root);
    // The just-committed root is at `nonce`; the next batch will be `nonce + 1`.
    prune_batch_roots(env, source, nonce + 1);
}

/// Store the number of entries in a batch alongside its root.
/// Required for enforce leaf_index < batch_size (Issue #567).
pub fn set_batch_size(env: &Env, source: &Address, nonce: u64, size: u32) {
    env.storage()
        .instance()
        .set(&DataKey::BatchSize(source.clone(), nonce), &size);
}

pub fn get_batch_size(env: &Env, source: &Address, nonce: u64) -> Option<u32> {
    env.storage()
        .instance()
        .get(&DataKey::BatchSize(source.clone(), nonce))
}

pub fn get_batch_root(env: &Env, source: &Address, nonce: u64) -> Option<Bytes> {
    env.storage()
        .instance()
        .get(&DataKey::BatchRoot(source.clone(), nonce))
}

fn prune_batch_roots(env: &Env, source: &Address, current_nonce: u64) {
    let keep_from = current_nonce.saturating_sub(RETAINED_BATCH_ROOTS);
    let watermark = get_batch_prune_watermark(env, source);
    let prune_to = keep_from.max(watermark).min(current_nonce);

    let mut k = watermark;
    while k < prune_to {
        env.storage()
            .instance()
            .remove(&DataKey::BatchRoot(source.clone(), k));
        env.storage()
            .instance()
            .remove(&DataKey::BatchSize(source.clone(), k));
        env.storage()
            .instance()
            .remove(&DataKey::BatchMeta(k));
        env.storage()
            .instance()
            .remove(&DataKey::BatchAppliedLeaves(k));
        k += 1;
    }
    if prune_to > watermark {
        env.storage()
            .instance()
            .set(&DataKey::BatchPruneWatermark(source.clone()), &prune_to);
    }
}

pub fn get_batch_prune_watermark(env: &Env, source: &Address) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::BatchPruneWatermark(source.clone()))
        .unwrap_or(0)
}

/// Applied-leaf tracker for a committed batch (Issue #385).
///
/// `apply_batch_entry` is permissionless (the Merkle proof is the
/// authorization), so without a per-batch applied-set anyone could re-apply
/// the same leaf repeatedly, spamming history with duplicate entries.  The
/// tracker makes each leaf single-use per (committer, batch); it is pruned
/// together with its root once the batch ages out of RETAINED_BATCH_ROOTS.
pub fn get_batch_applied_leaves(env: &Env, source: &Address, nonce: u64) -> Vec<u32> {
    env.storage()
        .instance()
        .get(&DataKey::BatchAppliedLeaves(source.clone(), nonce))
        .unwrap_or_else(|| Vec::new(env))
}

pub fn mark_batch_leaf_applied(
    env: &Env,
    source: &Address,
    nonce: u64,
    leaf_index: u32,
) -> Result<(), OracleError> {
    let mut applied = get_batch_applied_leaves(env, source, nonce);
    for i in 0..applied.len() {
        if let Some(idx) = applied.get(i) {
            if idx == leaf_index {
                return Err(OracleError::BatchEntryAlreadyApplied);
            }
        }
    }
    applied.push_back(leaf_index);
    env.storage()
        .instance()
        .set(&DataKey::BatchAppliedLeaves(source.clone(), nonce), &applied);
    Ok(())
}

pub fn set_query_fee(env: &Env, fee: &i128) {
    env.storage().instance().set(&DataKey::QueryFee, fee);
}

pub fn get_query_fee(env: &Env) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::QueryFee)
        .unwrap_or(0)
}

pub fn set_whitelist(env: &Env, addr: &Address, status: bool) {
    env.storage()
        .instance()
        .set(&DataKey::Whitelist(addr.clone()), &status);
}

// Issue #561 — whitelist is a fee-exempt consumer allowlist.
// Returns true when the address has been explicitly granted fee-exempt status
// by an admin via set_whitelist.  A missing key is treated as false so
// newly-deployed contracts start with an empty whitelist.
pub fn is_whitelisted(env: &Env, addr: &Address) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::Whitelist(addr.clone()))
        .unwrap_or(false)
}

pub fn get_fee_balance(env: &Env) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::FeeBalance)
        .unwrap_or(0)
}

pub fn set_fee_balance(env: &Env, balance: &i128) {
    env.storage().instance().set(&DataKey::FeeBalance, balance);
}

pub fn set_fee_token(env: &Env, token: &Address) {
    env.storage().instance().set(&DataKey::FeeToken, token);
}

pub fn get_fee_token(env: &Env) -> Option<Address> {
    env.storage().instance().get(&DataKey::FeeToken)
}

// Issue #70 — source reputation
pub fn set_source_reputation(env: &Env, source: &Address, reputation: &SourceReputation) {
    env.storage()
        .instance()
        .set(&DataKey::SourceReputation(source.clone()), reputation);
}

pub fn get_source_reputation(env: &Env, source: &Address) -> Option<SourceReputation> {
    env.storage()
        .instance()
        .get(&DataKey::SourceReputation(source.clone()))
}

pub fn remove_source_reputation(env: &Env, source: &Address) {
    env.storage()
        .instance()
        .remove(&DataKey::SourceReputation(source.clone()));
}

// ── Multi-sig ─────────────────────────────────────────────────────────────────

pub fn set_multisig_config(env: &Env, config: &MultiSigConfig) {
    env.storage()
        .instance()
        .set(&DataKey::MultiSigConfig, config);
}

pub fn get_multisig_config(env: &Env) -> Option<MultiSigConfig> {
    env.storage().instance().get(&DataKey::MultiSigConfig)
}

pub fn get_msig_proposal_count(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::ProposalCount)
        .unwrap_or(0)
}

pub fn set_msig_proposal_count(env: &Env, count: u32) {
    env.storage().instance().set(&DataKey::ProposalCount, &count);
}

pub fn set_proposal_count(env: &Env, count: u32) {
    set_msig_proposal_count(env, count);
}

pub fn set_msig_proposal(env: &Env, proposal: &MultiSigProposal) {
    env.storage()
        .instance()
        .set(&DataKey::MultiSigProposal(proposal.id), proposal);
}

pub fn get_msig_proposal(env: &Env, id: u32) -> Option<MultiSigProposal> {
    env.storage().instance().get(&DataKey::MultiSigProposal(id))
}

// ── Governance (token-based voting) ──────────────────────────────────────────

pub fn set_gov_config(env: &Env, config: &GovernanceConfig) {
    env.storage()
        .instance()
        .set(&DataKey::GovernanceConfig, config);
}

pub fn get_gov_config(env: &Env) -> Option<GovernanceConfig> {
    env.storage().instance().get(&DataKey::GovernanceConfig)
}

pub fn increment_proposal_count(env: &Env) -> u32 {
    let count = env
        .storage()
        .instance()
        .get(&DataKey::GovernanceProposalCount)
        .unwrap_or(0);
    let next = count + 1;
    env.storage()
        .instance()
        .set(&DataKey::GovernanceProposalCount, &next);
    next
}

pub fn get_proposal_count(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::GovernanceProposalCount)
        .unwrap_or(0)
}

pub fn set_gov_proposal(env: &Env, proposal: &GovernanceProposal) {
    env.storage()
        .instance()
        .set(&DataKey::GovernanceProposal(proposal.id), proposal);
}

pub fn get_gov_proposal(env: &Env, id: u32) -> Option<GovernanceProposal> {
    env.storage().instance().get(&DataKey::GovernanceProposal(id))
}

pub fn set_multisig_proposal(env: &Env, proposal: &MultiSigProposal) {
    env.storage()
        .instance()
        .set(&DataKey::MultiSigProposal(proposal.id), proposal);
}

pub fn get_multisig_proposal(env: &Env, id: u32) -> Option<MultiSigProposal> {
    env.storage().instance().get(&DataKey::MultiSigProposal(id))
}

pub fn record_vote(env: &Env, proposal_id: u32, voter: &Address, support: bool) {
    env.storage()
        .instance()
        .set(&DataKey::Vote(proposal_id, voter.clone()), &support);
}

pub fn has_voted(env: &Env, proposal_id: u32, voter: &Address) -> bool {
    env.storage()
        .instance()
        .has(&DataKey::Vote(proposal_id, voter.clone()))
}

// ── Staking ───────────────────────────────────────────────────────────────────

pub fn get_stake(env: &Env, addr: &Address) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::StakeInfo(addr.clone()))
        .unwrap_or(0)
}

pub fn set_stake(env: &Env, addr: &Address, amount: &i128) {
    env.storage()
        .instance()
        .set(&DataKey::StakeInfo(addr.clone()), amount);
}

/// The token a source used to stake.
///
/// Slashing has to move real tokens, and a `StakeInfo` counter alone does not
/// say *which* token it is denominated in.  Recording it here is what lets
/// `slash` transfer from the correct asset and lets `stake` reject a top-up in
/// a different token instead of silently mixing denominations.
pub fn get_stake_token(env: &Env, addr: &Address) -> Option<Address> {
    env.storage().instance().get(&DataKey::StakeToken(addr.clone()))
}

pub fn set_stake_token(env: &Env, addr: &Address, token: &Address) {
    env.storage()
        .instance()
        .set(&DataKey::StakeToken(addr.clone()), token);
}

/// Destination for slashed stake.  Required before `slash` can move anything,
/// so an admin has to state explicitly where confiscated funds go rather than
/// having them default into an unreviewed account.
pub fn get_stake_treasury(env: &Env) -> Option<Address> {
    env.storage().instance().get(&DataKey::StakeTreasury)
}

pub fn set_stake_treasury(env: &Env, treasury: &Address) {
    env.storage()
        .instance()
        .set(&DataKey::StakeTreasury, treasury);
}

pub fn get_slash_count(env: &Env, addr: &Address) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::SlashCount(addr.clone()))
        .unwrap_or(0)
}

// ── Proxy upgrade timelock (Issue #375) ────────────────────────────────────────

pub fn set_pending_upgrade(env: &Env, wasm_hash: &BytesN<32>, eta: u64) {
    env.storage()
        .instance()
        .set(&DataKey::PendingUpgradeHash, wasm_hash);
    env.storage()
        .instance()
        .set(&DataKey::PendingUpgradeEta, &eta);
    env.storage()
        .instance()
        .set(&DataKey::UpgradeApprovals, &Vec::<Address>::new(env));
}

pub fn get_pending_upgrade(env: &Env) -> Option<BytesN<32>> {
    env.storage().instance().get(&DataKey::PendingUpgradeHash)
}

pub fn get_pending_upgrade_eta(env: &Env) -> Option<u64> {
    env.storage().instance().get(&DataKey::PendingUpgradeEta)
}

pub fn clear_pending_upgrade(env: &Env) {
    env.storage()
        .instance()
        .remove(&DataKey::PendingUpgradeHash);
    env.storage().instance().remove(&DataKey::PendingUpgradeEta);
    env.storage().instance().remove(&DataKey::UpgradeApprovals);
}

pub fn get_upgrade_approvals(env: &Env) -> Vec<Address> {
    env.storage()
        .instance()
        .get(&DataKey::UpgradeApprovals)
        .unwrap_or_else(|| Vec::new(env))
}

pub fn record_upgrade_approval(env: &Env, signer: &Address) {
    let mut approvals = get_upgrade_approvals(env);
    approvals.push_back(signer.clone());
    env.storage()
        .instance()
        .set(&DataKey::UpgradeApprovals, &approvals);
}

// ── Canary rollout (Issue #375) ─────────────────────────────────────────────────

pub fn set_canary(env: &Env, implementation: &Address, traffic_share_bps: u32) {
    env.storage()
        .instance()
        .set(&DataKey::CanaryImplementation, implementation);
    env.storage()
        .instance()
        .set(&DataKey::CanaryTrafficShareBps, &traffic_share_bps);
}

pub fn get_canary(env: &Env) -> Option<(Address, u32)> {
    let implementation: Address = env
        .storage()
        .instance()
        .get(&DataKey::CanaryImplementation)?;
    let bps: u32 = env
        .storage()
        .instance()
        .get(&DataKey::CanaryTrafficShareBps)
        .unwrap_or(0);
    Some((implementation, bps))
}

pub fn clear_canary(env: &Env) {
    env.storage()
        .instance()
        .remove(&DataKey::CanaryImplementation);
    env.storage()
        .instance()
        .remove(&DataKey::CanaryTrafficShareBps);
}

// ── TTL / rent management (Issue #376) ──────────────────────────────────────────

// Persistent-entry TTL floor and extension target, expressed in ledgers
// (~5s/ledger on mainnet). Floor ~7 days, extended out to ~90 days so the
// scheduled rent job (see scripts/extend-ttl-job.ts) has a wide safety
// margin between runs.
pub const TTL_FLOOR_LEDGERS: u32 = 120_960; // ~7 days
pub const TTL_EXTEND_TO_LEDGERS: u32 = 1_555_200; // ~90 days
// Issue #572 — TTL bounds validation constants
pub const MIN_TTL_THRESHOLD_LEDGERS: u32 = 17_280; // ~24 hours
pub const MAX_TTL_EXTEND_TO_LEDGERS: u32 = 3_110_400; // ~180 days

/// Extend the TTL of a single asset's price history entry so it never
/// expires between scheduled rent-payment runs.
pub fn extend_price_history_ttl_default(env: &Env, asset: &String) {
    env.storage().persistent().extend_ttl(
        &DataKey::PriceHistory(asset.clone()),
        TTL_FLOOR_LEDGERS,
        TTL_EXTEND_TO_LEDGERS,
    );
}

/// Extend the instance storage TTL, which covers Admin, GovernanceConfig,
/// GovernanceProposal, and MultiSigConfig entries (Soroban bills and expires
/// instance storage as a single ledger entry shared by all `.instance()`
/// keys, so there is no per-key TTL to extend for these).
pub fn extend_instance_ttl_default(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_FLOOR_LEDGERS, TTL_EXTEND_TO_LEDGERS);
}

pub fn set_slash_count(env: &Env, addr: &Address, count: &u32) {
    env.storage()
        .instance()
        .set(&DataKey::SlashCount(addr.clone()), count);
}

// ── Feed catalog commitment (Issue #725) ─────────────────────────────────────

pub fn get_feed_catalog_commitment(env: &Env) -> Option<FeedCatalogCommitment> {
    env.storage().instance().get(&DataKey::FeedCatalogCommitment)
}

pub fn set_feed_catalog_commitment(env: &Env, commitment: &FeedCatalogCommitment) {
    env.storage()
        .instance()
        .set(&DataKey::FeedCatalogCommitment, commitment);
}


// ── Issue #1075 — batch committer binding ────────────────────────────────────

pub fn set_batch_meta(env: &Env, nonce: u64, meta: &BatchMeta) {
    env.storage()
        .instance()
        .set(&DataKey::BatchMeta(nonce), meta);
}

pub fn get_batch_meta(env: &Env, nonce: u64) -> Option<BatchMeta> {
    env.storage().instance().get(&DataKey::BatchMeta(nonce))
}

// ── Issue #1078 — feed catalog decimals ──────────────────────────────────────

/// Catalog decimals for a registered feed, set at registration and changed
/// only through the governed `UpdateAssetDecimals` proposal.
pub fn get_feed_decimals(env: &Env, asset: &String) -> Option<u32> {
    env.storage()
        .instance()
        .get(&DataKey::FeedDecimals(asset.clone()))
}

pub fn set_feed_decimals(env: &Env, asset: &String, decimals: u32) {
    env.storage()
        .instance()
        .set(&DataKey::FeedDecimals(asset.clone()), &decimals);
}

// ── Issue #1077 — per-feed deviation guard configuration ─────────────────────

/// Default max age of the reference price for the deviation guard. A
/// reference older than this no longer freezes the feed: the market may
/// legitimately have moved beyond the threshold during the outage.
pub const DEFAULT_DEVIATION_MAX_AGE_SECS: u64 = 3_600;

pub fn set_feed_deviation_threshold(env: &Env, asset: &String, threshold_bps: Option<u32>) {
    match threshold_bps {
        Some(bps) => env
            .storage()
            .instance()
            .set(&DataKey::FeedDeviationThreshold(asset.clone()), &bps),
        None => env
            .storage()
            .instance()
            .remove(&DataKey::FeedDeviationThreshold(asset.clone())),
    }
}

pub fn get_feed_deviation_threshold(env: &Env, asset: &String) -> Option<u32> {
    env.storage()
        .instance()
        .get(&DataKey::FeedDeviationThreshold(asset.clone()))
}

/// Effective deviation threshold for a feed: the per-feed override when set,
/// otherwise the global threshold.
pub fn effective_deviation_threshold(env: &Env, asset: &String) -> Option<u32> {
    get_feed_deviation_threshold(env, asset).or_else(|| get_deviation_threshold(env))
}

pub fn set_deviation_max_age_secs(env: &Env, secs: u64) {
    env.storage()
        .instance()
        .set(&DataKey::DeviationMaxAgeSecs, &secs);
}

pub fn get_deviation_max_age_secs(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::DeviationMaxAgeSecs)
        .unwrap_or(DEFAULT_DEVIATION_MAX_AGE_SECS)
}

/// Arm a one-shot governed rebase for a feed (Issue #1077).
pub fn set_feed_rebase_pending(env: &Env, asset: &String, pending: bool) {
    if pending {
        env.storage()
            .instance()
            .set(&DataKey::FeedRebasePending(asset.clone()), &true);
    } else {
        env.storage()
            .instance()
            .remove(&DataKey::FeedRebasePending(asset.clone()));
    }
}

pub fn is_feed_rebase_pending(env: &Env, asset: &String) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::FeedRebasePending(asset.clone()))
        .unwrap_or(false)
}

/// Consume an armed rebase, returning true exactly once per arming.
pub fn take_feed_rebase(env: &Env, asset: &String) -> bool {
    if is_feed_rebase_pending(env, asset) {
        set_feed_rebase_pending(env, asset, false);
        true
    } else {
        false
    }
}
