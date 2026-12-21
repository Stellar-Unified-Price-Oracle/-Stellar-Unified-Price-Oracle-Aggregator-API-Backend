// Issue #298 — Shared helpers used by both PriceOracleContract (contract/) and
// ProxyContract (proxy.rs).  Previously duplicated in each file with subtle
// drift (e.g. two different USD-conversion formulas); a single implementation
// here keeps behavior identical across both entry points.
//
// All helpers are pure with respect to storage except where noted.

use soroban_sdk::{Address, Env, String, Vec};

use crate::errors::OracleError;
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
/// Deviation of `new_price` from `prev_price` in basis points.
/// A zero previous price has no meaningful deviation ratio; it is reported
/// as `u128::MAX` so callers treat it as "no usable reference" (Issue #1076)
/// rather than as a reference everything passes against.
pub fn deviation_bps(new_price: i128, prev_price: i128) -> u128 {
    if prev_price == 0 {
        return u128::MAX;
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
    diff.saturating_mul(10_000) / prev_abs
}

pub fn deviation_exceeds(new_price: i128, prev_price: i128, threshold_bps: u32) -> bool {
    // Issue #1076 — a stored zero (legacy data, before zero was rejected on
    // every write path) must not disable the guard: with no usable
    // reference the strict outcome is to exceed, and recovery goes through
    // the stale-reference rule or a governed rebase (Issue #1077).
    if prev_price == 0 {
        return new_price != 0;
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

// ── Issue #1067 — submission timestamp monotonicity ─────────────────────────

/// Maximum seconds a submission timestamp may be ahead of the ledger clock.
/// Anything further in the future is a broken or malicious source clock and
/// would otherwise pin the asset's "latest" price in the future, rejecting
/// every honest submission that follows as stale.
pub const MAX_TIMESTAMP_FUTURE_SKEW_SECS: u64 = 86_400; // 1 day

/// Shared timestamp gate for every price write path (`submit_price`,
/// `apply_batch_entry`, and the proxy's `submit_price`), so the paths cannot
/// diverge.
///
/// Rules:
/// - `timestamp < latest.timestamp` is rejected with
///   [`OracleError::StaleTimestamp`]. A retry queue re-sending an old
///   observation, or a stale entry applied from an older retained Merkle
///   root, must never overwrite a fresher price.
/// - `timestamp == latest.timestamp` is allowed (last writer wins within the
///   same second): a second source reporting in the same second, and a
///   same-source correction, are both legitimate. A correction that must
///   beat an equal-timestamp write should use `t + 1`.
/// - `timestamp` more than [`MAX_TIMESTAMP_FUTURE_SKEW_SECS`] ahead of
///   `env.ledger().timestamp()` is rejected with
///   [`OracleError::TimestampTooFarInFuture`].
pub fn validate_submission_timestamp(
    env: &Env,
    asset: &String,
    timestamp: u64,
) -> Result<(), OracleError> {
    let ledger_now = env.ledger().timestamp();
    if timestamp > ledger_now.saturating_add(MAX_TIMESTAMP_FUTURE_SKEW_SECS) {
        return Err(OracleError::TimestampTooFarInFuture);
    }
    if let Some(latest) = storage::get_latest_price(env, asset) {
        if timestamp < latest.timestamp {
            return Err(OracleError::StaleTimestamp);
        }
    }
    Ok(())
}

// ── Issues #1068/#1069/#1070 — reputation scoring ───────────────────────────
//
// Scoring model (see docs/REPUTATION_SCORING.md for the full description):
//
// * A submission is scored against an independent reference: the median of
//   the most recent submission from each *other* source for the same asset
//   within REPUTATION_REFERENCE_WINDOW_SECS before this submission. The
//   submitting source's own previous values never enter its reference, so
//   repeating the same value cannot raise its score.
// * With no fresh reference (first submission for an asset, only own
//   history, or every other source stale) the submission is not scored at
//   all: counters and score are left untouched rather than defaulting to
//   "accurate". A brand-new source starts at the neutral prior
//   REPUTATION_NEUTRAL_SCORE with zero scored submissions.
// * The stored score is an exponentially weighted moving average (EWMA)
//   over scored outcomes, bounded in 0..=10_000 by construction, so it
//   cannot overflow however many submissions a source makes (#1069).
// * Decay is canonical: on each scored write the stored score is first
//   decayed by the periods elapsed since `last_updated`, then the EWMA
//   update is applied and the result stored (#1068). Reads apply the exact
//   same decay function to the stored value, so a read and the next write
//   agree on the score for the same history.
/// How fresh another source's submission must be to enter the reference
/// median, in seconds before the submission being scored.
pub const REPUTATION_REFERENCE_WINDOW_SECS: u64 = 900; // 15 minutes
/// Score of a source with no scored submissions yet (basis points).
pub const REPUTATION_NEUTRAL_SCORE: u32 = 5_000;
/// EWMA weight of the newest scored outcome: score moves 1/10 of the way
/// toward 10_000 (accurate) or 0 (inaccurate) per scored submission.
pub const REPUTATION_EWMA_ALPHA_NUMERATOR: u32 = 1;
pub const REPUTATION_EWMA_ALPHA_DENOMINATOR: u32 = 10;
/// Cap on decay periods applied at once (~40 weeks). Bounds the decay loop
/// for sources idle for years; beyond the cap the score has already decayed
/// to under 13% of its value, so the truncation is immaterial.
pub const REPUTATION_MAX_DECAY_PERIODS: u64 = 40;

/// Lifetime accuracy ratio in basis points, computed in u64 so the
/// multiplication cannot saturate the way the old u32 computation did once
/// `accurate_submissions > 429_496` (#1069). Always in `0..=10_000`, and
/// equal to the true ratio (floored) for any counter values, including
/// saturated counters. Kept for reporting; the stored score itself is the
/// EWMA described above.
pub fn score_from_counts(accurate_submissions: u32, total_submissions: u32) -> u32 {
    if total_submissions == 0 {
        return REPUTATION_NEUTRAL_SCORE;
    }
    let accurate = accurate_submissions.min(total_submissions) as u64;
    ((accurate * 10_000) / total_submissions as u64) as u32
}

/// Median of the reference prices, or `None` when empty. Selection by rank
/// counting avoids needing a sort on Soroban's `Vec`.
fn median_price(prices: &Vec<i128>) -> Option<i128> {
    let n = prices.len();
    if n == 0 {
        return None;
    }
    let kth = |k: u32| -> i128 {
        for i in 0..n {
            let candidate = prices.get(i).unwrap_or(0);
            let mut rank = 0u32;
            for j in 0..n {
                let other = prices.get(j).unwrap_or(0);
                if other < candidate || (other == candidate && j < i) {
                    rank += 1;
                }
            }
            if rank == k {
                return candidate;
            }
        }
        0
    };
    if n % 2 == 1 {
        Some(kth(n / 2))
    } else {
        let lo = kth(n / 2 - 1);
        let hi = kth(n / 2);
        Some(lo.saturating_add(hi) / 2)
    }
}

/// Independent reference price for scoring `source`'s submission: the median
/// of each other source's most recent submission for `asset` whose
/// timestamp lies within [`REPUTATION_REFERENCE_WINDOW_SECS`] before
/// `timestamp` (and not after it). `None` when no other source has a fresh
/// submission — the caller must then leave the score untouched.
pub fn reputation_reference_price(
    env: &Env,
    source: &Address,
    asset: &String,
    timestamp: u64,
) -> Option<i128> {
    let history = storage::get_price_history(env, asset);
    let mut seen_sources: Vec<Address> = Vec::new(env);
    let mut reference_prices: Vec<i128> = Vec::new(env);
    // Newest first, so the first point seen per source is its most recent.
    let mut idx = history.len();
    while idx > 0 {
        idx -= 1;
        let point = match history.get(idx) {
            Some(point) => point,
            None => continue,
        };
        if &point.source == source {
            continue; // a source never grades itself
        }
        if point.timestamp > timestamp
            || timestamp - point.timestamp > REPUTATION_REFERENCE_WINDOW_SECS
        {
            continue; // not fresh relative to this submission
        }
        if vec_contains_address(&seen_sources, &point.source) {
            continue;
        }
        seen_sources.push_back(point.source.clone());
        reference_prices.push_back(point.price);
    }
    median_price(&reference_prices)
}

/// Decay `rep.score` to time `now`. This is the single decay implementation
/// used by both the read path (`apply_reputation_decay`) and the write path
/// (`update_reputation`), so they cannot disagree (#1068).
pub fn apply_reputation_decay_at(mut rep: SourceReputation, now: u64) -> SourceReputation {
    let elapsed = now.saturating_sub(rep.last_updated);
    if elapsed < REPUTATION_DECAY_PERIOD_SECS {
        return rep;
    }
    let periods = (elapsed / REPUTATION_DECAY_PERIOD_SECS).min(REPUTATION_MAX_DECAY_PERIODS) as u32;
    for _ in 0..periods {
        rep.score = rep
            .score
            .saturating_mul(REPUTATION_DECAY_NUMERATOR)
            / REPUTATION_DECAY_DENOMINATOR;
    }
    rep
}

pub fn apply_reputation_decay(env: &Env, rep: SourceReputation) -> SourceReputation {
    apply_reputation_decay_at(rep, env.ledger().timestamp())
}

/// Score one submission and store the result. Must be called before the new
/// price is written to latest/history, so the reference median is built from
/// prior submissions only.
///
/// Unscored submissions (no fresh reference) create the neutral record for a
/// new source and otherwise change nothing — in particular they do not
/// refresh `last_updated`, so they cannot hold off decay.
pub fn update_reputation(
    env: &Env,
    source: &Address,
    new_price: i128,
    asset: &String,
    timestamp: u64,
) {
    let existing = storage::get_source_reputation(env, source);
    let reference = reputation_reference_price(env, source, asset, timestamp);
    let reference = match reference {
        Some(reference) => reference,
        None => {
            if existing.is_none() {
                storage::set_source_reputation(
                    env,
                    source,
                    &SourceReputation {
                        score: REPUTATION_NEUTRAL_SCORE,
                        total_submissions: 0,
                        accurate_submissions: 0,
                        last_updated: timestamp,
                    },
                );
            }
            return;
        }
    };

    let is_accurate =
        !deviation_exceeds(new_price, reference, REPUTATION_ACCURACY_THRESHOLD_BPS as u32);

    let stored = existing.unwrap_or(SourceReputation {
        score: REPUTATION_NEUTRAL_SCORE,
        total_submissions: 0,
        accurate_submissions: 0,
        last_updated: timestamp,
    });
    // Decay is part of the stored state: decay first, then EWMA-update.
    let mut rep = apply_reputation_decay_at(stored, timestamp);

    // Counters saturate at u32::MAX and then stay there; the EWMA score is
    // unaffected by counter saturation (#1069).
    rep.total_submissions = rep.total_submissions.saturating_add(1);
    if is_accurate {
        rep.accurate_submissions = rep.accurate_submissions.saturating_add(1);
    }
    let outcome: u32 = if is_accurate { 10_000 } else { 0 };
    let alpha_num = REPUTATION_EWMA_ALPHA_NUMERATOR as u64;
    let alpha_den = REPUTATION_EWMA_ALPHA_DENOMINATOR as u64;
    rep.score = (((alpha_den - alpha_num) * rep.score as u64 + alpha_num * outcome as u64)
        / alpha_den) as u32;
    rep.last_updated = timestamp;

    storage::set_source_reputation(env, source, &rep);
}

// ── USD conversion ───────────────────────────────────────────────────────────

/// Convert a stored price into its USD value.
///
/// Convention (unchanged from the original oracle design):
///   - XLM prices are already denominated in USD terms and are returned as-is.
///   - USDC is a 1:1 USD peg; one USDC unit equals 10^decimals.
///   - Every other asset is quoted in XLM on-chain, so its USD value is
///     `(price * xlm_price) / 10^(decimals + xlm_decimals)`.
///
/// All arithmetic is checked; on overflow (e.g. pathological decimal counts)
/// the conversion returns `None` instead of panicking, so reads stay safe.
pub fn calculate_usd_price(env: &Env, asset: &String, price: i128, decimals: u32) -> Option<i128> {
    let xlm = String::from_str(env, "XLM");
    if asset == &xlm {
        return Some(price);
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

// ── Issue #1082 — paid price reads ────────────────────────────────────────────
//
// Economic model: when a non-zero query fee is configured, price reads are
// paid.  The caller must authenticate (`require_auth`) so the whitelist
// check cannot be spoofed by passing somebody else's address; whitelisted
// callers read for free, everyone else transfers `fee` of the configured
// fee token to this contract, where it accumulates in `FeeBalance` for
// `withdraw_fees`.  A zero fee means free public reads and no auth is
// required, preserving simulation-only access for deployments that have
// not configured a fee.
pub fn charge_query_fee(env: &Env, caller: &Address) -> Result<(), crate::errors::OracleError> {
    let fee = storage::get_query_fee(env);
    if fee <= 0 {
        return Ok(());
    }
    // Identity first: without this, anyone could pass a whitelisted
    // address as a plain argument and bypass the fee.
    caller.require_auth();
    if storage::is_whitelisted(env, caller) {
        return Ok(());
    }
    let fee_token = storage::get_fee_token(env)
        .ok_or(crate::errors::OracleError::FeeTokenNotConfigured)?;
    let token_client = soroban_sdk::token::Client::new(env, &fee_token);
    token_client.transfer(caller, &env.current_contract_address(), &fee);
    let balance = storage::get_fee_balance(env);
    storage::set_fee_balance(env, &(balance + fee));
    Ok(())
}
