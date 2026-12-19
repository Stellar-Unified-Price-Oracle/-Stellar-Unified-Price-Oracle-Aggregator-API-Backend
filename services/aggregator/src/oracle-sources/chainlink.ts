/**
 * @deprecated Legacy alias only (issue #1095): this adapter talks to
 * CryptoCompare's min-api, not Chainlink. New code must import
 * `CryptoCompareSource` from `./cryptocompare`; prices are emitted with
 * source `cryptocompare` regardless of which class name is used.
 */
export { CryptoCompareSource as ChainlinkSource } from './cryptocompare';
