// Issues #1079–#1082 — unstake/unbonding, multisig slashing with an
// auditable destination, per-committer batch nonces, and authenticated
// paid price reads.

#[cfg(test)]
mod issues_1079_1082_tests {
    use soroban_sdk::testutils::{Address as _, Events, Ledger, LedgerInfo};
    use soroban_sdk::token::{Client as TokenClient, StellarAssetClient};
    use soroban_sdk::{Address, Env, IntoVal, String, Symbol, Val, Vec};

    use crate::contract::{PriceOracleContract, PriceOracleContractClient};
    use crate::errors::OracleError;
    use crate::merkle::hash_leaf;
    use crate::types::{BatchPriceEntry, ProposalAction};

    const T0: u64 = 1_000_000;
    const WEEK: u64 = 604_800;

    struct Ctx {
        env: Env,
        contract_id: Address,
        client: PriceOracleContractClient<'static>,
        admin: Address,
        second_signer: Address,
        treasury: Address,
        token: Address,
        token_client: TokenClient<'static>,
        asset_admin: StellarAssetClient<'static>,
        source: Address,
        source2: Address,
    }

    fn set_time(env: &Env, ts: u64) {
        env.ledger().set(LedgerInfo {
            timestamp: ts,
            protocol_version: 20,
            sequence_number: 1,
            network_id: Default::default(),
            base_reserve: 10,
            min_temp_entry_ttl: 16,
            min_persistent_entry_ttl: 16,
            max_entry_ttl: 6_312_000,
        });
    }

    fn setup() -> Ctx {
        let env = Env::default();
        env.mock_all_auths();
        set_time(&env, T0);

        let contract_id = env.register(PriceOracleContract, ());
        let client = PriceOracleContractClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        let second_signer = Address::generate(&env);
        let treasury = Address::generate(&env);
        let source = Address::generate(&env);
        let source2 = Address::generate(&env);

        client.initialize(&admin);
        client.add_oracle_source(&admin, &source, &String::from_str(&env, "Chainlink"));
        client.add_oracle_source(&admin, &source2, &String::from_str(&env, "Band"));
        client.init_multisig(
            &admin,
            &Vec::from_array(&env, [admin.clone(), second_signer.clone()]),
            &2u32,
        );

        let stellar_asset = env.register_stellar_asset_contract_v2(Address::generate(&env));
        let token = stellar_asset.address();

        Ctx {
            token_client: TokenClient::new(&env, &token),
            asset_admin: StellarAssetClient::new(&env, &token),
            env,
            contract_id,
            client,
            admin,
            second_signer,
            treasury,
            token,
            source,
            source2,
        }
    }

    fn slash_via_multisig(ctx: &Ctx, source: &Address, amount: i128, reason: &str) {
        let id = ctx.client.create_proposal(
            &ctx.admin,
            &ProposalAction::SlashSource(
                source.clone(),
                amount,
                String::from_str(&ctx.env, reason),
            ),
        );
        ctx.client.approve_proposal(&ctx.second_signer, &id);
        ctx.client.execute_proposal(&ctx.admin, &id);
    }

    // ── #1079 unstake ─────────────────────────────────────────────────────

    #[test]
    fn stake_request_wait_withdraw_returns_tokens() {
        let ctx = setup();
        ctx.asset_admin.mint(&ctx.source, &1_000i128);
        ctx.client.stake(&ctx.source, &400i128, &ctx.token);

        let unlock = ctx.client.request_unstake(&ctx.source, &250i128);
        assert_eq!(unlock, T0 + WEEK);
        assert_eq!(ctx.client.get_unbonding_period(), WEEK);

        // Too early: the bond is still locked.
        let early = ctx.client.try_withdraw_stake(&ctx.source);
        assert_eq!(early, Err(Ok(OracleError::UnbondingNotElapsed)));

        set_time(&ctx.env, T0 + WEEK);
        let withdrawn = ctx.client.withdraw_stake(&ctx.source);
        assert_eq!(withdrawn, 250);
        assert_eq!(ctx.token_client.balance(&ctx.source), 850);
        assert_eq!(ctx.token_client.balance(&ctx.contract_id), 150);
        assert_eq!(ctx.client.get_stake_balance(&ctx.source), 150);
        assert!(ctx.client.get_unbonding_stake(&ctx.source).is_none());
    }

    #[test]
    fn slash_during_unbonding_reduces_withdrawable() {
        let ctx = setup();
        ctx.asset_admin.mint(&ctx.source, &1_000i128);
        ctx.client.stake(&ctx.source, &1_000i128, &ctx.token);
        ctx.client.set_stake_treasury(&ctx.admin, &ctx.treasury);
        ctx.client.request_unstake(&ctx.source, &800i128);

        // Misbehaviour is slashed while the stake is unbonding.
        slash_via_multisig(&ctx, &ctx.source, 500, "bad data");
        assert_eq!(ctx.token_client.balance(&ctx.treasury), 500);
        assert_eq!(ctx.client.get_stake_balance(&ctx.source), 500);
        let pending = ctx.client.get_unbonding_stake(&ctx.source).unwrap();
        assert_eq!(pending.amount, 500);

        set_time(&ctx.env, T0 + WEEK + 1);
        assert_eq!(ctx.client.withdraw_stake(&ctx.source), 500);
        assert_eq!(ctx.token_client.balance(&ctx.contract_id), 0);
        assert_eq!(ctx.client.get_stake_balance(&ctx.source), 0);
    }

    #[test]
    fn tracked_stake_never_exceeds_contract_balance_over_sequence() {
        // Deterministic pseudo-random sequence of stake / request / slash /
        // withdraw across two sources; after every step the tracked stake
        // must be backed by the contract's real token balance.
        let ctx = setup();
        ctx.client.set_stake_treasury(&ctx.admin, &ctx.treasury);
        for who in [&ctx.source, &ctx.source2] {
            ctx.asset_admin.mint(who, &10_000i128);
        }
        let mut seed: u64 = 0x9e37_79b9;
        let mut now = T0;
        for step in 0..40u32 {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            let who = if seed % 2 == 0 { &ctx.source } else { &ctx.source2 };
            let amount = ((seed >> 16) % 300 + 1) as i128;
            match seed % 4 {
                0 => {
                    let _ = ctx.client.try_stake(who, &amount, &ctx.token);
                }
                1 => {
                    let _ = ctx.client.try_request_unstake(who, &amount);
                }
                2 => {
                    if ctx.client.get_stake_balance(who) > 0 {
                        slash_via_multisig(&ctx, who, amount, "sequence");
                    }
                }
                _ => {
                    now += WEEK + 1;
                    set_time(&ctx.env, now);
                    let _ = ctx.client.try_withdraw_stake(who);
                }
            }
            let tracked = ctx.client.get_stake_balance(&ctx.source)
                + ctx.client.get_stake_balance(&ctx.source2);
            let balance = ctx.token_client.balance(&ctx.contract_id);
            assert!(
                tracked <= balance,
                "step {step}: tracked {tracked} exceeds contract balance {balance}"
            );
            assert_eq!(tracked, balance, "step {step}: stake accounting drifted");
        }
    }

    // ── #1080 multisig slash ──────────────────────────────────────────────

    #[test]
    fn bare_admin_cannot_slash_and_event_carries_destination() {
        let ctx = setup();
        ctx.asset_admin.mint(&ctx.source, &1_000i128);
        ctx.client.stake(&ctx.source, &1_000i128, &ctx.token);
        ctx.client.set_stake_treasury(&ctx.admin, &ctx.treasury);

        // Direct admin slash is rejected outright.
        let direct = ctx.client.try_slash(
            &ctx.source,
            &100i128,
            &String::from_str(&ctx.env, "admin whim"),
        );
        assert_eq!(direct, Err(Ok(OracleError::SlashRequiresMultisig)));
        assert_eq!(ctx.client.get_stake_balance(&ctx.source), 1_000);

        // The multisig path works and the event names the destination.
        slash_via_multisig(&ctx, &ctx.source, 100, "stale feed");
        let reason = String::from_str(&ctx.env, "stale feed");
        let topics: Vec<Val> = Vec::from_array(
            &ctx.env,
            [
                Symbol::new(&ctx.env, "source_slashed").into_val(&ctx.env),
                ctx.source.clone().into_val(&ctx.env),
                reason.into_val(&ctx.env),
            ],
        );
        let data: Val = (100i128, ctx.treasury.clone()).into_val(&ctx.env);
        let mut expected: Vec<(Address, Vec<Val>, Val)> = Vec::new(&ctx.env);
        expected.push_back((ctx.contract_id.clone(), topics, data));
        // execute_proposal then emits its own governance_executed event.
        let gov_topics: Vec<Val> = Vec::from_array(
            &ctx.env,
            [
                Symbol::new(&ctx.env, "governance_executed").into_val(&ctx.env),
                ctx.admin.clone().into_val(&ctx.env),
            ],
        );
        let gov_data: Val = (0u32, Symbol::new(&ctx.env, "slash_source")).into_val(&ctx.env);
        expected.push_back((ctx.contract_id.clone(), gov_topics, gov_data));
        assert_eq!(ctx.env.events().all(), expected);
        assert_eq!(ctx.token_client.balance(&ctx.treasury), 100);
    }

    // ── #1081 per-committer batch nonce ───────────────────────────────────

    #[test]
    fn two_sources_commit_concurrently_at_their_own_nonces() {
        let ctx = setup();
        let entry = |source: &Address, asset: &str| BatchPriceEntry {
            asset: String::from_str(&ctx.env, asset),
            price: 100_000_000,
            decimals: 7,
            timestamp: T0,
            source: source.clone(),
        };
        let e1 = entry(&ctx.source, "XLM");
        let e2 = entry(&ctx.source2, "BTC");
        let root1 = hash_leaf(&ctx.env, &e1);
        let root2 = hash_leaf(&ctx.env, &e2);

        // Both committers are at nonce 0; neither invalidates the other.
        assert_eq!(ctx.client.get_batch_nonce(&ctx.source), 0);
        assert_eq!(ctx.client.get_batch_nonce(&ctx.source2), 0);
        assert_eq!(ctx.client.submit_batch(&ctx.source, &0u64, &root1, &1u32), 1);
        assert_eq!(ctx.client.submit_batch(&ctx.source2, &0u64, &root2, &1u32), 1);
        assert_eq!(ctx.client.get_batch_nonce(&ctx.source), 1);
        assert_eq!(ctx.client.get_batch_nonce(&ctx.source2), 1);

        // Replay protection is preserved per source.
        let replay = ctx.client.try_submit_batch(&ctx.source, &0u64, &root1, &1u32);
        assert_eq!(replay, Err(Ok(OracleError::BatchNonceMismatch)));
    }

    // ── #1082 paid reads ──────────────────────────────────────────────────

    fn setup_paid_reads(ctx: &Ctx) -> (Address, Address) {
        let asset = String::from_str(&ctx.env, "XLM");
        ctx.client
            .submit_price(&ctx.source, &asset, &100_000_000i128, &7u32, &T0);
        ctx.client.set_fee_token(&ctx.admin, &ctx.token);
        ctx.client.set_query_fee(&ctx.admin, &10i128);
        let whitelisted = Address::generate(&ctx.env);
        let payer = Address::generate(&ctx.env);
        ctx.client.set_whitelist(&ctx.admin, &whitelisted, &true);
        ctx.asset_admin.mint(&payer, &100i128);
        (whitelisted, payer)
    }

    #[test]
    fn paid_read_transfers_fee_and_withdraw_fees_pays_it_out() {
        let ctx = setup();
        let (whitelisted, payer) = setup_paid_reads(&ctx);
        let asset = String::from_str(&ctx.env, "XLM");

        // Whitelisted caller reads for free.
        let price = ctx.client.get_price(&whitelisted, &asset).unwrap();
        assert_eq!(price.price, 100_000_000);
        assert_eq!(ctx.client.get_fee_balance(), 0);

        // Non-whitelisted caller pays the fee into the contract.
        let price = ctx.client.get_price(&payer, &asset).unwrap();
        assert_eq!(price.price, 100_000_000);
        assert_eq!(ctx.token_client.balance(&payer), 90);
        assert_eq!(ctx.client.get_fee_balance(), 10);

        // Snapshot follows the same rule.
        let _ = ctx.client.get_price_snapshot(&payer, &asset).unwrap();
        assert_eq!(ctx.client.get_fee_balance(), 20);

        // Collected fees are withdrawable.
        ctx.client.withdraw_fees(&ctx.admin, &ctx.treasury);
        assert_eq!(ctx.token_client.balance(&ctx.treasury), 20);
        assert_eq!(ctx.client.get_fee_balance(), 0);
    }

    #[test]
    fn passing_a_whitelisted_address_without_auth_is_rejected() {
        let ctx = setup();
        let (whitelisted, _payer) = setup_paid_reads(&ctx);
        let asset = String::from_str(&ctx.env, "XLM");

        // Drop the blanket auth mock: the caller cannot prove it controls
        // the whitelisted address, so the read must fail auth.
        ctx.env.mock_auths(&[]);
        let res = ctx.client.try_get_price(&whitelisted, &asset);
        assert!(res.is_err(), "unauthenticated whitelisted-address spoof must fail");
    }
}
