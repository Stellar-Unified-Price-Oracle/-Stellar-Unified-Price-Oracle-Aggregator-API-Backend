#[cfg(test)]
mod tests_reputation_decay {
    use soroban_sdk::testutils::{Address as TestAddress, Ledger as _};
    use soroban_sdk::{Address, Env, String};

    use crate::contract::PriceOracleContract;
    use crate::contract::PriceOracleContractClient;
    use crate::utils;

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
    fn test_reputation_initial_score_perfect() {
        let (env, client, _admin, oracle) = setup();
        let asset = String::from_str(&env, "XLM");

        // Issue #1070: the first submission for an asset has no independent
        // reference, so it is not scored — neutral prior, zero counters —
        // instead of defaulting to "accurate".
        client.submit_price(&oracle, &asset, &100_000_000i128, &7u32, &1000u64);

        let rep = client.get_source_reputation(&oracle).expect("reputation should exist");
        assert_eq!(rep.score, utils::REPUTATION_NEUTRAL_SCORE);
        assert_eq!(rep.total_submissions, 0);
        assert_eq!(rep.accurate_submissions, 0);
    }

    #[test]
    fn test_reputation_decay_over_periods() {
        let (env, client, admin, oracle) = setup();
        let asset = String::from_str(&env, "XLM");
        let initial_time = 1000u64;
        let decay_period = utils::REPUTATION_DECAY_PERIOD_SECS;

        // A second source provides the fresh reference that gets the first
        // source scored.
        let reference = <Address as TestAddress>::generate(&env);
        client.add_oracle_source(&admin, &reference, &String::from_str(&env, "Redstone"));
        client.submit_price(&reference, &asset, &100_000_000i128, &7u32, &initial_time);
        client.submit_price(&oracle, &asset, &100_000_000i128, &7u32, &(initial_time + 1));

        let rep1 = client
            .get_source_reputation(&oracle)
            .expect("reputation should exist");
        // EWMA from the neutral prior toward a perfect outcome.
        assert_eq!(rep1.score, 5_500);
        assert_eq!(rep1.last_updated, initial_time + 1);

        // Advancing the ledger by two decay periods decays the read score.
        env.ledger()
            .with_mut(|l| l.timestamp = initial_time + 1 + 2 * decay_period);
        let rep2 = client
            .get_source_reputation(&oracle)
            .expect("reputation should exist");
        assert_eq!(rep2.score, 5_500 * 95 / 100 * 95 / 100);
    }

    #[test]
    fn test_reputation_decay_not_compounding() {
        let (env, client, _admin, oracle) = setup();
        let asset = String::from_str(&env, "XLM");
        let timestamp = 2000u64;

        // Submit initial price
        client.submit_price(&oracle, &asset, &100_000_000i128, &7u32, &timestamp);

        let rep1 = client
            .get_source_reputation(&oracle)
            .expect("reputation should exist");
        let score1 = rep1.score;

        // Read reputation multiple times (simulating repeated decay reads)
        let rep2 = client
            .get_source_reputation(&oracle)
            .expect("reputation should exist");
        let score2 = rep2.score;

        // Multiple reads should not compound decay
        assert_eq!(
            score1, score2,
            "reading reputation multiple times should not change score"
        );
    }

    #[test]
    fn test_reputation_score_bounded() {
        let (env, client, _admin, oracle) = setup();
        let asset = String::from_str(&env, "BTC");
        let base_time = 3000u64;

        // Submit many accurate prices
        for i in 0..50 {
            client.submit_price(
                &oracle,
                &asset,
                &(100_000_000 + i as i128)i128,
                &8u32,
                &(base_time + i as u64),
            );
        }

        let rep = client
            .get_source_reputation(&oracle)
            .expect("reputation should exist");

        // Score should never exceed 10_000 (100%)
        assert!(
            rep.score <= 10_000,
            "score should be bounded at 10000, got {}",
            rep.score
        );
        // Score should never be negative (checked by type)
        assert!(rep.score >= 0);
    }

    #[test]
    fn test_reputation_recovery_after_inaccuracy() {
        let (env, client, admin, oracle) = setup();
        let asset = String::from_str(&env, "ETH");
        let base_time = 4000u64;

        // A reference source anchors the median the oracle is scored
        // against (issue #1070); it re-anchors before each scored round.
        let reference = <Address as TestAddress>::generate(&env);
        client.add_oracle_source(&admin, &reference, &String::from_str(&env, "Redstone"));

        for i in 0..5 {
            client.submit_price(
                &reference,
                &asset,
                &100_000_000i128,
                &18u32,
                &(base_time + 2 * i as u64),
            );
            client.submit_price(
                &oracle,
                &asset,
                &100_000_000i128,
                &18u32,
                &(base_time + 2 * i as u64 + 1),
            );
        }
        let good_score = client
            .get_source_reputation(&oracle)
            .expect("reputation should exist")
            .score;
        assert!(good_score > utils::REPUTATION_NEUTRAL_SCORE);

        // A severely inaccurate submission (50% from the reference median).
        client.submit_price(&reference, &asset, &100_000_000i128, &18u32, &(base_time + 100));
        client.submit_price(&oracle, &asset, &150_000_000i128, &18u32, &(base_time + 101));
        let bad_score = client
            .get_source_reputation(&oracle)
            .expect("reputation should exist")
            .score;
        assert!(bad_score < good_score, "score should decrease after inaccuracy");

        // Accurate submissions recover the score.
        for i in 0..5 {
            client.submit_price(
                &reference,
                &asset,
                &100_000_000i128,
                &18u32,
                &(base_time + 200 + 2 * i as u64),
            );
            client.submit_price(
                &oracle,
                &asset,
                &100_000_000i128,
                &18u32,
                &(base_time + 201 + 2 * i as u64),
            );
        }
        let recovered_score = client
            .get_source_reputation(&oracle)
            .expect("reputation should exist")
            .score;
        assert!(recovered_score > bad_score, "score should improve with accurate submissions");
    }

    #[test]
    fn test_reputation_immediate_recovery_attempt() {
        let (env, client, _admin, oracle) = setup();
        let asset = String::from_str(&env, "USDC");
        let base_time = 5000u64;

        // Submit an inaccurate price first
        client.submit_price(&oracle, &asset, &100_000_000i128, &6u32, &base_time);

        let rep1 = client
            .get_source_reputation(&oracle)
            .expect("reputation should exist");
        let score1 = rep1.score;

        // Immediately submit an accurate price
        let more_accurate = 101_000_000i128;
        client.submit_price(
            &oracle,
            &asset,
            &more_accurate,
            &6u32,
            &(base_time + 1),
        );

        let rep2 = client
            .get_source_reputation(&oracle)
            .expect("reputation should exist");
        let score2 = rep2.score;

        // Score should improve from accurate submission
        assert!(score2 >= score1, "accurate submission should not worsen score");
    }

    #[test]
    fn test_reputation_saturation_at_extremes() {
        let (env, client, _admin, oracle) = setup();
        let asset = String::from_str(&env, "SOL");
        let base_time = 6000u64;

        // Submit many accurate prices to verify score doesn't overflow
        for i in 0..100 {
            client.submit_price(
                &oracle,
                &asset,
                &(40_000_000 + i as i128)i128,
                &2u32,
                &(base_time + i as u64),
            );
        }

        let rep = client
            .get_source_reputation(&oracle)
            .expect("reputation should exist");

        // Issue #1070: repeated self-submissions have no independent
        // reference, so they are unscored and cannot raise the score.
        assert_eq!(rep.score, utils::REPUTATION_NEUTRAL_SCORE);
        assert_eq!(rep.total_submissions, 0);
        assert_eq!(rep.accurate_submissions, 0);
    }

    #[test]
    fn test_reputation_tracks_accurate_vs_total() {
        let (env, client, admin, oracle) = setup();
        let asset = String::from_str(&env, "XLM");
        let base_time = 7000u64;
        let reference = <Address as TestAddress>::generate(&env);
        client.add_oracle_source(&admin, &reference, &String::from_str(&env, "Redstone"));

        // Unscored until another source provides a fresh reference.
        client.submit_price(&oracle, &asset, &100_000_000i128, &7u32, &base_time);
        let rep1 = client
            .get_source_reputation(&oracle)
            .expect("reputation should exist");
        assert_eq!(rep1.total_submissions, 0);
        assert_eq!(rep1.accurate_submissions, 0);

        client.submit_price(&reference, &asset, &100_000_000i128, &7u32, &(base_time + 1));
        client.submit_price(&oracle, &asset, &101_000_000i128, &7u32, &(base_time + 2));
        let rep2 = client
            .get_source_reputation(&oracle)
            .expect("reputation should exist");
        assert_eq!(rep2.total_submissions, 1);
        assert_eq!(rep2.accurate_submissions, 1);
    }

    #[test]
    fn test_reputation_multiple_sources_independent() {
        let (env, client, admin, oracle1) = setup();
        let oracle2 = <Address as TestAddress>::generate(&env);
        client.add_oracle_source(&admin, &oracle2, &String::from_str(&env, "Redstone"));

        let asset = String::from_str(&env, "BTC");
        let base_time = 8000u64;

        // Oracle 1 submits accurate prices
        for i in 0..3 {
            client.submit_price(
                &oracle1,
                &asset,
                &(100_000_000 + i as i128)i128,
                &8u32,
                &(base_time + i as u64),
            );
        }

        // Oracle 2 submits inaccurate price
        let inaccurate = (100_000_000 as f64 * 2.0) as i128;
        client.submit_price(&oracle2, &asset, &inaccurate, &8u32, &(base_time + 3));

        let rep1 = client
            .get_source_reputation(&oracle1)
            .expect("oracle1 reputation should exist");
        let rep2 = client
            .get_source_reputation(&oracle2)
            .expect("oracle2 reputation should exist");

        // Reputations should be independent
        assert!(rep1.score > rep2.score, "oracle1 should have better reputation than oracle2");
    }

    /// Issue #1068 acceptance: decay is stored, not discarded on the next
    /// write, and the read path agrees with the write path.
    #[test]
    fn test_decay_is_stored_and_read_write_agree() {
        let (env, client, admin, oracle) = setup();
        let asset = String::from_str(&env, "XLM");
        let reference = <Address as TestAddress>::generate(&env);
        client.add_oracle_source(&admin, &reference, &String::from_str(&env, "Redstone"));

        let t0 = 10_000u64;
        client.submit_price(&reference, &asset, &100_000_000i128, &7u32, &t0);
        client.submit_price(&oracle, &asset, &100_000_000i128, &7u32, &(t0 + 1));
        let before = client.get_source_reputation(&oracle).unwrap();
        assert_eq!(before.score, 5_500);

        // Idle for two decay periods, then submit accurately once. The
        // reference re-anchors first so the submission is scored.
        let t1 = t0 + 1 + 2 * utils::REPUTATION_DECAY_PERIOD_SECS;
        env.ledger().with_mut(|l| l.timestamp = t1);
        client.submit_price(&reference, &asset, &100_000_000i128, &7u32, &(t1 - 1));
        client.submit_price(&oracle, &asset, &100_000_000i128, &7u32, &t1);

        // Stored score = EWMA(decayed 5_500, accurate), not EWMA(5_500, ..):
        // decayed = 5_500*95/100*95/100 = 4_963; EWMA = (9*4_963+10_000)/10.
        let after = client.get_source_reputation(&oracle).unwrap();
        assert_eq!(after.score, (9 * 4_963 + 10_000) / 10);
        assert!(after.score < before.score, "idle decay must survive the next write");

        // Read path at the same ledger time returns the stored value, and
        // the shared decay function reproduces it exactly.
        let decayed = utils::apply_reputation_decay_at(before.clone(), t1);
        assert_eq!(decayed.score, 4_963);
        assert_eq!(after.last_updated, t1);
    }

    /// Issue #1069 acceptance: boundary and property coverage for the
    /// overflow-safe ratio; the EWMA score itself is bounded by
    /// construction at any submission count.
    #[test]
    fn test_score_from_counts_boundary_and_property() {
        assert_eq!(utils::score_from_counts(500_000, 500_000), 10_000);
        assert_eq!(utils::score_from_counts(1_000_000, 1_000_000), 10_000);
        assert_eq!(utils::score_from_counts(0, 1_000_000), 0);
        assert_eq!(utils::score_from_counts(250_000, 500_000), 5_000);
        assert_eq!(utils::score_from_counts(u32::MAX, u32::MAX), 10_000);
        assert_eq!(utils::score_from_counts(0, 0), utils::REPUTATION_NEUTRAL_SCORE);

        // Deterministic pseudo-random counts across the full u32 range.
        let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
        for _ in 0..1_000 {
            state = state.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            let total = (state >> 32) as u32;
            state = state.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            let accurate = ((state >> 32) as u32).min(total);
            let score = utils::score_from_counts(accurate, total);
            assert!(score <= 10_000);
            if total > 0 {
                let expected = ((accurate as u64 * 10_000) / total as u64) as u32;
                assert_eq!(score, expected);
            }
        }
    }

    /// Issue #1070 acceptance: in a 30% move the truthful source is not
    /// penalized and the stale source is; repeated self-submissions do not
    /// raise a score.
    #[test]
    fn test_thirty_percent_move_truthful_not_penalized_stale_is() {
        let (env, client, admin, oracle) = setup();
        let asset = String::from_str(&env, "BTC");
        let peer = <Address as TestAddress>::generate(&env);
        let stale = <Address as TestAddress>::generate(&env);
        client.add_oracle_source(&admin, &peer, &String::from_str(&env, "Peer"));
        client.add_oracle_source(&admin, &stale, &String::from_str(&env, "Stale"));

        // Everyone reports 100; then the market moves 30% after a quiet
        // period longer than the reference window, so the first truthful
        // report has no fresh reference and is unscored, not penalized.
        let t0 = 20_000u64;
        client.submit_price(&oracle, &asset, &100_000_000i128, &8u32, &t0);
        client.submit_price(&peer, &asset, &100_000_000i128, &8u32, &(t0 + 1));
        client.submit_price(&stale, &asset, &100_000_000i128, &8u32, &(t0 + 2));

        let t1 = t0 + utils::REPUTATION_REFERENCE_WINDOW_SECS + 100;
        client.submit_price(&oracle, &asset, &130_000_000i128, &8u32, &t1);
        let truthful = client.get_source_reputation(&oracle).unwrap();
        assert_eq!(truthful.score, utils::REPUTATION_NEUTRAL_SCORE);
        assert_eq!(truthful.total_submissions, 0);

        // The peer confirms the new level and is scored accurate against
        // the truthful source; the stale source still reporting 100 is
        // scored inaccurate against the fresh median of the others (130).
        client.submit_price(&peer, &asset, &130_000_000i128, &8u32, &(t1 + 1));
        assert!(client.get_source_reputation(&peer).unwrap().score
            > utils::REPUTATION_NEUTRAL_SCORE);

        client.submit_price(&stale, &asset, &100_000_000i128, &8u32, &(t1 + 2));
        let stale_rep = client.get_source_reputation(&stale).unwrap();
        assert!(stale_rep.score < utils::REPUTATION_NEUTRAL_SCORE);
        // Scored accurate once at the old level, inaccurate once when stale.
        assert_eq!(stale_rep.total_submissions, 2);
        assert_eq!(stale_rep.accurate_submissions, 1);
    }

    #[test]
    fn test_repeated_self_submissions_do_not_raise_score() {
        let (env, client, _admin, oracle) = setup();
        let asset = String::from_str(&env, "SOL");
        for i in 0..20u64 {
            client.submit_price(&oracle, &asset, &50_000_000i128, &2u32, &(30_000 + i));
        }
        let rep = client.get_source_reputation(&oracle).unwrap();
        assert_eq!(rep.score, utils::REPUTATION_NEUTRAL_SCORE);
        assert_eq!(rep.total_submissions, 0);
    }
}
