// Issue #298 — Shared helpers used by both PriceOracleContract (contract/) and
// ProxyContract (proxy.rs).  Previously duplicated in each file with subtle
// drift (e.g. two different USD-conversion formulas); a single implementation
// here keeps behavior identical across both entry points.
//
// All helpers are pure with respect to storage except where noted.

use soroban_sdk::{Address, Env, String, Vec};

use crate::storage;
use crate::types::{PriceDataPoint, SourceReputation, UsdConversionStatus};

// Basis points threshold below which a submission is counted as accurate for reputation.
pub const REPUTATION_ACCURACY_THRESHOLD_BPS: u128 = 2000; // 20%
// Seconds between reputation decay applications (~7 days).
pub const REPUTATION_DECAY_PERIOD_SECS: u64 = 604_800;
// Decay factor per period: score = score * 95 / 100.
pub const REPUTATION_DECAY_NUMERATOR: u32 = 95;
pub const REPUTATION_DECAY_DENOMINATOR: u32 = 100;

// ── History ──────────────────────────────────────────────────────────────────

/// Append a data point to an asset's ring-buffer history (Issue #1071).
/// Writes exactly one history slot plus the ring meta: O(1) in history
/// length, instead of rewriting a whole Vec<PriceDataPoint> per submission.
pub fn append_history(env: &Env, asset: &String, data_point: PriceDataPoint) {
    storage::append_price_history(env, asset, &data_point);
}

// ── Issue #69 — deviation helper ─────────────────────────────────────────────

/// Returns true when the new price deviates from prev_price by more than
/// threshold_bps.  Uses u128 arithmetic throughout to avoid i128 overflow
/// under any input.
pub fn deviation_exceeds(new_price: i128, prev_price: i128, threshold_bps: u32) -> bool {
    if prev_price == 0 {
        return false;
    }
    let prev_abs = prev_price.unsigned_abs();

    let diff: u128 = if (new_price >= 0) == (prev_price >= 0) {
        let new_abs = new_price.unsigned_abs();
        if new_abs >= prev_abs {
            new_abs - prev_abs
        } else {
            prev_abs - new_abs
        }
    } else {
        new_price.unsigned_abs().saturating_add(prev_abs)
    };

    let deviation_bps = diff.saturating_mul(10_000) / prev_abs;
    deviation_bps > threshold_bps as u128
}

// ── Issue #70 — reputation helpers ───────────────────────────────────────────

pub fn update_reputation(
    env: &Env,
    source: &Address,
    new_price: i128,
    asset: &String,
    timestamp: u64,
) {
    let is_accurate = match storage::get_latest_price(env, asset) {
        None => true,
        Some(prev) => {
            !deviation_exceeds(new_price, prev.price, REPUTATION_ACCURACY_THRESHOLD_BPS as u32)
        }
    };

    let mut rep = storage::get_source_reputation(env, source).unwrap_or(SourceReputation {
        score: 10_000,
        total_submissions: 0,
        accurate_submissions: 0,
        last_updated: timestamp,
    });

    rep.total_submissions = rep.total_submissions.saturating_add(1);
    if is_accurate {
        rep.accurate_submissions = rep.accurate_submissions.saturating_add(1);
    }
    rep.score = if rep.total_submissions == 0 {
        10_000
    } else {
        (rep.accurate_submissions as u32)
            .saturating_mul(10_000)
            / rep.total_submissions
    };
    rep.last_updated = timestamp;

    storage::set_source_reputation(env, source, &rep);
}

pub fn apply_reputation_decay(env: &Env, mut rep: SourceReputation) -> SourceReputation {
    let now = env.ledger().timestamp();
    let elapsed = now.saturating_sub(rep.last_updated);
    if elapsed < REPUTATION_DECAY_PERIOD_SECS {
        return rep;
    }
    let periods = (elapsed / REPUTATION_DECAY_PERIOD_SECS).min(40) as u32;
    for _ in 0..periods {
        rep.score = rep
            .score
            .saturating_mul(REPUTATION_DECAY_NUMERATOR)
            / REPUTATION_DECAY_DENOMINATOR;
    }
    rep
}

// ── USD conversion (Issue #1074) ─────────────────────────────────────────────
//
// The quote currency is explicit per feed (`storage::get_feed_quote`,
// default "USD" because the aggregator queries every provider in USD
// terms). There is no hardcoded USDC peg and no assumption that other
// assets are quoted in XLM:
//   - quote == USD            -> price_usd == price (incl. USDC and XLM
//                                feeds, so a USDC depeg is reflected);
//   - quote == some asset Q   -> price * (Q's USD price) / 10^(Q decimals),
//                                using Q's own feed, which must itself be
//                                USD-quoted; result stays scaled by the
//                                asset's own decimals;
//   - no USD-quoted feed for Q -> NoConversionPath;
//   - checked arithmetic fails -> Overflow (distinct from no-path).

pub fn calculate_usd_price_detailed(
    env: &Env,
    asset: &String,
    price: i128,
    _decimals: u32,
) -> (Option<i128>, UsdConversionStatus) {
    let quote = storage::get_feed_quote(env, asset);
    if quote == String::from_str(env, "USD") {
        return (Some(price), UsdConversionStatus::Ok);
    }
    // A feed quoted in itself (other than USD) has no USD path.
    if &quote == asset {
        return (None, UsdConversionStatus::NoConversionPath);
    }
    let quote_feed = match storage::get_latest_price(env, &quote) {
        Some(dp) => dp,
        None => return (None, UsdConversionStatus::NoConversionPath),
    };
    if storage::get_feed_quote(env, &quote) != String::from_str(env, "USD") {
        return (None, UsdConversionStatus::NoConversionPath);
    }
    let divisor = match 10i128.checked_pow(quote_feed.decimals) {
        Some(d) => d,
        None => return (None, UsdConversionStatus::Overflow),
    };
    match price
        .checked_mul(quote_feed.price)
        .and_then(|v| v.checked_div(divisor))
    {
        Some(v) => (Some(v), UsdConversionStatus::Ok),
        None => (None, UsdConversionStatus::Overflow),
    }
}

/// Compatibility wrapper; new callers should use the detailed form so
/// overflow and no-conversion-path are distinguishable.
pub fn calculate_usd_price(env: &Env, asset: &String, price: i128, decimals: u32) -> Option<i128> {
    calculate_usd_price_detailed(env, asset, price, decimals).0
}

// ── Address collections ──────────────────────────────────────────────────────

pub fn vec_contains_address(vec: &Vec<Address>, target: &Address) -> bool {
    for i in 0..vec.len() {
        if let Some(addr) = vec.get(i) {
            if &addr == target {
                return true;
            }
        }
    }
    false
}
