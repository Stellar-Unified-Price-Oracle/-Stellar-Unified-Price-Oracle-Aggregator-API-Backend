// Storage layout (Issues #1071, #1072, #1073).
//
// Instance storage holds only fixed-size configuration: admin, pause flags,
// thresholds, nonces, counters, fee config, multisig/governance config,
// pending upgrade/canary, feed-catalog commitment and policy version. Its
// size does not depend on the number of assets, sources or batches.
//
// Everything that grows with assets/sources/batches/proposals lives in
// persistent storage under per-entity keys with per-key TTL extension:
// latest price, asset index entries, feed quote/trusted/paused flags, ring
// history slots, source authorization/name/reputation/stake, whitelist,
// batch roots/sizes/applied-leaf bitmap words, proposals and votes.
//
// Migration from the pre-#1073 layout is lazy and lossless: reads fall back
// to the legacy instance entry, writes go to persistent storage and remove
// the legacy instance entry. `migrate_legacy_state` (admin entrypoint
// `migrate_storage`) moves entries eagerly for a bounded list of
// assets/sources/batches, and price-history vectors / applied-leaf vectors
// are converted to the ring / bitmap on first write (or by that migration).

use soroban_sdk::{Address, Bytes, BytesN, Env, IntoVal, String, TryFromVal, Val, Vec};

use crate::errors::OracleError;
use crate::types::{
    DataKey, FeedCatalogCommitment, GovernanceConfig, GovernanceProposal, MultiSigConfig,
    MultiSigProposal, PriceDataPoint, SourceReputation,
};

pub const MAX_HISTORY_LEN: u32 = 100;
/// Issue #1072 — hard cap on leaves per batch so the applied-leaf bitmap is
/// bounded (MAX_BATCH_SIZE / 64 words). `submit_batch` rejects larger sizes.
pub const MAX_BATCH_SIZE: u32 = 1024;
pub const RETAINED_BATCH_ROOTS: u64 = 16;
pub const ADMIN_TRANSFER_WINDOW_SECONDS: u64 = 259_200; // 3 days

// Persistent-entry TTL floor / extension target in ledgers (~5s/ledger):
// floor ~7 days, extended to ~90 days.
pub const TTL_FLOOR_LEDGERS: u32 = 120_960;
pub const TTL_EXTEND_TO_LEDGERS: u32 = 1_555_200;
pub const MIN_TTL_THRESHOLD_LEDGERS: u32 = 17_280; // ~24 hours
pub const MAX_TTL_EXTEND_TO_LEDGERS: u32 = 3_110_400; // ~180 days

// ── Persistent helpers with legacy-instance fallback ─────────────────────────

fn persist_set<V>(env: &Env, key: &DataKey, value: &V)
where
    V: IntoVal<Env, Val>,
{
    env.storage().persistent().set(key, value);
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_FLOOR_LEDGERS, TTL_EXTEND_TO_LEDGERS);
    // Drop any pre-#1073 instance copy so instance size actually shrinks.
    env.storage().instance().remove(key);
}

fn persist_get<V>(env: &Env, key: &DataKey) -> Option<V>
where
    V: TryFromVal<Env, Val>,
{
    env.storage()
        .persistent()
        .get(key)
        .or_else(|| env.storage().instance().get(key))
}

fn persist_has(env: &Env, key: &DataKey) -> bool {
    env.storage().persistent().has(key) || env.storage().instance().has(key)
}

fn persist_remove(env: &Env, key: &DataKey) {
    env.storage().persistent().remove(key);
    env.storage().instance().remove(key);
}

/// Move one legacy instance entry to persistent storage. Returns true when
/// an entry was moved.
fn migrate_key<V>(env: &Env, key: &DataKey) -> bool
where
    V: TryFromVal<Env, Val> + IntoVal<Env, Val>,
{
    if env.storage().persistent().has(key) {
        let had_legacy = env.storage().instance().has(key);
        env.storage().instance().remove(key);
        return had_legacy;
    }
    match env.storage().instance().get::<DataKey, V>(key) {
        Some(value) => {
            persist_set(env, key, &value);
            true
        }
        None => false,
    }
}

// ── Admin / fixed-size instance config ───────────────────────────────────────

pub fn set_admin(env: &Env, admin: &Address) {
    env.storage().instance().set(&DataKey::Admin, admin);
}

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

pub fn set_paused(env: &Env, paused: bool) {
    env.storage().instance().set(&DataKey::Paused, &paused);
}

pub fn is_paused(env: &Env) -> bool {
    env.storage().instance().get(&DataKey::Paused).unwrap_or(false)
}

/// Per-feed pause flag: grows with feeds, so persistent (Issue #1073).
pub fn set_feed_paused(env: &Env, feed: &String, paused: bool) {
    persist_set(env, &DataKey::FeedPaused(feed.clone()), &paused);
}

pub fn is_feed_paused(env: &Env, feed: &String) -> bool {
    persist_get(env, &DataKey::FeedPaused(feed.clone())).unwrap_or(false)
}

pub fn is_feed_write_blocked(env: &Env, feed: &String) -> bool {
    is_paused(env) || is_feed_paused(env, feed)
}

/// Named write paths that can be selectively paused (Issue #731).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WritePath {
    SubmitPrice,
    SubmitBatch,
    ApplyBatchEntry,
}

impl WritePath {
    pub fn key(&self, env: &Env) -> String {
        match self {
            WritePath::SubmitPrice => String::from_str(env, "submit_price"),
            WritePath::SubmitBatch => String::from_str(env, "submit_batch"),
            WritePath::ApplyBatchEntry => String::from_str(env, "apply_batch_entry"),
        }
    }
}

pub fn set_write_path_paused(env: &Env, path: &String, paused: bool) {
    persist_set(env, &DataKey::WritePathPaused(path.clone()), &paused);
}

pub fn is_write_path_paused(env: &Env, path: &String) -> bool {
    persist_get(env, &DataKey::WritePathPaused(path.clone())).unwrap_or(false)
}

pub fn is_write_path_blocked(env: &Env, path: &String) -> bool {
    is_paused(env) || is_write_path_paused(env, path)
}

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
    env.storage().instance().get(&DataKey::PreviousImplementation)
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

pub fn set_policy_version(env: &Env, version: u32) {
    env.storage()
        .instance()
        .set(&DataKey::PolicyVersion, &version);
}

pub fn get_policy_version(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::PolicyVersion)
        .unwrap_or(1)
}

// ── Sources (per-source: persistent) ─────────────────────────────────────────

pub fn is_authorized_source(env: &Env, source: &Address) -> bool {
    persist_has(env, &DataKey::Source(source.clone()))
}

pub fn add_source(env: &Env, source: &Address, name: &String) {
    let key = DataKey::Source(source.clone());
    let already_present = persist_has(env, &key);
    persist_set(env, &key, &true);
    if !already_present {
        persist_set(env, &DataKey::SourceName(source.clone()), name);
        let count = get_source_count(env);
        env.storage()
            .instance()
            .set(&DataKey::SourceCount, &(count + 1));
    }
}

pub fn remove_source(env: &Env, source: &Address) {
    let key = DataKey::Source(source.clone());
    if !persist_has(env, &key) {
        return;
    }
    persist_remove(env, &key);
    persist_remove(env, &DataKey::SourceName(source.clone()));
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

// ── Asset index (per-asset entries: persistent; count: instance) ─────────────

fn get_asset_count(env: &Env) -> Option<u32> {
    env.storage().instance().get(&DataKey::AssetCount)
}

/// Convert the legacy `AllAssets` instance Vec into per-index persistent
/// entries, once. No-op when the index already exists.
fn materialize_asset_index(env: &Env) {
    if get_asset_count(env).is_some() {
        env.storage().instance().remove(&DataKey::AllAssets);
        return;
    }
    let legacy: Vec<String> = env
        .storage()
        .instance()
        .get(&DataKey::AllAssets)
        .unwrap_or_else(|| Vec::new(env));
    for i in 0..legacy.len() {
        if let Some(asset) = legacy.get(i) {
            persist_set(env, &DataKey::AssetIndex(i), &asset);
        }
    }
    env.storage()
        .instance()
        .set(&DataKey::AssetCount, &legacy.len());
    env.storage().instance().remove(&DataKey::AllAssets);
}

fn register_asset(env: &Env, asset: &String) {
    materialize_asset_index(env);
    let count = get_asset_count(env).unwrap_or(0);
    persist_set(env, &DataKey::AssetIndex(count), asset);
    env.storage()
        .instance()
        .set(&DataKey::AssetCount, &(count + 1));
}

pub fn get_all_assets(env: &Env) -> Vec<String> {
    match get_asset_count(env) {
        Some(count) => {
            let mut assets = Vec::new(env);
            for i in 0..count {
                if let Some(asset) =
                    persist_get::<String>(env, &DataKey::AssetIndex(i))
                {
                    assets.push_back(asset);
                }
            }
            assets
        }
        // Pre-migration layout: read the legacy vector as-is.
        None => env
            .storage()
            .instance()
            .get(&DataKey::AllAssets)
            .unwrap_or_else(|| Vec::new(env)),
    }
}

// ── Latest price + feed quote (per-asset: persistent) ────────────────────────

pub fn set_latest_price(env: &Env, asset: &String, data_point: &PriceDataPoint) {
    let is_new = get_latest_price(env, asset).is_none();
    // Drain a legacy AllAssets vector even when this asset already existed.
    materialize_asset_index(env);
    persist_set(env, &DataKey::LatestPrice(asset.clone()), data_point);
    if is_new {
        register_asset(env, asset);
    }
}

pub fn get_latest_price(env: &Env, asset: &String) -> Option<PriceDataPoint> {
    persist_get(env, &DataKey::LatestPrice(asset.clone()))
}

/// Explicit quote currency for a feed (Issue #1074). Feeds that were never
/// configured default to "USD", matching the aggregator, which queries every
/// provider in USD terms.
pub fn set_feed_quote(env: &Env, asset: &String, quote: &String) {
    persist_set(env, &DataKey::FeedQuote(asset.clone()), quote);
}

pub fn get_feed_quote(env: &Env, asset: &String) -> String {
    persist_get(env, &DataKey::FeedQuote(asset.clone()))
        .unwrap_or_else(|| String::from_str(env, "USD"))
}

pub fn set_trusted_asset(env: &Env, asset: &String, trusted: bool) {
    persist_set(env, &DataKey::TrustedAsset(asset.clone()), &trusted);
}

pub fn is_trusted_asset(env: &Env, asset: &String) -> bool {
    persist_get(env, &DataKey::TrustedAsset(asset.clone())).unwrap_or(false)
}

pub fn set_deviation_threshold(env: &Env, threshold_bps: u32) {
    env.storage()
        .instance()
        .set(&DataKey::DeviationThreshold, &threshold_bps);
}

pub fn get_deviation_threshold(env: &Env) -> Option<u32> {
    env.storage().instance().get(&DataKey::DeviationThreshold)
}

// ── Price history ring buffer (Issue #1071) ──────────────────────────────────
//
// Per asset: `HistorySlot(asset, idx)` persistent entries plus one
// `HistoryMeta(asset) = (head, count)` where head is the next slot to write.
// An append writes exactly one slot and the meta: O(1) in history length.
// Reads of `limit` entries touch only `limit` slots. The legacy
// `PriceHistory(asset) -> Vec<PriceDataPoint>` layout is converted lazily on
// first write; reads before conversion serve the legacy vector.

fn history_meta(env: &Env, asset: &String) -> Option<(u32, u32)> {
    env.storage()
        .persistent()
        .get(&DataKey::HistoryMeta(asset.clone()))
}

fn legacy_history(env: &Env, asset: &String) -> Option<Vec<PriceDataPoint>> {
    env.storage()
        .persistent()
        .get(&DataKey::PriceHistory(asset.clone()))
}

/// Convert a legacy history vector into ring slots. Returns (head, count).
fn migrate_legacy_history(env: &Env, asset: &String) -> (u32, u32) {
    if let Some(meta) = history_meta(env, asset) {
        return meta;
    }
    let legacy = match legacy_history(env, asset) {
        Some(v) => v,
        None => return (0, 0),
    };
    let len = legacy.len();
    let start = len.saturating_sub(MAX_HISTORY_LEN);
    let count = len - start;
    for i in 0..count {
        if let Some(dp) = legacy.get(start + i) {
            persist_set(env, &DataKey::HistorySlot(asset.clone(), i), &dp);
        }
    }
    let head = count % MAX_HISTORY_LEN;
    persist_set(env, &DataKey::HistoryMeta(asset.clone()), &(head, count));
    env.storage()
        .persistent()
        .remove(&DataKey::PriceHistory(asset.clone()));
    (head, count)
}

/// O(1) append: one slot write + one meta write, independent of how many
/// entries are already stored (after the one-time legacy conversion).
pub fn append_price_history(env: &Env, asset: &String, data_point: &PriceDataPoint) {
    let (head, count) = migrate_legacy_history(env, asset);
    persist_set(env, &DataKey::HistorySlot(asset.clone(), head), data_point);
    let next_head = (head + 1) % MAX_HISTORY_LEN;
    let next_count = if count < MAX_HISTORY_LEN {
        count + 1
    } else {
        MAX_HISTORY_LEN
    };
    persist_set(
        env,
        &DataKey::HistoryMeta(asset.clone()),
        &(next_head, next_count),
    );
}

/// Replace an asset's history with `history` (kept for compatibility;
/// stores the newest MAX_HISTORY_LEN entries as ring slots).
pub fn set_price_history(env: &Env, asset: &String, history: &Vec<PriceDataPoint>) {
    let len = history.len();
    let start = len.saturating_sub(MAX_HISTORY_LEN);
    let count = len - start;
    for i in 0..count {
        if let Some(dp) = history.get(start + i) {
            persist_set(env, &DataKey::HistorySlot(asset.clone(), i), &dp);
        }
    }
    persist_set(
        env,
        &DataKey::HistoryMeta(asset.clone()),
        &(count % MAX_HISTORY_LEN, count),
    );
    env.storage()
        .persistent()
        .remove(&DataKey::PriceHistory(asset.clone()));
}

/// Newest `limit` entries in chronological (oldest-first) order, reading
/// only `limit` slots.
pub fn get_price_history_limited(env: &Env, asset: &String, limit: u32) -> Vec<PriceDataPoint> {
    let mut result = Vec::new(env);
    if limit == 0 {
        return result;
    }
    match history_meta(env, asset) {
        Some((head, count)) => {
            let take = limit.min(count);
            // Oldest retained slot, then skip to the newest `take`.
            let oldest = (head + MAX_HISTORY_LEN - count) % MAX_HISTORY_LEN;
            let first = (oldest + (count - take)) % MAX_HISTORY_LEN;
            for i in 0..take {
                let idx = (first + i) % MAX_HISTORY_LEN;
                if let Some(dp) = env
                    .storage()
                    .persistent()
                    .get::<DataKey, PriceDataPoint>(&DataKey::HistorySlot(asset.clone(), idx))
                {
                    result.push_back(dp);
                }
            }
            result
        }
        None => match legacy_history(env, asset) {
            Some(legacy) => {
                let len = legacy.len();
                let start = len.saturating_sub(limit.min(MAX_HISTORY_LEN));
                for i in start..len {
                    if let Some(dp) = legacy.get(i) {
                        result.push_back(dp);
                    }
                }
                result
            }
            None => result,
        },
    }
}

/// Full retained history, chronological. Bounded by MAX_HISTORY_LEN slots.
pub fn get_price_history(env: &Env, asset: &String) -> Vec<PriceDataPoint> {
    get_price_history_limited(env, asset, MAX_HISTORY_LEN)
}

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
    if history_meta(env, asset).is_none() && legacy_history(env, asset).is_none() {
        return Err(OracleError::AssetNotFound);
    }
    // Convert first so TTL extension covers the ring keys that will be read.
    let (_head, count) = migrate_legacy_history(env, asset);
    env.storage().persistent().extend_ttl(
        &DataKey::HistoryMeta(asset.clone()),
        threshold,
        extend_to,
    );
    for i in 0..count {
        env.storage().persistent().extend_ttl(
            &DataKey::HistorySlot(asset.clone(), i),
            threshold,
            extend_to,
        );
    }
    crate::events::TtlExtended {
        asset: asset.clone(),
        caller: caller.clone(),
        previous_ttl: 0,
        new_ttl: extend_to,
    }
    .publish(env);
    Ok(())
}

pub fn extend_price_history_ttl_default(env: &Env, asset: &String) {
    if let Some((_head, count)) = history_meta(env, asset) {
        env.storage().persistent().extend_ttl(
            &DataKey::HistoryMeta(asset.clone()),
            TTL_FLOOR_LEDGERS,
            TTL_EXTEND_TO_LEDGERS,
        );
        for i in 0..count {
            let key = DataKey::HistorySlot(asset.clone(), i);
            if env.storage().persistent().has(&key) {
                env.storage()
                    .persistent()
                    .extend_ttl(&key, TTL_FLOOR_LEDGERS, TTL_EXTEND_TO_LEDGERS);
            }
        }
    } else if legacy_history(env, asset).is_some() {
        env.storage().persistent().extend_ttl(
            &DataKey::PriceHistory(asset.clone()),
            TTL_FLOOR_LEDGERS,
            TTL_EXTEND_TO_LEDGERS,
        );
    }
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
    env.storage().instance().extend_ttl(threshold, extend_to);
    crate::events::TtlExtended {
        asset: String::from_str(env, "instance"),
        caller: caller.clone(),
        previous_ttl: 0,
        new_ttl: extend_to,
    }
    .publish(env);
    Ok(())
}

pub fn extend_instance_ttl_default(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_FLOOR_LEDGERS, TTL_EXTEND_TO_LEDGERS);
}

// ── Merkle batches: root/size/bitmap (per-batch: persistent) ─────────────────

pub fn get_batch_nonce(env: &Env) -> u64 {
    env.storage().instance().get(&DataKey::BatchNonce).unwrap_or(0)
}

pub fn increment_batch_nonce(env: &Env) -> u64 {
    let next = get_batch_nonce(env) + 1;
    env.storage().instance().set(&DataKey::BatchNonce, &next);
    next
}

pub fn set_batch_root(env: &Env, nonce: u64, root: &Bytes) {
    persist_set(env, &DataKey::BatchRoot(nonce), root);
    prune_batch_roots(env, nonce + 1);
}

pub fn get_batch_root(env: &Env, nonce: u64) -> Option<Bytes> {
    persist_get(env, &DataKey::BatchRoot(nonce))
}

pub fn set_batch_size(env: &Env, nonce: u64, size: u32) {
    persist_set(env, &DataKey::BatchSize(nonce), &size);
}

pub fn get_batch_size(env: &Env, nonce: u64) -> Option<u32> {
    persist_get(env, &DataKey::BatchSize(nonce))
}

fn bitmap_words(size: u32) -> u32 {
    size.min(MAX_BATCH_SIZE).div_ceil(64)
}

fn prune_batch_roots(env: &Env, current_nonce: u64) {
    let keep_from = current_nonce.saturating_sub(RETAINED_BATCH_ROOTS);
    let watermark = get_batch_prune_watermark(env);
    let prune_to = keep_from.max(watermark).min(current_nonce);
    let mut k = watermark;
    while k < prune_to {
        // Remove the bitmap together with its root (Issue #1072).
        let words = get_batch_size(env, k).map(bitmap_words).unwrap_or(MAX_BATCH_SIZE / 64);
        for w in 0..words {
            persist_remove(env, &DataKey::BatchAppliedWord(k, w));
        }
        persist_remove(env, &DataKey::BatchRoot(k));
        persist_remove(env, &DataKey::BatchSize(k));
        persist_remove(env, &DataKey::BatchAppliedLeaves(k));
        k += 1;
    }
    if prune_to > watermark {
        env.storage()
            .instance()
            .set(&DataKey::BatchPruneWatermark, &prune_to);
    }
}

pub fn get_batch_prune_watermark(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::BatchPruneWatermark)
        .unwrap_or(0)
}

/// Convert a legacy applied-leaf Vec (instance) into bitmap words, once.
fn migrate_legacy_applied_leaves(env: &Env, nonce: u64) {
    let key = DataKey::BatchAppliedLeaves(nonce);
    if let Some(applied) = env.storage().instance().get::<DataKey, Vec<u32>>(&key) {
        for i in 0..applied.len() {
            if let Some(leaf) = applied.get(i) {
                if leaf < MAX_BATCH_SIZE {
                    let word_key = DataKey::BatchAppliedWord(nonce, leaf / 64);
                    let word: u64 = persist_get(env, &word_key).unwrap_or(0);
                    persist_set(env, &word_key, &(word | (1u64 << (leaf % 64))));
                }
            }
        }
        env.storage().instance().remove(&key);
    }
}

pub fn is_batch_leaf_applied(env: &Env, nonce: u64, leaf_index: u32) -> bool {
    if leaf_index >= MAX_BATCH_SIZE {
        return false;
    }
    let word: u64 =
        persist_get(env, &DataKey::BatchAppliedWord(nonce, leaf_index / 64)).unwrap_or(0);
    if word & (1u64 << (leaf_index % 64)) != 0 {
        return true;
    }
    // Pre-migration tracker.
    if let Some(applied) = env
        .storage()
        .instance()
        .get::<DataKey, Vec<u32>>(&DataKey::BatchAppliedLeaves(nonce))
    {
        for i in 0..applied.len() {
            if applied.get(i) == Some(leaf_index) {
                return true;
            }
        }
    }
    false
}

/// O(1) applied-leaf marking (Issue #1072): one bitmap word read + write,
/// keyed by (nonce, word_index) in persistent storage with TTL extension.
pub fn mark_batch_leaf_applied(env: &Env, nonce: u64, leaf_index: u32) -> Result<(), OracleError> {
    if leaf_index >= MAX_BATCH_SIZE {
        return Err(OracleError::BatchTooLarge);
    }
    migrate_legacy_applied_leaves(env, nonce);
    let word_key = DataKey::BatchAppliedWord(nonce, leaf_index / 64);
    let word: u64 = persist_get(env, &word_key).unwrap_or(0);
    let bit = 1u64 << (leaf_index % 64);
    if word & bit != 0 {
        return Err(OracleError::BatchEntryAlreadyApplied);
    }
    persist_set(env, &word_key, &(word | bit));
    Ok(())
}

/// Reconstruct the applied-leaf list from the bitmap (compatibility read;
/// the write path never scans this).
pub fn get_batch_applied_leaves(env: &Env, nonce: u64) -> Vec<u32> {
    let mut result = Vec::new(env);
    let size = get_batch_size(env, nonce).unwrap_or(MAX_BATCH_SIZE);
    for w in 0..bitmap_words(size) {
        let word: u64 = persist_get(env, &DataKey::BatchAppliedWord(nonce, w)).unwrap_or(0);
        for b in 0..64u32 {
            if word & (1u64 << b) != 0 {
                result.push_back(w * 64 + b);
            }
        }
    }
    if let Some(applied) = env
        .storage()
        .instance()
        .get::<DataKey, Vec<u32>>(&DataKey::BatchAppliedLeaves(nonce))
    {
        for i in 0..applied.len() {
            if let Some(leaf) = applied.get(i) {
                if !result.contains(&leaf) {
                    result.push_back(leaf);
                }
            }
        }
    }
    result
}

// ── Fees / whitelist ─────────────────────────────────────────────────────────

pub fn set_query_fee(env: &Env, fee: &i128) {
    env.storage().instance().set(&DataKey::QueryFee, fee);
}

pub fn get_query_fee(env: &Env) -> i128 {
    env.storage().instance().get(&DataKey::QueryFee).unwrap_or(0)
}

/// Whitelist grows with consumers: persistent (Issue #1073).
pub fn set_whitelist(env: &Env, addr: &Address, status: bool) {
    persist_set(env, &DataKey::Whitelist(addr.clone()), &status);
}

pub fn is_whitelisted(env: &Env, addr: &Address) -> bool {
    persist_get(env, &DataKey::Whitelist(addr.clone())).unwrap_or(false)
}

pub fn get_fee_balance(env: &Env) -> i128 {
    env.storage().instance().get(&DataKey::FeeBalance).unwrap_or(0)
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

// ── Reputation / staking (per-source: persistent) ────────────────────────────

pub fn set_source_reputation(env: &Env, source: &Address, reputation: &SourceReputation) {
    persist_set(env, &DataKey::SourceReputation(source.clone()), reputation);
}

pub fn get_source_reputation(env: &Env, source: &Address) -> Option<SourceReputation> {
    persist_get(env, &DataKey::SourceReputation(source.clone()))
}

pub fn remove_source_reputation(env: &Env, source: &Address) {
    persist_remove(env, &DataKey::SourceReputation(source.clone()));
}

pub fn get_stake(env: &Env, addr: &Address) -> i128 {
    persist_get(env, &DataKey::StakeInfo(addr.clone())).unwrap_or(0)
}

pub fn set_stake(env: &Env, addr: &Address, amount: &i128) {
    persist_set(env, &DataKey::StakeInfo(addr.clone()), amount);
}

pub fn get_stake_token(env: &Env, addr: &Address) -> Option<Address> {
    persist_get(env, &DataKey::StakeToken(addr.clone()))
}

pub fn set_stake_token(env: &Env, addr: &Address, token: &Address) {
    persist_set(env, &DataKey::StakeToken(addr.clone()), token);
}

pub fn get_stake_treasury(env: &Env) -> Option<Address> {
    env.storage().instance().get(&DataKey::StakeTreasury)
}

pub fn set_stake_treasury(env: &Env, treasury: &Address) {
    env.storage()
        .instance()
        .set(&DataKey::StakeTreasury, treasury);
}

pub fn get_slash_count(env: &Env, addr: &Address) -> u32 {
    persist_get(env, &DataKey::SlashCount(addr.clone())).unwrap_or(0)
}

pub fn set_slash_count(env: &Env, addr: &Address, count: &u32) {
    persist_set(env, &DataKey::SlashCount(addr.clone()), count);
}

// ── Multisig / governance config (instance) + proposals/votes (persistent) ───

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
    env.storage()
        .instance()
        .set(&DataKey::ProposalCount, &count);
}

pub fn set_proposal_count(env: &Env, count: u32) {
    set_msig_proposal_count(env, count);
}

pub fn set_msig_proposal(env: &Env, proposal: &MultiSigProposal) {
    persist_set(env, &DataKey::MultiSigProposal(proposal.id), proposal);
}

pub fn get_msig_proposal(env: &Env, id: u32) -> Option<MultiSigProposal> {
    persist_get(env, &DataKey::MultiSigProposal(id))
}

pub fn set_multisig_proposal(env: &Env, proposal: &MultiSigProposal) {
    set_msig_proposal(env, proposal);
}

pub fn get_multisig_proposal(env: &Env, id: u32) -> Option<MultiSigProposal> {
    get_msig_proposal(env, id)
}

pub fn set_gov_config(env: &Env, config: &GovernanceConfig) {
    env.storage()
        .instance()
        .set(&DataKey::GovernanceConfig, config);
}

pub fn get_gov_config(env: &Env) -> Option<GovernanceConfig> {
    env.storage().instance().get(&DataKey::GovernanceConfig)
}

pub fn increment_proposal_count(env: &Env) -> u32 {
    let next = get_proposal_count(env) + 1;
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
    persist_set(env, &DataKey::GovernanceProposal(proposal.id), proposal);
}

pub fn get_gov_proposal(env: &Env, id: u32) -> Option<GovernanceProposal> {
    persist_get(env, &DataKey::GovernanceProposal(id))
}

pub fn record_vote(env: &Env, proposal_id: u32, voter: &Address, support: bool) {
    persist_set(env, &DataKey::Vote(proposal_id, voter.clone()), &support);
}

pub fn has_voted(env: &Env, proposal_id: u32, voter: &Address) -> bool {
    persist_has(env, &DataKey::Vote(proposal_id, voter.clone()))
}

// ── Proxy upgrade timelock / canary / feed catalog (fixed-size instance) ─────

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
    env.storage().instance().remove(&DataKey::PendingUpgradeHash);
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

pub fn get_feed_catalog_commitment(env: &Env) -> Option<FeedCatalogCommitment> {
    env.storage().instance().get(&DataKey::FeedCatalogCommitment)
}

pub fn set_feed_catalog_commitment(env: &Env, commitment: &FeedCatalogCommitment) {
    env.storage()
        .instance()
        .set(&DataKey::FeedCatalogCommitment, commitment);
}

// ── Eager migration (Issue #1073) ────────────────────────────────────────────
//
// Moves legacy instance entries for the named assets/sources/batches into
// persistent storage (converting history and applied-leaf vectors), so an
// operator can drain instance storage in bounded calls after upgrade
// instead of waiting for lazy per-key migration. Idempotent. Returns the
// number of entries moved/converted.
pub fn migrate_legacy_state(
    env: &Env,
    assets: &Vec<String>,
    sources: &Vec<Address>,
    batch_nonces: &Vec<u64>,
) -> u32 {
    let mut moved = 0u32;
    if get_asset_count(env).is_none()
        && env.storage().instance().has(&DataKey::AllAssets)
    {
        materialize_asset_index(env);
        moved += 1;
    }
    for i in 0..assets.len() {
        if let Some(asset) = assets.get(i) {
            if migrate_key::<PriceDataPoint>(env, &DataKey::LatestPrice(asset.clone())) {
                moved += 1;
            }
            if migrate_key::<bool>(env, &DataKey::TrustedAsset(asset.clone())) {
                moved += 1;
            }
            if migrate_key::<bool>(env, &DataKey::FeedPaused(asset.clone())) {
                moved += 1;
            }
            if legacy_history(env, &asset).is_some() {
                migrate_legacy_history(env, &asset);
                moved += 1;
            }
        }
    }
    for i in 0..sources.len() {
        if let Some(source) = sources.get(i) {
            if migrate_key::<bool>(env, &DataKey::Source(source.clone())) {
                moved += 1;
            }
            if migrate_key::<String>(env, &DataKey::SourceName(source.clone())) {
                moved += 1;
            }
            if migrate_key::<SourceReputation>(env, &DataKey::SourceReputation(source.clone())) {
                moved += 1;
            }
            if migrate_key::<i128>(env, &DataKey::StakeInfo(source.clone())) {
                moved += 1;
            }
            if migrate_key::<Address>(env, &DataKey::StakeToken(source.clone())) {
                moved += 1;
            }
            if migrate_key::<u32>(env, &DataKey::SlashCount(source.clone())) {
                moved += 1;
            }
            if migrate_key::<bool>(env, &DataKey::Whitelist(source.clone())) {
                moved += 1;
            }
        }
    }
    for i in 0..batch_nonces.len() {
        if let Some(nonce) = batch_nonces.get(i) {
            if migrate_key::<Bytes>(env, &DataKey::BatchRoot(nonce)) {
                moved += 1;
            }
            if migrate_key::<u32>(env, &DataKey::BatchSize(nonce)) {
                moved += 1;
            }
            if env
                .storage()
                .instance()
                .has(&DataKey::BatchAppliedLeaves(nonce))
            {
                migrate_legacy_applied_leaves(env, nonce);
                moved += 1;
            }
        }
    }
    moved
}
