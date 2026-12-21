// Issues #1075–#1078 — batch committer binding, zero-price rejection,
// deviation-guard recovery, and governed feed-decimals migration.
#![cfg(test)]

use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::{Address, Env, String, Vec};

use crate::contract::{PriceOracleContract, PriceOracleContractClient};
use crate::errors::OracleError;
use crate::merkle::hash_leaf;
use crate::types::{BatchPriceEntry, MerkleProof, ProposalAction};

fn setup() -> (Env, PriceOracleContractClient<'static>, Address, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let id = env.register(PriceOracleContract, ());
    let client = PriceOracleContractClient::new(&env, &id);
    let admin = Address::generate(&env);
    let source_a = Address::generate(&env);
    let source_b = Address::generate(&env);
    client.initialize(&admin);
    client.add_oracle_source(&admin, &source_a, &String::from_str(&env, "SourceA"));
    client.add_oracle_source(&admin, &source_b, &String::from_str(&env, "SourceB"));
    (env, client, admin, source_a, source_b)
}

fn entry(env: &Env, asset: &str, price: i128, source: &Address) -> BatchPriceEntry {
    BatchPriceEntry {
        asset: String::from_str(env, asset),
        price,
        decimals: 7,
        timestamp: 1_000,
        source: source.clone(),
    }
}

fn single_leaf_proof(env: &Env) -> MerkleProof {
    MerkleProof {
        leaf_index: 0,
        siblings: Vec::new(env),
    }
}

fn init_multisig(
    env: &Env,
    client: &PriceOracleContractClient,
    admin: &Address,
) -> (Address, Address) {
    let signer1 = Address::generate(env);
    let signer2 = Address::generate(env);
    let signers = Vec::from_array(env, [signer1.clone(), signer2.clone()]);
    client.init_multisig(admin, &signers, &2u32);
    (signer1, signer2)
}

fn execute_governed(
    client: &PriceOracleContractClient,
    signer1: &Address,
    signer2: &Address,
    action: &ProposalAction,
) {
    let proposal_id = client.create_proposal(signer1, action);
    client.approve_proposal(signer2, &proposal_id);
    client.execute_proposal(signer1, &proposal_id);
}

// ── Issue #1075 ──────────────────────────────────────────────────────────────

#[test]
fn batch_leaf_claiming_another_source_is_rejected_and_reputation_untouched() {
    let (env, client, _admin, source_a, source_b) = setup();
    // Source A commits a root whose only leaf claims to come from source B.
    let forged = entry(&env, "XLM", 100_000_000, &source_b);
    let root = hash_leaf(&env, &forged).unwrap();
    client.submit_batch(&source_a, &0u64, &root, &1u32);

    let result = client.try_apply_batch_entry(&0u64, &forged, &single_leaf_proof(&env));
    assert_eq!(result, Err(Ok(OracleError::BatchSourceMismatch)));
    // B's reputation was not moved by A's forgery attempt.
    assert_eq!(client.get_source_reputation(&source_b), None);
}

#[test]
fn batch_from_source_removed_after_commit_cannot_apply() {
    let (env, client, admin, source_a, _source_b) = setup();
    let e = entry(&env, "XLM", 100_000_000, &source_a);
    let root = hash_leaf(&env, &e).unwrap();
    client.submit_batch(&source_a, &0u64, &root, &1u32);

    client.remove_oracle_source(&admin, &source_a);

    let result = client.try_apply_batch_entry(&0u64, &e, &single_leaf_proof(&env));
    assert_eq!(result, Err(Ok(OracleError::UnauthorizedSource)));
}

#[test]
fn batch_from_committer_still_applies() {
    let (env, client, admin, source_a, _source_b) = setup();
    let e = entry(&env, "XLM", 100_000_000, &source_a);
    let root = hash_leaf(&env, &e).unwrap();
    client.submit_batch(&source_a, &0u64, &root, &1u32);

    let applied = client.apply_batch_entry(&0u64, &e, &single_leaf_proof(&env));
    assert_eq!(applied.source, source_a);
    let price = client
        .get_price(&admin, &String::from_str(&env, "XLM"))
        .expect("price stored");
    assert_eq!(price.price, 100_000_000);
    assert_eq!(price.source, source_a);
}

// ── Issue #1076 ──────────────────────────────────────────────────────────────

#[test]
fn zero_price_rejected_on_both_write_paths() {
    let (env, client, _admin, source_a, _source_b) = setup();
    let asset = String::from_str(&env, "XLM");

    let result = client.try_submit_price(&source_a, &asset, &0i128, &7u32, &1_000u64);
    assert_eq!(result, Err(Ok(OracleError::InvalidPrice)));

    let zero = entry(&env, "XLM", 0, &source_a);
    let root = hash_leaf(&env, &zero).unwrap();
    client.submit_batch(&source_a, &0u64, &root, &1u32);
    let result = client.try_apply_batch_entry(&0u64, &zero, &single_leaf_proof(&env));
    assert_eq!(result, Err(Ok(OracleError::InvalidPrice)));
}

#[test]
fn zero_previous_price_does_not_disable_deviation_guard() {
    // Legacy stored zero: any non-zero follow-up exceeds (strict rule),
    // instead of the old "prev == 0 means allow anything".
    assert!(crate::utils::deviation_exceeds(100, 0, 1_000));
    assert!(!crate::utils::deviation_exceeds(0, 0, 1_000));
}

// ── Issue #1077 ──────────────────────────────────────────────────────────────

#[test]
fn stale_reference_no_longer_freezes_feed() {
    let (env, client, admin, source_a, _source_b) = setup();
    let asset = String::from_str(&env, "XLM");
    client.set_deviation_threshold(&admin, &1_000u32); // 10%
    client.submit_price(&source_a, &asset, &100_000_000i128, &7u32, &1_000u64);

    // Fresh reference: +100% is rejected.
    let result = client.try_submit_price(&source_a, &asset, &200_000_000i128, &7u32, &1_000u64);
    assert_eq!(result, Err(Ok(OracleError::PriceDeviationTooLarge)));

    // After a gap longer than the max reference age (default 1h), the same
    // move is accepted without touching the global threshold.
    env.ledger().set_timestamp(1_000 + 3_601);
    client.submit_price(
        &source_a,
        &asset,
        &200_000_000i128,
        &7u32,
        &(1_000 + 3_601u64),
    );
    let price = client.get_price(&admin, &asset).expect("price stored");
    assert_eq!(price.price, 200_000_000);
}

#[test]
fn per_feed_threshold_overrides_global_for_that_feed_only() {
    let (env, client, admin, source_a, _source_b) = setup();
    let xlm = String::from_str(&env, "XLM");
    let btc = String::from_str(&env, "BTC");
    client.set_deviation_threshold(&admin, &1_000u32); // global 10%
    client.set_feed_deviation_threshold(&admin, &xlm, &Some(5_000u32)); // XLM 50%

    client.submit_price(&source_a, &xlm, &100_000_000i128, &7u32, &1_000u64);
    client.submit_price(&source_a, &btc, &100_000_000i128, &7u32, &1_000u64);

    // +30% passes on XLM (per-feed 50%) and is rejected on BTC (global 10%).
    client.submit_price(&source_a, &xlm, &130_000_000i128, &7u32, &1_000u64);
    let result = client.try_submit_price(&source_a, &btc, &130_000_000i128, &7u32, &1_000u64);
    assert_eq!(result, Err(Ok(OracleError::PriceDeviationTooLarge)));
}

#[test]
fn governed_rebase_accepts_next_price_once() {
    let (env, client, admin, source_a, _source_b) = setup();
    let asset = String::from_str(&env, "XLM");
    client.set_deviation_threshold(&admin, &1_000u32);
    client.submit_price(&source_a, &asset, &100_000_000i128, &7u32, &1_000u64);

    let (signer1, signer2) = init_multisig(&env, &client, &admin);
    execute_governed(
        &client,
        &signer1,
        &signer2,
        &ProposalAction::RebaseFeed(asset.clone()),
    );

    // The rebased submission is accepted despite +100%…
    client.submit_price(&source_a, &asset, &200_000_000i128, &7u32, &1_000u64);
    // …and the rebase is consumed: the next +100% is guarded again.
    let result = client.try_submit_price(&source_a, &asset, &400_000_000i128, &7u32, &1_000u64);
    assert_eq!(result, Err(Ok(OracleError::PriceDeviationTooLarge)));
}

// ── Issue #1078 ──────────────────────────────────────────────────────────────

#[test]
fn governed_decimals_change_rescales_exactly_and_ungoverned_is_rejected() {
    let (env, client, admin, source_a, _source_b) = setup();
    let asset = String::from_str(&env, "XLM");
    client.register_feed(&admin, &asset, &7u32);
    assert_eq!(client.get_feed_decimals(&asset), Some(7u32));

    client.submit_price(&source_a, &asset, &100_000_000i128, &7u32, &1_000u64);

    // Ungoverned scale change is rejected.
    let result =
        client.try_submit_price(&source_a, &asset, &1_000_000_000i128, &8u32, &1_000u64);
    assert_eq!(result, Err(Ok(OracleError::InvalidDecimals)));

    // Governed change 7 -> 8 rescales 100_000_000 to exactly 1_000_000_000.
    let (signer1, signer2) = init_multisig(&env, &client, &admin);
    execute_governed(
        &client,
        &signer1,
        &signer2,
        &ProposalAction::UpdateAssetDecimals(asset.clone(), 8u32),
    );

    assert_eq!(client.get_feed_decimals(&asset), Some(8u32));
    let price = client.get_price(&admin, &asset).expect("price stored");
    assert_eq!(price.decimals, 8);
    assert_eq!(price.price, 1_000_000_000);

    // Submissions now follow the new catalog scale, and the old one is out.
    client.submit_price(&source_a, &asset, &1_100_000_000i128, &8u32, &1_000u64);
    let result = client.try_submit_price(&source_a, &asset, &110_000_000i128, &7u32, &1_000u64);
    assert_eq!(result, Err(Ok(OracleError::InvalidDecimals)));
}

#[test]
fn rescale_price_is_exact_or_rejected() {
    use crate::contract::submission::rescale_price;
    assert_eq!(rescale_price(100_000_000, 7, 8), Ok(1_000_000_000));
    assert_eq!(rescale_price(1_000_000_000, 8, 7), Ok(100_000_000));
    assert_eq!(
        rescale_price(100_000_001, 7, 6),
        Err(OracleError::DecimalsRescaleInexact)
    );
    assert_eq!(
        rescale_price(i128::MAX, 7, 8),
        Err(OracleError::DecimalsRescaleOverflow)
    );
}
