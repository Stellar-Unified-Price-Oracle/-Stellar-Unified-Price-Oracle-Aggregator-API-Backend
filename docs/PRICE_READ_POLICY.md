# Price read policy, feed registry, and staleness (#1083–#1085)

## One gate for every price-revealing read (#1083)

When a non-zero query fee is configured, only whitelisted callers may read
price data. That policy now applies to **every** entrypoint that reveals a
price — `get_price`, `get_price_snapshot`, `get_price_evidence`,
`get_price_history`, `get_price_history_since`, `get_price_no_older_than`,
and the proxy's `get_price` / `get_price_history` — through the single
`enforce_read_policy` helper. Previously the history reads took no caller,
so `get_price_history(asset, 1)` returned the latest point the fee gate was
charging for. History entrypoints therefore gained a `caller` argument and
return `Result<_, OracleError>` (`NotWhitelisted`); this is a breaking ABI
change for history callers. With `query_fee == 0` reads stay open, as before.
`verify_price_evidence` remains ungated: it reveals no price, only whether
caller-supplied evidence still matches.

## Registered feeds (#1084)

Admins register feeds with `register_feed(admin, asset, active)` and then
enable the gate with `set_feed_registry_enforced(admin, true)`. While
enforced, a write for a new, unregistered/inactive asset rejects with
`UnregisteredAsset` before any storage write, on both `submit_price` and
`apply_batch_entry` (whose leaf source must also be authorized). Assets that
already have a price are grandfathered so enabling enforcement cannot freeze
live feeds. `AllAssets` moved from instance to persistent storage (with a
legacy instance fallback on read), and a hard cap of 512 distinct assets
applies even before enforcement is enabled, so the asset list cannot grow
until the contract bricks.

Migration: register every live feed, verify `is_feed_registered`, then enable
enforcement. Rollback: `set_feed_registry_enforced(admin, false)`.

## Contributor count and staleness (#1085)

`AssetPrice.num_sources` is the number of sources that contributed to the
value served — **1** for today's single-source submissions — not the size of
the source registry.

Consumers should prefer the staleness-guarded read:

```
get_price_no_older_than(caller, asset, max_age_secs)
  -> Ok(Some(price))   // age <= max_age_secs (boundary is fresh)
  -> Ok(None)          // no price for this asset
  -> Err(StalePrice)   // latest point is older than max_age_secs
  -> Err(NotWhitelisted) // fee configured and caller not whitelisted
```

Pick `max_age_secs` from your protocol's risk tolerance instead of comparing
`timestamp` against the ledger clock by hand.

## Canonical output decimals (#1086)

The aggregator publishes every asset at a canonical scale (8 dp by default,
configurable per asset via `PriceAggregator`'s `outputDecimalsByAsset`),
rescaling the median with round-half-up. The output scale is never derived
from whichever sources survived a round, so dropping the highest-precision
source cannot change `decimals` and trip the contract's `InvalidDecimals`
rejection. Changing an asset's canonical scale is a governed migration: the
contract rejects submissions whose decimals differ from the stored price.
