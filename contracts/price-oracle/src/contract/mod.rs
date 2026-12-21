// Issue #297 — PriceOracleContract, split into focused modules.
//
// The contract entry points live in a single `#[contractimpl]` block (the
// Soroban SDK generates one client + spec per impl block, so a contract must
// have exactly one) and delegate to the focused modules below:
//
//   - submission.rs — submit_price, Merkle batch flow (submit_batch /
//     apply_batch_entry), staking
//   - admin.rs      — admin-only configuration and treasury operations
//   - governance.rs — multi-sig proposal lifecycle + emergency pause
//   - queries.rs    — read-only price/reputation queries
//
// Shared helpers live in crate::utils (Issue #298), used by both
// PriceOracleContract and ProxyContract.
//
// Issue #724 / #726 — consumer-verifiable price evidence and the stable
// read snapshot.  `get_price_snapshot` returns a mutually consistent view of
// price, timestamps and policy version; `get_price_evidence` returns the
// snapshot plus a consumer-verifiable evidence envelope; and
// `verify_price_evidence` lets a consumer re-check that envelope on-chain.
// All three are additive, read-only entrypoints, so they are non-breaking per
// docs/CONTRACT_VERSIONING.md and API_VERSION stays at 1.
//
// Rollout: deploy the upgraded wasm and call `get_api_version` to confirm it
// still reports 1; consumers can adopt the new reads at their own pace since
// existing entrypoints are untouched.  Rollback: redeploy the previous wasm;
// the new reads simply disappear and no storage layout changed, so no
// migration is required.  Monitoring: watch the snapshot/evidence read
// counters and any `verify_price_evidence` false results, which indicate a
// stale or tampered evidence envelope.

use soroban_sdk::{contract, contractimpl, Address, Bytes, BytesN, Env, String, Vec};

use crate::errors::OracleError;
use crate::merkle;
use crate::types::{
    AssetPrice, BatchPriceEntry, FeedCatalogCommitment, MerkleProof, MultiSigConfig,
    MultiSigProposal, PriceDataPoint, ProposalAction, SourceReputation,
};

mod admin;
mod governance;
pub(crate) mod queries;
mod submission;

// Issue #383 — ABI version of the exported interface.  Bump only for a
// breaking change to any exported entrypoint's shape (see
// docs/CONTRACT_VERSIONING.md); every upgrade keeps this value stable.
pub const API_VERSION: u32 = 1;

#[contract]
pub struct PriceOracleContract;

#[contractimpl]
impl PriceOracleContract {
    // ── Initialization ─────────────────────────────────────────────────────

    pub fn initialize(env: Env, admin: Address) -> Result<(), OracleError> {
        admin::initialize(&env, &admin)
    }

    /// Version of the exported ABI.  Stable across non-breaking upgrades;
    /// consumers can gate integrations on it.  Also exposed by the proxy.
    pub fn get_api_version(_env: Env) -> u32 {
        API_VERSION
    }

    // ── Issue #69 — price submission ───────────────────────────────────────

    pub fn submit_price(
        env: Env,
        source: Address,
        asset: String,
        price: i128,
        decimals: u32,
        timestamp: u64,
    ) -> Result<PriceDataPoint, OracleError> {
        submission::submit_price(&env, &source, &asset, price, decimals, timestamp)
    }

    // ── Issue #75 — Merkle batch submission ────────────────────────────────

    pub fn submit_batch(
        env: Env,
        source: Address,
        nonce: u64,
        root: Bytes,
        batch_size: u32,
    ) -> Result<u64, OracleError> {
        submission::submit_batch(&env, &source, nonce, &root, batch_size)
    }

    pub fn apply_batch_entry(
        env: Env,
        source: Address,
        batch_nonce: u64,
        entry: BatchPriceEntry,
        proof: MerkleProof,
    ) -> Result<PriceDataPoint, OracleError> {
        submission::apply_batch_entry(&env, &source, batch_nonce, &entry, &proof)
    }

    /// Issue #1081 — each committer has its own batch nonce counter.
    pub fn get_batch_nonce(env: Env, source: Address) -> u64 {
        submission::get_batch_nonce(&env, &source)
    }

    /// Read-only inclusion check used by off-chain tooling and tests.
    pub fn verify_batch_proof(
        env: Env,
        source: Address,
        batch_nonce: u64,
        entry: BatchPriceEntry,
        proof: MerkleProof,
    ) -> bool {
        submission::verify_batch_proof(&env, &source, batch_nonce, &entry, &proof)
    }

    // ── Staking / slashing ─────────────────────────────────────────────────

    pub fn stake(
        env: Env,
        source: Address,
        amount: i128,
        token: Address,
    ) -> Result<(), OracleError> {
        submission::stake(&env, &source, amount, &token)
    }

    pub fn slash(
        env: Env,
        source: Address,
        amount: i128,
        reason: String,
    ) -> Result<(), OracleError> {
        submission::slash(&env, &source, amount, &reason)
    }

    pub fn get_stake_balance(env: Env, source: Address) -> i128 {
        submission::get_stake_balance(&env, &source)
    }

    /// Issue #1079 — start unbonding `amount` of stake.  Returns the
    /// unlock timestamp; the amount stays slashable until withdrawn.
    pub fn request_unstake(
        env: Env,
        source: Address,
        amount: i128,
    ) -> Result<u64, OracleError> {
        submission::request_unstake(&env, &source, amount)
    }

    /// Issue #1079 — withdraw stake whose unbonding period has elapsed.
    pub fn withdraw_stake(env: Env, source: Address) -> Result<i128, OracleError> {
        submission::withdraw_stake(&env, &source)
    }

    pub fn get_unbonding_stake(
        env: Env,
        source: Address,
    ) -> Option<crate::types::UnbondingRequest> {
        submission::get_unbonding_stake(&env, &source)
    }

    pub fn get_unbonding_period(_env: Env) -> u64 {
        submission::UNBONDING_PERIOD_SECONDS
    }

    /// Set where slashed stake is sent.  `slash` refuses to run until this is
    /// configured.
    pub fn set_stake_treasury(
        env: Env,
        admin: Address,
        treasury: Address,
    ) -> Result<(), OracleError> {
        admin::set_stake_treasury(&env, &admin, &treasury)
    }

    pub fn get_stake_treasury(env: Env) -> Option<Address> {
        queries::get_stake_treasury(&env)
    }

    // ── Issue #69 — deviation threshold ────────────────────────────────────

    pub fn set_deviation_threshold(
        env: Env,
        admin: Address,
        threshold_bps: u32,
    ) -> Result<(), OracleError> {
        admin::set_deviation_threshold(&env, &admin, threshold_bps)
    }

    pub fn get_deviation_threshold(env: Env) -> Option<u32> {
        queries::get_deviation_threshold(&env)
    }

    // ── Issue #70 — reputation ─────────────────────────────────────────────

    pub fn get_source_reputation(env: Env, source: Address) -> Option<SourceReputation> {
        queries::get_source_reputation(&env, &source)
    }

    pub fn reset_reputation(
        env: Env,
        admin: Address,
        source: Address,
    ) -> Result<(), OracleError> {
        admin::reset_reputation(&env, &admin, &source)
    }

    // ── Issue #67 — multi-sig admin control ────────────────────────────────

    pub fn init_multisig(
        env: Env,
        admin: Address,
        signers: Vec<Address>,
        threshold: u32,
    ) -> Result<(), OracleError> {
        governance::init_multisig(&env, &admin, &signers, threshold)
    }

    pub fn create_proposal(
        env: Env,
        proposer: Address,
        action: ProposalAction,
    ) -> Result<u32, OracleError> {
        governance::create_proposal(&env, &proposer, &action)
    }

    pub fn approve_proposal(
        env: Env,
        signer: Address,
        proposal_id: u32,
    ) -> Result<(), OracleError> {
        governance::approve_proposal(&env, &signer, proposal_id)
    }

    pub fn execute_proposal(
        env: Env,
        signer: Address,
        proposal_id: u32,
    ) -> Result<(), OracleError> {
        governance::execute_proposal(&env, &signer, proposal_id)
    }

    pub fn cancel_proposal(
        env: Env,
        caller: Address,
        proposal_id: u32,
    ) -> Result<(), OracleError> {
        governance::cancel_proposal(&env, &caller, proposal_id)
    }

    pub fn expire_proposal(
        env: Env,
        caller: Address,
        proposal_id: u32,
    ) -> Result<(), OracleError> {
        governance::expire_proposal(&env, &caller, proposal_id)
    }

    pub fn get_proposal(env: Env, proposal_id: u32) -> Option<MultiSigProposal> {
        governance::get_proposal(&env, proposal_id)
    }

    pub fn get_multisig_config(env: Env) -> Option<MultiSigConfig> {
        governance::get_multisig_config(&env)
    }

    // ── Issue #565 — Two-step admin handover ───────────────────────────────

    pub fn propose_admin(
        env: Env,
        admin: Address,
        new_admin: Address,
    ) -> Result<(), OracleError> {
        admin::propose_admin(&env, &admin, &new_admin)
    }

    pub fn accept_admin(env: Env, new_admin: Address) -> Result<(), OracleError> {
        admin::accept_admin(&env, &new_admin)
    }

    pub fn cancel_admin_transfer(env: Env, admin: Address) -> Result<(), OracleError> {
        admin::cancel_admin_transfer(&env, &admin)
    }

    pub fn get_pending_admin(env: Env) -> Option<Address> {
        queries::get_pending_admin(&env)
    }

    // ── Issue #379 — multi-region aware emergency pause ────────────────────

    pub fn is_paused(env: Env) -> bool {
        governance::is_paused(&env)
    }

    // ── Queries ────────────────────────────────────────────────────────────

    // Issue #561 — whitelist is a fee-exempt consumer allowlist.  get_price
    // requires either fee == 0 (open) or the caller to be whitelisted.  The
    // caller address is the first argument so Soroban can enforce require_auth
    // if the operator chooses to require it in future; the contract currently
    // does not call require_auth here so read-only callers need not sign.
    pub fn get_price(env: Env, caller: Address, asset: String) -> Result<Option<AssetPrice>, OracleError> {
        queries::get_price(&env, &caller, &asset)
    }

    // Issue #726 — stable read snapshot: price, timestamps and policy version
    // are read in a single invocation so consumers see a mutually consistent
    // view.  Additive and read-only, so API_VERSION is unchanged.
    pub fn get_price_snapshot(
        env: Env,
        caller: Address,
        asset: String,
    ) -> Result<Option<crate::types::PriceSnapshot>, OracleError> {
        queries::get_price_snapshot(&env, &caller, &asset)
    }

    // Issue #724 — consumer-verifiable evidence for a published price.
    pub fn get_price_evidence(
        env: Env,
        caller: Address,
        asset: String,
    ) -> Result<Option<crate::types::PriceEvidence>, OracleError> {
        queries::get_price_evidence(&env, &caller, &asset)
    }

    // Issue #724 — re-verify an evidence envelope on-chain.  Returns false for
    // malformed, stale or tampered evidence rather than trapping.
    pub fn verify_price_evidence(
        env: Env,
        evidence: crate::types::PriceEvidence,
    ) -> bool {
        queries::verify_price_evidence(&env, &evidence)
    }

    pub fn get_assets(env: Env) -> Vec<String> {
        queries::get_assets(&env)
    }

    // Issue #1083: history is gated like get_price (caller + Result).
    pub fn get_price_history(
        env: Env,
        caller: Address,
        asset: String,
        limit: u32,
    ) -> Result<Vec<PriceDataPoint>, OracleError> {
        queries::get_price_history(&env, &caller, &asset, limit)
    }

    // Issue #1085: recommended consumer read — rejects stale prices.
    pub fn get_price_no_older_than(
        env: Env,
        caller: Address,
        asset: String,
        max_age_secs: u64,
    ) -> Result<Option<AssetPrice>, OracleError> {
        queries::get_price_no_older_than(&env, &caller, &asset, max_age_secs)
    }

    pub fn get_policy_version(env: Env) -> u32 {
        crate::storage::get_policy_version(&env)
    }

    // Issue #571 — time-bounded history query.
    pub fn get_price_history_since(
        env: Env,
        caller: Address,
        asset: String,
        since_timestamp: u64,
        limit: u32,
    ) -> Result<Vec<PriceDataPoint>, OracleError> {
        queries::get_price_history_since(&env, &caller, &asset, since_timestamp, limit)
    }

    // Issue #561 — observable whitelist accessor.
    pub fn is_whitelisted(env: Env, addr: Address) -> bool {
        queries::is_whitelisted(&env, &addr)
    }

    // ── Admin functions ────────────────────────────────────────────────────

    pub fn add_oracle_source(
        env: Env,
        admin: Address,
        source: Address,
        name: String,
    ) -> Result<(), OracleError> {
        // Issue #568 — reject source names longer than MAX_STRING_LEN so that
        // hash_leaf can never panic when encoding this source's name later.
        merkle::validate_string_len(&name)?;
        admin::add_oracle_source(&env, &admin, &source, &name)
    }

    pub fn remove_oracle_source(
        env: Env,
        admin: Address,
        source: Address,
    ) -> Result<(), OracleError> {
        admin::remove_oracle_source(&env, &admin, &source)
    }

    pub fn set_trusted_asset(
        env: Env,
        admin: Address,
        asset: String,
        trusted: bool,
    ) -> Result<(), OracleError> {
        admin::set_trusted_asset(&env, &admin, &asset, trusted)
    }

    pub fn set_query_fee(env: Env, admin: Address, fee: i128) -> Result<(), OracleError> {
        admin::set_query_fee(&env, &admin, fee)
    }

    pub fn get_query_fee(env: Env) -> i128 {
        queries::get_query_fee(&env)
    }

    pub fn set_whitelist(env: Env, admin: Address, addr: Address, status: bool) -> Result<(), OracleError> {
        admin::set_whitelist(&env, &admin, &addr, status)
    }

    pub fn withdraw_fees(env: Env, admin: Address, to: Address) -> Result<(), OracleError> {
        admin::withdraw_fees(&env, &admin, &to)
    }

    /// Configure the SEP-41 token held as fee balance.
    /// Must be called before `withdraw_fees`. (#559)
    pub fn set_fee_token(env: Env, admin: Address, token: Address) -> Result<(), OracleError> {
        admin::set_fee_token(&env, &admin, &token)
    }

    /// Return the configured fee token, or None if not yet set. (#559)
    pub fn get_fee_token(env: Env) -> Option<Address> {
        admin::get_fee_token(&env)
    }

    /// Return the accumulated fee balance held by the contract. (#559)
    pub fn get_fee_balance(env: Env) -> i128 {
        admin::get_fee_balance(&env)
    }

    // ── Issue #376 & Issue #572 — scheduled TTL / rent extension ───────────

    pub fn extend_storage_ttl(env: Env) {
        admin::extend_storage_ttl(&env);
    }

    pub fn extend_price_history_ttl(
        env: Env,
        caller: Address,
        asset: String,
        threshold: u32,
        extend_to: u32,
    ) -> Result<(), OracleError> {
        admin::extend_price_history_ttl(&env, &caller, &asset, threshold, extend_to)
    }

    pub fn extend_instance_ttl(
        env: Env,
        caller: Address,
        threshold: u32,
        extend_to: u32,
    ) -> Result<(), OracleError> {
        admin::extend_instance_ttl(&env, &caller, threshold, extend_to)
    }

    // ── Issue #725 — Feed catalog commitment ───────────────────────────────

    pub fn commit_feed_catalog(
        env: Env,
        admin: Address,
        version: u32,
        catalog_hash: BytesN<32>,
    ) -> Result<(), OracleError> {
        admin::commit_feed_catalog(&env, &admin, version, &catalog_hash)
    }

    pub fn get_feed_catalog_commitment(env: Env) -> Option<FeedCatalogCommitment> {
        queries::get_feed_catalog_commitment(&env)
    }

    pub fn get_feed_catalog_version(env: Env) -> u32 {
        queries::get_feed_catalog_version(&env)
    }

    // ── Issue #1084 — registered-feed catalog ─────────────────────────────

    /// Register (or deactivate) a feed in the on-chain catalog.
    pub fn register_feed(
        env: Env,
        admin: Address,
        asset: String,
        active: bool,
    ) -> Result<(), OracleError> {
        admin::register_feed(&env, &admin, &asset, active)
    }

    pub fn is_feed_registered(env: Env, asset: String) -> bool {
        crate::storage::is_feed_registered(&env, &asset)
    }

    /// Turn the unregistered-asset write gate on/off (register live feeds
    /// first; existing priced assets are grandfathered either way).
    pub fn set_feed_registry_enforced(
        env: Env,
        admin: Address,
        enforced: bool,
    ) -> Result<(), OracleError> {
        admin::set_feed_registry_enforced(&env, &admin, enforced)
    }

    pub fn is_feed_registry_enforced(env: Env) -> bool {
        crate::storage::is_feed_registry_enforced(&env)
    }
}
