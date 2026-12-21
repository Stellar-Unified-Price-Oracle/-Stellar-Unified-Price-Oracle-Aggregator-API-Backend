# Source reputation scoring

Implements issues #1068, #1069, and #1070. The contract doc comments in
`contracts/price-oracle/src/utils.rs` are the normative description; this
document explains the model for operators and source integrators.

## What is scored

A submission is scored only against an **independent reference**: the median
of the most recent submission from each *other* source for the same asset,
where that submission's timestamp is within
`REPUTATION_REFERENCE_WINDOW_SECS` (900 seconds) before the submission being
scored. The submitting source's own previous values never enter its own
reference, so repeating the same value cannot raise a score.

If no other source has a fresh submission — the first submission for an
asset, a source submitting alone, or every peer stale — the submission is
**not scored**: the score and the scored-submission counters are left
unchanged. It does not default to "accurate", and it does not refresh the
decay clock. A source with no scored submissions yet sits at the neutral
prior of 5,000 basis points.

A scored submission counts as accurate when it is within
`REPUTATION_ACCURACY_THRESHOLD_BPS` (2,000 bps = 20%) of the reference
median. Because the reference must be fresh, the first source to report a
genuine large move after a quiet period is unscored rather than penalized,
while a source still reporting the old level after peers have confirmed the
new one is scored inaccurate against the fresh median.

## How the score moves

The stored score is an exponentially weighted moving average over scored
outcomes: each scored submission moves it 1/10 of the way toward 10,000
(accurate) or 0 (inaccurate). It is bounded in `0..=10,000` by construction
at any submission count. The `total_submissions` / `accurate_submissions`
counters count scored submissions only, saturate at `u32::MAX`, and are
reported for transparency; `score_from_counts` computes their ratio in
`u64` so it cannot overflow the way the previous `u32` lifetime-ratio
computation did past ~429k accurate submissions.

## Decay

Scores decay by 5% per `REPUTATION_DECAY_PERIOD_SECS` (7 days) of
inactivity, capped at 40 periods per application so long gaps stay bounded.
Decay is part of the stored state: on each scored write the stored score is
decayed by the elapsed periods first and the EWMA update applied second,
and the result is stored. Reads apply the same decay function to the stored
value, so `get_source_reputation` and the next write agree for the same
history. An idle source therefore cannot jump back to its old score by
submitting once.

## Timestamp rules (issue #1067)

Every write path (`submit_price`, `apply_batch_entry`, and the proxy)
applies the same gate:

- A timestamp older than the stored latest price for the asset is rejected
  with `StaleTimestamp` — retry queues and stale Merkle batch entries cannot
  overwrite fresher prices.
- An equal timestamp is allowed (last writer wins within the same second).
- A timestamp more than `MAX_TIMESTAMP_FUTURE_SKEW_SECS` (1 day) ahead of
  the ledger clock is rejected with `TimestampTooFarInFuture`.
