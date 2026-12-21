//! Issues #1083 / #1084 / #1085 — read-gate, feed-registry and staleness tests.
//!
//! The enumerating test scans the contract sources for price-read
//! entrypoints and compares them against the gated list below. Adding a new
//! `get_*price*` entrypoint without gating it (and listing it here, with a
//! behavioural assertion) fails this test instead of silently reopening the
//! history-bypass hole from #1083.
#![cfg(test)]

use soroban_sdk::testutils::{Address as TestAddress, Ledger as _};
use soroban_sdk::{Address, Env, String};

use crate::contract::{PriceOracleContract, PriceOracleContractClient};
use crate::errors::OracleError;
use crate::proxy::{ProxyContract, ProxyContractClient};

fn setup() -> (Env, PriceOracleContractClient<'static>, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|li| li.timestamp = 1_000);
    let contract_id = env.register(PriceOracleContract, ());
    let client = PriceOracleContractClient::new(&env, &contract_id);
    let admin = <Address as TestAddress>::generate(&env);
    let oracle = <Address as TestAddress>::generate(&env);
    client.initialize(&admin);
    client.add_oracle_source(&admin, &oracle, &String::from_str(&env, "Chainlink"));
    (env, client, admin, oracle)
}

fn submit_xlm(env: &Env, client: &PriceOracleContractClient, oracle: &Address) -> String {
    let asset = String::from_str(env, "XLM");
    client.submit_price(oracle, &asset, &1_200_000i128, &7u32, &1_000u64);
    asset
}

/// Every `pub fn get_*price*` entrypoint in the main contract and the proxy.
/// Keep in sync with the behavioural assertions in
/// `every_price_read_enforces_the_fee_whitelist_gate`.
const GATED_PRICE_READS: &[&str] = &[
    "get_price",
    "get_price_evidence",
    "get_price_history",
    "get_price_history_since",
    "get_price_no_older_than",
    "get_price_snapshot",
];

#[test]
fn price_read_entrypoints_are_enumerated_and_gated() {
    let mut found: std::vec::Vec<&str> = Vec::new();
    for src in [
        include_str!("contract/mod.rs"),
        include_str!("proxy.rs"),
    ] {
        for line in src.lines() {
            let line = line.trim();
            if let Some(rest) = line.strip_prefix("pub fn get_") {
                if let Some(name) = rest.split('(').next() {
                    let name = name.trim();
                    if name.contains("price") && !found.contains(&name) {
                        // Leak-free enough for a test: names are matched
                        // against the static list by value below.
                        found.push(match GATED_PRICE_READS.iter().find(|g| **g == name) {
                            Some(g) => g,
                            None => panic!(
                                "new price-read entrypoint `{name}` is not in \
                                 GATED_PRICE_READS: gate it with \
                                 enforce_read_policy and add a behavioural \
                                 assertion before listing it"
                            ),
                        });
                    }
                }
            }
        }
    }
    found.sort_unstable();
    let mut expected = GATED_PRICE_READS.to_vec();
    expected.sort_unstable();
    assert_eq!(found, expected);
}

#[test]
fn every_price_read_enforces_the_fee_whitelist_gate() {
    let (env, client, admin, oracle) = setup();
    let asset = submit_xlm(&env, &client, &oracle);
    let outsider = <Address as TestAddress>::generate(&env);
    let insider = <Address as TestAddress>::generate(&env);

    // Fee configured, only `insider` whitelisted.
    client.set_query_fee(&admin, &100i128);
    client.set_whitelist(&admin, &insider, &true);

    // #1083: history (incl. limit=1, the original bypass) and every other
    // price read reject the non-whitelisted caller.
    assert!(client.try_get_price(&outsider, &asset).is_err());
    assert!(client.try_get_price_snapshot(&outsider, &asset).is_err());
    assert!(client.try_get_price_evidence(&outsider, &asset).is_err());
    assert!(client.try_get_price_history(&outsider, &asset, &1u32).is_err());
    assert!(client
        .try_get_price_history_since(&outsider, &asset, &0u64, &10u32)
        .is_err());
    assert!(client
        .try_get_price_no_older_than(&outsider, &asset, &10_000u64)
        .is_err());

    // The whitelisted caller reads everything, including history.
    assert!(client.get_price(&insider, &asset).is_some());
    assert_eq!(client.get_price_history(&insider, &asset, &1u32).len(), 1);
    assert_eq!(
        client
            .get_price_history_since(&insider, &asset, &0u64, &10u32)
            .len(),
        1
    );

    // Fee back to zero reopens reads (existing open deployments unaffected).
    client.set_query_fee(&admin, &0i128);
    assert!(client.get_price(&outsider, &asset).is_some());
    assert_eq!(client.get_price_history(&outsider, &asset, &1u32).len(), 1);
}

#[test]
fn proxy_price_reads_enforce_the_same_gate() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|li| li.timestamp = 1_000);
    let contract_id = env.register(ProxyContract, ());
    let client = ProxyContractClient::new(&env, &contract_id);
    let admin = <Address as TestAddress>::generate(&env);
    let oracle = <Address as TestAddress>::generate(&env);
    let outsider = <Address as TestAddress>::generate(&env);
    client.initialize(&admin, &contract_id);
    client.add_oracle_source(&admin, &oracle, &String::from_str(&env, "Chainlink"));
    let asset = String::from_str(&env, "XLM");
    client.submit_price(&oracle, &asset, &1_200_000i128, &7u32, &1_000u64);

    client.set_query_fee(&admin, &100i128);
    assert!(client.try_get_price(&outsider, &asset).is_err());
    assert!(client.try_get_price_history(&outsider, &asset, &1u32).is_err());
    client.set_whitelist(&admin, &outsider, &true);
    let price = client.get_price(&outsider, &asset).expect("price exists");
    // #1085 on the proxy too: one contributor, not the registry size.
    assert_eq!(price.num_sources, 1);
}

#[test]
fn unregistered_asset_write_is_rejected_and_grows_nothing() {
    let (env, client, admin, oracle) = setup();
    let asset = submit_xlm(&env, &client, &oracle);
    client.register_feed(&admin, &asset, &true);
    client.set_feed_registry_enforced(&admin, &true);
    assert!(client.is_feed_registered(&asset));
    assert!(client.is_feed_registry_enforced());

    let before = client.get_assets();
    // #1084 acceptance: many unregistered writes, all rejected, asset list
    // (and therefore storage) unchanged.
    for i in 0..20u32 {
        let bogus = String::from_str(&env, &std::format!("BOGUS{i}"));
        let result = client.try_submit_price(&oracle, &bogus, &1i128, &7u32, &1_000u64);
        assert!(result.is_err(), "unregistered write {i} must reject");
    }
    assert_eq!(client.get_assets(), before);

    // Registered feed still writable; pre-existing priced asset grandfathered
    // even if later deactivated.
    client.submit_price(&oracle, &asset, &1_300_000i128, &7u32, &1_001u64);
    client.register_feed(&admin, &asset, &false);
    client.submit_price(&oracle, &asset, &1_400_000i128, &7u32, &1_002u64);
}

#[test]
fn num_sources_is_contributors_and_stale_price_is_rejected() {
    let (env, client, admin, oracle) = setup();
    // Two more registered sources that never contribute to this value.
    for name in ["Redstone", "Band"] {
        let extra = <Address as TestAddress>::generate(&env);
        client.add_oracle_source(&admin, &extra, &String::from_str(&env, name));
    }
    let asset = submit_xlm(&env, &client, &oracle);
    let caller = <Address as TestAddress>::generate(&env);

    // #1085: 3 registered sources, 1 contributor.
    let price = client.get_price(&caller, &asset).expect("price exists");
    assert_eq!(price.num_sources, 1);

    // Boundary: age == max_age is fresh; age == max_age + 1 is StalePrice.
    env.ledger().with_mut(|li| li.timestamp = 1_100);
    assert!(client
        .get_price_no_older_than(&caller, &asset, &100u64)
        .is_some());
    env.ledger().with_mut(|li| li.timestamp = 1_101);
    let stale = client.try_get_price_no_older_than(&caller, &asset, &100u64);
    assert!(stale.is_err());
    // Unknown asset is Ok(None), distinct from stale.
    let unknown = String::from_str(&env, "NOPE");
    assert!(client
        .get_price_no_older_than(&caller, &unknown, &100u64)
        .is_none());
    let _ = OracleError::StalePrice;
}
