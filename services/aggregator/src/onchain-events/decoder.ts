import { scValToNative, xdr } from '@stellar/stellar-sdk';

export interface RawContractEvent {
  id: string;
  ledger: number;
  txHash: string;
  topic: xdr.ScVal[];
  value: xdr.ScVal;
}

export interface DecodedContractEvent {
  id: string;
  ledger: number;
  txHash: string;
  name: string;
  topics: unknown[];
  data: unknown;
}

export class OnchainEventDecodeError extends Error {
  constructor(message: string, readonly eventId: string) {
    super(message);
    this.name = 'OnchainEventDecodeError';
  }
}

export const SUBMISSION_EVENTS: ReadonlySet<string> = new Set(['price_submitted', 'batch_entry_applied']);

export const UPGRADE_EVENTS: ReadonlySet<string> = new Set(['upgrade_executed', 'implementation_updated']);

export const GOVERNANCE_EVENTS: ReadonlySet<string> = new Set([
  'upgrade_proposed',
  'upgrade_approved',
  'canary_set',
  'canary_promoted',
  'governance_proposed',
  'gov_voted',
  'gov_queued',
  'governance_proposal_executed',
  'gov_cancelled',
  'governance_emergency_executed',
  'proposal_created',
  'proposal_approved',
  'proposal_cancelled',
  'proposal_expired',
  'governance_executed',
  'paused',
  'unpaused',
  'feed_paused',
  'feed_unpaused',
  'write_path_paused',
  'write_path_unpaused',
  'source_added',
  'source_removed',
  'trusted_asset_set',
  'reputation_reset',
  'stake_treasury_set',
  'deviation_threshold_set',
  'signer_added',
  'signer_removed',
  'threshold_set',
  'asset_decimals_updated',
  'admin_transfer_proposed',
  'admin_transfer_accepted',
  'admin_transfer_cancelled',
  'multi_sig_proposed',
  'multi_sig_approved',
  'multi_sig_cancelled',
  'fees_withdrawn',
  'query_fee_set',
  'whitelist_updated',
  'feed_catalog_committed',
]);

export const KNOWN_EVENTS: ReadonlySet<string> = new Set([
  ...SUBMISSION_EVENTS,
  ...UPGRADE_EVENTS,
  ...GOVERNANCE_EVENTS,
  'batch_submitted',
  'price_snapshot_published',
  'price_evidence_published',
  'source_staked',
  'source_slashed',
  'ttl_extended',
]);

export function decodeContractEvent(raw: RawContractEvent): DecodedContractEvent {
  if (!Array.isArray(raw.topic) || raw.topic.length === 0) {
    throw new OnchainEventDecodeError('event has no topics', raw.id);
  }
  let name: unknown;
  let topics: unknown[];
  let data: unknown;
  try {
    [name, ...topics] = raw.topic.map((topic) => scValToNative(topic));
    data = raw.value ? scValToNative(raw.value) : undefined;
  } catch (err) {
    throw new OnchainEventDecodeError(
      `cannot decode event payload: ${err instanceof Error ? err.message : String(err)}`,
      raw.id,
    );
  }
  if (raw.topic[0].switch() !== xdr.ScValType.scvSymbol() || typeof name !== 'string') {
    throw new OnchainEventDecodeError('first topic is not an event-name symbol', raw.id);
  }
  return { id: raw.id, ledger: raw.ledger, txHash: raw.txHash, name, topics, data };
}

export function shortId(value: unknown): string {
  if (value === undefined || value === null) return 'unknown';
  const text = Buffer.isBuffer(value) || value instanceof Uint8Array
    ? Buffer.from(value).toString('hex')
    : String(value);
  return text.slice(0, 12);
}
