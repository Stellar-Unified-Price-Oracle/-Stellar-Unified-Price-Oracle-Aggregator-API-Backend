#[cfg(test)]
mod tests_timestamp_monotonicity {
    use soroban_sdk::testutils::Address as TestAddress;
    use soroban_sdk::{Address, Env, String};

    use crate::contract::PriceOracleContract;
    use crate::contract::PriceOracleContractClient;
    use crate::errors::OracleError;
    use crate::merkle::hash_leaf;
    use crate::types::{AssetPrice, BatchPriceEntry, MerkleProof};
    use crate::utils::MAX_TIMESTAMP_FUTURE_SKEW_SECS;

    fn setup() -> (Env, PriceOracleContractClient<'static>, Address, Address) {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register(PriceOracleContract, ());
        let client = PriceOracleContractClient::new(&env, &contract_id);

        let admin = <Address as TestAddress>::generate(&env);
        let oracle = <Address as TestAddress>::generate(&env);

        client.initialize(&admin);
        client.add_oracle_source(&admin, &oracle, &String::from_str(&env, "Chainlink"));

        (env, client, admin, oracle)
    }

    #[test]
    fn test_reject_backdated_submission() {
        let (env, client, _admin, oracle) = setup();
        let asset = String::from_str(&env, "XLM");
        let base_time = 1000u64;

        // Submit initial price at timestamp 1000
        client.submit_price(&oracle, &asset, &100_000_000i128, &7u32, &base_time);

        // Attempt to submit older price at timestamp 500 (should be rejected)
        let result = client.try_submit_price(
            &oracle,
            &asset,
            &90_000_000i128,
            &7u32,
            &(base_time - 500),
        );
        // Issue #1067: backdated submissions are rejected outright and the
        // fresher stored price is untouched.
        assert_eq!(result, Err(Ok(OracleError::StaleTimestamp)));
        let price: AssetPrice = client.get_price(&asset).expect("price should exist");
        assert_eq!(price.timestamp, base_time);
        assert_eq!(price.price, 100_000_000);
    }

    #[test]
    fn test_accept_same_second_different_source() {
        let (env, client, admin, oracle1) = setup();
        let oracle2 = <Address as TestAddress>::generate(&env);
        client.add_oracle_source(&admin, &oracle2, &String::from_str(&env, "Redstone"));

        let asset = String::from_str(&env, "BTC");
        let timestamp = 2000u64;

        // First source submits at timestamp 2000
        client.submit_price(&oracle1, &asset, &100_000_000i128, &8u32, &timestamp);

        // Second source submits at same timestamp
        let result = client.try_submit_price(&oracle2, &asset, &101_000_000i128, &8u32, &timestamp);
        // Should allow same-second submission from different source
        assert!(result.is_ok());
    }

    #[test]
    fn test_accept_legitimate_correction() {
        let (env, client, _admin, oracle) = setup();
        let asset = String::from_str(&env, "USDC");
        let timestamp = 3000u64;

        // Initial submission
        client.submit_price(&oracle, &asset, &100_000_000i128, &6u32, &timestamp);

        // Same source corrects with slightly newer timestamp
        let result = client.try_submit_price(
            &oracle,
            &asset,
            &101_000_000i128,
            &6u32,
            &(timestamp + 1),
        );
        assert!(result.is_ok());

        let price: AssetPrice = client.get_price(&asset).expect("price should exist");
        assert_eq!(price.price, 101_000_000);
        assert_eq!(price.timestamp, timestamp + 1);
    }

    #[test]
    fn test_history_remains_chronological_after_submissions() {
        let (env, client, _admin, oracle) = setup();
        let asset = String::from_str(&env, "ETH");
        let base_time = 5000u64;

        // Submit prices in chronological order
        for i in 0..5 {
            client.submit_price(
                &oracle,
                &asset,
                &(100_000_000 + i as i128)i128,
                &8u32,
                &(base_time + i as u64),
            );
        }

        let history = client.get_price_history(&asset, &10u32);

        // Verify chronological order
        for i in 0..(history.len() - 1) {
            let current = history.get(i).expect("should have entry");
            let next = history.get(i + 1).expect("should have entry");
            assert!(current.timestamp <= next.timestamp, "history should be in chronological order");
        }
    }

    #[test]
    fn test_reject_far_future_dated_submission() {
        let (env, client, _admin, oracle) = setup();
        let asset = String::from_str(&env, "XLM");
        let base_time = 6000u64;
        let max_future_skew = 86400u64; // 1 day

        client.submit_price(&oracle, &asset, &100_000_000i128, &7u32, &base_time);

        // Attempt submission far in future (garbage or malicious clock).
        // The ledger clock is 0 in this fixture, so this is also beyond
        // MAX_TIMESTAMP_FUTURE_SKEW_SECS ahead of the ledger.
        let result = client.try_submit_price(
            &oracle,
            &asset,
            &110_000_000i128,
            &7u32,
            &(base_time + max_future_skew + 1000),
        );
        assert_eq!(result, Err(Ok(OracleError::TimestampTooFarInFuture)));
        let price: AssetPrice = client.get_price(&asset).expect("price should exist");
        assert_eq!(price.timestamp, base_time);
    }

    #[test]
    fn test_price_history_tail_is_most_recent() {
        let (env, client, _admin, oracle) = setup();
        let asset = String::from_str(&env, "SOL");
        let base_time = 7000u64;

        // Submit 10 prices
        for i in 0..10 {
            client.submit_price(
                &oracle,
                &asset,
                &(50_000_000 + i as i128)i128,
                &2u32,
                &(base_time + i as u64),
            );
        }

        let all = client.get_price_history(&asset, &100u32);
        let last_three = client.get_price_history(&asset, &3u32);

        // Verify that the tail matches the most recent 3
        assert_eq!(last_three.len(), 3);
        for i in 0..3 {
            let tail_idx = all.len() - 3 + i;
            let all_entry = all.get(tail_idx).expect("should exist");
            let tail_entry = last_three.get(i).expect("should exist");
            assert_eq!(all_entry.timestamp, tail_entry.timestamp);
        }
    }

    #[test]
    fn test_reject_timestamp_beyond_future_skew_from_ledger() {
        let (env, client, _admin, oracle) = setup();
        let asset = String::from_str(&env, "XLM");
        // Ledger timestamp is 0 in the fixture; one second past the skew
        // bound must be rejected and store nothing.
        let result = client.try_submit_price(
            &oracle,
            &asset,
            &100_000_000i128,
            &7u32,
            &(MAX_TIMESTAMP_FUTURE_SKEW_SECS + 1),
        );
        assert_eq!(result, Err(Ok(OracleError::TimestampTooFarInFuture)));
        assert!(client.get_price(&asset).is_none());
    }

    /// Issue #1067 acceptance: a stale entry applied from an older retained
    /// batch root is rejected with no storage change (price, history, and
    /// the applied-leaf marker all untouched).
    #[test]
    fn test_batch_stale_entry_rejected_without_storage_change() {
        let (env, client, _admin, oracle) = setup();
        let asset = String::from_str(&env, "XLM");

        // Fresher price lands first through the direct path.
        client.submit_price(&oracle, &asset, &100_000_000i128, &7u32, &2000u64);
        let history_before = client.get_price_history(&asset, &10u32).len();

        // A batch committed earlier carries an entry timestamped before it.
        let stale_entry = BatchPriceEntry {
            asset: asset.clone(),
            price: 90_000_000,
            decimals: 7,
            timestamp: 1000,
            source: oracle.clone(),
        };
        let root = hash_leaf(&env, &stale_entry);
        let nonce = client.get_batch_nonce();
        client.submit_batch(&oracle, &nonce, &root, &1u32);
        let proof = MerkleProof {
            leaf_index: 0,
            siblings: soroban_sdk::Vec::new(&env),
        };

        let result = client.try_apply_batch_entry(&nonce, &stale_entry, &proof);
        assert_eq!(result, Err(Ok(OracleError::StaleTimestamp)));

        // No storage change: latest price and history are as before, and a
        // retry fails the same way (the leaf was not marked applied).
        let price: AssetPrice = client.get_price(&asset).expect("price should exist");
        assert_eq!(price.price, 100_000_000);
        assert_eq!(price.timestamp, 2000);
        assert_eq!(client.get_price_history(&asset, &10u32).len(), history_before);
        let retry = client.try_apply_batch_entry(&nonce, &stale_entry, &proof);
        assert_eq!(retry, Err(Ok(OracleError::StaleTimestamp)));

        // A fresh batch entry still applies cleanly afterwards.
        let fresh_entry = BatchPriceEntry {
            asset: asset.clone(),
            price: 101_000_000,
            decimals: 7,
            timestamp: 2001,
            source: oracle.clone(),
        };
        let fresh_root = hash_leaf(&env, &fresh_entry);
        let fresh_nonce = client.get_batch_nonce();
        client.submit_batch(&oracle, &fresh_nonce, &fresh_root, &1u32);
        let applied = client.apply_batch_entry(&fresh_nonce, &fresh_entry, &proof);
        assert_eq!(applied.price, 101_000_000);
        assert_eq!(applied.timestamp, 2001);
    }
}
