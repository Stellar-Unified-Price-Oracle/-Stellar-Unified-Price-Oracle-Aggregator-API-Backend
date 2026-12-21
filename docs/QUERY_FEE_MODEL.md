# Query fee model (Issue #1082)

Price reads are paid when a non-zero query fee is configured:

- `get_price`, `get_price_snapshot`, `get_price_evidence`,
  `get_price_history`, and `get_price_history_since` (oracle and proxy)
  all follow the same rule. `verify_price_evidence` returns only a
  boolean and reveals no price, so it stays free.
- The `caller` argument must authenticate (`require_auth`) whenever a fee
  is configured. Passing a whitelisted address you do not control fails
  auth instead of bypassing the fee.
- Whitelisted callers (`set_whitelist`) read for free. Everyone else
  transfers the configured fee, in the configured fee token
  (`set_fee_token`), to the contract; it accumulates in the fee balance
  and is paid out by `withdraw_fees`. If a fee is set but no fee token
  is configured, paid reads fail with `FeeTokenNotConfigured` rather
  than silently serving free data.
- A read that finds no price is not charged.
- A zero fee means free public reads with no auth required, preserving
  simulation-only access for deployments that have not configured a fee.

TypeScript clients must sign the read transaction with the caller keypair
whenever a fee may be configured, and hold enough of the fee token to
cover the per-read fee unless whitelisted.
