use soroban_sdk::{contract, contractimpl, Address, BytesN, Env, String, Vec};

use crate::contract::API_VERSION;
use crate::errors::OracleError;
use crate::events::{
    CanaryPromoted, CanarySet, FeedCatalogCommitted, ImplementationUpdated, PriceSubmitted,
    UpgradeApproved, UpgradeExecuted, UpgradeProposed,
};
use crate::storage;
use crate::types::{
    AssetPrice, FeedCatalogCommitment, MultiSigConfig, PriceDataPoint, SourceReputation,
};
use crate::utils::{append_history, apply_reputation_decay, calculate_usd_price, deviation_exceeds, update_reputation, validate_submission_timestamp, vec_contains_address};

// Issue #375 — minimum delay between a queued WASM upgrade and its execution.
const UPGRADE_TIMELOCK_SECS: u64 = 172_800; // 48 hours

// Issue #68: Proxy contract with upgradeability via WASM hash replacement.
//
// Storage collision prevention: proxy-configuration keys (Implementation,
// PreviousImplementation, ContractVersion, StorageLayoutVersion) live under
// the same DataKey enum as oracle state but are clearly namespaced by their
// variants and stored in instance storage — the same contract always owns
// both sets.  If a new storage layout is introduced, bump
// StorageLayoutVersion via `set_storage_layout_version` before or after the
// WASM swap so migration code can detect the change.

#[contract]
pub struct ProxyContract;

#[contractimpl]
impl ProxyContract {
    // -------------------------------------------------------------------------
    // Issue #68 — initialize proxy
    // -------------------------------------------------------------------------

    pub fn initialize(env: Env, admin: Address, implementation: Address) {
        storage::set_admin(&env, &admin);
        storage::set_implementation(&env, &implementation);
        storage::set_contract_version(&env, 1);
        storage::set_storage_layout_version(&env, 1);
    }

    // -------------------------------------------------------------------------
    // Issue #375 — multi-sig configuration for the upgrade quorum.
    // -------------------------------------------------------------------------

    pub fn init_multisig(
        env: Env,
        admin: Address,
        signers: Vec<Address>,
        threshold: u32,
    ) -> Result<(), OracleError> {
        admin.require_auth();
        storage::verify_admin(&env, &admin)?;
        if threshold == 0 || threshold as usize > signers.len() as usize {
            return Err(OracleError::InvalidThreshold);
        }
        storage::set_multisig_config(&env, &MultiSigConfig { signers, threshold });
        Ok(())
    }

    // -------------------------------------------------------------------------
    // Issue #375 — WASM-level upgrade, gated by multi-sig quorum + timelock.
    //
    // Lifecycle: propose_upgrade → approve_upgrade (×N until quorum) →
    // execute_upgrade (only once the timelock ETA has passed). Requires a
    // multi-sig config to already be set via the oracle's `init_multisig`.
    // -------------------------------------------------------------------------

    pub fn propose_upgrade(
        env: Env,
        admin: Address,
        new_wasm_hash: BytesN<32>,
    ) -> Result<u64, OracleError> {
        admin.require_auth();
        storage::verify_admin(&env, &admin)?;
        storage::get_multisig_config(&env).ok_or(OracleError::MultiSigNotInitialized)?;

        let eta = env.ledger().timestamp() + UPGRADE_TIMELOCK_SECS;
        storage::set_pending_upgrade(&env, &new_wasm_hash, eta);

        UpgradeProposed {
            admin,
            new_wasm_hash,
            eta,
        }
        .publish(&env);
        Ok(eta)
    }

    pub fn approve_upgrade(env: Env, signer: Address) -> Result<u32, OracleError> {
        signer.require_auth();

        let config =
            storage::get_multisig_config(&env).ok_or(OracleError::MultiSigNotInitialized)?;
        if !vec_contains_address(&config.signers, &signer) {
            return Err(OracleError::NotASigner);
        }
        storage::get_pending_upgrade(&env).ok_or(OracleError::UpgradeNotProposed)?;

        let approvals = storage::get_upgrade_approvals(&env);
        if vec_contains_address(&approvals, &signer) {
            return Err(OracleError::UpgradeAlreadyApproved);
        }

        storage::record_upgrade_approval(&env, &signer);
        let count = storage::get_upgrade_approvals(&env).len();

        UpgradeApproved { signer, count }.publish(&env);
        Ok(count)
    }

    pub fn execute_upgrade(env: Env, caller: Address) -> Result<(), OracleError> {
        caller.require_auth();

        let new_wasm_hash =
            storage::get_pending_upgrade(&env).ok_or(OracleError::UpgradeNotProposed)?;
        let eta = storage::get_pending_upgrade_eta(&env).unwrap_or(u64::MAX);
        if env.ledger().timestamp() < eta {
            return Err(OracleError::UpgradeTimelockNotElapsed);
        }

        let config =
            storage::get_multisig_config(&env).ok_or(OracleError::MultiSigNotInitialized)?;
        let approvals = storage::get_upgrade_approvals(&env);
        if approvals.len() < config.threshold {
            return Err(OracleError::ThresholdNotMet);
        }

        let current_version = storage::get_contract_version(&env);
        storage::set_contract_version(&env, current_version + 1);
        storage::clear_pending_upgrade(&env);

        UpgradeExecuted {
            new_wasm_hash: new_wasm_hash.clone(),
            version: current_version + 1,
        }
        .publish(&env);

        env.deployer().update_current_contract_wasm(new_wasm_hash);
        Ok(())
    }

    pub fn cancel_upgrade(env: Env, admin: Address) -> Result<(), OracleError> {
        admin.require_auth();
        storage::verify_admin(&env, &admin)?;
        storage::clear_pending_upgrade(&env);
        Ok(())
    }

    pub fn get_pending_upgrade(env: Env) -> Option<BytesN<32>> {
        storage::get_pending_upgrade(&env)
    }

    pub fn get_pending_upgrade_eta(env: Env) -> Option<u64> {
        storage::get_pending_upgrade_eta(&env)
    }

    pub fn get_upgrade_approval_count(env: Env) -> u32 {
        storage::get_upgrade_approvals(&env).len()
    }

    // -------------------------------------------------------------------------
    // Issue #375 — canary rollout
    //
    // A canary implementation is registered ahead of a canonical upgrade so
    // off-chain routers (the aggregator/API layer) can steer a configured
    // traffic share to it before `promote_canary` makes it canonical. This
    // contract only tracks the registration; traffic routing itself happens
    // off-chain, since Soroban contracts cannot randomly split inbound calls.
    // -------------------------------------------------------------------------

    pub fn set_canary(
        env: Env,
        admin: Address,
        canary: Address,
        traffic_share_bps: u32,
    ) -> Result<(), OracleError> {
        admin.require_auth();
        storage::verify_admin(&env, &admin)?;
        if traffic_share_bps > 10_000 {
            return Err(OracleError::InvalidThreshold);
        }
        storage::set_canary(&env, &canary, traffic_share_bps);
        CanarySet {
            canary,
            traffic_share_bps,
        }
        .publish(&env);
        Ok(())
    }

    pub fn get_canary(env: Env) -> Option<(Address, u32)> {
        storage::get_canary(&env)
    }

    pub fn promote_canary(env: Env, admin: Address) -> Result<(), OracleError> {
        admin.require_auth();
        storage::verify_admin(&env, &admin)?;

        let (canary, _) = storage::get_canary(&env).ok_or(OracleError::UpgradeNotProposed)?;

        if let Some(old) = storage::get_implementation(&env) {
            storage::set_previous_implementation(&env, &old);
        }
        storage::set_implementation(&env, &canary);

        let current_version = storage::get_contract_version(&env);
        storage::set_contract_version(&env, current_version + 1);
        storage::clear_canary(&env);

        CanaryPromoted {
            canary,
            version: current_version + 1,
        }
        .publish(&env);
        Ok(())
    }

    // -------------------------------------------------------------------------
    // Issue #68 — logical implementation pointer upgrade
    // Tracks which implementation address the proxy delegates intent to.
    // -------------------------------------------------------------------------

    pub fn upgrade(
        env: Env,
        admin: Address,
        new_implementation: Address,
    ) -> Result<(), OracleError> {
        admin.require_auth();
        storage::verify_admin(&env, &admin)?;

        if let Some(old) = storage::get_implementation(&env) {
            storage::set_previous_implementation(&env, &old);
        }

        storage::set_implementation(&env, &new_implementation);

        let current_version = storage::get_contract_version(&env);
        storage::set_contract_version(&env, current_version + 1);

        ImplementationUpdated {
            admin,
            new_implementation,
            version: current_version + 1,
        }
        .publish(&env);

        Ok(())
    }

    // -------------------------------------------------------------------------
    // Issue #68 — storage layout migration support
    // -------------------------------------------------------------------------

    pub fn get_storage_layout_version(env: Env) -> u32 {
        storage::get_storage_layout_version(&env)
    }

    pub fn set_storage_layout_version(
        env: Env,
        admin: Address,
        version: u32,
    ) -> Result<(), OracleError> {
        admin.require_auth();
        storage::verify_admin(&env, &admin)?;
        storage::set_storage_layout_version(&env, version);
        Ok(())
    }

    pub fn get_implementation(env: Env) -> Option<Address> {
        storage::get_implementation(&env)
    }

    pub fn get_previous_implementation(env: Env) -> Option<Address> {
        storage::get_previous_implementation(&env)
    }

    pub fn get_version(env: Env) -> u32 {
        storage::get_contract_version(&env)
    }

    /// Version of the exported ABI, kept in lockstep with the implementation
    /// (see docs/CONTRACT_VERSIONING.md).  Consumers pointing at the proxy
    /// query this to gate integrations.
    pub fn get_api_version(_env: Env) -> u32 {
        API_VERSION
    }

    pub fn set_admin(
        env: Env,
        current_admin: Address,
        new_admin: Address,
    ) -> Result<(), OracleError> {
        current_admin.require_auth();
        storage::verify_admin(&env, &current_admin)?;
        storage::set_admin(&env, &new_admin);
        Ok(())
    }

    // -------------------------------------------------------------------------
    // Issue #69 — deviation threshold (delegated through proxy)
    // -------------------------------------------------------------------------

    pub fn set_deviation_threshold(
        env: Env,
        admin: Address,
        threshold_bps: u32,
    ) -> Result<(), OracleError> {
        admin.require_auth();
        storage::verify_admin(&env, &admin)?;
        storage::set_deviation_threshold(&env, threshold_bps);
        Ok(())
    }

    pub fn get_deviation_threshold(env: Env) -> Option<u32> {
        storage::get_deviation_threshold(&env)
    }

    // -------------------------------------------------------------------------
    // Issue #70 — reputation (delegated through proxy)
    // -------------------------------------------------------------------------

    pub fn get_source_reputation(env: Env, source: Address) -> Option<SourceReputation> {
        let rep = storage::get_source_reputation(&env, &source)?;
        Some(apply_reputation_decay(&env, rep))
    }

    pub fn reset_reputation(env: Env, admin: Address, source: Address) -> Result<(), OracleError> {
        admin.require_auth();
        storage::verify_admin(&env, &admin)?;
        storage::remove_source_reputation(&env, &source);
        Ok(())
    }

    // -------------------------------------------------------------------------
    // Oracle operations delegated through proxy
    // -------------------------------------------------------------------------

    pub fn submit_price(
        env: Env,
        source: Address,
        asset: String,
        price: i128,
        decimals: u32,
        timestamp: u64,
    ) -> Result<PriceDataPoint, OracleError> {
        source.require_auth();

        if !storage::is_authorized_source(&env, &source) {
            return Err(OracleError::UnauthorizedSource);
        }

        // Issue #1076 — zero/negative prices are rejected on every write
        // path, including this proxy path (which previously validated
        // neither price nor decimals).
        if price <= 0 {
            return Err(OracleError::InvalidPrice);
        }
        // Issue #1078 — catalog decimals apply here too.
        crate::contract::submission::validate_feed_decimals(&env, &asset, decimals)?;

        // Issue #69/#1077: deviation guard with per-feed threshold,
        // stale-reference rule and one-shot governed rebase.
        crate::contract::submission::check_deviation_guard(&env, &source, &asset, price)?;

        // Issue #1084: same registered-feed gate as the main contract.
        storage::ensure_asset_writable(&env, &asset)?;
        // Issue #70: update reputation before overwriting latest price
        update_reputation(&env, &source, price, &asset, timestamp);

        let data_point = PriceDataPoint {
            asset: asset.clone(),
            price,
            decimals,
            timestamp,
            source: source.clone(),
        };

        storage::set_latest_price(&env, &asset, &data_point);

        append_history(&env, &asset, data_point.clone());

        PriceSubmitted {
            asset,
            source,
            price,
            timestamp,
        }
        .publish(&env);

        Ok(data_point)
    }

    // Issue #1083: proxy reads enforce the same fee/whitelist policy.
    pub fn get_price(
        env: Env,
        caller: Address,
        asset: String,
    ) -> Result<Option<AssetPrice>, OracleError> {
        crate::contract::queries::enforce_read_policy(&env, &caller)?;
        let data_point = match storage::get_latest_price(&env, &asset) {
            Some(dp) => dp,
            None => return Ok(None),
        };
        // Issue #1085: contributors to this value, not the registry size.
        let num_sources = 1;
        let is_trusted = storage::is_trusted_asset(&env, &asset);

        Ok(Some(AssetPrice {
            asset: data_point.asset.clone(),
            price: data_point.price,
            decimals: data_point.decimals,
            price_usd: calculate_usd_price(
                &env,
                &data_point.asset,
                data_point.price,
                data_point.decimals,
            ),
            timestamp: data_point.timestamp,
            source: data_point.source,
            num_sources,
            is_trusted,
        }))
    }

    pub fn get_assets(env: Env) -> Vec<String> {
        storage::get_all_assets(&env)
    }

    pub fn get_price_history(
        env: Env,
        caller: Address,
        asset: String,
        limit: u32,
    ) -> Result<Vec<PriceDataPoint>, OracleError> {
        crate::contract::queries::enforce_read_policy(&env, &caller)?;
        let all_history = storage::get_price_history(&env, &asset);
        let len = all_history.len();
        let start = if len > limit { len - limit } else { 0 };
        let mut result: Vec<PriceDataPoint> = Vec::new(&env);
        for i in start..len {
            if let Some(dp) = all_history.get(i) {
                result.push_back(dp);
            }
        }
        Ok(result)
    }

    pub fn add_oracle_source(
        env: Env,
        admin: Address,
        source: Address,
        name: String,
    ) -> Result<(), OracleError> {
        admin.require_auth();
        storage::verify_admin(&env, &admin)?;
        storage::add_source(&env, &source, &name);
        Ok(())
    }

    pub fn remove_oracle_source(
        env: Env,
        admin: Address,
        source: Address,
    ) -> Result<(), OracleError> {
        admin.require_auth();
        storage::verify_admin(&env, &admin)?;
        storage::remove_source(&env, &source);
        Ok(())
    }

    /// Issue #376 & Issue #572 — extend this contract instance's TTL (Admin, Implementation,
    /// PendingProxyUpgrade, CanaryConfig, etc. all live in instance storage).
    pub fn extend_instance_ttl(
        env: Env,
        caller: Address,
        threshold: u32,
        extend_to: u32,
    ) -> Result<(), OracleError> {
        storage::extend_instance_ttl(&env, &caller, threshold, extend_to)
    }

    pub fn extend_price_history_ttl(
        env: Env,
        caller: Address,
        asset: String,
        threshold: u32,
        extend_to: u32,
    ) -> Result<(), OracleError> {
        storage::extend_price_history_ttl(&env, &caller, &asset, threshold, extend_to)
    }

    pub fn set_trusted_asset(
        env: Env,
        admin: Address,
        asset: String,
        trusted: bool,
    ) -> Result<(), OracleError> {
        admin.require_auth();
        storage::verify_admin(&env, &admin)?;
        storage::set_trusted_asset(&env, &asset, trusted);
        Ok(())
    }

    // ── Issue #725 — Feed catalog commitment ───────────────────────────────

    pub fn commit_feed_catalog(
        env: Env,
        admin: Address,
        version: u32,
        catalog_hash: BytesN<32>,
    ) -> Result<(), OracleError> {
        admin.require_auth();
        storage::verify_admin(&env, &admin)?;

        if version == 0 {
            return Err(OracleError::InvalidCatalogVersion);
        }

        if let Some(existing) = storage::get_feed_catalog_commitment(&env) {
            if version <= existing.version {
                return Err(OracleError::InvalidCatalogVersion);
            }
        }

        let commitment = FeedCatalogCommitment {
            version,
            catalog_hash: catalog_hash.clone(),
            updated_at: env.ledger().timestamp(),
            publisher: admin.clone(),
        };
        storage::set_feed_catalog_commitment(&env, &commitment);

        FeedCatalogCommitted {
            publisher: admin.clone(),
            version,
            catalog_hash,
            timestamp: env.ledger().timestamp(),
        }
        .publish(&env);

        Ok(())
    }

    pub fn get_feed_catalog_commitment(env: Env) -> Option<FeedCatalogCommitment> {
        storage::get_feed_catalog_commitment(&env)
    }

    pub fn get_feed_catalog_version(env: Env) -> u32 {
        storage::get_feed_catalog_commitment(&env)
            .map(|c| c.version)
            .unwrap_or(0)
    }

    // ── Issue #1083/#1084 — read-gate and feed-registry configuration ──────
    // Without these the proxy's gate could never be configured on the proxy
    // instance itself (fee would be stuck at the open default).

    pub fn set_query_fee(env: Env, admin: Address, fee: i128) -> Result<(), OracleError> {
        admin.require_auth();
        storage::verify_admin(&env, &admin)?;
        storage::set_query_fee(&env, &fee);
        Ok(())
    }

    pub fn set_whitelist(
        env: Env,
        admin: Address,
        addr: Address,
        status: bool,
    ) -> Result<(), OracleError> {
        admin.require_auth();
        storage::verify_admin(&env, &admin)?;
        storage::set_whitelist(&env, &addr, status);
        Ok(())
    }

    pub fn register_feed(
        env: Env,
        admin: Address,
        asset: String,
        active: bool,
    ) -> Result<(), OracleError> {
        admin.require_auth();
        storage::verify_admin(&env, &admin)?;
        storage::set_feed_registered(&env, &asset, active);
        Ok(())
    }

    pub fn set_feed_registry_enforced(
        env: Env,
        admin: Address,
        enforced: bool,
    ) -> Result<(), OracleError> {
        admin.require_auth();
        storage::verify_admin(&env, &admin)?;
        storage::set_feed_registry_enforced(&env, enforced);
        Ok(())
    }
}
