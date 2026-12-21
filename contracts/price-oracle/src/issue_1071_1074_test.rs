// Issues #1071–#1074: ring-buffer history, batch bitmap, persistent
// per-entity storage with migration, and explicit-quote USD conversion.
#![cfg(test)]

use soroban_sdk::testutils::Address as TestAddress;
use soroban_sdk::{Address, Bytes, Env, String, Vec};

use crate::contract::{PriceOracleContract, PriceOracleContractClient};
use crate::errors::OracleError;
use crate::storage;
use crate::types::{DataKey, PriceDataPoint, SourceReputation, UsdConversionStatus};

fn setup() -> (Env, PriceOracleContractClient<'static>, Address, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(PriceOracleContract, ());
    let client = PriceOracleContractClient::new(&env, &contract_id);
    let admin = <Address as TestAddress>::generate(&env);
    let oracle = <Address as TestAddress>::generate(&env);
    client.initialize(&admin);
    client.add_oracle_source(&admin, &oracle, &String::from_str(&env, "Chainlink"));
    (env, client, contract_id, admin, oracle)
}

fn s(env: &Env, v: &str) -> String {
    String::from_str(env, v)
}

// ── #1071 ring buffer ────────────────────────────────────────────────────────

#[test]
fn ring_partial_fill_limit_and_wraparound() {
    let (env, client, _id, _admin, oracle) = setup();
    let asset = s(&env, "BTC");
    for i in 0..5i128 {
        client.submit_price(&oracle, &asset, &(100 + i), &8u32, &(1000 + i as u64));
    }
    let history = client.get_price_history(&asset, &100u32);
    assert_eq!(history.len(), 5);
    assert_eq!(history.get(0).unwrap().price, 100);
    assert_eq!(history.get(4).unwrap().price, 104);
    // limit reads only the newest entries, chronological
    let last2 = client.get_price_history(&asset, &2u32);
    assert_eq!(last2.len(), 2);
    assert_eq!(last2.get(0).unwrap().price, 103);
    assert_eq!(last2.get(1).unwrap().price, 104);

    // Wraparound past capacity: oldest dropped, order preserved.
    for i in 5..(storage::MAX_HISTORY_LEN as i128 + 5) {
        client.submit_price(&oracle, &asset, &(100 + i), &8u32, &(1000 + i as u64));
    }
    let history = client.get_price_history(&asset, &1000u32);
    assert_eq!(history.len(), storage::MAX_HISTORY_LEN);
    assert_eq!(history.get(0).unwrap().price, 105);
    assert_eq!(
        history.get(storage::MAX_HISTORY_LEN - 1).unwrap().price,
        100 + storage::MAX_HISTORY_LEN as i128 + 4
    );
    for i in 1..history.len() {
        assert!(history.get(i).unwrap().timestamp > history.get(i - 1).unwrap().timestamp);
    }
}

#[test]
fn ring_migrates_legacy_vec_on_first_write() {
    let (env, client, contract_id, _admin, oracle) = setup();
    let asset = s(&env, "ETH");
    // Seed the pre-#1071 layout: persistent Vec history + instance latest/assets.
    let mut legacy: Vec<PriceDataPoint> = Vec::new(&env);
    for i in 0..3i128 {
        legacy.push_back(PriceDataPoint {
            asset: asset.clone(),
            price: 50 + i,
            decimals: 8,
            timestamp: 2000 + i as u64,
            source: oracle.clone(),
        });
    }
    let latest = legacy.get(2).unwrap();
    env.as_contract(&contract_id, || {
        env.storage()
            .persistent()
            .set(&DataKey::PriceHistory(asset.clone()), &legacy);
        env.storage()
            .instance()
            .set(&DataKey::LatestPrice(asset.clone()), &latest);
        let mut assets: Vec<String> = Vec::new(&env);
        assets.push_back(asset.clone());
        env.storage().instance().set(&DataKey::AllAssets, &assets);
    });
    // Reads work pre-migration.
    assert_eq!(client.get_price_history(&asset, &10u32).len(), 3);
    assert_eq!(client.get_assets().len(), 1);

    client.submit_price(&oracle, &asset, &53i128, &8u32, &2003u64);

    let history = client.get_price_history(&asset, &10u32);
    assert_eq!(history.len(), 4);
    assert_eq!(history.get(0).unwrap().price, 50);
    assert_eq!(history.get(3).unwrap().price, 53);
    env.as_contract(&contract_id, || {
        // Legacy vector and instance entries are gone after migration.
        assert!(!env
            .storage()
            .persistent()
            .has(&DataKey::PriceHistory(asset.clone())));
        assert!(!env
            .storage()
            .instance()
            .has(&DataKey::LatestPrice(asset.clone())));
        assert!(!env.storage().instance().has(&DataKey::AllAssets));
        assert!(env
            .storage()
            .persistent()
            .has(&DataKey::HistoryMeta(asset.clone())));
    });
    assert_eq!(client.get_assets().len(), 1);
}

// ── #1072 batch bitmap ───────────────────────────────────────────────────────

#[test]
fn bitmap_mark_double_apply_and_word_boundary() {
    let (env, _client, contract_id, _admin, _oracle) = setup();
    env.as_contract(&contract_id, || {
        storage::set_batch_size(&env, 7, 130);
        for leaf in [0u32, 63, 64, 65, 129] {
            storage::mark_batch_leaf_applied(&env, 7, leaf).unwrap();
            assert!(storage::is_batch_leaf_applied(&env, 7, leaf));
            assert_eq!(
                storage::mark_batch_leaf_applied(&env, 7, leaf),
                Err(OracleError::BatchEntryAlreadyApplied)
            );
        }
        assert!(!storage::is_batch_leaf_applied(&env, 7, 1));
        assert_eq!(storage::get_batch_applied_leaves(&env, 7).len(), 5);
        // Nothing batch-related in instance storage.
        assert!(!env.storage().instance().has(&DataKey::BatchSize(7)));
        assert!(!env
            .storage()
            .instance()
            .has(&DataKey::BatchAppliedLeaves(7)));
        assert!(env
            .storage()
            .persistent()
            .has(&DataKey::BatchAppliedWord(7, 1)));
    });
}

#[test]
fn batch_size_cap_and_prune_removes_bitmap() {
    let (env, client, contract_id, _admin, oracle) = setup();
    let root = Bytes::from_array(&env, &[7u8; 32]);
    let too_big = client.try_submit_batch(&oracle, &0u64, &root, &(storage::MAX_BATCH_SIZE + 1));
    assert_eq!(too_big, Err(Ok(OracleError::BatchTooLarge)));

    client.submit_batch(&oracle, &0u64, &root, &4u32);
    env.as_contract(&contract_id, || {
        storage::mark_batch_leaf_applied(&env, 0, 2).unwrap();
    });
    // Commit enough further batches to prune batch 0 (retention = 16).
    for nonce in 1..=storage::RETAINED_BATCH_ROOTS {
        client.submit_batch(&oracle, &nonce, &root, &4u32);
    }
    env.as_contract(&contract_id, || {
        assert!(storage::get_batch_root(&env, 0).is_none());
        assert!(!storage::is_batch_leaf_applied(&env, 0, 2));
        assert!(!env
            .storage()
            .persistent()
            .has(&DataKey::BatchAppliedWord(0, 0)));
    });
}

// ── #1073 instance storage stays fixed-size ──────────────────────────────────

#[test]
fn instance_storage_does_not_grow_with_assets_or_sources() {
    let (env, client, contract_id, admin, oracle) = setup();
    for i in 0..25 {
        let asset = String::from_str(&env, &std::format!("ASSET{i}"));
        client.submit_price(&oracle, &asset, &1_000_000i128, &7u32, &1000u64);
    }
    for _ in 0..10 {
        let src = <Address as TestAddress>::generate(&env);
        client.add_oracle_source(&admin, &src, &s(&env, "Src"));
    }
    assert_eq!(client.get_assets().len(), 25);
    env.as_contract(&contract_id, || {
        assert!(!env.storage().instance().has(&DataKey::AllAssets));
        for i in 0..25 {
            let asset = String::from_str(&env, &std::format!("ASSET{i}"));
            assert!(!env
                .storage()
                .instance()
                .has(&DataKey::LatestPrice(asset.clone())));
            assert!(env
                .storage()
                .persistent()
                .has(&DataKey::LatestPrice(asset)));
        }
        assert!(!env
            .storage()
            .instance()
            .has(&DataKey::Source(oracle.clone())));
        assert!(!env
            .storage()
            .instance()
            .has(&DataKey::SourceReputation(oracle.clone())));
    });
}

#[test]
fn eager_migration_moves_legacy_instance_state() {
    let (env, client, contract_id, admin, oracle) = setup();
    let asset = s(&env, "SOL");
    let rep = SourceReputation {
        score: 9000,
        total_submissions: 10,
        accurate_submissions: 9,
        last_updated: 500,
    };
    let root = Bytes::from_array(&env, &[3u8; 32]);
    env.as_contract(&contract_id, || {
        env.storage()
            .instance()
            .set(&DataKey::SourceReputation(oracle.clone()), &rep);
        env.storage()
            .instance()
            .set(&DataKey::StakeInfo(oracle.clone()), &123i128);
        env.storage().instance().set(&DataKey::BatchRoot(3), &root);
        env.storage().instance().set(&DataKey::BatchSize(3), &8u32);
        let mut applied: Vec<u32> = Vec::new(&env);
        applied.push_back(1);
        applied.push_back(5);
        env.storage()
            .instance()
            .set(&DataKey::BatchAppliedLeaves(3), &applied);
        env.storage()
            .instance()
            .set(&DataKey::TrustedAsset(asset.clone()), &true);
    });
    let moved = client.migrate_storage(
        &admin,
        &Vec::from_array(&env, [asset.clone()]),
        &Vec::from_array(&env, [oracle.clone()]),
        &Vec::from_array(&env, [3u64]),
    );
    assert!(moved >= 5);
    env.as_contract(&contract_id, || {
        assert!(!env
            .storage()
            .instance()
            .has(&DataKey::SourceReputation(oracle.clone())));
        assert!(!env.storage().instance().has(&DataKey::BatchRoot(3)));
        assert!(!env
            .storage()
            .instance()
            .has(&DataKey::BatchAppliedLeaves(3)));
        assert_eq!(storage::get_stake(&env, &oracle), 123);
        assert_eq!(
            storage::get_source_reputation(&env, &oracle).unwrap().score,
            9000
        );
        assert!(storage::is_trusted_asset(&env, &asset));
        // Legacy applied leaves survive as bitmap bits; double-apply rejected.
        assert_eq!(
            storage::mark_batch_leaf_applied(&env, 3, 5),
            Err(OracleError::BatchEntryAlreadyApplied)
        );
        storage::mark_batch_leaf_applied(&env, 3, 6).unwrap();
    });
    // Idempotent second run moves nothing new for these keys.
    let moved2 = client.migrate_storage(
        &admin,
        &Vec::from_array(&env, [asset]),
        &Vec::from_array(&env, [oracle]),
        &Vec::from_array(&env, [3u64]),
    );
    assert_eq!(moved2, 0);
}

// ── #1074 explicit-quote USD conversion ──────────────────────────────────────

#[test]
fn usd_quoted_btc_price_usd_equals_price() {
    let (env, client, _id, _admin, oracle) = setup();
    let btc = s(&env, "BTC");
    // Aggregator test vector: BTC/USD submitted price is already USD.
    client.submit_price(&oracle, &btc, &6_500_000_000_000i128, &8u32, &1000u64);
    let price = client.get_price(&oracle, &btc).unwrap();
    assert_eq!(price.quote, s(&env, "USD"));
    assert_eq!(price.price_usd, Some(6_500_000_000_000i128));
    assert_eq!(price.price_usd, Some(price.price));
    assert_eq!(price.price_usd_status, UsdConversionStatus::Ok);
}

#[test]
fn usdc_depeg_is_reflected_not_hardcoded() {
    let (env, client, _id, _admin, oracle) = setup();
    let usdc = s(&env, "USDC");
    client.submit_price(&oracle, &usdc, &980_000i128, &6u32, &1000u64); // $0.98
    let price = client.get_price(&oracle, &usdc).unwrap();
    assert_eq!(price.price_usd, Some(980_000i128));
}

#[test]
fn xlm_quoted_and_usdc_quoted_feeds_convert_via_quote_feed() {
    let (env, client, _id, admin, oracle) = setup();
    let xlm = s(&env, "XLM");
    let usdc = s(&env, "USDC");
    let alt = s(&env, "ALT");
    let tok = s(&env, "TOK");
    client.submit_price(&oracle, &xlm, &1_200_000i128, &7u32, &1000u64); // $0.12
    client.submit_price(&oracle, &usdc, &980_000i128, &6u32, &1000u64); // $0.98

    client.set_feed_quote(&admin, &alt, &xlm);
    client.submit_price(&oracle, &alt, &20_000_000i128, &7u32, &1001u64); // 2 XLM
    let alt_price = client.get_price(&oracle, &alt).unwrap();
    assert_eq!(alt_price.quote, xlm);
    assert_eq!(alt_price.price_usd, Some(2_400_000i128)); // $0.24 at 7dp

    client.set_feed_quote(&admin, &tok, &usdc);
    client.submit_price(&oracle, &tok, &3_000_000i128, &6u32, &1001u64); // 3 USDC
    let tok_price = client.get_price(&oracle, &tok).unwrap();
    assert_eq!(tok_price.price_usd, Some(2_940_000i128)); // 3 * $0.98 at 6dp
}

#[test]
fn no_conversion_path_and_overflow_are_distinct() {
    let (env, client, _id, admin, oracle) = setup();
    let eur_asset = s(&env, "EURX");
    client.set_feed_quote(&admin, &eur_asset, &s(&env, "EUR"));
    client.submit_price(&oracle, &eur_asset, &100i128, &2u32, &1000u64);
    let price = client.get_price(&oracle, &eur_asset).unwrap();
    assert_eq!(price.price_usd, None);
    assert_eq!(price.price_usd_status, UsdConversionStatus::NoConversionPath);

    let xlm = s(&env, "XLM");
    let big = s(&env, "BIG");
    client.submit_price(&oracle, &xlm, &1_200_000i128, &7u32, &1000u64);
    client.set_feed_quote(&admin, &big, &xlm);
    client.submit_price(&oracle, &big, &(i128::MAX / 2), &0u32, &1001u64);
    let price = client.get_price(&oracle, &big).unwrap();
    assert_eq!(price.price_usd, None);
    assert_eq!(price.price_usd_status, UsdConversionStatus::Overflow);
}
