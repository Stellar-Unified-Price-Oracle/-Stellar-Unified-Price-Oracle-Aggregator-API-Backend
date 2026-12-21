#![cfg_attr(not(test), no_std)]

// Test modules use `std` (e.g. `println!`/`vec!` in gas benchmarks); the
// production WASM build stays `no_std`.
#[cfg(test)]
extern crate std;

pub mod contract;
mod errors;
mod events;
mod governance;
mod merkle;
mod multisig;
mod proxy;
pub mod samples;
pub mod storage;
mod types;
mod utils;

#[cfg(test)]
mod compat_test;
#[cfg(test)]
mod consumer_sim_test;
#[cfg(test)]
mod events_test;
#[cfg(test)]
mod fuzz;
#[cfg(test)]
mod gas_benchmarks;
#[cfg(test)]
mod governance_test;
#[cfg(test)]
mod merkle_test;
#[cfg(test)]
mod migration_attestation_test;
#[cfg(test)]
mod proxy_test;
#[cfg(test)]
mod ring_buffer_history_test;
#[cfg(test)]
mod reputation_decay_test;
#[cfg(test)]
mod selective_pause_test;
#[cfg(test)]
mod staking_test;
#[cfg(test)]
mod issues_1079_1082_test;
#[cfg(test)]
mod storage_migration_test;
#[cfg(test)]
mod test;
#[cfg(test)]
mod timestamp_monotonicity_test;
#[cfg(test)]
mod upgrade_migration_test;
#[cfg(test)]
mod batch_deviation_decimals_test;
mod feed_catalog_test;
#[cfg(test)]
mod upgrade_rehearsal_test;
#[cfg(test)]
mod price_arithmetic_vectors_test;
#[cfg(test)]
mod read_policy_test;

pub use contract::PriceOracleContract;
pub use governance::GovernanceContract;
pub use multisig::MultiSigAdminContract;
pub use proxy::ProxyContract;
pub use types::{AssetPrice, PriceDataPoint};
